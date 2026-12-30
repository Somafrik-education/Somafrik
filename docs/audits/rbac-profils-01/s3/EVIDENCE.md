# RBAC-PROFILS-01 — S3 — Preuves

## 1. Banc S3 — `backend/lib/rbacProfilsRoleArchive.http.pg.test.js`

Cluster PostgreSQL jetable local (identifiant système vérifié, loopback strict, base fixture marquée puis
supprimée) ; serveur réel démarré puis **redémarré** sur la même base ; aucun SKIP.

| Exécution | Code | Résultat |
|---|---|---|
| RED (mode relevé) | base `develop` `076e36ecb`, banc final | **24 écarts**, démarrage impossible au groupe D — `evidence/red-base-076e36ecb.txt` |
| GREEN | `c1ff1e633` | 0 écart, 9 groupes ; mode strict PASS — `evidence/green-head.txt` |

Le RED est obtenu en copiant le seul fichier du banc dans un arbre de travail détaché sur la base, sans autre
modification. Écarts de la base, par groupe :

| Groupe | Écarts | Nature |
|---|---|---|
| A (garde, isolation, protégés, clés équivalentes) | 16 | rôle attribué archivé (personnalisé, dans un autre établissement, Enseignant, clé équivalente) ; affectation ensuite irrévocable |
| B (révocation, session) | 5 | révocation impossible après archivage ; permissions effectives d'un rôle archivé conservées |
| C (concurrence) | 2 | C-2 : archivage pendant un octroi non validé → rôle archivé et attribué |
| D (redémarrage) | 1 | `USER_ROLES_MIGRATION_AMBIGUOUS` : le serveur ne démarre plus ; le banc s'arrête (index et groupe E non atteints) |

Déjà corrects sur la base et conservés : octroi d'un rôle archivé refusé ; octroi pendant un archivage refusé
(garde S1) ; C-3 et C-4 ; rôles protégés ; droits retirés à la révocation.

## 2. Tests unitaires — `backend/lib/rbacProfilsS3RoleArchive.test.js`

10 / 10 sur HEAD. Sur la base, le fichier ne se charge pas (module `roleArchiveGuard` absent) : la preuve RED
probante est celle du banc.

Fixtures adaptées, sans changement d'assertion (le seul changement d'assertion, RC-06 / C-BOOT-1, est décrit
au §4) :

- `establishmentRoles.pg.test.js` : fonction de normalisation installée comme au démarrage (sans elle,
  l'archivage est refusé en 503, par conception) ;
- `functionalRbacAdmin02.test.js` : catalogue mémoire de test doté d'une source d'affectations vide explicite
  (sans source, refus 503).

## 3. Non-régression

| Vérification | Résultat |
|---|---|
| Banc S1 `rbacProfilsSecurity.http.pg.test.js` (après la dérogation S1) | 22 groupes OK |
| Banc S1-BIS `rbacProfilsAccountProtection.http.pg.test.js` | 13 groupes OK |
| Banc S2 `rbacProfilsMultiroleScope.http.pg.test.js` | PASS |
| Tests unitaires de la délégation et du catalogue (`delegationGuard`, `monoT2.a5r5FallbackDelegation`, `functionalRbacAdmin02`, `userRolesSchema`, S3) | 42 / 42 |
| `verify:establishment-roles-data`, `verify:functional-rbac`, `verify:user-role-lifecycle`, `verify:teacher-account-creation`, `verify:users-login-identity`, `verify:platform-personal-data-deny`, `verify:teachers-lifecycle`, `verify:finance-rbac` | exit 0 |
| Scripts sur API réelle : `verify-rbac-s1-4`, `verify-sanitize-user-responses`, `verify-rbac-admin-01`, `verify-functional-rbac`, `verify-establishment-roles-management`, `verify-notes-p1-teacher-runtime` | exit 0 |
| `verify:planning-rbac-reconcile` | exit 1 **sur la base comme sur HEAD** (`TENANT_INTEGRITY_NOT_READY` au démarrage du script) : préexistant |

## 4. Baselines backend (cluster jetable vérifié)

| Baseline | PASS | FAIL | SKIP |
|---|---|---|---|
| Unitaire | 3085 | 1 | 4 |
| PostgreSQL, exécution complète (188 fichiers) sur `c1ff1e633` | 649 | 1 | 0 |
| PostgreSQL, rejeu ciblé après mise en conformité C-BOOT-1 (`userRolesMigration`, `establishmentRoles`, `systemRolesReconciliation`, `userRoleLifecycle`, banc S3) | 5 | 0 | 0 |

L'échec PostgreSQL de l'exécution complète est `userRolesMigration.pg.test.js` : il affirmait qu'un rôle
d'établissement archivé dans `users.role` **bloque** le démarrage (`USER_ROLES_MIGRATION_AMBIGUOUS`), c'est-à-dire
le défaut RC-06 (P0) du PR0, que D2 / C-BOOT-1 demande de corriger (« démarrage OK sans réaccord »). L'assertion
est remplacée par une assertion plus forte : démarrage réussi **et** aucune affectation créée pour ce compte. Les
refus d'ambiguïté réelle qui l'entourent (rôle inconnu, catalogue ambigu) sont inchangés. Seul ce fichier de test
a changé depuis l'exécution complète.

L'échec unitaire est `schoolSetupGuided.regression.test.js` (page Web de paramétrage, modifiée par #1184) : il
échoue à l'identique sur `develop` `076e36ecb`, sans lien avec S3. Les 4 SKIP sont préexistants.

La baseline PostgreSQL inclut SECURITY-TENANT-01 et les bancs S1, S1-BIS, S2 et S3.

Contrôle des preuves : aucun jeton, mot de passe, empreinte ni identifiant réel.
