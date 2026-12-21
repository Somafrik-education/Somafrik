# RBAC-PROFILS-01 — Preuves

## 1. Gouvernance Git

| Élément | Valeur |
|---|---|
| Dépôt | `Somafrik-education/Somafrik` |
| Branche | `audit/rbac-profils-01` |
| Base (`origin/develop` au commit) | `8f17f001acea68741cc0e0fd35ccd49dcdf096a3` |
| Base de la première exécution | `398290d0c0adac33979944e766dc5945fbc038db` |
| Écart entre les deux bases | 8 commits documentaires (#1218, `docs/audit/security-tenant-01/**`) ; **0 fichier** sous `backend/`, `web/`, `Mobile/`, `packages/`, `apps/`, `db/` |
| merge-base / ahead / behind / HEAD / diffstat | donnés dans la description de la PR (un fichier ne peut pas contenir le SHA du commit qui le crée) ; recalculables par §1.1 |

Le banc (§3) et les tests existants (§4) ont été **rejoués sur `8f17f00`** : 134 entrées, statuts HTTP identiques
à la première exécution sur `398290d` (0 différence). `evidence/repro-run.json` est la sortie de cette seconde exécution.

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

La dernière commande doit être vide : PR0 ne modifie aucun fichier produit.

## 2. Banc PostgreSQL jetable

| Élément | Valeur |
|---|---|
| Moteur | PostgreSQL 16.15 local, cluster créé pour l'audit (`/var/lib/pgaudit/data`, port 55432), détruit avec le conteneur |
| Base | `somafrik_rbac_profils_01_repro`, recréée à chaque exécution |
| Garde | `assertDisposableLocalDatabaseUrl` + `assertConnectedToDisposableDatabase` : refus de tout hôte non local |
| Serveur | `backend/server.js` réel, port 19971, `NODE_ENV=test`, `SOMAFRIK_API_ONLY=1`, `SOMAFRIK_DISABLE_LOGIN_LOCKOUT=1`, secrets JWT aléatoires par exécution |
| Données | Pays CD ; écoles A `CD-2026-0971`/`RPA`, B `CD-2026-0972`/`RPB` ; comptes `RP-*` fictifs (`@exemple.invalid`) |
| Bases réelles | **aucune connexion** à Render, Supabase, préprod ou prod ; aucune migration exécutée ailleurs que sur cette base |

Commande :

```bash
RBAC_PROFILS_01_OUT=docs/audits/rbac-profils-01/evidence/repro-run.json DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55432/postgres node docs/audits/rbac-profils-01/repro/rbacProfils01.repro.pg.js
```

La sortie ne contient ni jeton ni mot de passe : seuls les champs `role`, `roleKeys`, `schoolCode` des JWT décodés
sont conservés (contrôle `grep` sur `eyJ`, `accessToken`, `refreshToken` : 0 occurrence).

## 3. Index des preuves (`evidence/repro-run.json`)

| Préfixe | Lot | Contenu |
|---|---|---|
| `SETUP-1..3` | B | Connexion Web Superadmin, Admin School A, B |
| `B-NAT-{WEB,IDENTIFY,MOB,EFF,REFRESH}-<ROLE>` | B | Rôles natifs PROVISEUR, PRINCIPAL, PREFET_ETUDES, SECRETARY, ACCOUNTANT, SUPERVISOR, TEACHER |
| `C-1..C-4` | C | Création Directeur adjoint, Superviseur ; matrice ; rôles attribuables |
| `C-<PROFIL>-{CREATE,GRANT,DB,WEB,IDENTIFY,MOB-*,ENGINE}` | B/C/D | Chaîne complète DIRADJ, SUPERVISEUR, SURVEILLANT, PREFET, CONSPED |
| `C-PWD-*`, `C-RELOG-*`, `C-EFF-*`, `C-STUDENTS-*` | C | Mot de passe, reconnexion, droits, accès module (Préfet) |
| `C-REVOKE-1..4` | C/G | Retrait de rôle, session active, droits après retrait |
| `C-ARCH-1..2`, `C-BOOT-1` | C/G | Archivage sans effet, échec au redémarrage |
| `C-ACC-1..3` | C/D | Conseiller pédagogique, divergence de clé accentuée |
| `B-MULTI-*` | B | TEACHER+SUPERVISOR, TEACHER+PREFET_ETUDES, ACCOUNTANT+SUPERVISOR |
| `G-1..G-13` | G | Contrôles d'accès, isolation, Superadmin/Admin Pays, délégation |
| `E-1..E-3` | E | Renommage global visible dans A et B |
| `INV-1..2` | A | Catalogue et matrice après scénario |

Preuves clés :

| ID | Requête | Statut | Observation |
|---|---|---|---|
| B-NAT-WEB-SUPERVISOR | `POST /api/backoffice/login` | 403 | « Ce compte n'a pas accès à la plateforme » |
| B-NAT-IDENTIFY-SUPERVISOR | `POST /api/identify` | 403 | « … n'est pas autorisé sur l'application mobile » |
| B-NAT-MOB-SUPERVISOR | `POST /api/login` `role=supervisor` | 401 | message générique |
| C-DIRADJ-WEB / -IDENTIFY | Web / identify | 403 / 403 | rôle attribué, `user_roles` cohérent [C-DIRADJ-DB] |
| C-SUPERVISEUR-ENGINE | moteur | — | 0 permission |
| C-ACC-3 | SQL | — | `CONSEILLER_PÉDAGOGIQUE` (user_roles) ≠ `CONSEILLER_PEDAGOGIQUE` (matrice) |
| C-ARCH-2 | moteur | — | droits identiques avant/après archivage |
| C-BOOT-1 | `repository.init` | — | `USER_ROLES_MIGRATION_AMBIGUOUS` |
| G-10 | `POST …/roles/grant` | 200 | Directeur attribue PROVISEUR (droits supérieurs) |
| E-2 / E-3 | Web A / B | 200 / 200 | libellé « Censeur » dans les deux écoles |
| C-REVOKE-3 | `GET /api/students` ancien jeton | 403 | révocation effective |

## 4. Tests existants rejoués (base `8f17f00`, même cluster jetable)

| Commande (depuis `backend/`) | Résultat |
|---|---|
| `node --test lib/establishmentRoles.test.js lib/userRoleLifecycle.test.js lib/liveRoleState.test.js lib/rolePermissionsResolution.test.js lib/clientsRolePolicy.test.js` | 19 tests, 19 pass, 0 fail |
| `node lib/secAuth05RoleRevocation.http.pg.test.js` | « 13 contrôles OK », code 0 |
| `node lib/parentAttendanceIsolation.http.pg.test.js` | OK, code 0 |
| `node lib/communicationsC3.http.pg.test.js` | OK, code 0 |

Limite : ces suites forgent leurs jetons et n'appellent pas `/login` ; elles ne qualifient pas l'authentification
Parent/Élève (NON TESTÉ dans `COVERAGE-MATRIX.md`).

## 5. Non exécuté

- Navigation Web (navigateur) et Mobile natif (appareil/émulateur) : analyse de code uniquement.
- Authentification Parent et Élève ; isolation inter-pays (un seul pays dans le banc).
- Toute base réelle (préprod/prod) : interdit par le mandat ; l'état des clés accentuées en production reste une
  hypothèse à vérifier par inventaire lecture seule.
