# SECURITY-TENANT-01 — procédure de création d'un rôle PostgreSQL d'audit en lecture seule (préproduction Render)

**Statut : procédure préparée, NON exécutée.** Aucun compte n'a été créé et la préproduction n'a pas été modifiée.

- L'exécution exige un **GO CTO explicite** publié dans #1178.
- **Production : NO-GO.** Cette procédure ne s'applique qu'à la base de préproduction.
- Aucun secret ne doit apparaître dans GitHub (issue, PR, commit, journal CI), dans une conversation ni dans un argument de ligne de commande.

## 1. Objet

Ce rôle permet d'exécuter, sur la préproduction, les contrôles **en lecture seule** du chantier :

| Script | PR | Rôle du script |
|---|---|---|
| `docs/audit/security-tenant-01/preflight_cross_tenant_readonly.sql` | #1211 | Gate LOT 0 |
| `backend/db/migrations/20261208_tenant_integrity.preflight.sql` et `.verify.sql` | #1215 | LOT 1 |
| `backend/db/migrations/20261210_tenant_integrity_h4_classes_academic_year.preflight.sql` et `.verify.sql` | H4 | H4 |

Ces scripts n'affichent que des **comptes** et des états de catalogue, jamais de ligne ni d'identifiant de donnée scolaire.

Le rôle **ne peut pas** appliquer de migration (il ne possède aucune table) et ne peut rien écrire dans les tables du domaine.

## 2. Profil du rôle — vérifié sur PostgreSQL 16 réel (base jetable locale)

| Attribut | Valeur | Raison |
|---|---|---|
| Nom | `somafrik_audit_ro` | Nom dédié, révocable |
| Attributs | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS` | Le gate LOT 0 refuse tout compte superuser, `bypassrls` ou disposant d'un droit d'écriture |
| `CONNECTION LIMIT` | `2` | Usage opérateur ponctuel |
| `VALID UNTIL` | date du jour + 7 jours | Expiration automatique |
| Base | `CONNECT`, `TEMPORARY` | Les scripts utilisent des tables et fonctions `pg_temp` |
| Schéma | `USAGE ON SCHEMA public` | — |
| Tables | `SELECT` **par colonne**, limité aux clés (§ 3) | Aucune colonne personnelle n'est lisible (nom, téléphone, e-mail…) |
| Réglages | `statement_timeout = 120s`, `lock_timeout = 2s`, `idle_in_transaction_session_timeout = 60s` | Charge bornée |
| **À NE PAS poser** | `default_transaction_read_only = on` | Il casse les scripts LOT 1 et H4 (« cannot execute CREATE FUNCTION in a read-only transaction » sur les fonctions `pg_temp`). La lecture seule est garantie par les privilèges, et les scripts ouvrent eux-mêmes des transactions `READ ONLY`. |

Résultats de la sonde locale :

| Script | Avec `default_transaction_read_only = on` | Avec le profil retenu |
|---|---|---|
| Gate LOT 0 | OK | OK |
| Préflight LOT 1 | Échec | OK |
| Verify LOT 1 | Échec | OK |
| Préflight H4 | Échec | OK¹ |
| Verify H4 | Échec | OK |

Avec le profil retenu, `SELECT first_name FROM students` renvoie `permission denied`.

¹ Le préflight H4 rend STOP `parent_key=1` tant que la clé parente LOT 1 n'est pas posée. C'est attendu, et les comptes d'écarts restent affichés.

## 3. Commandes (opérateur propriétaire de la base de préproduction, après GO CTO)

### 3.1 Avant de commencer

**Prérequis Render — vérifiés dans la documentation officielle le 2026-12-10** (voir § 3.5 pour les sources et extraits) :
- **Créer le rôle uniquement en SQL (`CREATE ROLE`, § 3.3). Ne pas utiliser « + New default credential » du tableau de bord, ni l'endpoint API « Create PostgreSQL User ».** D'après Render, tout utilisateur ajouté par ces voies **devient le nouvel utilisateur par défaut** : les URL de connexion affichées changent, et les variables d'environnement Blueprint qui référencent la chaîne de connexion prennent sa valeur à la prochaine synchronisation. L'application de préproduction pourrait alors se connecter avec le rôle d'audit, ou échouer. Les rôles créés par `CREATE USER`/`CREATE ROLE` ne sont pas gérés par Render, ne remplacent pas l'utilisateur par défaut et n'apparaissent ni dans le tableau de bord ni dans l'API.
- La documentation Render **ne précise pas** les attributs de l'utilisateur par défaut. Avant toute commande, vérifier `CREATEROLE` avec la requête du § 3.2. Si le résultat est `f` : **STOP**, et retour au CTO. Aucun contournement n'est permis, en particulier pas par le tableau de bord.
- **Accès réseau.** Les règles IP entrantes (« Networking », `render pg update --ip-allow-list`, ou paramètre API `ipAllowList`) ne s'appliquent **qu'à l'URL externe**. Par défaut, la base est joignable depuis `0.0.0.0/0`. Les services Render de la même région passent toujours par l'URL interne, quelles que soient ces règles. `--ip-allow-list` **remplace** la liste existante : c'est une **modification de configuration de la préproduction**, qui exige un GO CTO distinct. Avant la modification, relever la liste existante pour pouvoir la restaurer à l'identique (§ 6).
- **TLS.** En connexion externe, Render chiffre toujours le trafic avec des certificats gérés par Render, et rejette `sslmode=disable`. TLS 1.2 minimum. Utiliser `sslmode=require`, ou `verify-full` si la chaîne de certificats se valide avec les autorités de confiance du poste opérateur (`sslrootcert=system`, libpq ≥ 16). Ne jamais descendre sous `require`. En connexion interne, les certificats sont auto-signés : `verify-ca` et `verify-full` ne sont pas supportés, et `sslmode=require` évite le repli en clair.

**Connexion** :
- se connecter via `~/.pg_service.conf` et `~/.pgpass` (`chmod 600`) ;
- **jamais** d'URL `postgres://…` ni de mot de passe en argument, ni dans l'historique du shell.

### 3.2 Identifier la base (lecture seule)

```bash
export PGSERVICE=somafrik_preprod_owner        # service local de l'opérateur
psql -X -v ON_ERROR_STOP=1 -c "SELECT current_database(), current_user, version()"
```

Attributs de l'utilisateur connecté (lecture seule). La documentation Render ne les précise pas :

```sql
SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls
FROM pg_roles WHERE rolname = current_user;
-- Attendu : rolcreaterole = t. Si f : STOP, retour au CTO (ne pas passer par le tableau de bord, voir § 3.1).
```

### 3.3 Création du rôle

Ces commandes s'exécutent dans une session psql interactive. Le mot de passe est saisi via `\password` : psql le hache côté client (SCRAM), il n'apparaît donc ni dans les journaux du serveur ni dans l'historique.

```sql
\set ON_ERROR_STOP 1
SELECT current_database() AS db \gset
BEGIN;
CREATE ROLE somafrik_audit_ro LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
  CONNECTION LIMIT 2 VALID UNTIL '<AAAA-MM-JJ, J+7>';
GRANT CONNECT, TEMPORARY ON DATABASE :"db" TO somafrik_audit_ro;
GRANT USAGE ON SCHEMA public TO somafrik_audit_ro;
GRANT SELECT (id, created_at) ON public.schools TO somafrik_audit_ro;
GRANT SELECT (id, school_id) ON public.academic_years, public.subjects, public.teachers, public.students TO somafrik_audit_ro;
GRANT SELECT (id, school_id, academic_year_id) ON public.classes TO somafrik_audit_ro;
GRANT SELECT (id, school_id, teacher_id, class_id, subject_id, academic_year_id, status) ON public.teacher_assignments TO somafrik_audit_ro;
GRANT SELECT (id, school_id, student_id, class_id, academic_year_id, status) ON public.enrollments TO somafrik_audit_ro;
ALTER ROLE somafrik_audit_ro SET statement_timeout = '120s';
ALTER ROLE somafrik_audit_ro SET lock_timeout = '2s';
ALTER ROLE somafrik_audit_ro SET idle_in_transaction_session_timeout = '60s';
COMMIT;
\password somafrik_audit_ro
```

### 3.4 Gestion du mot de passe

- Le mot de passe est généré localement (par exemple `openssl rand -base64 32`) et conservé uniquement dans le gestionnaire de secrets de l'opérateur et dans son `~/.pgpass`.
- Il n'est **jamais** transmis à Claude, ni dans GitHub ou dans un chat.

### 3.5 Sources Render consultées (documentation officielle, 2026-12-10)

| Page | Point retenu |
|---|---|
| `render.com/docs/postgresql-credentials` | Un utilisateur ajouté par le tableau de bord ou l'API devient le nouvel utilisateur **par défaut** (URL de connexion, variables Blueprint à la prochaine synchronisation). Les utilisateurs créés par `CREATE USER` ne sont pas gérés par Render, ne remplacent pas l'utilisateur par défaut et ne sont pas listés. Supprimer l'utilisateur d'origine ne fait que lui retirer `LOGIN`. |
| `render.com/docs/postgresql-creating-connecting` | URL interne et URL externe. Les règles IP ne s'appliquent qu'à l'URL externe, avec `0.0.0.0/0` par défaut ; `--ip-allow-list` remplace la liste. En externe : TLS obligatoire (certificats gérés par Render, `sslmode=disable` rejeté, TLS ≥ 1.2). En interne : TLS optionnel, auto-signé, sans `verify-ca`/`verify-full`. |
| `render.com/docs/postgresql-read-replicas` | Une réplique de lecture « n'autorise que les opérations de lecture ». Elle est facturée comme la base primaire. Voir l'alternative ci-dessous. |

**Points que la documentation ne couvre pas**, à vérifier en base par l'opérateur :
- les attributs de l'utilisateur par défaut (§ 3.2) ;
- d'éventuelles appartenances ou privilèges accordés automatiquement par Render (§ 4.2 à 4.4) ;
- les réglages `ALTER ROLE … SET`.

La documentation ne garantit pas l'absence de ces éléments : seules les requêtes du § 4 font foi.

**Alternative à soumettre au CTO (non retenue par défaut).** Une réplique de lecture Render ajoute une barrière physique : la réplique refuse toute écriture, quels que soient les privilèges. En revanche :
- c'est une création d'infrastructure facturée, qui exige un GO distinct ;
- le rôle `somafrik_audit_ro` doit tout de même être créé sur la base primaire (il est répliqué) ;
- les données de la réplique sont asynchrones, donc potentiellement en retard.

## 4. Vérifications post-création des privilèges **effectifs** (propriétaire, lecture seule)

Chaque requête renvoie **0 ligne** si tout est conforme, sauf deux : 4.4 doit lister exactement les 26 colonnes accordées, et 4.9 les 3 réglages de timeout. Toute ligne inattendue impose d'arrêter et de révoquer (§ 6) avant usage.

Les fonctions `has_*_privilege` et `pg_has_role` calculent les droits **effectifs**. Elles incluent donc les droits accordés à `PUBLIC` et ceux hérités par appartenance, y compris aux rôles prédéfinis (`pg_read_all_data`, `pg_write_all_data`, etc.).

```sql
-- 4.1 Attributs : aucune ligne attendue.
SELECT rolname FROM pg_roles WHERE rolname = 'somafrik_audit_ro'
   AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolinherit OR rolreplication
        OR rolconnlimit NOT BETWEEN 1 AND 2 OR rolvaliduntil IS NULL);
-- 4.2 Appartenances directes ou héritées (dont rôles prédéfinis pg_*) : aucune ligne attendue.
--     Indispensable : avec NOINHERIT, une appartenance (ex. pg_write_all_data) n'apparaît PAS en 4.3,
--     mais le rôle peut l'endosser par SET ROLE.
SELECT r.rolname FROM pg_roles r
 WHERE r.rolname <> 'somafrik_audit_ro' AND pg_has_role('somafrik_audit_ro', r.oid, 'MEMBER');
-- 4.3 Écriture effective (PUBLIC et héritage compris) sur TOUTE table, vue ou table partitionnée hors catalogue : aucune ligne attendue.
SELECT n.nspname, c.relname, p.priv FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(priv)
 WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
   AND has_table_privilege('somafrik_audit_ro', c.oid, p.priv);
-- 4.3 bis Écriture de colonne (UPDATE/INSERT par colonne) : aucune ligne attendue.
SELECT n.nspname, c.relname, a.attname, p.priv FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
 CROSS JOIN unnest(ARRAY['INSERT','UPDATE','REFERENCES']) p(priv)
 WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
   AND has_column_privilege('somafrik_audit_ro', c.oid, a.attnum, p.priv);
-- 4.4 Lecture effective : doit lister EXACTEMENT les colonnes du § 3.3 (26 lignes), rien d'autre.
--     Une table lisible en entier (droit SELECT de table, par exemple via PUBLIC) y apparaîtrait colonne par colonne.
SELECT c.relname, a.attname FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
   AND n.nspname NOT LIKE 'pg_toast%' AND has_column_privilege('somafrik_audit_ro', c.oid, a.attnum, 'SELECT')
 ORDER BY 1, 2;
-- 4.5 Séquences (nextval/setval écrivent) : aucune ligne attendue.
SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'S' AND (has_sequence_privilege('somafrik_audit_ro', c.oid, 'USAGE') OR has_sequence_privilege('somafrik_audit_ro', c.oid, 'UPDATE'));
-- 4.6 Création d'objets : aucune ligne attendue (CREATE sur un schéma, via PUBLIC compris ; CREATE sur la base).
SELECT 'schema:' || nspname FROM pg_namespace
 WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' AND has_schema_privilege('somafrik_audit_ro', oid, 'CREATE')
UNION ALL SELECT 'database:' || current_database() WHERE has_database_privilege('somafrik_audit_ro', current_database(), 'CREATE');
-- 4.7 Fonctions SECURITY DEFINER exécutables par le rôle (EXECUTE est accordé à PUBLIC par défaut) :
--     à examiner une par une ; toute fonction qui écrit doit être retirée (REVOKE EXECUTE … FROM PUBLIC sur décision CTO) avant usage.
SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args, pg_get_userbyid(p.proowner) AS owner
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema')
   AND has_function_privilege('somafrik_audit_ro', p.oid, 'EXECUTE');
-- 4.8 RLS sur les 8 tables auditées : avec RLS active, les comptes du rôle NOBYPASSRLS seraient
--     partiels ; le gate LOT 0 refuse alors (STOP). Aucune ligne attendue.
SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
 WHERE oid IN ('public.schools'::regclass, 'public.academic_years'::regclass, 'public.classes'::regclass, 'public.subjects'::regclass,
               'public.teachers'::regclass, 'public.students'::regclass, 'public.teacher_assignments'::regclass, 'public.enrollments'::regclass)
   AND (relrowsecurity OR relforcerowsecurity);
-- 4.9 Réglages forcés pour le rôle ou la base : seuls statement_timeout, lock_timeout et idle_in_transaction_session_timeout attendus.
SELECT coalesce(d.datname, '*') AS db, cfg FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase
 CROSS JOIN LATERAL unnest(s.setconfig) cfg
 WHERE s.setrole = 'somafrik_audit_ro'::regrole
    OR (s.setrole = 0 AND cfg LIKE ANY (ARRAY['default_transaction_read_only=%', 'session_replication_role=%', 'row_security=%']));
-- 4.11 Droits par défaut (ALTER DEFAULT PRIVILEGES) : ils s'appliqueraient aux tables créées plus tard par le propriétaire
--      (par exemple par une migration) et pourraient accorder une écriture différée. Aucune ligne attendue.
SELECT pg_get_userbyid(d.defaclrole) AS owner, CASE WHEN d.defaclnamespace = 0 THEN '*' ELSE d.defaclnamespace::regnamespace::text END AS schema,
       d.defaclobjtype AS objtype, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type
  FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
 WHERE a.grantee = 0 OR pg_has_role('somafrik_audit_ro', a.grantee, 'MEMBER');
```

**Contrôle de ces requêtes sur PostgreSQL 16 réel** (base jetable, rôle créé selon le § 3.3). Le profil conforme donne 0 partout, avec 4.4 = 26 et 4.9 = 3. Chaque écart injecté est détecté :

| Écart injecté | Détecté par |
|---|---|
| `GRANT pg_write_all_data` (invisible en 4.3, car NOINHERIT) | 4.2 = 1 |
| `GRANT SELECT ON students TO PUBLIC` | 4.4 = 47 (21 colonnes de plus) |
| `GRANT UPDATE (name) ON classes TO PUBLIC` | 4.3 bis = 1 |
| `GRANT CREATE ON SCHEMA public TO PUBLIC` (défaut avant PostgreSQL 15) | 4.6 = 1 |
| Fonction `SECURITY DEFINER` exécutable par PUBLIC | 4.7 = 1 |
| RLS activée sur `enrollments` | 4.8 = 1 |
| `ALTER ROLE … SET default_transaction_read_only = on` | 4.9 = 4 |
| `USAGE` sur les séquences | 4.5 = 2 |
| `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT INSERT, UPDATE ON TABLES TO PUBLIC` | 4.11 = 2 |
| `ALTER DEFAULT PRIVILEGES GRANT DELETE ON TABLES` à un rôle dont le rôle RO est membre (NOINHERIT) | 4.11 = 1 |

La révocation du § 6 a ensuite été exécutée : 0 rôle restant.

**TLS**, à vérifier à la première connexion du rôle RO, avant tout script :

```sql
SELECT ssl, version, cipher FROM pg_stat_ssl WHERE pid = pg_backend_pid();
-- Attendu : ssl = t, version TLSv1.2 ou TLSv1.3. Sinon : déconnexion et STOP.
```

**Droits Render**, à confirmer par l'opérateur avant usage (documentation vérifiée au § 3.5, valeurs effectives à lire en base) :
1. `rolcreaterole = t` pour l'utilisateur par défaut (§ 3.2). Sinon STOP. **Jamais** le tableau de bord ni l'API « Create PostgreSQL User », qui changeraient l'utilisateur par défaut.
2. Règles IP entrantes : modification de la préproduction sous GO CTO distinct. Relever la liste existante, puis restreindre temporairement à l'adresse IP de l'opérateur. Rappel : l'URL interne n'est pas filtrée par ces règles.
3. `sslmode=require` au minimum ; `verify-full` seulement si la chaîne de certificats se valide (URL externe uniquement) ; contrôle `pg_stat_ssl` ci-dessus.
4. Aucune appartenance ni aucun privilège supplémentaire hérité d'un mécanisme Render. Les requêtes 4.2 à 4.4 le vérifient : un écart entraîne la révocation (§ 6).
5. Aucun privilège d'écriture indirect : fonctions `SECURITY DEFINER` exécutables (4.7), droits par défaut (4.11), `CREATE` sur un schéma (4.6), séquences (4.5), `pg_write_all_data`/`pg_signal_backend` (4.2).

### 4.10 Limites de `default_transaction_read_only`

Ce réglage n'est pas retenu, pour trois raisons :
- **Ce n'est pas une barrière de sécurité.** C'est une valeur par défaut, que la session peut annuler elle-même (`SET default_transaction_read_only = off` ou `BEGIN READ WRITE`). La lecture seule effective repose sur l'absence de droits (§ 4.3 à 4.7).
- **Il casse les scripts LOT 1 et H4.** Ils créent des fonctions `pg_temp` : « cannot execute CREATE FUNCTION in a read-only transaction ». Le gate LOT 0 n'est pas affecté.
- **Les scripts ouvrent déjà leurs propres transactions** `REPEATABLE READ READ ONLY` pour toutes leurs lectures de données.

## 5. Utilisation (audit) avec le rôle RO

```bash
export PGSERVICE=somafrik_preprod_audit_ro     # user=somafrik_audit_ro, mot de passe dans ~/.pgpass
psql -X -v ON_ERROR_STOP=1 -v expected_db=<base> -v expected_fingerprint=identify \
     -f docs/audit/security-tenant-01/preflight_cross_tenant_readonly.sql
# confirmer l'empreinte par un canal indépendant, puis relancer avec -v expected_fingerprint=<empreinte>
```

- Utiliser la même paire `identify`, puis empreinte confirmée, pour les préflights et verify LOT 1 et H4.
- **Seuls** les comptes et les verdicts sont publiés dans #1178, après relecture. Aucune sortie brute contenant un nom d'hôte, un identifiant de connexion ou des données ne doit y figurer.

Deux voies d'exécution sont possibles :
- **(a)** l'opérateur exécute lui-même les scripts et publie le résumé ;
- **(b)** exécution supervisée.

La session Claude Code dans le cloud ne joint que des hôtes HTTPS via un proxy. Elle ne peut pas ouvrir de connexion PostgreSQL vers Render, et elle ne doit pas recevoir le mot de passe.

## 6. Révocation (fin de fenêtre d'audit, ou en cas de doute)

```sql
\set ON_ERROR_STOP 1
SELECT current_database() AS db \gset
BEGIN;
ALTER ROLE somafrik_audit_ro NOLOGIN;
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'somafrik_audit_ro';
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM somafrik_audit_ro;
REVOKE USAGE ON SCHEMA public FROM somafrik_audit_ro;
REVOKE ALL ON DATABASE :"db" FROM somafrik_audit_ro;
COMMIT;
DROP ROLE somafrik_audit_ro;
```

Après révocation :
- restaurer à l'identique la liste IP relevée avant la fenêtre d'audit (`--ip-allow-list` remplace la liste entière). Il s'agit d'une modification de la préproduction, couverte par le même GO CTO ;
- supprimer l'entrée `~/.pgpass` de l'opérateur.

## 7. Ce que la procédure ne fait pas

- Aucune migration, aucune activation de FK, aucune écriture de données.
- Rien en production.
- Pas de lecture de colonnes personnelles.
- Pas de stockage du secret ailleurs que chez l'opérateur.
