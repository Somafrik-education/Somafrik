# RBAC-PROFILS-01 — S3 — Archivage et révocation des rôles — Audit

Base : `develop` @ `076e36ecb`. Branche : `fix/rbac-profils-01-s3-role-archive`. Décision de référence :
D2 (`IMPLEMENTATION-PLAN.md`), extraction contrôlée D3. PR #1200 lue, **non modifiée** (DRAFT / HOLD).

## 1. Constat sur la base (mesuré par le banc S3, `EVIDENCE.md`)

| # | Constat sur `develop` | Gravité |
|---|---|---|
| 1 | Un rôle encore attribué s'archive (200), y compris Enseignant (rôle natif non protégé), y compris si l'affectation est dans un autre établissement. | P0 |
| 2 | Après cet archivage, l'affectation **ne peut plus être révoquée** : la garde de délégation S1 ne trouve plus le rôle au catalogue actif (403 `PRIVILEGE_ESCALATION`). Le rôle archivé reste attribué indéfiniment. | P0 |
| 3 | Un rôle archivé encore attribué garde ses droits dans le moteur (`/auth/effective-permissions` contient encore `Élèves:READ`) ; seule une partie des routes le refuse, par d'autres gardes. Le moteur garde toute clé absente de la carte active (`applyEstablishmentCatalogFailClosed` : « absent ⇒ conservé »). | P0 |
| 4 | Un archivage concurrent d'un octroi en cours (octroi non encore validé) aboutit : rôle archivé avec une affectation active. | P0 |
| 5 | (RC-06 du PR0) **Le serveur ne redémarre plus** si un compte a pour rôle principal (`users.role`) un rôle archivé encore attribué : l'inventaire du démarrage le traite comme inconnu (`USER_ROLES_MIGRATION_AMBIGUOUS`). L'état est produit par le constat 1. | P0 (disponibilité) |
| 6 | Pas d'index pour compter les affectations actives d'une clé de rôle normalisée. | — |

Déjà correct sur la base, conservé et verrouillé par le banc :

- octroi d'un rôle archivé refusé (pré-contrôle `ROLE_ARCHIVED`) ;
- octroi concurrent d'un archivage en cours refusé : la garde de délégation S1 pose un `FOR SHARE` sur tout le
  catalogue et relit le rôle sous ce verrou (C-1, C-3, C-4 verts sur la base) ;
- révocation explicite : droits retirés immédiatement, y compris sur une session ouverte (rôles relus à chaque
  requête, SEC-AUTH-05) ;
- rôles système protégés (`SUPER_ADMIN`, `COUNTRY_ADMIN`, `SCHOOL_ADMIN`) : archivage refusé (403 `ROLE_PROTECTED`) ;
- réconciliation des rôles système au démarrage : un rôle système archivé reste archivé, un rôle personnalisé
  n'est jamais recréé (`systemRolesReconciliation`, `seedDefaultRolesIfEmpty` seulement sur catalogue vide).

## 2. Causes racines

- **CR-S3-1** : `archiveRole` met à jour le statut sans verrou, sans compter les affectations.
- **CR-S3-2** : le moteur de droits ne distingue pas « rôle archivé » de « rôle absent du catalogue » ; les droits
  viennent des grants (`role_module_permissions`), que l'archivage ne touche pas (et ne doit pas toucher : aucune
  cascade).
- **CR-S3-3** : l'inventaire du démarrage ne reconnaît que les entrées **actives** du catalogue.
- **CR-S3-4** (revue CTO, S3-FIX-01/02) : le moteur conférait des droits à toute clé non écartée, y compris une
  clé **sans entrée** au catalogue ou désignée par **plusieurs** entrées actives, et, catalogue illisible, à tous
  les rôles natifs (archivés compris).
- **CR-S3-5** (revue CTO, S3-FIX-03) : au démarrage, `mapLegacyRoleKeySql` résout un rôle **natif** (clé ou
  libellé) **avant** de consulter le catalogue : un rôle natif archivé était recréé en affectation active depuis
  `users.role` ou `secondaryRoles` (reproduit : Proviseur, rôle principal et secondaire).

## 3. Correctifs

| Correctif | Fichiers |
|---|---|
| Garde d'archivage transactionnelle : verrou `FOR UPDATE` de l'entrée, comptage dans PostgreSQL des affectations actives de clé équivalente (`somafrik_normalize_role_code`), tous établissements ; 409 `ROLE_HAS_ACTIVE_ASSIGNMENTS` (comptages seulement, aucun identifiant) ; refus audité (`ROLE_ARCHIVE_REFUSED`) hors transaction ; fail-closed 503 `ROLE_ASSIGNMENTS_UNAVAILABLE` (table, fonction, lecture, résultat incohérent, store sans garde). Aucune cascade. | `establishmentRolesService.js`, `establishmentRolesPgStore.js`, `establishmentRolesManagement.js`, `functionalRbacManagement.js` |
| Index partiel `idx_user_roles_active_normalized_key` (migration idempotente, exécutée au démarrage après la fonction de normalisation). | `migrations/20261230_user_roles_active_normalized_key_index.sql`, `userRolesSchema.js`, `postgresRepository.js` |
| Moteur (S3-R2, **S3-FIX-01/02**) : seul confère des droits un rôle système protégé ou un rôle reconnu par **exactement une** entrée active du catalogue ; archivé, inconnu, ambigu : aucun droit ; catalogue illisible (dépôt sans catalogue, méthode absente, erreur, réponse invalide) : rôles protégés seuls. Relu à chaque requête ; propagé à la portée S2. | `roleArchiveGuard.js` (`catalogRoleState`, `recognizedRoleKeys`), `functionalRbacService.js` |
| Mode mémoire : même règle (affectations relues dans le magasin des comptes ; source absente → 503). | `establishmentRolesMemoryStore.js`, `fallbackRepository.js` |
| Démarrage : rôle hérité ne désignant que des entrées archivées → ni blocage, ni backfill ; ambiguïté réelle toujours refusée. **S3-FIX-03** : clés natives archivées lues une fois (`ARCHIVED_NATIVE_ROLE_KEYS_SQL`) et neutralisées (NULL) dans la résolution de `users.role`, `secondaryRoles` et du seed déterministe (constantes, liste blanche, jamais un rôle protégé ; repli sûr par sous-requête si appelé sans liste). Périmètre `scopeSql` (SECURITY-TENANT-01) inchangé ; affectations révoquées : garde existante. | `userRolesSchema.js`, `postgresRepository.js` |
| Révocation d'un rôle archivé encore attribué (état antérieur à S3) : dérogation S1 ciblée, **arbitrage CTO du 30/12/2026** (voir §5). | `delegationGuard.js` |

Contrat de test aligné sur D2 : `userRolesMigration.pg.test.js` affirmait le blocage du démarrage pour un rôle
archivé (RC-06) ; il affirme désormais le démarrage sans aucune affectation créée (C-BOOT-1). Voir `EVIDENCE.md` §4.

## 4. Extraction depuis #1200 (D3)

| Élément de #1200 | S3 |
|---|---|
| `lockRoleForArchive`, `countActiveAssignmentsForRole`, `COUNT_ACTIVE_ROLE_ASSIGNMENTS_SQL`, `ROLE_ASSIGNMENT_PREREQUISITES_SQL` | Repris (même SQL, mêmes contrôles de cohérence). |
| Garde dans `archiveRole`, audit `ROLE_ARCHIVE_REFUSED`, codes d'erreur | Repris ; **durci** : store sans garde → 503 (#1200 archivait sans contrôle) ; contrôle du rôle protégé refait sous verrou. |
| Index partiel et son exécution au démarrage | Repris (fichier daté du lot S3, même DDL). |
| `listRoleCatalogStates` | Repris, réduit à l'état (sans `schoolAssignable`). |
| Fixture `establishmentRoles.pg.test.js` (fonction de normalisation) | Reprise. |
| `assertCatalogRoleStillGrantable`, `lockCatalogRoleForGrant` | **Non repris** : rattachés à C1 par le plan ; la sérialisation octroi / archivage est déjà assurée par S1 (prouvé). |
| `canonicalizeCustomRoleKeys`, `customRoleWebAccess`, `matrixGovernedRoleKeys`, admission Web, `equivalentRoleKeys`, `notAlreadyHeldEquivalentSql`, révocation des sessions à la révocation, fichiers Web | **Non repris** (C1 / A1). |

Propre à S3 (absent de #1200) : règle du moteur pour les rôles archivés **natifs** comme personnalisés, mode
mémoire, démarrage sur état archivé.

## 5. Arbitrage CTO rendu pendant S3 — révocation d'un rôle archivé

Constat : sur la branche, un rôle archivé alors qu'il était attribué (état produit par la base) ne conférait
plus aucun droit, mais restait **irrévocable** : la garde de délégation S1 exige que le rôle visé corresponde à
exactement une entrée active (`TARGET_UNRESOLVED`, 403 `PRIVILEGE_ESCALATION`). Modifier S1 relevant d'un
contrat existant, la question a été soumise au CTO, qui a retenu la **dérogation ciblée** :

- opération `revoke` seulement, sous verrou ; l'octroi est inchangé ;
- seulement si au moins une entrée du catalogue désigne le rôle et qu'aucune n'est active (même définition que le
  moteur, `isArchivedRoleKey`) ; un rôle inconnu ou ambigu reste refusé ;
- la comparaison des droits du rôle visé est sautée (il n'en confère aucun) ; tous les autres contrôles restent :
  acteur verrouillé et actif, rôles de l'acteur dans l'établissement, verrous des portées RBAC, établissement
  résolu par le moteur, au moins un rôle canonique porteur de droits, droit d'effectuer la révocation ; avant
  elle, `revokeRole` vérifie toujours l'accès au compte cible et la détention du rôle.

Banc : révocation par l'Admin School habilité (200) ; refus pour l'Admin School d'un autre établissement, un
compte sans droit de révocation, un rôle non détenu, sans aucune écriture. Bancs S1 et S1-BIS inchangés et verts.

## 6. Revue CTO indépendante — S3-FIX-01..04

| Point | Décision / constat | Correctif |
|---|---|---|
| S3-FIX-01 (P0) | D2 tranché : rôle inconnu ou ambigu ⇒ aucun droit (la règle provisoire de S2 ne devient pas permanente). | Moteur (§3). |
| S3-FIX-02 (P0) | Catalogue illisible : aucun droit aux rôles archivables ; rôles protégés : contrat testé. | Moteur (§3). |
| S3-FIX-03 (P0) | Rôle natif archivé recréé au démarrage (reproduit). | Démarrage (§3). |
| S3-FIX-04 (P0) | Échecs CI de `6bab29ab2` : aucune régression du moteur ; **fixtures non conformes** (voir ci-dessous). | Fixtures. |

Causes S3-FIX-04, par fichier (preuve : CI de `6bab29ab2`, rejeu local) :

| Fichier | Cause démontrée | Correction |
|---|---|---|
| `financeLiveRbac.http` (Finance F6), `financeReadiness.http`, `paginatedSchoolReads.http`, `schoolDashboardKpis.liveRbac.http`, `mobileSync{Classes,Assignments,Students,SchoolCourses,CourseSchedules}.http` | Rôles personnalisés (`F6_PAY`, `NAMED_ONLY`, `F8_PAY`, `PERF_PR3_STAFF`, `PERF_PR3_NONE`, `PERF_PR2_KPI`, `CUSTOM_ROLE`) attribués en SQL **sans entrée au catalogue** : état impossible par l'API (`assertGrantableRole` → `assertEstablishmentRoleAssignable`, sinon 400 `ROLE_UNKNOWN`) ; depuis D2, « rôle inconnu ». | Rôles déclarés comme par `POST /backoffice/rbac/roles` (`declareCatalogRoles` : `insertRole`, permissions de catalogue = jetons des droits déjà posés, aucun de plus). |
| `createTeacherIdentityFromUsers.pg` (LOT 3 parity), `userRoleLifecycle.pg` (Risk-targeted), `secRbacRevoke01.pg` | Dépôt de test sans catalogue (`getEstablishmentRolesStore` absent ; sans `createTxScope`, repli `{query, one, all}` de `delegationRepository`) : la garde S1 voit des rôles sans droit (`TARGET_UNRESOLVED`). En production, `PostgresRepository` fournit les deux. | `getEstablishmentRolesStore` et, à défaut, `createTxScope` du serveur. |

Présence et unicité : catalogue canonique amorcé par `repo.init()` (rôles système requis, réconciliation qui
refuse toute ambiguïté) + une entrée par rôle personnalisé déclaré (idempotente, refusée si le code existe déjà).
Un rôle non reconnu ou ambigu n'ayant aucun droit, les assertions positives (200 / 201 avec droits) de chaque
fixture prouvent la reconnaissance unique de ses rôles légitimes. Aucune assertion 200 / 201
remplacée ; aucun code du moteur modifié pour S3-FIX-04.

## 7. Points restant ouverts

1. **États historiques en production** : la base actuelle permettait d'archiver un rôle attribué (constat 1), et
   une clé personnalisée sans entrée au catalogue n'avait pas de voie applicative mais peut exister en données.
   Dès le déploiement, ces rôles ne confèrent plus de droit (D2) ; un archivé reste révocable (§5). Un compte dont
   c'était le seul rôle n'a plus de droit tant qu'un rôle reconnu ne lui est pas attribué. Réconciliation : C1,
   sans rétablissement automatique de permissions ; inventaire de production hors mandat.
2. Démarrage : la liste des rôles natifs archivés est lue juste avant le backfill, hors transaction commune ; un
   archivage concurrent de ce même instant ne peut concerner qu'un rôle sans affectation active (S3-R1).
