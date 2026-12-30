# RBAC-PROFILS-01 — S2 — Règles de sécurité et architecture (LOT C / LOT D)

## Règles

| Règle | Énoncé |
|---|---|
| S2-R1 | L'union des permissions des rôles actifs décide **si** l'opération est permise (`requirePermission` inchangé). |
| S2-R2 | La **portée** de l'opération est l'union des portées métier des seuls rôles actifs de l'établissement courant qui détiennent eux-mêmes une permission de la route (rôles porteurs). |
| S2-R3 | Aucun rôle porteur → refus (`OPERATION_SCOPE_DENY`, ou liste vide selon le contrat existant de la route). Résolution impossible (rôles ou permissions indisponibles) → refus. |
| S2-R4 | Aucune décision ne dépend du libellé, du rôle primaire, de l'ordre des rôles, du rôle Mobile choisi, des données du client ni des permissions, rôles ou affectations figées dans le JWT. |
| S2-R5 | Une lecture n'élargit jamais une écriture : une écriture est décidée par les porteurs de **son** action (Notes:CREATE ≠ Notes:UPDATE, confirmé par l'arbitrage CTO n°5 y compris en mono-rôle ; Élèves:UPDATE pour les pièces d'élève). |
| S2-R6 | Un rôle personnalisé n'apporte de portée que s'il est **porteur** (arbitrage CTO n°4) : portée établissement s'il est attribué dans l'établissement courant (relu en base), comme sur la base ; catalogue relu ambigu ou d'une autre portée que `school` → aucune portée ; catalogue illisible → refus. Non porteur → aucune portée. |
| S2-R7 | Les écritures sensibles revalident rôles, permissions et affectations dans la transaction d'écriture, sous verrous, dans l'ordre canonique : comptes → portées RBAC → lignes métier. |
| S2-R8 | La portée « enseignant » vient des affectations **vivantes** (`teacher_assignments` actives), jamais du jeton. |
| S2-R9 | Une pièce d'élève n'est accessible que si les porteurs du jeton documentaire requis couvrent l'élève. |
| S2-R10 | L'autorité de délégation S1 n'ajoute aucun droit d'exécution ; SEC-AUTH-05 est conservé : rôles révoqués → aucun droit ; compte historique sans `user_roles` → rôle de connexion. |

## Résolution canonique — `backend/lib/operationScope.js`

Ce n'est pas un moteur RBAC parallèle : les permissions de chaque rôle viennent du moteur existant
(`repository.resolveEffectivePermissions`, priorité établissement > pays > global), et la détention
d'une route est vérifiée par `RbacService.canAccess`.

1. **Rôles actifs admissibles** : `loadLiveRoleState` (SEC-AUTH-05) dans l'établissement vérifié
   (`principal.schoolId`, posé par SEC-AUTH-04). Révoqué ou indisponible → refus ; historique → rôle de connexion.
2. **Établissement courant** : celui de la session liée ; aucun `schoolId` / `classId` client n'est lu.
3. **Permissions effectives par rôle** : `resolveEffectivePermissions({ roleKeys: [rôle] })`, avec les surcharges du
   catalogue.
4. **Rôles porteurs** : `canAccess({ roleKeys: [rôle], permissions: rôle }, routeKey)`.
5. **Portées métier** : `delegationGuard.businessScopeOf(rôle)` (S1, inchangé) donne `establishment`,
   `assigned_classes` (affectations vivantes), `family` ou `self`. Rôle personnalisé porteur : catalogue
   `establishment_roles` relu (`listRoleCatalogScopeRows`) ; sans entrée ou entrée unique `school` →
   `establishment` ; entrées ambiguës ou autre portée → aucune ; lecture impossible → refus (S2-R6).
6. **Union** des portées des seuls porteurs → `principal.operationScope`, figée (`Object.freeze`), attachée par
   `requirePermission` aux routes de `OPERATION_SCOPED_ROUTE_KEYS`.

API exposée : `resolveOperationScope`, `operationScopeOf`, `scopeCoversClass`, `scopeForTokens`
(sous-portée des porteurs d'un jeton précis), `writeAuthority` (`establishment` / `assigned` /
`denied` / `fallback`), `teacherRestrictedByScope`, `revalidateOperationScopeInTransaction`,
`revalidateOncePerTransaction`.

## Écritures et concurrence

- **Notes** (`upsertGrade`) :
  - `revalidateOperationScopeInTransaction` prend `users … FOR SHARE` (un retrait de rôle, qui prend
    `FOR UPDATE`, attend), puis les verrous consultatifs partagés des portées RBAC des rôles (une écriture
    de matrice concurrente attend), puis relit la portée.
  - Les gardes d'affectation (`teacher_assignments … FOR SHARE`) sont préparées sans trancher
    l'autorisation, avant le verrou de la note, si le rôle Enseignant porte une écriture.
  - `gradeActionAuthority` choisit, sous le verrou de la note, la portée des seuls porteurs du jeton
    de l'action réelle (CREATE ou UPDATE). Les gardes préparées sont exigées uniquement sur
    le parcours Enseignant. `assertGradeActionScope` confirme cette décision avant écriture.
- **Évaluations** (`upsertEvaluationFromLegacy`) et **présences** (`upsertAttendance`, revalidation une
  fois par transaction) suivent la même revalidation.
- **Refus** : la transaction est annulée, aucune ligne métier n'est écrite (banc : empreinte des notes inchangée).

## Points d'application (LOT D)

| Module | Point d'application |
|---|---|
| `server.js` `requirePermission` | attache `operationScope` (routes listées, principaux d'établissement) |
| `classStudentsAuthz` | listes, classe, fiche directe, écritures de fiche, pièces (`documentTokenHoldersCoverStudent`) |
| `tenantScopeService.filterRows` | `filterByOperationScope` (notes, présences, évaluations, état BO) |
| `paginatedSchoolReads` | lectures v2 paginées |
| `mobileSyncScope` | `loadSyncCarrierScope` (porteurs par rôle) |
| `schoolDashboardKpis` | `scopeKpiAccess` (porteurs par module) |
| `presenceSchoolScope` | liste des présences |
| `evaluationGradeEntry` / `postgresRepository` | notes, évaluations, présences (gardes et revalidation) |
| `pedagogyService`, `courseScheduleReplacementsService` | planning, remplacements (`teacherRestrictedByScope`) |
| `server.js` cartes / documents | cartes, précontrôle de lot, pièces d'élève |

## Compatibilité

Sans `operationScope` (appelants internes hors HTTP, principaux plateforme), chaque point garde son
contrat historique. En multirôle sans portée, il refuse (`singleRoleCompatibilityScope` n'accepte qu'un
seul rôle). Admin Pays conserve ses compétences (`SCHOOL_WIDE_CLASS_READ_ROLES`) ; Superadmin reste
bloqué par `platformPersonalDataGuard`.
