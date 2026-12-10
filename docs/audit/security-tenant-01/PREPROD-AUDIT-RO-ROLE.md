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

**Prérequis Render, non vérifiés par Claude** (la documentation `render.com` n'était pas joignable depuis la session) :
- vérifier dans la documentation Render que l'utilisateur par défaut de la base dispose de `CREATEROLE`. À défaut, utiliser la fonctionnalité de gestion des utilisateurs du tableau de bord Render, si elle existe, avec le même profil ;
- restreindre l'accès externe (Access Control / règles IP entrantes) à l'adresse IP de l'opérateur pendant la fenêtre d'audit uniquement ;
- utiliser au minimum `sslmode=require`, et `verify-full` si Render fournit le certificat d'autorité.

**Connexion** :
- se connecter via `~/.pg_service.conf` et `~/.pgpass` (`chmod 600`) ;
- **jamais** d'URL `postgres://…` ni de mot de passe en argument, ni dans l'historique du shell.

### 3.2 Identifier la base (lecture seule)

```bash
export PGSERVICE=somafrik_preprod_owner        # service local de l'opérateur
psql -X -v ON_ERROR_STOP=1 -c "SELECT current_database(), current_user, version()"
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

## 4. Vérifications post-création (propriétaire, lecture seule)

```sql
SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit, rolreplication, rolconnlimit, rolvaliduntil
  FROM pg_roles WHERE rolname = 'somafrik_audit_ro';
-- Attendu : f partout, connlimit 2, validuntil renseigné.
SELECT t, p, has_table_privilege('somafrik_audit_ro', 'public.' || t, p) AS granted
  FROM unnest(ARRAY['schools','academic_years','classes','subjects','teachers','students','teacher_assignments','enrollments']) t,
       unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
 WHERE has_table_privilege('somafrik_audit_ro', 'public.' || t, p);
-- Attendu : 0 ligne.
SELECT pg_has_role('somafrik_audit_ro', r.rolname, 'MEMBER') AS member, r.rolname
  FROM pg_roles r WHERE pg_has_role('somafrik_audit_ro', r.rolname, 'MEMBER') AND r.rolname <> 'somafrik_audit_ro';
-- Attendu : 0 ligne (aucune appartenance héritée).
```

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
- retirer la règle IP entrante temporaire côté Render ;
- supprimer l'entrée `~/.pgpass` de l'opérateur.

## 7. Ce que la procédure ne fait pas

- Aucune migration, aucune activation de FK, aucune écriture de données.
- Rien en production.
- Pas de lecture de colonnes personnelles.
- Pas de stockage du secret ailleurs que chez l'opérateur.
