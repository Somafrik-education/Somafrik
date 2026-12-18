# SECURITY-TENANT-01 / #1219 — Correctif P0 (option A de #1220)

Statut : **Draft / HOLD**. Aucun merge, aucune activation de migration, aucune intervention
Render ni production, aucun reset réel. Branche `fix/security-tenant-01-1219-p0`, empilée sur H2
#1216 (`fb3bad8a`), sans modifier la branche H2.

Révision 2 : arbitrage CTO [7582347981](https://github.com/Somafrik-education/Somafrik/issues/1178#issuecomment-7582347981)
(canal reset, DDL, GUC, rôles plateforme, U2/U12, inventaire des workflows, baseline UTF8).

Révision 3 : mandat CTO « Correction des derniers blocages P0 » — LOT A identité stricte de la
base (oid compris, tous modes, bootstrap approuvé, virginité métier), LOT B reset en **une**
transaction, LOT C intégrité complète des objets PostgreSQL.

Révision 4 : mandat CTO « Levée des derniers blocages #1222 » — **option 2 retenue** : le
démarrage du backend ne qualifie plus jamais une base non marquée sans approbation indépendante ;
l'exception « boot » est supprimée (§3.2).

## 1. Règles appliquées

| # | Exigence CTO | Mise en œuvre |
|---|---|---|
| 1 | Seed désactivé par défaut | `shouldWriteDemoSeedToPostgres()` (`backend/lib/demoSeedPolicy.js`) renvoie `false` sans autorisation. `init()` n'appelle le seed que derrière cette garde. |
| 2 | Autorisation explicite | `SOMAFRIK_DEMO_SEED_AUTHORIZED=true` (valeur exacte). CLI : `assertDemoSeedCliAllowed()`. |
| 3 | Interdit si `NODE_ENV=production` ou `SOMAFRIK_SKIP_DEMO_SEED=true` | Refus prioritaire, même autorisé (boot et CLI). Le canal reset a ses propres gardes (§4), sans repli. |
| 4 | Base vierge ≠ autorisation | La virginité n'autorise rien : elle n'est examinée qu'**après** l'autorisation, pour choisir entre bootstrap non destructif et refus. Vierge = **aucune ligne dans aucune table publique**, hors six catalogues de référence posés par le boot canonique (rôles, permissions, modules) et sans ligne rattachée à un établissement ou un pays ; toute autre table non vide, même inconnue, rend la base non vierge (fail-closed). Un pays, un `backoffice_state` ou tout autre résidu métier suffit à refuser. |
| 4 bis | Identité approuvée avant bootstrap | CLI (`demo:bootstrap`, bulk sans `--fresh`) : `SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET` (endpoint exact), `…_SYSTEM_IDENTIFIER`, `…_DATABASE_OID` comparés à la base réelle **avant** tout DDL, sinon `DEMO_BOOTSTRAP_NOT_APPROVED`. `demo:bootstrap -- --print-identity` lit l'identité en transaction `READ ONLY`. Démarrage du backend : même exigence, approbation résolue par `db/demoBootApproval.js` (§3.2). |
| 4 ter | Marqueur d'une autre base | Identité du marqueur (cluster, nom, oid) ≠ base courante → `DEMO_DATABASE_IDENTITY_MISMATCH` dans **tous** les modes (`seed` — y compris au démarrage —, `existing`, `reset`), avant toute écriture et avant la GUC (copie, restauration, homonyme recréé, autre cluster). Au boot : seed refusé, démarrage poursuivi sans écriture. |
| 5 | Marqueur démo dédié, non inscriptible par les API | Marqueur persistant **de base** `demo_seed_database` (identifiant système du cluster, nom et oid de la base) + marqueurs `demo_seed_schools` / `seed_account_provenance`. Trigger `BEFORE INSERT OR UPDATE` : refus `42501` sauf transaction détenant le verrou consultatif du seed **et** ayant posé la GUC locale. Aucun chemin API ne les pose (§5, test statique). |
| 6 | Jamais déduit du `school_code` | Marqueur d'établissement écrit seulement pour l'id renvoyé par `INSERT … ON CONFLICT (school_code) DO NOTHING RETURNING id`. |
| 7 | Jamais attribué aux établissements existants | Base non vierge sans marqueur de base : **aucun DDL, aucune écriture** (boot : seed ignoré ; CLI : `DEMO_DATABASE_NOT_DEMO`). Établissement existant non marqué dans une base démo : `TENANT_SEED_SCHOOL_NOT_DEMO`. |
| 8 | Comptes existants préservés | `upsertSeedUser()` : un compte existant n'est **jamais** modifié. U2 : secrets complétés seulement pour les comptes créés par la transaction en cours. U12 : réalignement de PIN réservé au canal reset. |
| 9 | Provenance vérifiée, comptes plateforme compris | Réutilisation seulement si provenance **et** même `school_id` (`NULL` compris) **et** même rôle ; sinon `TENANT_SEED_USER_CODE_COLLISION`. Compte plateforme (`school_id NULL`) : rôles `SUPER_ADMIN` / `COUNTRY_ADMIN` seulement, sinon `TENANT_SEED_PLATFORM_ROLE_REFUSED`. |
| 10 | `user_roles` limité aux comptes du seed | `seedDeterministicUserRolesSql` / `missingMappedUserRolesSql` reçoivent `scopeSql` = provenance. |
| 11 | Atomicité | Boot : `runDemoSeedTransaction()` (une transaction, `pg_advisory_xact_lock`). CLI : une transaction par exécution, sous le même verrou. Reset : **une seule transaction** pour vérification, purge, seed, abonnement, planning, données de démonstration, durcissement et validation finale (§4.1). |
| 12 | U1–U12 et écritures de rôles | §2. |
| 13 | Coordination H2 #1216 | Branche empilée, branche H2 non modifiée ; fusion locale sans conflit avec #1211, #1215, #1217, #1218, #1220. |
| 14 | Migration additive documentée, non activée | §3. |

## 2. Couverture U1–U12 (lignes de `develop`)

| Chemin | Avant | Après |
|---|---|---|
| U1 `ensurePlatformReferenceData` (postgresRepository 5921) | `DO UPDATE` de tous les champs, y compris `school_id` et `role` ; `school_id` NULL si l'école est absente | `upsertSeedUser` ; établissements marqués seulement ; sans établissement démo, aucune écriture ; pays `DO NOTHING` ; rôles plateforme bornés |
| U2 `ensureDemoWebAccounts` (5986) | `DO UPDATE` complet + `try/catch` silencieux ; `UPDATE` des secrets NULL de tout l'établissement `CD-2026-0001` | `upsertSeedUser` ; complément des secrets absents **limité aux comptes dont la provenance est créée par la transaction en cours** (`seed_account_provenance.created_at = now()`) : un compte préexistant n'est jamais complété |
| U3 `seedReferenceData` users (5654) | `DO UPDATE first_name RETURNING id` (adoption d'un compte étranger) | `upsertSeedUser` ; établissements via `insertOrReuseDemoSchool` |
| U4 `seedAcademicData` enseignants (5746) | `DO UPDATE phone RETURNING id` | `upsertSeedUser` |
| U5 `seedAcademicData` élèves (5782) | `DO UPDATE pin_hash` | `upsertSeedUser` |
| U6 `ensureV2Roles` (6149) | `DO UPDATE role, email` (promotion) | `upsertSeedUser` ; `ensureV2Data` exige l'établissement marqué ; `exams` borné au même établissement |
| — `ensureStudentUsers` | comptes Élève créés pour **tous** les établissements | établissements marqués seulement, avec provenance |
| — `ensureSeededUserRoles` | tous les comptes | comptes du seed seulement |
| U7 bulk `insertUsers` (217) | `DO UPDATE` complet | `upsertSeedUser` |
| U8 bulk enseignants (298) | `DO UPDATE first_name RETURNING id` | `upsertSeedUser` |
| U9 bulk élèves (348) | `DO UPDATE pin_hash` | `upsertSeedUser` |
| — bulk `--fresh` / `--force` / `--bootstrap` / pays | purge de **toute** base sur simple autorisation ; adoption d'un établissement existant ; pays renommés | `--fresh` (et `--bootstrap`) **uniquement dans le canal reset** (§4) ; sans `--fresh` : bootstrap non destructif d'une base vierge ou complément d'une base démo ; `--force` refusé si un établissement non démo existe ; pays `DO NOTHING` |
| U10 migrate enseignants (103) | `DO UPDATE first_name, last_name` | base démo exigée d'emblée (`DEMO_DATABASE_NOT_DEMO` sinon) ; `upsertSeedUser` ; établissements marqués seulement |
| U11 migrate élèves (155) | `DO UPDATE pin_hash` | `upsertSeedUser` |
| U12 fix-student-pins (74) | PIN de **tous** les élèves de **tous** les établissements réaligné | base démo exigée ; création des comptes manquants sans écrasement ; **réalignement de PIN existant uniquement dans le canal reset** (identité approuvée vérifiée), sinon diagnostic seul |
| — reset `hardenDemoCredentials` | `UPDATE users` de **tous** les comptes actifs | comptes du seed seulement, dans la transaction unique du reset |
| — reset `repair-demo-role-memberships` | `assertDemoResetSafety` seul | + cible vérifiée dans la transaction avant écriture |

## 3. Migration additive : séparation migration / activation

**Migration (documentée, NON activée).** Le DDL (`DEMO_SEED_PROVENANCE_SCHEMA_SQL`,
`backend/db/demoSeedProvenance.js`) n'est ajouté ni au boot canonique, ni à un runner de migration,
ni à `schema.sql`.

```sql
CREATE TABLE public.demo_seed_database (singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  system_identifier TEXT NOT NULL, database_name TEXT NOT NULL, database_oid OID NOT NULL,
  source TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE public.demo_seed_schools (school_id UUID PRIMARY KEY REFERENCES public.schools(id) ON DELETE CASCADE,
  source TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE public.seed_account_provenance (user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  source TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE FUNCTION public.somafrik_seed_provenance_write_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path TO pg_catalog, public, pg_temp AS $fn$ … GUC + verrou consultatif détenu … $fn$;
-- + un trigger BEFORE INSERT OR UPDATE FOR EACH ROW par table (EXECUTE FUNCTION public.…).
```

### 3.1 Activation (bootstrap non destructif, séparé)

Le DDL s'exécute **une seule fois**, dans la transaction d'un bootstrap explicitement autorisé
(`SOMAFRIK_DEMO_SEED_AUTHORIZED=true`, hors production, sans SKIP), **seulement sur une base vierge**
(§1 règle 4) et, en CLI, **seulement après comparaison de l'identité approuvée** (endpoint, cluster,
oid) à la base réelle : `npm --prefix backend run demo:bootstrap` (aucune donnée métier) ou bulk sans
`--fresh`. Ordre dans la transaction : verrou consultatif → `session_replication_role = origin` →
identité courante → objets → virginité → identité approuvée → DDL → GUC → marqueur.

- Plus de `CREATE OR REPLACE` ni de `DROP TRIGGER` : une base déjà équipée est **vérifiée, jamais
  réécrite** (`verifyDemoSeedSchema`, LOT C) :
  - tables : schéma `public`, table ordinaire permanente (`relkind r`, `relpersistence p`), ni héritée
    ni parente, colonnes exactes (nom, type, `NOT NULL`, ordre) ;
  - contraintes exactes : PK, FK qualifiées `public.schools(id)` / `public.users(id)`
    `ON DELETE CASCADE ON UPDATE NO ACTION` validées, `CHECK (singleton)` ; aucune contrainte en plus ;
  - aucune règle de réécriture, aucune RLS ni politique, aucune dépendance d'extension, même
    propriétaire que `public.users` ;
  - fonction de garde unique, corps exact, plpgsql, `RETURNS trigger` sans argument, non
    `SECURITY DEFINER`, `search_path` exact (convention P1 #503), même propriétaire, hors extension ;
  - un seul trigger par table, nom attendu, `tgtype` ROW BEFORE INSERT OR UPDATE, activé en mode
    `O` (un trigger `ENABLE ALWAYS` ou désactivé est refusé), lié à cette fonction.
  Tout écart → `DEMO_SEED_SCHEMA_INVALID`, aucune écriture, aucune réparation.
- `session_replication_role ≠ origin` (les triggers de garde ne s'exécuteraient pas) →
  `DEMO_SEED_REPLICATION_ROLE_REFUSED`, avant toute lecture du marqueur et toute écriture.
- Toutes les requêtes du module qualifient `public.` (et `pg_catalog.`) : un objet homonyme placé
  en tête du `search_path` est ignoré (testé).
- Base non vierge sans marqueur (préproduction, production, base réelle, base de dev antérieure) :
  **aucun DDL**, aucune GUC, aucune écriture.
- Équipement partiel ou fonction homonyme isolée : refus.
- Concurrence : toutes les opérations (boot, bootstrap, CLI, reset) prennent d'abord le même
  `pg_advisory_xact_lock` ; un reset lancé pendant une transaction de seed attend, sans écrire (testé
  avec l'attente visible dans `pg_locks`).

### 3.2 Démarrage du backend : approbation indépendante obligatoire (option 2 CTO)

Le mode `boot` est **supprimé** (`openDemoSeedScope` n'accepte plus que `seed`, `existing`,
`reset`). `runDemoSeedTransaction` résout d'abord, en lecture seule, l'approbation par
`backend/db/demoBootApproval.js`, puis ouvre la portée en mode `seed` : une base vierge n'est
bootstrapée que si l'approbation = identité réelle (cluster, nom, OID), vérifiée avant tout DDL.
Sans approbation : seed ignoré, aucun DDL, aucune écriture, démarrage poursuivi.

Deux sources d'approbation, et seulement deux :

1. **Opérateur** : `SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET` (endpoint exact `host:port/base` de la
   connexion du pool), `…_SYSTEM_IDENTIFIER`, `…_DATABASE_OID`. Partielle, autre endpoint ou valeur
   invalide : `DEMO_BOOTSTRAP_NOT_APPROVED` (le démarrage échoue, fail-closed). Autre cluster ou
   autre OID : seed ignoré, aucun DDL.
2. **Helper commun des bases de tests jetables** : `SOMAFRIK_TEST_DISPOSABLE_CLUSTER_SYSTEM_IDENTIFIER`,
   fourni **hors bande** par l'outillage de test — jamais déduit par le backend :
   - `scripts/backend-test-baseline.js` (shards PostgreSQL de `pr-gates`, baseline) : identifiant du
     cluster vérifié par la base sentinelle et son commentaire, transmis aux tests ;
   - 18 workflows à service PostgreSQL éphémère : étape « Approve disposable test cluster for Demo
     bootstrap (read-only, #1219) » (`backend/scripts/approve-disposable-test-cluster.js` : GitHub
     Actions, `NODE_ENV=test`, URL loopback jetable, adresse serveur locale, transaction
     `READ ONLY`).

   Il n'est accepté que si `NODE_ENV=test`, `APP_ENV` ni production / préproduction / démo, hors
   Render, URL de connexion loopback sans hôte de fournisseur ni paramètre ambigu, **et** côté
   serveur : adresse loopback/privée (ou socket), port de l'URL, base courante = base de l'URL, OID lu
   dans `pg_database`, `system_identifier` = identifiant approuvé. L'approbation produite est ensuite
   recomparée à l'identité réelle par la portée de seed, puis inscrite dans le marqueur.

**Modèle de confiance (revue CTO 7586401733).** L'approbation « cluster de test jetable » couvre le
**cluster entier** : toute base vierge créée sur ce cluster peut être bootstrapée au démarrage (l'OID
d'une base de banc n'existe qu'après sa création). Cette approbation repose sur :
- runner de baseline : le cluster désigné par `SOMAFRIK_TEST_PG_URL` (loopback, base sentinelle
  `somafrik_disposable_test_cluster` portant le commentaire `somafrik:disposable-test-cluster`,
  toutes les bases du cluster reconnues comme bases de test) — vérifications existantes de
  `backend-test-baseline-guards.js`, faites avant toute connexion des tests ;
- CI hors runner : le service `postgres:16` propre au job (`services:` du workflow), joint en
  loopback ; `approve-disposable-test-cluster.js` refuse avant toute connexion hors GitHub Actions,
  hors `NODE_ENV=test`, toute URL non loopback ou de fournisseur, tout paramètre `host`/`hostaddr`
  non local, `APP_ENV` production / préproduction / démo et Render
  (`backend/scripts/approveDisposableTestCluster.test.js`), puis lit l'identifiant en transaction
  `READ ONLY` et refuse une adresse serveur non locale. Les URL lues sont celles du job
  (`localhost:5432`, identifiants de test), jamais une URL réelle : aucun secret n'est référencé.

Un cluster non dédié est refusé de deux façons : l'outillage refuse de l'approuver (sentinelle
absente, URL non locale), et le démarrage refuse toute base dont le `system_identifier` diffère de
l'identifiant approuvé (`cluster_mismatch`, tests unitaire et PostgreSQL). Endpoint ambigu
(`?host=`, `?hostaddr=`, `?port=`, `?dbname=`, `?service=`, configuration sans chaîne de connexion) :
refusé (`endpoint_not_approvable`). La vérification de l'identité serveur (adresse, port, nom, OID,
cluster) est conservée au démarrage, indépendamment de l'étape CI.

Les ≈ 170 harnais ne sont pas modifiés : toutes leurs bases sont créées sur le cluster jetable
approuvé. Une base d'un autre cluster (préproduction, production, copie restaurée ailleurs) a un
`system_identifier` différent et reste refusée ; une base non vierge reste refusée quelle que soit
l'approbation (règle 4). Exécution manuelle d'un harnais hors runner/CI : fournir la variable du
cluster jetable local, sinon aucun seed (fail-closed).

## 4. Canal reset Démo (arbitrage CTO 7582347981, révision 3)

La fonction démo est conservée ; l'ancienne exception (APP_ENV + confirmation + sous-chaîne d'URL)
est supprimée comme condition suffisante. `assertDemoResetSafety()` (`backend/lib/demoResetSafety.js`)
exige désormais, en plus de `APP_ENV=demo`, `SOMAFRIK_SKIP_DEMO_SEED=true`,
`SOMAFRIK_DEMO_RESET_CONFIRM=RESET_DEMO_DATA` et du marqueur d'URL :

1. `SOMAFRIK_DEMO_RESET_AUTHORIZED=true` — autorisation **distincte** du reset et du seed ;
2. jamais `NODE_ENV=production` ;
3. `SOMAFRIK_DEMO_RESET_APPROVED_TARGET=<host:port/base>` — endpoint **exact** comparé à
   `DATABASE_URL` (paramètres d'URL `host`, `hostaddr`, `port`, `dbname`, `service` refusés) ;
4. `SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER` — identifiant système du cluster approuvé
   indépendamment ;
5. `SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID` — **oid de la base** approuvé (révision 3) ; les
   deux valeurs sont lues par `demo:bootstrap -- --print-identity` (lecture seule).

Puis **dans la transaction de purge, sous le verrou, avant toute purge** (`openDemoSeedScope`
mode `reset`) : objets de provenance conformes, marqueur de base présent, identité du marqueur =
identité courante (cluster, nom, oid : une copie ou une restauration est refusée) = identité
approuvée (cluster, nom **et oid**). Sinon `DEMO_DATABASE_IDENTITY_MISMATCH` ou
`DEMO_RESET_TARGET_REFUSED`, aucune purge. Le reset ne bootstrape jamais : une base vierge non
marquée est refusée. La purge `TRUNCATE … CASCADE` conserve le marqueur de base.

### 4.1 Atomicité complète (LOT B)

`runDemoResetTransaction()` (`backend/scripts/reset-demo-environment.js`) ouvre **une** connexion et
**une** transaction, sans sous-processus, et y exécute dans l'ordre : `scope` (verrou, rôle de
réplication, marqueur, identités) → `purge` → `seed` (writer bulk `writePlatformSeed`, builder
public) → `subscription` → `planning` (`writeDemoCanonicalPlanning`) → `showcase`
(`writeDemoShowcaseData`) → `hardening` (comptes du seed seulement) → `validation` (`verifyDataset`,
lu dans la transaction) → `COMMIT`. Tout échec → `ROLLBACK` de l'ensemble. Les writers n'émettent
ni `BEGIN` ni `COMMIT` (test statique). `seed-demo-public.js --fresh` (purge isolée sans durcissement)
est désormais refusé (`DEMO_RESET_NOT_ATOMIC`) ; `seed-platform-bulk.js --fresh` est refusé
avant toute connexion d'écriture. La Démo publique se réinitialise uniquement par `demo:reset`. Un contrôle préalable en lecture seule
(`verifyResetTarget`, `ROLLBACK`) précède la transaction (fail-fast). Les crochets d'échec
(`hooks.afterStep`) ne sont accessibles qu'en processus (tests) ; `main()` n'en passe aucun et aucun
crochet n'est piloté par l'environnement (test statique).

Le canal reset est le seul qui purge, et le seul qui réaligne un secret de compte existant (U12,
durcissement). En CI (`demo-entry-api.yml`), l'identité de la base jetable est lue en lecture seule
(`--print-identity`), approuvée pour le bootstrap puis pour le reset ; l'endpoint approuvé est fixé
dans le workflow (`127.0.0.1:5432/somafrik_demo_ci`, service PostgreSQL du job). Aucun reset réel.

## 5. GUC, verrou et absence de chemin API

La GUC `somafrik.seed_writer` et le verrou consultatif ne sont **pas** une frontière de privilèges :
une session SQL disposant du rôle applicatif peut les poser (et `session_replication_role = replica`
peut désactiver les triggers ; le seed refuse désormais toute exécution hors `origin`, mais une
session SQL directe peut toujours écrire en `replica`). La garde exige les deux (GUC **et** verrou
détenu par le backend, vérifié dans `pg_locks`), ce qui exclut une GUC posée par erreur ou par une
requête isolée.

Absence de chemin API, prouvée par `backend/lib/demoSeedProvenance.static.test.js` (exécuté par la
baseline unitaire) sur `backend/` et `scripts/` :
- la GUC n'est posée et le verrou n'est pris que par `backend/db/demoSeedProvenance.js` ;
- `openDemoSeedScope` n'est appelé que par `runDemoSeedTransaction` (unique point d'entrée, derrière
  `shouldWriteDemoSeedToPostgres()`, en mode `seed` avec l'approbation de `demoBootApproval`) et les
  six CLI démo ; aucun mode `boot` ne subsiste ;
- le reset est une transaction unique, sans sous-processus ni crochet hors tests ;
- seules les tables de provenance du seed sont écrites, et seulement par le module de provenance et
  `ensureStudentUsers` ;
- aucune route, aucun service, aucun serveur ne les référence.

Renforcement des droits : le propriétaire des tables est le rôle applicatif (même propriétaire que
`users`) ; retirer ses droits exigerait un rôle dédié au seed, donc la création de rôle réel ou
l'élargissement des droits, exclus par le mandat. `PUBLIC` n'a aucun droit sur ces tables (défaut
PostgreSQL, non modifié).

## 6. Changements de configuration (justifiés)

- 22 fichiers workflow, 0 ligne supprimée, aucun job ni test désactivé : inventaire exact et preuve
  que chaque base est un service PostgreSQL jetable du job dans
  [`WORKFLOWS-SEED-AUTHORIZED.md`](WORKFLOWS-SEED-AUTHORIZED.md).
- `.env.example` (développement local, base jetable) : `SOMAFRIK_DEMO_SEED_AUTHORIZED=true`
  explicite. `docker-compose.yml` : valeur par défaut `false`. Les modèles préproduction, démo et
  production ne sont pas modifiés.
- `backend/package.json` : script `demo:bootstrap` (`-- --print-identity` en lecture seule).
- Révision 4 : 18 workflows reçoivent l'étape d'approbation en lecture seule du cluster éphémère du
  job (§3.2), après l'installation des dépendances ; `scripts/backend-test-baseline.js` transmet
  l'identifiant du cluster vérifié. Aucune étape ni test retiré.
- `demo-entry-api.yml` (révision 3) : étape « Read disposable Demo database identity (read-only) »
  puis bootstrap avec identité approuvée ; reset avec `…_APPROVED_DATABASE_OID`. Aucune gate retirée.
- Tests : `userRolesSchema.test.js` (ordre des écritures dans le bloc transactionnel),
  `secTenantSeedH2.pg.test.js` (la base vierge de test est bootstrapée avec l'identité approuvée de
  sa base jetable avant ses fixtures ; assertions H2 inchangées ; la non-régression « aucun effet de
  bord au require » inclut désormais `reset-demo-environment.js`, qui appelle explicitement
  `writePlatformSeed`), `demoSeedUserLoginIdentity.pg.test.js` (consentement explicite limité à
  sa base jetable : job Risk-targeted), `verify-demo-entry-api.js` (nouvelles gardes du reset).
- Révision 4 : `postgresSeedUserRoles.pg.test.js`, seul banc de la baseline qui démarre le serveur en
  `NODE_ENV=development`, reçoit l'approbation opérateur explicite de sa base jetable (endpoint,
  cluster, OID lus avant le démarrage) ; assertions inchangées. Même traitement pour
  `demoSeedUserLoginIdentity.pg.test.js` (job Risk-targeted, sans approbation de cluster : il
  accorde déjà son propre consentement), révélé par la première exécution réelle de Risk-targeted
  après #1224.

## 7. Preuves

- `backend/db/secTenant1219P0.pg.test.js` : 26 tests PostgreSQL réels (bases jetables), dont le test
  « option 2 » (refus du bootstrap au démarrage : aucune approbation, cluster inconnu ou invalide,
  NODE_ENV ≠ test, production, `APP_ENV=demo`, Render, approbation opérateur d'un autre OID / cluster,
  partielle ou d'un autre endpoint ; `init()` réel sans approbation ; approbation opérateur et
  cluster jetable exactes → marqueur = identité ; approbation d'une autre base refusée), et :
  T0 / T1 / T2 (aucun DDL sur base non qualifiée), 19 altérations d'objets (fonction, triggers
  désactivé / supprimé / `ENABLE ALWAYS`, colonne ajoutée, FK supprimée / sans CASCADE / `NOT VALID`,
  CHECK supprimé / ajouté, PK supprimée, `NOT NULL` retiré, RLS, règle, changement de schéma, table
  `UNLOGGED`, autre propriétaire), rôles plateforme, U2, U12, bootstrap (identité absente,
  partielle, autre endpoint, autre cluster, autre oid ; résidus métier pays / `backoffice_state` /
  établissement), identité du marqueur (copie `TEMPLATE`, restauration `pg_dump`, homonyme recréé :
  boot, quatre modes avec GUC jamais posée, neuf CLI réels, état complet inchangé),
  `session_replication_role = replica` (portée et CLI), objet homonyme d'un autre schéma, reset
  refusé avant toute purge (11 cas × 2 CLI destructifs, purge isolée refusée), **reset atomique**
  (échec injecté à chacune des 8 étapes en processus, puis par trigger réel pendant seed, abonnement,
  planning, données de démonstration et durcissement en CLI ; état complet — tables, marqueur,
  séquences, fonctions, triggers, contraintes — comparé après chaque ROLLBACK), concurrence sur le
  verrou, flux Démo CI jetable complet rejoué deux fois.
- `backend/lib/demoSeedProvenance.static.test.js` : absence de chemin API (§5), plus aucun mode `boot`.
- `backend/db/demoBootApproval.test.js` (unitaire) : endpoint ambigu, hôte non local ou de
  fournisseur, adresse serveur publique, port, nom, OID, cluster, environnement, approbation
  opérateur partielle ou incohérente.
- `proof-p0-fix.sh` + `proof-p0-fix.expected.txt` : contre-épreuve T0 / T1 / T2 sur l'arbre H2 puis
  sur l'arbre corrigé.
- Baseline PostgreSQL intégrale UTF8 et journaux de l'exécution SQL_ASCII :
  [`baseline/README.md`](baseline/README.md).

## 8. Risques résiduels

- GUC et verrou : voir §5 (pas une frontière contre un accès SQL direct au rôle applicatif).
- Démarrage : l'approbation « cluster de test jetable » couvre toutes les bases vierges de ce cluster
  (pas d'OID connu à l'avance) ; elle n'existe qu'en `NODE_ENV=test`, sur endpoint loopback, et
  repose sur l'identifiant d'un cluster jetable fourni par l'outillage (§3.2).
- CI : l'identité approuvée du bootstrap et du reset est lue sur la base jetable du job ;
  l'indépendance repose sur l'endpoint fixé dans le workflow et le service du job. Pour une instance
  Démo réelle, l'approbation doit venir d'un canal indépendant (hors périmètre : aucun reset réel).
- Le reset tient désormais en une transaction : il conserve verrous et `TRUNCATE` (verrou
  `ACCESS EXCLUSIVE`) jusqu'au `COMMIT` ; acceptable pour une base Démo, à mesurer sur un volume réel.
- `seed-demo-public.js --fresh` n'est plus disponible (purge isolée) : utiliser `demo:reset`.
- Une base de développement seedée avant ce correctif n'a aucun marqueur : le seed n'y écrit plus
  rien (fail-closed). Pour retrouver la démo : base jetable neuve, puis `demo:bootstrap`.
- Les scripts et tests qui démarrent l'API avec seed tirent le consentement de l'environnement du job
  (§6) ; exécutés ailleurs sans `SOMAFRIK_DEMO_SEED_AUTHORIZED=true`, ils n'obtiennent plus de seed.
- Constat préexistant, hors périmètre : un second boot d'une base démo seedée échoue sur `develop`
  (`CANONICAL_SCHOOL_COURSE_AMBIGUOUS`), y compris avec `SOMAFRIK_SKIP_DEMO_SEED=true`.
  L'idempotence du seed est donc prouvée au niveau de `runDemoSeedTransaction()`.
- #1221 (`migrate-test-data` → `STUDENT_CANONICAL_IDENTIFIER_REQUIRED`) reste une dette séparée,
  constatée aussi dans la suite P0 sur base démo.
