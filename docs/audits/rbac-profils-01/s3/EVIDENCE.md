# RBAC-PROFILS-01 — S3 — Preuves

HEAD de preuve : branche `fix/rbac-profils-01-s3-role-archive`, synchronisée avec `develop` `f11730ac8`.
Toutes les exécutions PostgreSQL : clusters jetables locaux (identifiant système vérifié, loopback strict, bases
fixtures marquées puis supprimées). Aucune intervention Supabase, Render, préproduction ou production.

## 1. RED / GREEN — banc S3 `backend/lib/rbacProfilsRoleArchive.http.pg.test.js`

Serveur réel démarré puis **redémarré** sur la même base ; aucun SKIP. Le RED est obtenu en copiant le seul
fichier du banc final dans un arbre détaché sur le commit visé.

| Exécution | Code | Résultat | Fichier |
|---|---|---|---|
| RED — S3 initial | `develop` `076e36ecb` | **24 écarts**, démarrage impossible (groupe D) ; D-H, E, F non atteints | `evidence/red-base-076e36ecb.txt` |
| RED — S3-FIX-01..03 | ancien HEAD S3 `292579e87` | **9 écarts** : D-H (Proviseur archivé recréé ×3, S3-FIX-03), F-1 rôle inconnu (×2, S3-FIX-01), F-2 rôle ambigu (×2, S3-FIX-01), F-3 catalogue illisible : Enseignant 28 droits (S3-FIX-02) | `evidence/red-s3-292579e87.txt` |
| RED — S3-FIX-04 | CI GitHub de `6bab29ab2` | finance-f6, Risk-targeted, LOT 3 parity, shards PostgreSQL 1–3 : 12 fichiers en échec (fixtures non conformes, §3) | `evidence/red-ci-6bab29ab2.txt` |
| GREEN | HEAD final | 0 écart, 10 groupes ; mode strict PASS | `evidence/green-head.txt` |

Groupes du banc : A (garde d'archivage, deux routes, isolation, rôles protégés, clés équivalentes), B
(révocation puis archivage, aucune cascade, session ouverte), C (concurrence : deux transactions dans les deux
sens, 6 courses HTTP, rôle natif), D (redémarrage réel, index, D-H comptes historiques), E (révocation d'un état
historique, dérogation S1 arbitrée), F (rôle inconnu, ambigu, catalogue illisible, avec contrôles positifs).

## 2. Tests unitaires — `backend/lib/rbacProfilsS3RoleArchive.test.js`

12 / 12 sur HEAD (sur la base, le fichier ne se charge pas : module `roleArchiveGuard` absent). Couvre : garde
d'archivage (409, 200, 503), comptage fail-closed, mode mémoire, états du catalogue (actif, archivé, inconnu,
ambigu, protégé ; Parent, Élève), catalogue illisible (5 formes), démarrage (inventaire, backfill, seed ; liste
blanche ; rôles protégés jamais neutralisés ; périmètre `scopeSql` inchangé ; repli sans liste).

## 3. S3-FIX-04 — causes des échecs CI de `6bab29ab2`

Aucune régression du moteur. Les échecs proviennent de fixtures qui produisaient des états impossibles par
l'API, que D2 (S3-FIX-01/02) ne laisse plus passer :

| Fichier (job CI) | Refus observé | Cause démontrée | Correction de fixture |
|---|---|---|---|
| `financeLiveRbac.http` (finance-f6, shard 2) | 403 `PERMISSION_DENIED` « scénario 1 avant revoke » | rôle `F6_PAY` (et `NAMED_ONLY`) attribué en SQL sans entrée au catalogue | `declareCatalogRoles` |
| `financeReadiness.http` (shard 3) | 403 « live grant avant revoke » | `F8_PAY` sans entrée | idem |
| `paginatedSchoolReads.http` (shard 2) | 403 | `PERF_PR3_STAFF`, `PERF_PR3_NONE` sans entrée | idem |
| `schoolDashboardKpis.liveRbac.http` (shard 3) | 403 « avant retrait » | `PERF_PR2_KPI` sans entrée | idem |
| `mobileSync{Classes,Assignments}.http` (shard 2), `mobileSync{Students,SchoolCourses,CourseSchedules}.http` (shard 3) | 403 « CUSTOM_ROLE 200 vide » | `CUSTOM_ROLE` sans entrée | idem |
| `createTeacherIdentityFromUsers.pg` (LOT 3 parity, shard 1) | 403 `PRIVILEGE_ESCALATION` `TARGET_UNRESOLVED` (TEACHER) | dépôt de test sans `getEstablishmentRolesStore` : le moteur ne lit aucun catalogue | `getEstablishmentRolesStore` |
| `userRoleLifecycle.pg` (Risk-targeted, shard 2), `secRbacRevoke01.pg` (shard 2, 5 tests) | 403 `TARGET_UNRESOLVED` (SECRETARY, ACCOUNTANT) | dépôt sans catalogue ni `createTxScope` : `delegationRepository()` retombe sur `{query, one, all}` | `getEstablishmentRolesStore` + `createTxScope` du serveur |

Non-conformité démontrée : par l'API, l'affectation d'un rôle personnalisé exige une entrée active au catalogue
(`assertGrantableRole` → `assertEstablishmentRoleAssignable`, sinon 400 `ROLE_UNKNOWN`) ; le dépôt du serveur
(`PostgresRepository`) fournit `getEstablishmentRolesStore` et `createTxScope`. `declareCatalogRoles` crée le rôle
comme `POST /backoffice/rbac/roles` (`insertRole`), avec pour permissions de catalogue les jetons des droits déjà
posés, aucun de plus (un rôle sans droit reste sans droit). Aucune assertion 200 / 201 remplacée.

Rejeu local des 12 fichiers après correction : tous verts (`pg --select`, cluster jetable).

## 4. Assertions de tests existants modifiées (liste exhaustive)

| Fichier | Avant | Après | Motif |
|---|---|---|---|
| `userRolesMigration.pg.test.js` | rôle archivé dans `users.role` ⇒ démarrage refusé | démarrage réussi **et** aucune affectation créée | défaut RC-06 / C-BOOT-1 ; autorisé par le CTO |
| `userRolesSchema.test.js` (ordre prelock → backfill → trigger) | motif source `backfillFromUsersRoleSql(catalogAvailable)` | `backfillFromUsersRoleSql(catalogAvailable` | l'appel porte désormais la liste des rôles natifs archivés ; ordre vérifié inchangé |

Fixtures complétées sans changement d'assertion : `establishmentRoles.pg`, `functionalRbacAdmin02`,
`notesEvaluationsRbacLive`, `courseSchedulesRbacLive`, `prefetPresencesRbacAudit`, `prefetPresencesRbacLive`,
`planningRbacCanonical`, `criticalParityRbacCanonical`, `functionalRbac` (catalogue canonique actif,
`rbacCatalogTestFixture`), et les 12 fichiers du §3.

## 5. Démarrage — coût de S3-FIX-03

Micro-banc local (60 000 comptes historiques, catalogue de 41 entrées, meilleur de 3, même cluster) :

| Requête | `develop` | S3 (liste injectée) |
|---|---|---|
| backfill `users.role` | 15,1 – 16,2 s | 23,9 s |
| backfill `secondaryRoles` | 1,1 – 1,2 s | 1,5 s |
| seed déterministe | 22,9 – 26,3 s | 24,2 s |

Une première version (sous-requête corrélée) coûtait ×3 ; la version finale lit les rôles natifs archivés une
fois et les injecte comme constantes. L'écart restant sur `users.role` est signalé (mesure sur machine partagée).

## 6. Non-régression

| Vérification | Résultat |
|---|---|
| Banc S1 `rbacProfilsSecurity.http.pg.test.js` | 22 groupes OK |
| Banc S1-BIS `rbacProfilsAccountProtection.http.pg.test.js` | 13 groupes OK |
| Banc S2 `rbacProfilsMultiroleScope.http.pg.test.js` (contrats Parent, Élève, rôles protégés) | PASS |
| Banc S3 | 0 écart, strict PASS |
| `verify:functional-rbac`, `establishment-roles-data`, `user-role-lifecycle`, `teacher-account-creation`, `users-login-identity`, `platform-personal-data-deny`, `teachers-lifecycle`, `finance-rbac`, `teacher-login-scope`, `presences-roster` | exit 0 |
| `test:lot3-parity` | exit 0 |

## 7. Baselines backend

| Baseline | PASS | FAIL | SKIP |
|---|---|---|---|
| Unitaire | 3093 | 0 | 4 |
| PostgreSQL complète (188 fichiers, `aaae04f66`) | 650 | 0 | 0 |

Les 4 SKIP sont préexistants. L'échec unitaire `schoolSetupGuided` relevé précédemment est corrigé sur `develop`
(#1242), intégré par la synchronisation. La baseline PostgreSQL inclut SECURITY-TENANT-01 et les bancs S1,
S1-BIS, S2 et S3.

Contrôle des preuves : aucun jeton, mot de passe, empreinte ni identifiant réel.
