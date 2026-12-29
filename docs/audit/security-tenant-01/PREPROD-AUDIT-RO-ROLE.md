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
| Attributs | `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`, **créé `NOLOGIN`** ; `LOGIN` n'est accordé que par la porte d'activation (§ 3.7) | Le gate LOT 0 refuse tout compte superuser, `bypassrls` ou disposant d'un droit d'écriture ; aucune connexion possible tant que les privilèges effectifs ne sont pas validés |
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
- **Créer le rôle uniquement en SQL (`CREATE ROLE`, § 3.4). Ne pas utiliser « + New default credential » du tableau de bord, ni l'endpoint API « Create PostgreSQL User ».** D'après Render, tout utilisateur ajouté par ces voies **devient le nouvel utilisateur par défaut** : les URL de connexion affichées changent, et les variables d'environnement Blueprint qui référencent la chaîne de connexion prennent sa valeur à la prochaine synchronisation. L'application de préproduction pourrait alors se connecter avec le rôle d'audit, ou échouer. Les rôles créés par `CREATE USER`/`CREATE ROLE` ne sont pas gérés par Render, ne remplacent pas l'utilisateur par défaut et n'apparaissent ni dans le tableau de bord ni dans l'API.
- La documentation Render **ne précise pas** les attributs de l'utilisateur par défaut. Avant toute commande, vérifier `CREATEROLE` : l'étape d'identification le contrôle (§ 3.3). Si le résultat est `f` : **STOP**, et retour au CTO. Aucun contournement n'est permis, en particulier pas par le tableau de bord.
- **Accès réseau.** Les règles IP entrantes (« Networking », `render pg update --ip-allow-list`, ou paramètre API `ipAllowList`) ne s'appliquent **qu'à l'URL externe**. Par défaut, la base est joignable depuis `0.0.0.0/0`. Les services Render de la même région passent toujours par l'URL interne, quelles que soient ces règles. `--ip-allow-list` **remplace** la liste existante : c'est une **modification de configuration de la préproduction**, qui exige un GO CTO distinct. Avant la modification, relever la liste existante pour pouvoir la restaurer à l'identique (§ 6).
- **TLS.** En connexion externe, Render chiffre toujours le trafic avec des certificats gérés par Render, et rejette `sslmode=disable`. TLS 1.2 minimum. Utiliser `sslmode=require`, ou `verify-full` si la chaîne de certificats se valide avec les autorités de confiance du poste opérateur (`sslrootcert=system`, libpq ≥ 16). Ne jamais descendre sous `require`. En connexion interne, les certificats sont auto-signés : `verify-ca` et `verify-full` ne sont pas supportés, et `sslmode=require` évite le repli en clair.

**Connexion** :
- se connecter via `~/.pg_service.conf` et `~/.pgpass` (`chmod 600`) ;
- **jamais** d'URL `postgres://…` ni de mot de passe en argument, ni dans l'historique du shell.

### 3.2 Fichiers de la procédure et règles d'exécution

Toutes les commandes sont des fichiers versionnés dans [`ro/`](ro/). Elles sont exécutées par `psql -f`, en mode **non interactif**. En session interactive, ON_ERROR_STOP ne fait que rendre la main : des lignes collées après une erreur seraient tout de même exécutées. Avec `-f`, la première erreur arrête psql (exit 3).

| Fichier | Étape | Écrit ? |
|---|---|---|
| `ro_10_identify.sql` | Identification formelle (§ 3.3) | non |
| `ro_00_require_identity.sql` | Garde incluse par les étapes d'écriture : refus si l'identité n'a pas été validée **dans la même session** | — |
| `ro_20_create.sql` | Création **sans LOGIN** (§ 3.4) | oui (rôle, droits) |
| `ro_30_checks.sql` | Privilèges effectifs, diagnostic détaillé (§ 4) | non |
| `ro_35_other_databases.sql` | Exposition dans chaque autre base du cluster (§ 4.12) | non |
| `ro_40_activate.sql` | Porte d'activation : `LOGIN` seulement si tout est conforme (§ 3.7) ; secret posé ensuite (§ 3.9) | oui (`LOGIN`) |
| `ro_90_revoke.sql` | Révocation idempotente, y compris après un échec partiel (§ 6) | oui |
| `ro_probe_local.sh` / `.expected.txt` | Exécution intégrale sur PostgreSQL 16 local jetable (§ 3.8) | base locale uniquement |

Variables shell. Aucune valeur n'est à remplacer dans une commande : chaque valeur est saisie une fois par `read`, puis passée entre guillemets.

```bash
cd docs/audit/security-tenant-01/ro
export PGSERVICE=somafrik_preprod_owner          # service local de l'opérateur (~/.pg_service.conf), mot de passe dans ~/.pgpass
read -r -p "Nom de la base (tableau de bord Render, service de PRÉPRODUCTION) : " EXPECTED_DB
read -r -p "Hôte externe (même page Render)                                   : " EXPECTED_HOST
```

### 3.3 Identification formelle de la base (lecture seule)

```bash
psql -X -v ON_ERROR_STOP=1 -v expected_db="$EXPECTED_DB" -v expected_host="$EXPECTED_HOST" \
     -v expected_fingerprint=identify -f ro_10_identify.sql
```

Le script affiche les signaux d'identité, puis s'arrête volontairement (exit 3, rien n'est créé) :
- base, hôte effectivement connecté (`:HOST`), version majeure ;
- serveur primaire ou réplique ;
- nombre d'établissements, date du premier établissement ;
- **empreinte** : même formule que le gate LOT 0 (#1211) ;
- **identifiant du cluster** (`cluster_id` = `pg_control_system().system_identifier`) et oid de la base. S'il est illisible (droit `EXECUTE` retiré par l'hébergeur), le script échoue : STOP, retour CTO ;
- `CREATEROLE` de l'opérateur.

**Vérification par un canal indépendant**, avant toute écriture :
1. L'opérateur compare la base et l'hôte avec la page *Info* du service PostgreSQL de **préproduction** dans le tableau de bord Render. Il vérifie aussi qu'ils diffèrent de ceux du service de production.
2. Il compare le nombre d'établissements avec le Superadmin de `preprod.somafrik.app`.
3. Il publie dans #1178 **uniquement** l'empreinte, le nombre d'établissements et la version. Jamais l'hôte, le nom de base ni un identifiant.
4. Le CTO confirme l'empreinte dans #1178. Elle est ensuite enregistrée :

```bash
read -r -p "Empreinte confirmée par le CTO dans #1178 : " EXPECTED_FINGERPRINT
read -r -p "cluster_id affiché par ro_10_identify.sql (même session d'identification) : " EXPECTED_CLUSTER
```

`EXPECTED_CLUSTER` n'est pas publié dans #1178 (identifiant technique de l'hébergeur). Il sert à la révocation (§ 6).

Le script refuse (exit 3, rien n'est créé) dans les cas suivants :
- variable manquante ;
- base ≠ `expected_db`, ou hôte ≠ `expected_host` (mauvais endpoint, URL interne au lieu de l'externe) ;
- serveur en recovery (réplique) ;
- opérateur sans `CREATEROLE` : STOP et retour au CTO, **jamais** le tableau de bord ni l'API Render (§ 3.1) ;
- empreinte différente : mauvaise base, ou données modifiées depuis l'étape 1.

Si tout est conforme, il fixe `identity_ok = t` pour la suite de la **même** session.

### 3.4 Création du rôle, sans LOGIN

```bash
psql -X -v ON_ERROR_STOP=1 -v expected_db="$EXPECTED_DB" -v expected_host="$EXPECTED_HOST" \
     -v expected_fingerprint="$EXPECTED_FINGERPRINT" -f ro_10_identify.sql -f ro_20_create.sql
```

- **Refus si le rôle existe déjà** (`RO_ROLE_EXISTS`) : pas de réutilisation ni de modification d'un rôle existant. On révoque (§ 6), puis on recommence.
- Une seule transaction. En cas d'erreur à mi-parcours (testé avec une table absente), **rien** n'est créé.
- Le rôle est créé **`NOLOGIN`**. `VALID UNTIL` est calculé par le serveur (J+7) : aucune date à saisir.
- Le rôle reçoit `CONNECT` et `TEMPORARY` sur la base, `USAGE` sur `public`, et `SELECT` par colonne sur les 26 colonnes clés, ainsi que les 3 timeouts (§ 2).
- **Marqueur de provenance**, dans la même transaction : `COMMENT ON ROLE somafrik_audit_ro IS 'somafrik:security-tenant-01:ro-audit:v1:cluster=<cluster_id>:db=<base>:dboid=<oid>:fp=<empreinte>'`. Un rôle homonyme sans ce marqueur, ou portant celui d'un autre cluster, n'est jamais traité comme le rôle de cette procédure (§ 6).

### 3.5 Sources Render consultées (documentation officielle, 2026-12-10)

| Page | Point retenu |
|---|---|
| `render.com/docs/postgresql-credentials` | Un utilisateur ajouté par le tableau de bord ou l'API devient le nouvel utilisateur **par défaut** (URL de connexion, variables Blueprint à la prochaine synchronisation). Les utilisateurs créés par `CREATE USER` ne sont pas gérés par Render, ne remplacent pas l'utilisateur par défaut et ne sont pas listés. Supprimer l'utilisateur d'origine ne fait que lui retirer `LOGIN`. |
| `render.com/docs/postgresql-creating-connecting` | URL interne et URL externe. Les règles IP ne s'appliquent qu'à l'URL externe, avec `0.0.0.0/0` par défaut ; `--ip-allow-list` remplace la liste. En externe : TLS obligatoire (certificats gérés par Render, `sslmode=disable` rejeté, TLS ≥ 1.2). En interne : TLS optionnel, auto-signé, sans `verify-ca`/`verify-full`. |
| `render.com/docs/postgresql-read-replicas` | Une réplique de lecture « n'autorise que les opérations de lecture ». Elle est facturée comme la base primaire. Voir l'alternative ci-dessous. |

**Points que la documentation ne couvre pas**, à vérifier en base par l'opérateur :
- les attributs de l'utilisateur par défaut (§ 3.3) ;
- d'éventuelles appartenances ou privilèges accordés automatiquement par Render (§ 4.2 à 4.4) ;
- les réglages `ALTER ROLE … SET`.

La documentation ne garantit pas l'absence de ces éléments : seules les requêtes du § 4 font foi.

**Alternative à soumettre au CTO (non retenue par défaut).** Une réplique de lecture Render ajoute une barrière physique : la réplique refuse toute écriture, quels que soient les privilèges. En revanche :
- c'est une création d'infrastructure facturée, qui exige un GO distinct ;
- le rôle `somafrik_audit_ro` doit tout de même être créé sur la base primaire (il est répliqué) ;
- les données de la réplique sont asynchrones, donc potentiellement en retard.

### 3.7 Porte d'activation (LOGIN)

1. Exécuter les contrôles détaillés du § 4 (`ro_30_checks.sql`).
2. Exécuter `ro_35_other_databases.sql` **connecté à chaque base** listée par 4.12 (`psql -X -v ON_ERROR_STOP=1 -d <base> -f ro_35_other_databases.sql`). Chaque base doit être entièrement à 0 ; le script délivre alors une ligne `RO35_PREUVE <base>=<preuve>`. Sinon `RO35_STOP` (exit 3), aucune preuve. Une base accessible au rôle mais où l'opérateur ne peut pas se connecter ne produit pas de preuve : STOP.
3. Ouvrir la porte avec **toutes** les preuves, une par base accessible :

```bash
read -r -p "Lignes RO35_PREUVE, au format base=preuve séparées par des virgules : " OTHER_DBS_PROOFS
psql -X -v ON_ERROR_STOP=1 -v expected_db="$EXPECTED_DB" -v expected_host="$EXPECTED_HOST" \
     -v expected_fingerprint="$EXPECTED_FINGERPRINT" -v other_dbs_proofs="$OTHER_DBS_PROOFS" \
     -f ro_10_identify.sql -f ro_40_activate.sql
```

La preuve est `md5('ro35-v1' | cluster_id | oid de la base | nom de la base | oid du rôle | 'verdict=0')`. La porte la recalcule pour **chaque** base à laquelle le rôle peut se connecter (`CONNECT`, `datallowconn`). Elle refuse donc un simple nombre de bases, une base sans preuve, une preuve d'une autre base, d'un autre cluster ou d'un rôle antérieur (autre oid), et toute base inconnue.

La porte refait l'identification, puis recalcule **tous** les contrôles du § 4 en une requête. Elle n'accorde `LOGIN` que si toutes ces conditions sont réunies :
- 4.1 (rôle encore `NOLOGIN`, attributs, J+8 au plus), 4.2, 4.3, 4.3 bis, 4.5, 4.6, 4.7, 4.8, 4.11 et **4.12 bis** sont à 0 ;
- 4.4 ne présente **aucun écart** avec les 26 colonnes accordées ;
- 4.9 ne contient que les 3 timeouts ;
- 4.12 : chaque base accessible a sa preuve exacte (`non prouvées = 0`) et aucune preuve ne désigne une base inconnue (`preuves inconnues = 0`).

Sinon : `RO_ACTIVATION_REFUSED`, le rôle reste `NOLOGIN`, et on révoque (§ 6).

### 3.8 Exécution intégrale sur PostgreSQL 16 local jetable

**Garde renforcée lors de l'intégration :** la sonde exige désormais `NODE_ENV=test`, un identifiant système explicite `RO_PROBE_EXPECTED_SYSTEM_IDENTIFIER`, un cluster PostgreSQL 16 local dédié avec la base sentinelle `somafrik_disposable_test_cluster` portant le commentaire `somafrik:disposable-test-cluster`, aucune base métier ni rôle réservé préexistant. Elle refuse les tunnels, les surcharges de connexion et Render avant tout DDL. Le second cluster éventuel exige son propre `OTHER_RO_PROBE_EXPECTED_SYSTEM_IDENTIFIER`. Aucun nettoyage initial de noms préexistants. Ne jamais marquer un cluster réel comme jetable. La sortie de référence historique ci-dessous est conservée, pas présentée comme un nouveau rejeu sur develop.

`ro_probe_local.sh` rejoue la procédure de bout en bout avec un **propriétaire simulé non superuser doté de `CREATEROLE`** (profil probable de l'utilisateur Render par défaut) :
- propriétaire du schéma applicatif ;
- données fictives ;
- garde loopback ;
- mot de passe dans un `PGPASSFILE` temporaire.

Résultat : **50 étapes sur 50 conformes à l'attendu**, 0 résidu (sortie de référence : `ro/ro_probe_local.expected.txt`, empreinte masquée ; l'identifiant de cluster n'y figure pas). Exécution avec `OTHER_PGPORT` : second cluster local jetable pour le cas « mauvais cluster ».

| Étape | Résultat |
|---|---|
| Identification sans variables, mauvais hôte, mauvaise base, mauvaise empreinte | refus (exit 3), rien créé |
| Mode `identify`, puis empreinte confirmée | arrêt volontaire, puis `RO_IDENTIFY_OK` ; `cluster_id` lisible par le propriétaire non superuser |
| Création sans identité dans la session | `RO_IDENTITY_REQUIRED` |
| Création avec erreur en cours de transaction | refus, **0 rôle** (transaction annulée) |
| Création nominale | `NOLOGIN`, sans mot de passe, **marqueur de provenance** du cluster ; connexion refusée |
| Création répétée | `RO_ROLE_EXISTS` |
| `ro_35`, autre base : table lisible par PUBLIC ; séquence `USAGE` à PUBLIC ; séquence `UPDATE` à PUBLIC ; privilège futur séquences à PUBLIC ; privilège futur tables à PUBLIC ; privilège futur fonctions au rôle | `RO35_STOP` ×6 (exit 3), aucune preuve |
| `ro_35` sur chaque base accessible, conforme | une preuve par base |
| Porte : sans `other_dbs_proofs` ; avec un simple nombre (ancien format) ; sans aucune preuve ; une base sans preuve ; preuve forgée ; preuve d'une base attribuée à une autre ; base inconnue ajoutée | refus ×7 |
| Base accessible au rôle mais pas à l'opérateur | `ro_35` ne peut s'y connecter (exit 2) ; porte refusée |
| Porte avec un écart injecté : `pg_write_all_data`, `SELECT students` à PUBLIC, `UPDATE(name)` à PUBLIC, droits par défaut, `default_transaction_read_only`, séquence `USAGE` à PUBLIC (base principale), fonction `SECURITY DEFINER` | refus ×7, `rolcanlogin` reste `f` |
| Porte avec un droit du rôle sur une table d'**une autre base** (invisible depuis la base principale) | refus par **4.12 bis** (`pg_shdepend`) |
| Porte conforme (une preuve par base accessible) | `LOGIN` accordé ; secret posé **ensuite** |
| Rôle RO : TLS, lecture de `students.first_name`, `INSERT`, `SET ROLE` | `ssl = t`, TLSv1.3 ; puis `permission denied` ×3 |
| Gate LOT 0 en mode `identify` exécuté par le rôle RO | **même empreinte** que l'étape propriétaire (même base) |
| Révocation sans `expected_cluster`, ou avec un `expected_cluster` faux | refus, rôle et `LOGIN` inchangés |
| Révocation avec une session RO active, propriétaire non superuser | session coupée, rôle supprimé, **0 session orpheline** |
| Révocation répétée | `RO_ABSENT`, exit 0 |
| Échec partiel : droits résiduels dans une autre base | `DROP ROLE` bloqué en nommant la base, rôle `NOLOGIN` ; reprise dans cette base avec un `expected_cluster` faux refusée ; reprise correcte : rôle supprimé |
| Rôle homonyme **sans marqueur**, puis avec le marqueur **d'un autre cluster** | `RO_REVOKE_PROVENANCE` ×2 : rien modifié (`LOGIN`, limite de connexions inchangés) |
| Second cluster portant un rôle homonyme au marqueur **recopié** du bon cluster | refus (cluster connecté ≠ `expected_cluster`), rôle intact |

### 3.9 Remise du secret (après la porte d'activation uniquement)

Les vérifications de privilèges (§ 4, § 4.12, porte du § 3.7) **précèdent** l'activation `LOGIN` et la remise du secret. Jusqu'à la porte, le rôle n'a ni `LOGIN` ni mot de passe. Le mot de passe n'est posé qu'après `RO_ACTIVATED`, en session **interactive** :

```bash
psql -X -c '\password somafrik_audit_ro'
```

psql le hache côté client (SCRAM). Il n'apparaît ni dans les journaux du serveur, ni dans l'historique, ni en argument.
- Il est généré localement (par exemple `openssl rand -base64 32`).
- Il est conservé uniquement dans le gestionnaire de secrets de l'opérateur et dans son `~/.pgpass` (`chmod 600`).
- Il n'est **jamais** transmis à Claude, ni dans GitHub ou dans un chat.

## 4. Vérifications post-création des privilèges **effectifs** (propriétaire, lecture seule)

```bash
psql -X -v ON_ERROR_STOP=1 -f ro_30_checks.sql
```

Les fonctions `has_*_privilege` et `pg_has_role` calculent les droits **effectifs**. Elles incluent donc les droits accordés à `PUBLIC` et ceux hérités par appartenance, y compris aux rôles prédéfinis (`pg_read_all_data`, `pg_write_all_data`, etc.).

| Contrôle | Objet | Attendu |
|---|---|---|
| 4.1 | Attributs : superuser, bypassrls, createrole, createdb, inherit, replication, limite de connexions, expiration ; `rolcanlogin` affiché | 0 ligne |
| 4.2 | Appartenances directes ou héritées, dont `pg_*`. Avec NOINHERIT, elles restent utilisables par `SET ROLE` : elles n'apparaissent pas en 4.3, d'où ce contrôle. | 0 |
| 4.3 / 4.3 bis | Écriture de table / de colonne | 0 |
| 4.4 | Lecture effective comparée à la liste accordée (`+` en trop, `-` manquante) | 0 écart |
| 4.5 | Séquences | 0 |
| 4.6 | `CREATE` sur un schéma ou sur la base | 0 |
| 4.7 | Fonctions `SECURITY DEFINER` exécutables | 0 (sinon examen et décision CTO) |
| 4.8 | RLS sur les 8 tables auditées | 0 |
| 4.9 | Réglages forcés | uniquement les 3 timeouts |
| 4.11 | Droits par défaut vers PUBLIC ou vers un rôle dont le rôle RO est membre | 0 |
| 4.12 | Autres bases du cluster accessibles par `CONNECT` (accordé à PUBLIC par défaut) | à examiner une par une avec `ro_35_other_databases.sql` |
| 4.12 bis | Droits accordés **au rôle** dans d'autres bases (`pg_shdepend`, visible pour tout le cluster) | 0 |

### 4.12 Autres bases du cluster

`CONNECT` est accordé à PUBLIC sur chaque base par défaut. Le rôle peut donc se connecter aux autres bases du cluster : `postgres`, `template1`, d'éventuelles bases annexes.

Ses droits **dans** une base ne sont visibles qu'en s'y connectant. Les contrôles se répartissent ainsi :
- `ro_35_other_databases.sql` compte, dans chaque base, les droits de table et de colonne, les droits de séquence **`SELECT`, `USAGE` et `UPDATE`** (`nextval` / `setval`), `CREATE` sur un schéma ou sur la base, les fonctions `SECURITY DEFINER`, et les **privilèges futurs** (`ALTER DEFAULT PRIVILEGES`) ouverts à PUBLIC ou au rôle, par type : tables, séquences, fonctions, autres. Ce dernier contrôle est strict, comme 4.11 : toute entrée, y compris `EXECUTE` ou `USAGE` à PUBLIC, est un STOP. Il délivre une preuve par base, exigée par la porte (§ 3.7) ;
- les droits accordés **nominativement** au rôle, dans n'importe quelle base, sont vus depuis la base principale par 4.12 bis ;
- seule l'exposition via PUBLIC exige l'examen base par base.

Si une valeur n'est pas nulle : STOP. La correction possible, `REVOKE CONNECT … FROM PUBLIC` ou retrait du droit en cause, est une modification de la préproduction soumise à un GO CTO distinct.

**Historique (révision précédente, requêtes équivalentes)** : chaque écart injecté a été détecté par le contrôle correspondant. La version actuelle compare 4.4 à la liste exacte et ajoute 4.12 et 4.12 bis :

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
1. `rolcreaterole = t` pour l'utilisateur par défaut (§ 3.3). Sinon STOP. **Jamais** le tableau de bord ni l'API « Create PostgreSQL User », qui changeraient l'utilisateur par défaut.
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

Le gate `preflight_cross_tenant_readonly.sql` est fourni par #1211 (LOT 0). Les commandes ci-dessous supposent sa présence dans `docs/audit/security-tenant-01/`.

```bash
export PGSERVICE=somafrik_preprod_audit_ro     # user=somafrik_audit_ro, sslmode=require, mot de passe dans ~/.pgpass
psql -X -v ON_ERROR_STOP=1 -c "SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()"   # ssl = t, TLSv1.2+ ; sinon STOP
psql -X -v ON_ERROR_STOP=1 -v expected_db="$EXPECTED_DB" -v expected_fingerprint=identify \
     -f ../preflight_cross_tenant_readonly.sql
# L'empreinte affichée doit être IDENTIQUE à $EXPECTED_FINGERPRINT (même formule) : sinon STOP.
psql -X -v ON_ERROR_STOP=1 -v expected_db="$EXPECTED_DB" -v expected_fingerprint="$EXPECTED_FINGERPRINT" \
     -f ../preflight_cross_tenant_readonly.sql
```

- Utiliser la même paire `identify`, puis empreinte confirmée, pour les préflights et verify LOT 1 et H4.
- **Seuls** les comptes et les verdicts sont publiés dans #1178, après relecture. Aucune sortie brute contenant un nom d'hôte, un identifiant de connexion ou des données ne doit y figurer.

Deux voies d'exécution sont possibles :
- **(a)** l'opérateur exécute lui-même les scripts et publie le résumé ;
- **(b)** exécution supervisée.

La session Claude Code dans le cloud ne joint que des hôtes HTTPS via un proxy. Elle ne peut pas ouvrir de connexion PostgreSQL vers Render, et elle ne doit pas recevoir le mot de passe.

## 6. Révocation (fin de fenêtre d'audit, échec partiel, ou en cas de doute)

```bash
psql -X -v ON_ERROR_STOP=1 -v expected_cluster="$EXPECTED_CLUSTER" -f ro_90_revoke.sql
```

**Garde d'identité et de provenance**, avant toute écriture, à chaque exécution (y compris à la reprise dans une autre base) :
- `expected_cluster` obligatoire ; le cluster connecté doit être celui-là. Sinon STOP, rien modifié ;
- si le rôle existe, il doit porter le marqueur de provenance de **ce** cluster (§ 3.4). Sinon `RO_REVOKE_PROVENANCE` : rôle homonyme, rien modifié, retour CTO.

Le script est idempotent : sans rôle, il affiche `RO_ABSENT`. Si `EXPECTED_CLUSTER` a été perdu, le relire avec `ro_10_identify.sql` en mode `identify` (lecture seule) : il est affiché avant l'arrêt volontaire.

Ordre fail-closed, éprouvé avec un propriétaire **non superuser** :
1. **`NOLOGIN`** : plus aucune nouvelle connexion.
2. **Coupure des sessions ouvertes avant la suppression.**
   - Constat sur PostgreSQL 16 : une session déjà ouverte **survit** à `DROP ROLE` (`usename = NULL`, toujours active). La version précédente pouvait donc laisser une session orpheline.
   - Un propriétaire non superuser ne peut ni `pg_terminate_backend` ni `DROP OWNED BY` sur ce rôle : « permission denied ».
   - Le script s'accorde donc les privilèges du rôle (`GRANT … WITH INHERIT TRUE, SET FALSE`, permis par l'ADMIN OPTION du créateur en PostgreSQL 16), puis coupe les sessions avec `pg_terminate_backend(pid, 5000)`.
   - Si une session reste ouverte : STOP, le rôle reste `NOLOGIN`, et on relance.
3. **Retrait des droits** : tables, séquences, schéma et base. Les droits de niveau base sur les autres bases sont aussi retirés, puis `DROP ROLE`.
4. **Échec partiel.** Si `DROP ROLE` échoue parce que des droits subsistent sur des objets d'une autre base, l'erreur nomme cette base. Le rôle reste `NOLOGIN` et sans session. On exécute alors `ro_90_revoke.sql` connecté à cette base, **avec le même `expected_cluster`** : la garde de cluster et de provenance s'y applique à nouveau ; il y retire les droits et supprime le rôle.

Après révocation :
- restaurer à l'identique la liste IP relevée avant la fenêtre d'audit (`--ip-allow-list` remplace la liste entière). Il s'agit d'une modification de la préproduction, couverte par le même GO CTO ;
- supprimer l'entrée `~/.pgpass` de l'opérateur.

## 7. Ce que la procédure ne fait pas

- Aucune migration, aucune activation de FK, aucune écriture de données.
- Rien en production.
- Pas de lecture de colonnes personnelles.
- Pas de stockage du secret ailleurs que chez l'opérateur.
