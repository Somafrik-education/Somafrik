# RBAC-PROFILS-01 — Preuves (révision 2)

## 1. Gouvernance Git

| Élément | Valeur |
|---|---|
| Dépôt | `Somafrik-education/Somafrik` |
| Branche | `audit/rbac-profils-01` (PR #1234, DRAFT / HOLD / NO MERGE) |
| Base (`origin/develop`) | `5fe03152c882bf204782326df39eabc48f721c34` (merge #1215), intégrée dans la branche par un commit de merge (aucune réécriture) |
| Bases précédentes | `398290d` puis `8f17f00` (révision 1) ; écart avec `5fe0315` : migrations SECURITY-TENANT-01 non activées (`backend/db/migrations/20261208_*`, non chargées par `repository.init()`), leurs tests, `scripts/ci-fast-01.test.js` — aucun fichier produit audité |
| Commit révision 1 | `6cdd7cf99b6e4f48021c90c904b3530cd5697e95` |
| HEAD, merge-base, ahead/behind, diffstat | dans la description de #1234 (un fichier ne peut pas contenir le SHA du commit qui le crée) ; recalculables par §1.1 |
| Fichiers hors `docs/audits/rbac-profils-01/` | 0 (aucune modification produit) |

Les trois scripts ont été rejoués intégralement sur `5fe0315` après le merge : 163 + 84 entrées, **0 écart de
statut** avec l'exécution sur `8f17f00` ; garde 9/9 refus. Les fichiers `evidence/*.json` sont les sorties sur `5fe0315`.

### 1.1 Vérification indépendante

```bash
git fetch origin develop audit/rbac-profils-01
```

```bash
git merge-base origin/develop origin/audit/rbac-profils-01
```

```bash
git rev-list --left-right --count origin/develop...origin/audit/rbac-profils-01
```

```bash
git diff --stat origin/develop...origin/audit/rbac-profils-01
```

```bash
git diff --name-only origin/develop...origin/audit/rbac-profils-01 | grep -v '^docs/audits/rbac-profils-01/'
```

La dernière commande doit être vide.

## 2. Bancs et garde destructive

| Élément | Valeur |
|---|---|
| Moteur | PostgreSQL 16.15 local, cluster créé pour l'audit (`/var/lib/pgaudit/data`, port 55432), détruit avec le conteneur |
| Bases | `somafrik_rbac_profils_01_repro` (banc principal), `somafrik_rbac_profils_01_compl` (banc complémentaire), recréées à chaque exécution |
| Serveur | `backend/server.js` réel ; ports 19971 / 19972 ; `NODE_ENV=test`, `SOMAFRIK_API_ONLY`, `SOMAFRIK_DISABLE_LOGIN_LOCKOUT`, `SOMAFRIK_SKIP_DEMO_SEED` ; secrets JWT aléatoires par exécution |
| Données | Pays CD et BI ; écoles A `CD-2026-0971/0981`, B `CD-2026-0972/0982`, C `BI-2026-0983` ; comptes `RP-*`, `RC-*` fictifs (`@exemple.invalid`) |
| Bases réelles | **aucune connexion** à Render, Supabase, préprod ou prod ; aucune migration exécutée ailleurs que sur ces bases |

### 2.1 Garde renforcée (`repro/benchGuard.js`)

S'ajoute à la garde produit `backend/lib/disposableTestDatabaseGuard.js`, sans la modifier :

| # | Règle | Auto-test |
|---|---|---|
| 1 | Opt-in explicite : `RBAC_PROFILS_01_DESTRUCTIVE_OK` = nom exact de la base visée | GUARD-1, GUARD-2 |
| 2 | Nom de base imposé : préfixe `somafrik_rbac_profils_01_`, `[a-z0-9_]` | GUARD-3 |
| 3 | Hôte strictement loopback dans l'URL (plus de plage privée), pas d'hôte fournisseur, pas de `?host=` distant | GUARD-4, -5, -6 |
| 4 | Environnement : ni `NODE_ENV=production`, ni service Render, ni `APP_ENV` sensible | GUARD-7, -8 |
| 5 | Serveur : `inet_server_addr()` loopback ou socket, pas en réplication | contrôlé à chaque exécution |
| 6 | Marqueur : une base existante n'est réinitialisée que si elle porte le commentaire `rbac-profils-01:disposable` posé par le banc | GUARD-9 |
| 7 | Aucune autre session connectée à la base visée au moment du `DROP SCHEMA` | contrôlé à chaque exécution |
| 8 | Serveur enfant lancé avec un environnement assaini (aucune variable `PG*`, `*_DATABASE_URL`, `SUPABASE*`, `RENDER*`, `PREPROD*`, `PROD_*`) | contrôlé à chaque exécution |

Auto-test : `evidence/bench-guard-selftest.json` — 9 cas, 9 refus, avant tout `DROP`. Seule écriture : création
puis suppression d'une base témoin non marquée sur le PostgreSQL local.

### 2.2 Commandes

```bash
DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55432/postgres node docs/audits/rbac-profils-01/repro/benchGuard.selftest.js
```

```bash
RBAC_PROFILS_01_DESTRUCTIVE_OK=somafrik_rbac_profils_01_repro RBAC_PROFILS_01_OUT=docs/audits/rbac-profils-01/evidence/repro-run.json DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55432/postgres node docs/audits/rbac-profils-01/repro/rbacProfils01.repro.pg.js
```

```bash
RBAC_PROFILS_01_DESTRUCTIVE_OK=somafrik_rbac_profils_01_compl RBAC_PROFILS_01_OUT=docs/audits/rbac-profils-01/evidence/complements-run.json DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55432/postgres node docs/audits/rbac-profils-01/repro/rbacProfils01.complements.pg.js
```

Les sorties ne contiennent ni jeton ni mot de passe : seuls `role`, `roleKeys`, `schoolCode` et le nombre de
permissions des JWT décodés sont conservés (contrôle `grep` sur `eyJ`, `accessToken`, mot de passe local, préfixe
des secrets générés : 0 occurrence dans les trois fichiers).

## 3. Index des preuves

### 3.1 Banc principal — `evidence/repro-run.json` (163 entrées)

| Préfixe | Lot | Contenu |
|---|---|---|
| `SETUP-1..3` | B | Connexion Web Superadmin, Admin School A, B |
| `B-NAT-{WEB,IDENTIFY,MOB,EFF,REFRESH}-<ROLE>` | B | Rôles natifs PROVISEUR, PRINCIPAL, PREFET_ETUDES, SECRETARY, ACCOUNTANT, SUPERVISOR, TEACHER |
| `B-NAT-MREFRESH-<ROLE>`, `-EFF-`, `-REPLAY-` | B | **Nouveau** : refresh avec le jeton issu de `/api/login` Mobile, droits du jeton rafraîchi, rejeu en fenêtre de grâce |
| `B-MREFRESH-REUSE-TEACHER*` | B/G | **Nouveau** : rejeu après la fenêtre de grâce (16 s) ⇒ 401 `REFRESH_REUSE_DETECTED`, puis accès et refresh courants révoqués |
| `C-1..C-4`, `C-<PROFIL>-*`, `C-PWD/RELOG/EFF/STUDENTS-*` | C | Création, matrice, chaîne complète DIRADJ, SUPERVISEUR, SURVEILLANT, PREFET, CONSPED |
| `C-REVOKE-1..4`, `C-ARCH-1..2`, `C-BOOT-1`, `C-ACC-1..3` | C/G | Retrait, archivage, redémarrage, clé accentuée |
| `B-MULTI-*` | B | TEACHER+SUPERVISOR, TEACHER+PREFET_ETUDES, ACCOUNTANT+SUPERVISOR |
| `G-1..G-4`, `G-6..G-12` | G | Contrôles d'accès, Superadmin/Admin Pays, délégation |
| `G-5a..G-5g` | G | **Corrigé** : Préfet A, identifiants valides, école A vs B (Web, identify, Mobile, sans code) |
| `G-13-LOGIN`, `G-13`, `G-13b` | G | **Corrigé** : Secrétaire distincte `RP-SEC-2` (SECRETARY seul, vérifié SQL) |
| `E-1..E-3`, `INV-1..2` | E/A | Renommage global ; inventaire final |

Différence avec la révision 1 : l'ancienne entrée `G-5` (compte Directeur adjoint non authentifiable) est
supprimée ; tous les autres identifiants conservent le même statut HTTP.

### 3.2 Banc complémentaire — `evidence/complements-run.json` (84 entrées)

| Préfixe | Demande CTO | Contenu |
|---|---|---|
| `K-SETUP-1..4` | — | Superadmin, Admin School A, B, C |
| `P-PARENT-1..11`, `P-ELEVE-1..11` (+ `-6b`, `-6c`, `-7b`, `-7c`) | 4 | identify ; login Mobile (mot de passe) ; refresh Mobile réel ; droits ; liste élèves ; élève lié (200), non lié (404), autre école (404) ; Web ; refus école B / mot de passe / rôle |
| `X-1..X-15` | 5 | Admin Pays CD et BI ; listes d'établissements et d'utilisateurs ; écriture et lecture inter-pays refusées ; Admin School C → compte A ; Préfet C en C et en A ; contrôle SQL |
| `O-0..O-5` | 6 | Surcharges `PREFET_ETUDES` : pays CD (A, B 403 ; C 200), établissement B (B 200), refus Admin School |
| `O-6..O-15` | 6 | Profil personnalisé : création, matrice globale, surcharges A et B, attribution A et B, moteur (A, B, A hors établissement), lignes SQL, connexion 403 |
| `D-1..D-8` | 7 | Directeur 403 sur l'opération, attribution PROVISEUR, comparaison des permissions effectives, opération réussie par la Secrétaire promue, contrôle SQL et audit |
| `M-1..M-4` | 10 | Enseignant seul, Comptable seul, Comptable + Enseignant (Web et Mobile) sur `GET /api/students` |

### 3.3 Preuves clés

| ID | Requête | Statut | Observation |
|---|---|---|---|
| G-5a / G-5b | Web Préfet A, école A / B | 200 / 401 | même compte, mêmes identifiants |
| G-13 | grant PROVISEUR par Secrétaire distincte | 403 | `PERMISSION_DENIED` |
| B-NAT-MREFRESH-ACCOUNTANT | refresh Mobile réel | 200 | `role` passe de `accountant` à `Comptable` |
| B-MREFRESH-REUSE-TEACHER | rejeu hors grâce | 401 | `REFRESH_REUSE_DETECTED`, session révoquée |
| P-PARENT-2 / P-ELEVE-2 | `/api/login` Mobile | 200 | `PARENT` (1 enfant) / `STUDENT` (fiche liée) |
| X-9 / X-15 | Admin Pays CD modifie l'école C (BI) | 403 | ville inchangée en base |
| O-2-A / O-2-C | élèves après surcharge pays CD | 403 / 200 | A (CD) privé, C (BI) inchangé |
| D-3 / D-7 | `PATCH /api/v2/academic-years/:id` | 403 / 200 | Directeur refusé ; Secrétaire promue par lui acceptée |
| M-1 / M-2 / M-3 | `GET /api/students` | 403 / 403 / 200 | union Comptable + Enseignant : 2 élèves sans classe affectée |

## 4. Tests existants rejoués (base `8f17f00`, même cluster jetable, révision 1)

| Commande (depuis `backend/`) | Résultat |
|---|---|
| `node --test lib/establishmentRoles.test.js lib/userRoleLifecycle.test.js lib/liveRoleState.test.js lib/rolePermissionsResolution.test.js lib/clientsRolePolicy.test.js` | 19 tests, 19 pass, 0 fail |
| `node lib/secAuth05RoleRevocation.http.pg.test.js` | « 13 contrôles OK », code 0 |
| `node lib/parentAttendanceIsolation.http.pg.test.js` | OK, code 0 |
| `node lib/communicationsC3.http.pg.test.js` | OK, code 0 |

La base n'a pas changé depuis ; ces suites n'ont pas été relancées en révision 2. Les tests de #1200 n'ont pas été
exécutés (PR non modifiée, fusion seulement simulée par `git merge-tree`).

## 5. Limites des preuves

| Limite | Conséquence |
|---|---|
| Base locale construite par `repository.init()` sur un schéma vide, non par l'historique des migrations de production | L'état réel (clés accentuées, doublons, comptes hérités sans `user_roles`) n'est pas reproduit ; inventaire RO préprod nécessaire avant C1 |
| Comptes natifs, Parent, Élève, Admin Pays seedés en SQL (empreintes via `credentialService`) | « Création » de ces profils = NON TESTÉ ; seuls les profils personnalisés et les comptes `C-*`, `O-10-*` sont créés par l'API |
| `SOMAFRIK_DISABLE_LOGIN_LOCKOUT=true` | Le verrouillage après échecs n'est pas qualifié ; les refus 401 observés sont sans effet de verrouillage |
| `NODE_ENV=test`, `SOMAFRIK_API_ONLY`, démo désactivée | Le comportement de production (CORS, front statique, seed démo) n'est pas couvert |
| Preuves « moteur » (`*-ENGINE`, `C-ARCH-2`, `O-11..O-13`) : appel in-process de `repository.resolveEffectivePermissions` sur la même base | Même fonction que `/api/auth/effective-permissions`, mais sans `requireAuth` ni contrôle de route ; ne vaut jamais PASS (cf. `COVERAGE-MATRIX.md` §0) |
| Clients Web et Mobile non exécutés : les appels HTTP reproduisent le contrat de l'API, pas le code React/Expo (stockage, intercepteur de refresh, navigation) | Navigation et comportement client : NON TESTÉ |
| Une seule opération métier pour la délégation (`Années Académiques:UPDATE`) ; l'autre excédent (`Abonnements:READ`) non exercé | Suffisant pour établir l'escalade, pas pour en mesurer toute l'étendue |
| Une seule combinaison multirôle exécutée pour le contournement (ACCOUNTANT + TEACHER) ; TEACHER + SUPERVISOR et rôles personnalisés : déduits du code (même liste `SCHOOL_WIDE_STUDENT_READ_ROLES`) | Les autres combinaisons sont à couvrir par la suite bloquante de S2 |
| Surcharges : un module (`students`) en HTTP ; profil personnalisé sur le moteur seulement | La précédence établissement > pays est démontrée pour ce module |
| Deux pays, trois établissements, sans abonnement suspendu ni pays désactivé | Les blocages SaaS (`assertSchoolCanConnect`) ne sont pas rejoués |
| Exécution unique, séquentielle ; fenêtre de grâce testée une fois (16 s) | Pas de preuve de comportement concurrent |
| Secrets et UUID aléatoires par exécution | Sorties non identiques octet pour octet ; statuts et contenus fonctionnels stables (deux exécutions comparées sans écart en révision 1) |
