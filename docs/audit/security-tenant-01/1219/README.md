# SECURITY-TENANT-01 / #1219 — `users.user_code` : audit et conception (AUCUN correctif)

**Statut : AUDIT ET CONCEPTION UNIQUEMENT.** Ce document sert de plan à soumettre au CTO avant toute implémentation (mandat « Sécurisation finale », lot A).

Ce qui n'a pas été fait :
- aucune modification de code applicatif ;
- aucun accès aux comptes réels ;
- aucune action sur Render, en préproduction ou en production.

Toutes les preuves utilisent un PostgreSQL 16 local jetable et des données 100 % fictives.

Base auditée : develop `1d3429d93b5fd3245e33c3e02628b14d50e37c26`.

## 1. Défauts constatés

| Id | Défaut | Gravité proposée |
|---|---|---|
| **D1** | Au démarrage, avec le seed démo actif, `ensurePlatformReferenceData` exécute `INSERT INTO users … ON CONFLICT (user_code) DO UPDATE SET school_id, role, password_hash, pin_hash, phone, email…` **sans vérifier l'identité** de la ligne existante. Un compte d'un autre établissement dont le `user_code` coïncide avec un code de seed est **réattribué** (`school_id` = NULL) et **promu** (`SUPER_ADMIN` / `SCHOOL_ADMIN`). Ses secrets sont remplacés et `ensureSeededUserRoles` lui accorde un `user_roles` actif. L'ancien rôle reste actif. | P0 (élévation de privilèges) |
| **D2** | Les comptes de seed sont rattachés par `school_code` seul (`schoolIds.get(user.schoolCode)`). Un établissement **non démo** qui porte le code de l'école de démo (`CD-2026-0001`, format hérité) reçoit au démarrage 6 comptes de démo aux secrets de seed : admin, préfet, secrétaire, enseignant, parent et proviseur via `ensureV2Roles`. Ces 6 comptes ont des `user_roles` actifs. | P0 |
| **D3** | `ensurePlatformReferenceData` insère les comptes d'établissement avec `school_id` NULL quand l'école de seed est absente : `SCHOOL_ADMIN` sans établissement. | P1 |
| **D4** | Les écritures du seed au démarrage ne sont pas atomiques (requêtes isolées hors transaction) : un échec à mi-parcours laisse un état partiel. | P2 |
| **D5** | Les scripts opérateurs (`seed-platform-bulk`, `migrate-test-data`, `fix-student-pins`) contiennent les mêmes upserts non bornés. Sans collision de classe, le bulk réattribue le compte (preuve P2 de #1219). | P1 |

## 2. Inventaire exhaustif des écritures de `users.user_code`

### 2.1 Générations automatiques et créations manuelles (runtime applicatif) — fail-closed

| Chemin | Source du code | Écriture | Comportement en collision |
|---|---|---|---|
| `clientsService` (création de compte ×3) et `parentLinking` → `clientsPgStore.insertUser` | `allocateUserCode` → `clientsPgStore.allocateUserCode(year)` : verrou consultatif `user-code:<année>`, compteur `user_code_counters`, `MAX` des codes `USR-<année>-<n>`. Format `USR-AAAA-NNNNN` (5 chiffres, `formatUserCode`). | `INSERT` simple | violation `UNIQUE` (23505) : **fail-closed** |
| `classStudentsRepository.ensureStudentLoginUser` | `user_code = student_code` (identifiant canonique, trigger 20260823) | `INSERT` simple, précédé d'un contrôle `SELECT_ACTIVE_TEACHER_OCCUPYING_CODE_SQL` | 23505 ou conflit métier : **fail-closed** |
| Trigger `studentGeneralIdentityPg` (`NEW.user_code := student_row.student_code`) | identifiant canonique | trigger | 23505 : **fail-closed** |
| `teachersRepository` (création d'enseignant) | `teacherCodeAllocation` : `{school_code}-ENS-####` | `INSERT` simple | 23505 : **fail-closed** |
| `postgresRepository.materializeBackOffice{Teacher,Student}` | identifiant du back-office | recherche globale par `user_code`, puis `INSERT` | erreur explicite « Conflit multi-tenant » : **fail-closed** |
| Imports | `POST /api/backoffice/import/students/validate` : **validation seule**, sans écriture `users`. L'import d'établissements passe par `schoolsRepository`, sans compte. | — | — |

Les codes du seed ne peuvent pas être produits par construction :
- le seed utilise `USR-2026-0000NN` (6 chiffres), le runtime `USR-AAAA-NNNNN` (5 chiffres) ;
- même au-delà de 99 999, le runtime n'émet jamais de zéro en tête sur 6 chiffres ;
- les codes enseignants sont préfixés par l'établissement.

**Reste ouvert, à qualifier par une requête RO.** Il faut savoir si des comptes **historiques** (migrations, saisies anciennes, `backoffice_state`) portent déjà des codes de seed. La requête est au § 6.

### 2.2 Seeds et scripts — upserts non bornés

| # | Fichier : ligne | Fonction | Déclenchement | Colonnes écrasées sur conflit |
|---|---|---|---|---|
| U1 | `db/postgresRepository.js:5921` | `ensurePlatformReferenceData` | démarrage, seed actif | `school_id`, `role`, `status`, nom, `email`, `phone`, `password_hash`/`pin_hash` (COALESCE) |
| U2 | `db/postgresRepository.js:5986` | `ensureDemoWebAccounts` | démarrage, seed actif, école de seed trouvée par `school_code` | `school_id`, `role`, `status`, nom, `email`, `phone`, `password_hash`, `pin_hash` |
| U6 | `db/postgresRepository.js:6149` | `ensureV2Roles` (via `ensureV2Data`) | démarrage, seed actif, école `CD-2026-0001` trouvée | `role`, `email` |
| U3–U5 | `db/postgresRepository.js:5654/5746/5782` | `seedReferenceData`/`seedAcademicData` (via `seedIfEmpty`) | base sans `countries` (transaction) | `first_name` / `phone` / `pin_hash` |
| — | `db/postgresRepository.js:5960` | `ensureStudentUsers` | démarrage, seed actif | `DO NOTHING` (sain) |
| — | `ensureSeededUserRoles` (`seedDeterministicUserRolesSql`) | rôles déduits de `users.role` | démarrage, seed actif | accorde le rôle promu par U1/U2 |
| U7–U9 | `scripts/seed-platform-bulk.js:217/298/348` | `insertUsers`, `insertSchoolBundle` | CLI opérateur (`--force`) | `school_id`, `role`, secrets, `phone`… / `first_name` / `pin_hash` |
| — | `scripts/seed-platform-bulk.js:563` | `bootstrapSuperAdminOnly` | CLI | `DO NOTHING` (sain) |
| U10–U11 | `scripts/migrate-test-data.js:103/155` | `migrateSchool` | CLI | nom / `pin_hash` |
| U12 | `scripts/fix-student-pins.js:74` | réparation des PIN élèves | CLI | `pin_hash` |
| — | `lib/superadminBootstrap.js:63` | `syncSuperadminCredentials` (scripts `repair-superadmin-credentials`, `wipe-demo-data`) | CLI | `UPDATE … SET user_code` du 1er `SUPER_ADMIN`. En collision : 23505, fail-closed |

Les scripts `verify-*`, `bench-*` et les fixtures de test n'écrivent que dans leurs propres bases de test. Ils ne sont pas retenus.

## 3. Conditions d'exécution des seeds au démarrage

`init()` (`postgresRepository.js:182-192`) exécute dans cet ordre, **uniquement si `shouldSeedDemoData()`** :
1. `seedIfEmpty` ;
2. `ensurePlatformReferenceData` ;
3. `ensureStudentUsers` ;
4. `ensureDemoWebAccounts` ;
5. `ensureV2Data` ;
6. `ensureSeededUserRoles`.

`shouldSeedDemoData()` (`lib/demoSeedPolicy.js:79`) :
- renvoie `false` si `SOMAFRIK_SKIP_DEMO_SEED === "true"` ;
- renvoie `false` si `NODE_ENV === "production"` ;
- renvoie `true` **dans tous les autres cas**.

Le seed est donc **actif lorsque `NODE_ENV` est différent de `production` ET `SOMAFRIK_SKIP_DEMO_SEED` est différent de `true`**, les deux conditions réunies (une variable absente compte comme « différente »). Il suffit que l'une des deux vaille respectivement `production` ou `true` pour le couper. C'est une politique **fail-open** : sans configuration explicite, le seed est actif.

| Configuration versionnée | `NODE_ENV` | `SOMAFRIK_SKIP_DEMO_SEED` | Seed au démarrage |
|---|---|---|---|
| `.env.preproduction.example`, `docker-compose.preprod.yml` | `production` | `true` | non (double verrou) |
| `.env.demo.example` | `production` | `true` | non |
| `.env.production.example`, `docker-compose.production.yml` | `production` | `true` | non |
| `.env.example`, `docker-compose.yml` (local) | `development` par défaut | `false` par défaut | **oui** |
| CI (`.github/workflows/*`) : selon le job | variable | variable | oui pour les jobs qui démarrent le backend sans `SOMAFRIK_SKIP_DEMO_SEED=true`, sur des bases CI jetables (recensement job par job au lot correctif) |

Les valeurs **effectives** des services Render n'ont pas été consultées (interdit). La protection de la préproduction, de la démo et de la production repose sur deux variables d'environnement, sans garde côté base.

Témoin T0 (preuve ci-dessous) : avec `SOMAFRIK_SKIP_DEMO_SEED=true`, ou avec `NODE_ENV=production`, aucun compte n'est modifié.

## 4. Preuves versionnées

Script : [`proof-boot-user-code-collision.sh`](proof-boot-user-code-collision.sh).
- Garde loopback, base `somafrik_1219_proof_<pid>` créée puis supprimée.
- Mot de passe transmis par `PGPASSWORD`, jamais en argument.
- Sortie de référence : [`proof-boot-user-code-collision.expected.txt`](proof-boot-user-code-collision.expected.txt).

| Test | Résultat sur develop `1d3429d9` |
|---|---|
| T0 témoins `SKIP=true` / `NODE_ENV=production` | `users` inchangés |
| T1 : 4 comptes `TEACHER` fictifs de l'école B. 3 codes coïncident avec des codes de seed, 1 témoin. | `USR-2026-000002` → **`SUPER_ADMIN`, école NULL, PIN, mot de passe et téléphone écrasés, `user_roles` = [`SUPER_ADMIN@NULL`, `TEACHER@B`]**. `USR-2026-000001` → `SCHOOL_ADMIN`, école NULL, idem. `USR-2026-000004` intact (U2 ignore le compte : l'école de seed est absente). Le témoin est intact. `seedIfEmpty` ne s'exécute pas. |
| T2 : établissement fictif non démo portant `CD-2026-0001` | **6 comptes de démo créés dans cet établissement** (`PARENT`, `PREFET_ETUDES`, `PROVISEUR`, `SCHOOL_ADMIN`, `SECRETARY`, `TEACHER`), avec 6 `user_roles` actifs |

Preuves associées, publiées dans #1219 et #1178 :
- CLI `seed-platform-bulk --force` : réattribution sans collision de classe. Avec une collision de classe, le ROLLBACK de la transaction unique annule tout.
- CLI `migrate-test-data` : ROLLBACK par établissement.

## 5. Stratégie de correction proposée — fail-closed (à valider par le CTO)

### 5.1 Principes

1. **Identité de l'établissement préservée.** Une écriture de seed ou de script ne modifie **jamais** `users.school_id`. Pour une ligne existante, la mise à jour n'est admise que si `users.school_id IS NOT DISTINCT FROM EXCLUDED.school_id`. `IS NOT DISTINCT FROM` traite explicitement le cas `NULL` = `NULL`.
2. **Rôle préservé.** Une écriture de seed ne modifie **jamais** `users.role`. La mise à jour n'est admise que si le rôle existant est égal au rôle de seed.
3. **Identifiants de connexion préservés.** Au démarrage, `password_hash`, `pin_hash`, `email` et `phone` d'un compte **existant** ne sont jamais réécrits. Ils ne sont posés qu'à la création (`INSERT`). La réinitialisation des secrets de démo reste réservée à `demo:reset`, sur une base marquée démo.
4. **Échec explicite.** Un conflit refusé par les règles 1 à 3 ne renvoie aucune ligne (`ON CONFLICT … DO UPDATE … WHERE …` puis `RETURNING id`). Un garde, analogue au `requireSameTenantRow` de H2, lève alors `TENANT_SEED_USER_CODE_COLLISION` (code, table, établissement attendu ; aucune donnée personnelle dans le message).
5. **Comptes plateforme (`school_id` NULL)** :
   - Ils ne sont acceptés en conflit que si la ligne existante est elle-même plateforme (`school_id IS NULL`) **et** porte le même rôle plateforme (`SUPER_ADMIN`, `COUNTRY_ADMIN`).
   - Un compte d'établissement ne devient jamais un compte plateforme, et inversement.
   - Un compte de seed rattaché à un établissement (`schoolCode ≠ "*"`) dont l'établissement est introuvable est **ignoré** : jamais inséré avec `school_id` NULL (corrige D3).
6. **Rattachement de l'établissement de démo.** L'établissement de seed n'est plus résolu par `school_code` seul. Il doit porter un marqueur de démo vérifiable en base, par exemple `profile_payload->>'demoSeed' = 'true'` posé par `seedIfEmpty`, ou une table `demo_seed_ownership`. Le choix est soumis au CTO. Sans marqueur : aucun compte de démo n'est écrit (corrige D2).
7. **Politique de démarrage.** À soumettre au CTO :
   - **Option A (recommandée).** `shouldSeedDemoData()` exige en plus une **base marquée démo**, ou une base vierge (`countries` vide). Une base existante sans marqueur n'est jamais modifiée par le seed, même si les variables d'environnement manquent.
   - **Option B.** Conserver la politique actuelle par variables, avec les seuls gardes 1 à 6.
8. **Atomicité.** Le bloc de seed du démarrage (`ensurePlatformReferenceData` → `ensureSeededUserRoles`) s'exécute dans **une transaction**, sous un verrou consultatif dédié. Une collision provoque le ROLLBACK de tout le bloc et un échec explicite du démarrage en mode seed : aucun état partiel, aucun compte modifié. Les scripts CLI conservent leur transaction (bulk : une transaction unique ; migrate : une par établissement) et reçoivent le même garde. `fix-student-pins` passe en transaction.
9. **Aucune remédiation automatique** des comptes déjà touchés. Aucune suppression ni réattribution : diagnostic RO (§ 6), puis décision CTO au cas par cas.

### 5.2 Sites à modifier (lot correctif futur, sous GO)

- U1, U2, U6 ;
- `ensureSeededUserRoles` : n'accorder que pour les comptes créés ou validés par le seed de la même transaction ;
- U3–U5 (cohérence, même si inatteignables) ;
- U7–U12 ;
- `shouldSeedDemoData` (option A) ;
- un module garde partagé, par exemple `db/tenantSeedGuard.js`, étendu depuis H2.

### 5.3 Tests prévus (PostgreSQL réel, bases jetables)

**Tests positifs.**
- Base vierge : le seed complet réussit, avec les mêmes comptes et rôles qu'aujourd'hui.
- Second démarrage idempotent sans aucun changement de `users` (md5 de la table).
- Compte de seed du même établissement : seuls les champs autorisés sont mis à jour.

**Collisions, un test par chemin (U1, U2, U6, U7 à U12) :**
- compte d'un autre établissement ;
- compte d'établissement face à un code plateforme ;
- compte plateforme face à un code d'établissement ;
- rôle différent ;
- établissement non démo portant `CD-2026-0001`.

Pour chacun, on vérifie :
- `TENANT_SEED_USER_CODE_COLLISION` ;
- le md5 de **toutes** les tables est inchangé (atomicité) ;
- aucun `user_roles` n'est accordé.

**Contre-épreuve.** On retire la clause et le garde : les tests de collision doivent échouer. Le résultat est publié comme en H2.

**Non-régression du mode démo :**
- workflow `demo-entry-api` (`demo:reset`, `verify:demo-runtime-data`) ;
- connexion des comptes de démo ;
- `ensureSeededUserRoles` sans `SEED_USER_ROLES_INCONSISTENT` ;
- E2E existants sur une base CI.

**Témoins fail-closed.** `SKIP=true` et `NODE_ENV=production` : aucune écriture (T0).

**Statique.** Tout `ON CONFLICT (user_code) DO UPDATE` du backend doit être borné ou figurer dans une liste blanche justifiée.

## 6. Diagnostic lecture seule, **agrégé et non nominatif** (après GO, base autorisée, rôle RO #1218)

Conformément à la validation CTO 7580479493, aucun diagnostic nominatif n'est produit :
- aucun `user_code`, nom, identifiant de ligne ou code d'établissement n'est affiché ;
- seuls des **comptes agrégés** sortent.

La liste `:codes_seed` est générée localement depuis `backend/data.js` et `lib/bulkPlatformSeed.js`. Elle ne contient que des codes de seed publics du dépôt.

```sql
-- D1 : comptes portant un code de seed, ventilés par nature (agrégats uniquement).
SELECT count(*)                                                          AS comptes_code_seed,
       count(*) FILTER (WHERE u.school_id IS NULL)                       AS dont_plateforme,
       count(*) FILTER (WHERE u.school_id IS NULL AND u.role NOT IN ('SUPER_ADMIN','COUNTRY_ADMIN')) AS dont_sans_etablissement_non_plateforme,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.status = 'active'
                                        AND r.school_id IS DISTINCT FROM u.school_id)) AS dont_roles_actifs_hors_rattachement
  FROM users u
 WHERE u.user_code = ANY (:'codes_seed'::text[]);
-- D2 : établissements portant le code de l'école de démo (nombre seulement).
SELECT count(*) AS etablissements_code_demo FROM schools WHERE school_code = 'CD-2026-0001';
```

**Interprétation :**
- des valeurs non nulles **ne prouvent pas** une compromission : elles justifient un examen ciblé, sous un GO distinct ;
- aucune remédiation automatique.

**Droits requis.** Les colonnes `user_code`, `role` et `school_id` de `users`, et `user_id`, `school_id`, `status` de `user_roles`, devront être ajoutées aux droits de colonne du rôle RO **si le CTO l'autorise**. Elles ne sont pas incluses aujourd'hui.

## 7. Hors périmètre

- Aucune implémentation tant que le CTO n'a pas validé ce plan.
- Aucune migration.
- Aucune modification de données.
- Aucune action sur Render, en préproduction ou en production.
