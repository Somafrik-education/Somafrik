# RBAC-PROFILS-01 — Preuves (révision 3)

## 1. Gouvernance Git

| Élément | Valeur |
|---|---|
| Dépôt | `Somafrik-education/Somafrik` |
| Branche | `audit/rbac-profils-01` (PR #1234, DRAFT / HOLD / NO MERGE) |
| Base (`origin/develop`) | `e3669232b55f7a0fa23e8b4508e677becc36f1b1` (merge #1217, révision 3), intégrée par commit de merge (aucune réécriture) ; écart avec `5fe0315` : migrations opérateur H4 non activées (`backend/db/migrations/20261210_*`, non référencées par `repository.init()`), leur test, une note — aucun fichier produit audité |
| Bases précédentes | `398290d` puis `8f17f00` (révision 1) ; écart avec `5fe0315` : migrations SECURITY-TENANT-01 non activées (`backend/db/migrations/20261208_*`, non chargées par `repository.init()`), leurs tests, `scripts/ci-fast-01.test.js` — aucun fichier produit audité |
| Commit révision 1 | `6cdd7cf99b6e4f48021c90c904b3530cd5697e95` |
| HEAD, merge-base, ahead/behind, diffstat | dans la description de #1234 (un fichier ne peut pas contenir le SHA du commit qui le crée) ; recalculables par §1.1 |
| Fichiers hors `docs/audits/rbac-profils-01/` | 0 (aucune modification produit) |

Révision 2 : les trois scripts ont été rejoués sur `5fe0315` après le merge (163 + 84 entrées, 0 écart de statut
avec `8f17f00`). Révision 3 : garde réécrite, bancs rejoués sur un **cluster neuf** avec bases fixtures uniques :
163 + 88 entrées (84 + V-1..V-4), **0 écart de statut** sur les 247 identifiants communs ; auto-test 23/23. Les
fichiers `evidence/*.json` sont les sorties de la révision 3. Après le merge de `e3669232b`, les trois scripts ont été rejoués sur
l'arbre fusionné : auto-test 23/23, 163 et 88 entrées, **0 écart de statut**, fixtures supprimées, cluster limité à
`postgres` et aux gabarits (sorties hors dépôt, non substituées aux preuves versionnées).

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
| Moteur | PostgreSQL 16 local, cluster **neuf** créé pour la révision 3 (`/var/lib/pgaudit/r3/data`, port 55433, `listen_addresses=127.0.0.1`), `cluster_name = rbac_profils_01_disposable`, `system_identifier = 7721820246003892856` ; arrêté en fin de session, détruit avec le conteneur |
| Bases | Une base fixture **unique par exécution** : `somafrik_rbac_profils_01_<objet>_<nonce>` (nonce aléatoire 48 bits), créée par le script, refusée si elle existe, supprimée en fin d'exécution. Révision 3 : `somafrik_rbac_profils_01_repro_9b86c44f7fbd`, `somafrik_rbac_profils_01_compl_79e71df6398b`, toutes deux supprimées (champ `bench.cleanup` des JSON) ; après les exécutions, le cluster ne contient que `postgres` et les gabarits |
| Serveur | `backend/server.js` réel ; ports 19971 / 19972 ; `NODE_ENV=test`, `SOMAFRIK_API_ONLY`, `SOMAFRIK_DISABLE_LOGIN_LOCKOUT`, `SOMAFRIK_SKIP_DEMO_SEED` ; secrets JWT aléatoires par exécution ; environnement enfant assaini |
| Données | Pays CD et BI ; écoles A `CD-2026-0971/0981`, B `CD-2026-0972/0982`, C `BI-2026-0983` ; comptes `RP-*`, `RC-*` fictifs (`@exemple.invalid`) |
| Bases réelles | **aucune connexion** à Render, Supabase, préprod ou prod ; aucune migration exécutée ailleurs que dans les fixtures |

### 2.1 Garde (`repro/benchGuard.js`, réécrite en révision 3)

S'ajoute à la garde produit `backend/lib/disposableTestDatabaseGuard.js` (appelée, non modifiée). Ordre strict :
aucune connexion avant les contrôles hors ligne ; aucune écriture avant la validation de l'identité du cluster ;
aucune suppression hors de la fixture créée par l'exécution.

| # | Règle | Moment | Auto-test |
|---|---|---|---|
| 1 | `RBAC_PROFILS_01_CLUSTER_ID` obligatoire (`system_identifier` du cluster jetable, déclaré par l'opérateur) | hors ligne | GUARD-1 |
| 2 | Garde produit : hôte local, pas d'hôte fournisseur, pas de `?host=` distant, ni `NODE_ENV=production` ni service Render | hors ligne | GUARD-2..6 |
| 3 | Hôte strictement loopback ; URL visant la base de maintenance `postgres` uniquement | hors ligne | GUARD-7 |
| 4 | Identité du serveur, en transaction `READ ONLY` : `inet_server_addr()` loopback, pas en réplication, `cluster_name` = `rbac_profils_01_disposable`, `system_identifier` = valeur déclarée | avant toute écriture | GUARD-8..11 (8-10 : identité forgée ; 11 : cluster réel, 1 seule connexion, aucune écriture) |
| 5 | Création : nom à convention + nonce aléatoire ; **refus si la base existe** ; marqueur `COMMENT ON DATABASE … 'rbac-profils-01:fixture:<nonce>'` | même connexion que 4 | POS-2, GUARD-15 |
| 6 | Nettoyage : nom à convention, base présente, marqueur et nonce identiques, identité du cluster revérifiée sur la même connexion ; sinon refus et base **conservée** | fin d'exécution | GUARD-12, 13, 16, 17, POS-3 |
| 7 | `DROP DATABASE` **sans** `FORCE` : une session concurrente fait échouer la suppression (`55006`) ⇒ `FIXTURE_IN_USE`, fixture conservée | suppression | GUARD-18 |
| 8 | Serveur enfant lancé avec un environnement assaini (aucune variable `PG*`, `*_DATABASE_URL`, `SUPABASE*`, `RENDER*`, `PREPROD*`, `PROD_*`) | lancement | contrôlé à chaque exécution |

**Concurrence (limite assumée)** : PostgreSQL n'offre pas de « vérifier les sessions puis supprimer » atomique ;
la garde **ne revendique pas** l'absence de session concurrente. Elle la rend sans danger : le nom de la fixture
est aléatoire et inconnu avant l'exécution (aucune base préexistante ne peut être visée), et une session ouverte
au moment du `DROP` provoque un échec contrôlé, non une déconnexion forcée.

Auto-test `repro/benchGuard.selftest.js` → `evidence/bench-guard-selftest.json` : **23 cas, 23 conformes**.
17 refus vérifiés sur la classe, le code et le motif exacts (une exception quelconque n'est pas un PASS : MET-1
injecte une `TypeError` et vérifie qu'elle est classée en échec) ; GUARD-1..7 sans aucune connexion (compteur de
fabrique = 0) ; GUARD-14 et GUARD-19 : liste `pg_database` identique avant et après ; 3 positifs (préflight,
création, suppression de sa propre fixture). Écritures : sa fixture et une base témoin non marquée créées **par
le test sous un nom aléatoire**, toutes deux supprimées par lui ; aucune base préexistante touchée.

### 2.2 Commandes

```bash
RBAC_PROFILS_01_CLUSTER_ID=<system_identifier> DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55433/postgres node docs/audits/rbac-profils-01/repro/benchGuard.selftest.js
```

```bash
RBAC_PROFILS_01_CLUSTER_ID=<system_identifier> RBAC_PROFILS_01_OUT=docs/audits/rbac-profils-01/evidence/repro-run.json DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55433/postgres node docs/audits/rbac-profils-01/repro/rbacProfils01.repro.pg.js
```

```bash
RBAC_PROFILS_01_CLUSTER_ID=<system_identifier> RBAC_PROFILS_01_OUT=docs/audits/rbac-profils-01/evidence/complements-run.json DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55433/postgres node docs/audits/rbac-profils-01/repro/rbacProfils01.complements.pg.js
```

Le cluster doit avoir été initialisé avec `cluster_name = 'rbac_profils_01_disposable'` ; `<system_identifier>` se
lit par `SELECT system_identifier FROM pg_control_system()`. `RBAC_PROFILS_01_KEEP_FIXTURE=1` conserve la fixture
pour inspection (non utilisé pour les preuves).

Les sorties ne contiennent ni jeton ni mot de passe ni URL de connexion : seuls `role`, `roleKeys`, `schoolCode` et
le nombre de permissions des JWT décodés sont conservés (contrôle `grep` sur `eyJ`, mot de passe local, préfixe
des secrets générés, `postgres://` : 0 occurrence dans les trois fichiers).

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

### 3.2 Banc complémentaire — `evidence/complements-run.json` (88 entrées)

| Préfixe | Demande CTO | Contenu |
|---|---|---|
| `K-SETUP-1..4` | — | Superadmin, Admin School A, B, C |
| `V-1..V-4` | CTO révision 3 (LOT B) | **Nouveau** : PROVISEUR seul (`RC-PROV-A`) année académique 200 / création d'utilisateur 403 ; Enseignant + Préfet sans classe affectée, `GET /api/students` en Web et en session Mobile `teacher` |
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
| V-1 / V-2 | PROVISEUR seul : année académique / création d'utilisateur | 200 / 403 | profil seul, sans multirôle |
| V-3 / V-4 | Enseignant + Préfet : `GET /api/students` Web / Mobile `teacher` | 200 / 200 | lecture portée par le Préfet (conforme D5) |

## 4. Tests existants rejoués (base `8f17f00`, même cluster jetable, révision 1)

| Commande (depuis `backend/`) | Résultat |
|---|---|
| `node --test lib/establishmentRoles.test.js lib/userRoleLifecycle.test.js lib/liveRoleState.test.js lib/rolePermissionsResolution.test.js lib/clientsRolePolicy.test.js` | 19 tests, 19 pass, 0 fail |
| `node lib/secAuth05RoleRevocation.http.pg.test.js` | « 13 contrôles OK », code 0 |
| `node lib/parentAttendanceIsolation.http.pg.test.js` | OK, code 0 |
| `node lib/communicationsC3.http.pg.test.js` | OK, code 0 |

Le code produit n'a pas changé depuis ; ces suites n'ont pas été relancées en révisions 2 et 3 (PR0 ne modifie aucun fichier produit ; la CI de la PR s'exécute au HEAD). Les tests de #1200 n'ont pas été
exécutés (PR non modifiée, fusion seulement simulée par `git merge-tree`).

## 5. Limites des preuves

| Limite | Conséquence |
|---|---|
| Base locale construite par `repository.init()` sur un schéma vide, non par l'historique des migrations de production | L'état réel (clés accentuées, doublons, comptes hérités sans `user_roles`) n'est pas reproduit ; historique des migrations à qualifier sur base jetable avant C1 ; tout inventaire d'une base réelle sur mandat distinct |
| Comptes natifs, Parent, Élève, Admin Pays seedés en SQL (empreintes via `credentialService`) | « Création » de ces profils = NON TESTÉ ; seuls les profils personnalisés et les comptes `C-*`, `O-10-*` sont créés par l'API |
| `SOMAFRIK_DISABLE_LOGIN_LOCKOUT=true` | Le verrouillage après échecs n'est pas qualifié ; les refus 401 observés sont sans effet de verrouillage ; tests de verrouillage normal exigés aux portes A1/A2 |
| `NODE_ENV=test`, `SOMAFRIK_API_ONLY`, démo désactivée | Le comportement de production (CORS, front statique, seed démo) n'est pas couvert |
| Preuves « moteur » (`*-ENGINE`, `C-ARCH-2`, `O-11..O-13`) : appel in-process de `repository.resolveEffectivePermissions` sur la même base | Même fonction que `/api/auth/effective-permissions`, mais sans `requireAuth` ni contrôle de route ; ne vaut jamais PASS (cf. `COVERAGE-MATRIX.md` §0) |
| Clients Web et Mobile non exécutés : les appels HTTP reproduisent le contrat de l'API, pas le code React/Expo (stockage, intercepteur de refresh, navigation) | Navigation et comportement client : NON TESTÉ |
| Une seule opération métier pour la délégation (`Années Académiques:UPDATE`) ; l'autre excédent (`Abonnements:READ`) non exercé | Suffisant pour établir l'escalade, pas pour en mesurer toute l'étendue |
| Une seule combinaison multirôle exécutée pour le contournement (ACCOUNTANT + TEACHER) ; TEACHER + SUPERVISOR et rôles personnalisés : déduits du code (même liste `SCHOOL_WIDE_STUDENT_READ_ROLES`) | Les autres combinaisons sont à couvrir par la suite bloquante de S2 |
| Surcharges : un module (`students`) en HTTP ; profil personnalisé sur le moteur seulement | La précédence établissement > pays est démontrée pour ce module |
| Deux pays, trois établissements, sans abonnement suspendu ni pays désactivé | Les blocages SaaS (`assertSchoolCanConnect`) ne sont pas rejoués |
| Exécution unique, séquentielle ; fenêtre de grâce testée une fois (16 s) | Pas de preuve de comportement concurrent (concurrence attribution/archivage exigée par S3) |
| Garde : absence de session concurrente non garantie entre contrôle et `DROP` (§2.1) | Atténuée par nom aléatoire et `DROP` sans `FORCE` ; jamais de suppression d'une base non créée par l'exécution |
| Multirôle Enseignant + Préfet : lecture seule exécutée (V-3, V-4) | Écriture hors classe affectée NON TESTÉ |
| Secrets et UUID aléatoires par exécution | Sorties non identiques octet pour octet ; statuts et contenus fonctionnels stables (deux exécutions comparées sans écart en révision 1) |
