# SECURITY-TENANT-01 / #1219 — Correctif P0 (option A de #1220)

Statut : **Draft / HOLD**. Aucun merge, aucune activation de migration, aucune intervention
Render ni production. Branche `fix/security-tenant-01-1219-p0`, empilée sur H2 #1216
(`fb3bad8a`), sans modifier la branche H2.

## 1. Règles appliquées

| # | Exigence CTO | Mise en œuvre |
|---|---|---|
| 1 | Seed désactivé par défaut | `shouldWriteDemoSeedToPostgres()` (`backend/lib/demoSeedPolicy.js`) renvoie `false` sans autorisation. `init()` n'appelle le seed que derrière cette garde. |
| 2 | Autorisation explicite | `SOMAFRIK_DEMO_SEED_AUTHORIZED=true` (valeur exacte). CLI : `assertDemoSeedCliAllowed()`. |
| 3 | Interdit si `NODE_ENV=production` ou `SOMAFRIK_SKIP_DEMO_SEED=true` | Refus prioritaire, même autorisé (boot et CLI). Exception unique, voir §4. |
| 4 | Base vierge ≠ autorisation | Aucune heuristique sur le contenu de la base dans la politique. `seedIfEmpty` ne s'exécute qu'après l'autorisation. |
| 5 | Marqueur démo dédié, non inscriptible par les API | Table `demo_seed_schools` ; trigger `BEFORE INSERT OR UPDATE` qui refuse (`42501`) hors transaction ayant posé `SET LOCAL somafrik.seed_writer = 'on'`. Aucune API ne pose ce GUC. |
| 6 | Jamais déduit du `school_code` | Le marqueur n'est écrit que pour l'id renvoyé par `INSERT … ON CONFLICT (school_code) DO NOTHING RETURNING id`. La recherche par code exige une jointure sur le marqueur. |
| 7 | Jamais attribué aux établissements existants | Établissement existant non marqué → `TENANT_SEED_SCHOOL_NOT_DEMO` (CLI) ou aucune écriture (boot). |
| 8 | Comptes existants préservés | `upsertSeedUser()` (`backend/db/demoSeedProvenance.js`) : un compte existant n'est **jamais** modifié (ni établissement, rôle, PIN, mot de passe, e-mail, téléphone, statut). |
| 9 | Provenance vérifiée, comptes plateforme compris | Table `seed_account_provenance`. Un compte existant n'est réutilisé que s'il porte la provenance **et** le même `school_id` (`NULL` compris) **et** le même rôle ; sinon `TENANT_SEED_USER_CODE_COLLISION`. |
| 10 | `user_roles` limité aux comptes du seed | `seedDeterministicUserRolesSql` / `missingMappedUserRolesSql` reçoivent `scopeSql` = provenance. |
| 11 | Atomicité | Boot : `runDemoSeedTransaction()` (une transaction, `pg_advisory_xact_lock`). CLI : une transaction par exécution (bulk, fix-pins) ou par établissement (migrate), sous le même verrou. Plus de `try/catch` silencieux. |
| 12 | U1–U12 et écritures de rôles | §2. |
| 13 | Coordination H2 #1216 | Branche empilée, branche H2 non modifiée. Le test H2 ouvre désormais la portée de seed (§5). |
| 14 | Migration additive documentée, non activée | §3. |

## 2. Couverture U1–U12 (lignes de `develop`)

| Chemin | Avant | Après |
|---|---|---|
| U1 `ensurePlatformReferenceData` (postgresRepository 5921) | `DO UPDATE` de tous les champs, y compris `school_id` et `role` ; `school_id` NULL si l'école est absente | `upsertSeedUser` ; établissements marqués seulement ; sans établissement démo, aucune écriture (ni pays, ni compte plateforme) ; pays `DO NOTHING` |
| U2 `ensureDemoWebAccounts` (5986) | `DO UPDATE` complet + `try/catch` silencieux ; `UPDATE` des secrets NULL de tout l'établissement `CD-2026-0001` | `upsertSeedUser` ; `UPDATE` limité aux comptes du seed |
| U3 `seedReferenceData` users (5654) | `DO UPDATE first_name RETURNING id` (adoption d'un compte étranger) | `upsertSeedUser` ; établissements via `insertOrReuseDemoSchool` |
| U4 `seedAcademicData` enseignants (5746) | `DO UPDATE phone RETURNING id` | `upsertSeedUser` |
| U5 `seedAcademicData` élèves (5782) | `DO UPDATE pin_hash` | `upsertSeedUser` |
| U6 `ensureV2Roles` (6149) | `DO UPDATE role, email` (promotion) | `upsertSeedUser` ; `ensureV2Data` exige l'établissement marqué ; `exams` borné au même établissement |
| — `ensureStudentUsers` | comptes Élève créés pour **tous** les établissements | établissements marqués seulement, avec provenance |
| — `ensureSeededUserRoles` | tous les comptes | comptes du seed seulement |
| U7 bulk `insertUsers` (217) | `DO UPDATE` complet | `upsertSeedUser` |
| U8 bulk enseignants (298) | `DO UPDATE first_name RETURNING id` | `upsertSeedUser` |
| U9 bulk élèves (348) | `DO UPDATE pin_hash` | `upsertSeedUser` |
| — bulk `insertSchools` / pays / `--force` / `--bootstrap` | adoption d'un établissement existant ; pays renommés ; `backoffice_state` global réécrit | `insertOrReuseDemoSchool` ; pays `DO NOTHING` ; `--force` refusé si un établissement non démo existe ; purge `--fresh` et bootstrap dans la transaction |
| U10 migrate enseignants (103) | `DO UPDATE first_name, last_name` | `upsertSeedUser` ; seuls les établissements marqués sont alimentés |
| U11 migrate élèves (155) | `DO UPDATE pin_hash` | `upsertSeedUser` |
| U12 fix-student-pins (74) | PIN de **tous** les élèves de **tous** les établissements réaligné ; `DO UPDATE pin_hash` inter-établissements | établissements marqués seulement ; création sans écrasement ; réalignement limité aux comptes Élève du seed ; une transaction |

## 3. Migration additive (documentée, NON activée)

Le DDL ci-dessous n'est pas ajouté au boot canonique ni à un runner. Il est exécuté seulement de
façon paresseuse (`CREATE … IF NOT EXISTS`), dans une transaction de seed explicitement autorisée
(base locale ou CI jetable), par `openDemoSeedScope()`. Source unique :
`DEMO_SEED_PROVENANCE_SCHEMA_SQL` dans `backend/db/demoSeedProvenance.js`.

```sql
CREATE TABLE IF NOT EXISTS demo_seed_schools (
  school_id UUID PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS seed_account_provenance (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- + fonction somafrik_seed_provenance_write_guard() (SET search_path = pg_catalog, public)
-- + triggers BEFORE INSERT OR UPDATE sur les deux tables (refus 42501 hors seed_writer=on).
```

Sur une base existante qui n'a jamais été créée par le nouveau seed (préproduction, production,
anciennes bases de développement), ces tables n'existent pas. Elles ne sont **jamais** remplies
rétroactivement : aucun établissement ni compte existant ne devient « démo ».

## 4. Point soumis à décision CTO : canal reset Démo

`reset-demo-environment.js` exige `SOMAFRIK_SKIP_DEMO_SEED=true` (l'API Démo ne doit pas
re-seeder au boot) et lance `seed-demo-public.js --fresh`. Appliquer à la lettre la règle 3 au
writer bulk casserait le reset Démo, et donc la non-régression Démo exigée. Le writer bulk accepte
donc un second canal, **uniquement en `--fresh`** : `assertDemoResetSafety()` doit passer
(`APP_ENV=demo`, `SOMAFRIK_SKIP_DEMO_SEED=true`, `SOMAFRIK_DEMO_RESET_CONFIRM=RESET_DEMO_DATA`,
`DATABASE_URL` contenant le marqueur Démo). Ce canal ne vérifie pas `NODE_ENV` (la Démo peut tourner
avec `NODE_ENV=production`, cf. `.env.demo.example`). Toutes les gardes de provenance s'y appliquent.
Si le CTO veut supprimer ce canal, le reset Démo doit être revu en même temps.

Le dépôt mémoire de secours (`fallbackRepository`, jamais en production) garde la règle
`shouldSeedDemoData()` : il n'écrit dans aucune base.

## 5. Changements de configuration (justifiés)

- 21 fichiers workflow (une variable par fichier ; dans `backend-test-baseline` et `pr-gates`, seul le job PG est concerné) dont un job démarre l'API sur un PostgreSQL de service jetable et dépendait du seed
  implicite reçoivent `SOMAFRIK_DEMO_SEED_AUTHORIZED: "true"` à côté de `NODE_ENV: test`. Aucun job
  ni test n'est désactivé. Les jobs unitaires (sans base) ne sont pas modifiés.
- `.env.example` (développement local, base jetable) : `SOMAFRIK_DEMO_SEED_AUTHORIZED=true`
  explicite. `docker-compose.yml` : valeur par défaut `false`. Les modèles préproduction, démo et
  production ne sont pas modifiés (`NODE_ENV=production` et `SKIP=true` y interdisent le seed).
- `backend/lib/userRolesSchema.test.js` : le test d'ordre des écritures suit le nouveau bloc
  transactionnel (même invariant). `backend/db/secTenantSeedH2.pg.test.js` : la transaction de test
  ouvre la portée de seed et marque l'établissement A (rôle de l'établissement créé par le seed) ;
  les 11 assertions H2 sont inchangées.

## 6. Preuves

- `backend/db/secTenant1219P0.pg.test.js` : 14 tests PostgreSQL réels (bases jetables).
- `proof-p0-fix.sh` + `proof-p0-fix.expected.txt` : contre-épreuve T0 / T1 / T2 sur l'arbre H2
  (sans correctif) puis sur l'arbre corrigé (seed explicitement autorisé).

## 7. Risques résiduels

- Le GUC `somafrik.seed_writer` peut être posé par toute session SQL disposant d'un accès direct en
  écriture (pas par les API, qui n'exécutent pas de SQL arbitraire). La protection vise les chemins
  applicatifs, pas un administrateur de base.
- Une base de développement seedée **avant** ce correctif n'a aucun marqueur : le seed autorisé n'y
  écrit plus rien (fail-closed). Pour retrouver la démo : base jetable neuve.
- Constat préexistant, hors périmètre : un second boot d'une base démo seedée échoue sur `develop`
  (`CANONICAL_SCHOOL_COURSE_AMBIGUOUS`), y compris avec `SOMAFRIK_SKIP_DEMO_SEED=true`. Le correctif
  ne le modifie pas. L'idempotence du seed est donc prouvée au niveau de `runDemoSeedTransaction()`.
- #1221 (`migrate-test-data` → `STUDENT_CANONICAL_IDENTIFIER_REQUIRED`) reste une dette séparée.
