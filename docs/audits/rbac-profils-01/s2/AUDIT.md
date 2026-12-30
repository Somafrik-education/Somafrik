# RBAC-PROFILS-01 — S2 — Audit (LOT A) : portée multirôle par permission et par rôle porteur

## 1. Références

| Élément | Valeur |
|---|---|
| Base du lot (develop au démarrage, après S1-BIS #1240) | `088f9098a4da90de2b7982d133015012871fc64a` |
| develop intégré par merge en cours de lot (#1179 / #1181, planning et affectations) | `e9511e5c02e497f25f17f8e6e3fafa1c6ee83701` |
| Branche | `fix/rbac-profils-01-s2-multirole-scope` |
| Défaut de référence | P0 S-03 (PR0) : Enseignant seul sans classe → 403 ; Comptable seul → 403 ; Enseignant + Comptable → 200 avec tous les élèves |

Décision appliquée (D5, CTO) : l'union des permissions des rôles actifs est conservée, mais la portée de
chaque opération est déterminée exclusivement par les rôles actifs qui détiennent effectivement la
permission nécessaire à cette opération, dans l'établissement courant.

## 2. Cause racine

Les décisions de portée ne dépendaient pas du rôle porteur de la permission, mais :

1. du **libellé du rôle primaire** (`principal.role === "Enseignant"`, `isTeacherRole(principal.role)`,
   `isTeacherPrincipal`) : un Enseignant + Comptable de primaire « Comptable » n'était plus traité comme
   enseignant, et un compte de primaire « Enseignant » perdait toute portée établissement légitime ;
2. de **listes de libellés « école entière »** (`SCHOOL_WIDE_STUDENT_READ_ROLES`, `SCHOOL_WIDE_CLASS_READ_ROLES`,
   `SCHOOL_WIDE` de la synchronisation Mobile) appliquées sans vérifier que le rôle listé détient la
   permission de l'opération ;
3. de **données figées du JWT** (`roleKeys`, affectations, classes) ou de l'état back-office en cache,
   au lieu des rôles et affectations vivants ;
4. de la **permission de lecture** pour des écritures (fiche élève PATCH/DELETE, documents élève),
   et d'une **portée de lecture** utilisée pour décider une écriture (notes).

Conséquence : la permission `Élèves:READ` du rôle Enseignant (portée « classes affectées ») était
exercée avec la portée « établissement » dès qu'un autre rôle, même sans `Élèves:READ` (Comptable), ou
le rôle primaire, faisait basculer le profil hors de la branche « enseignant ».

## 3. Cartographie des décisions de portée multirôle

Légende du risque (base) : **R** = élargissement reproduit en HTTP (RED), **P** = possible par surcharge ou
combinaison, **—** = pas d'élargissement.

| # | Chemin | Permission | Rôles porteurs natifs | Portée métier par rôle | Source des affectations | Isolement établissement | Risque base | Correction S2 |
|---|---|---|---|---|---|---|---|---|
| 1 | `GET /api/students` (liste), `GET /api/students/:id` (accès direct) | Élèves:READ | Admin School, Directeur, Proviseur, Préfet, Secrétaire, Surveillant (établissement) ; Enseignant (classes affectées) ; Parent / Élève (famille / soi) | ci-contre | JWT / état BO → **teacher_assignments vivantes** | `requireAuth` SEC-AUTH-04 + `tenantScopeService` | **R** (E1-3, E1-4, E1-6) | `operationScope` + `classStudentsAuthz` / `tenantScopeService.filterByOperationScope` |
| 2 | `PATCH` / `DELETE /api/students/:id` | Élèves:UPDATE / DELETE | rôles établissement | établissement | — | idem | **P** (portée de lecture utilisée pour l'écriture) | porteurs de l'action d'écriture (`authorizeStudentReadForPrincipal` sur la portée de la route) |
| 3 | `GET /api/classes`, `GET /api/classes/:classCode/students` | Classes:READ / Élèves:READ | établissement ; Enseignant (affectées) | ci-contre | idem | idem | **R** (E1-5) | `scopeSchoolClassesForPrincipal`, `scopeClassStudentsForPrincipal` |
| 4 | Inscriptions (`/students/:id/enrollments`, validate, assign-class, transfer, close) | Élèves:READ / UPDATE | établissement ; Enseignant (lecture) | ci-contre | idem | `enrollmentSchoolScope` | **R** (E1-6) | portée d'opération via `authorizeEnrollmentStudentOr404` |
| 5 | `GET /api/parents/relations` | Élèves:READ | établissement ; famille | ci-contre | liens contact ↔ élève | idem | **P** | `operationScope` |
| 6 | Notes : `GET /api/notes`, `/students/:id/notes`, `/v2/notes` | Notes:READ | établissement ; Enseignant (affectées) ; famille / soi | ci-contre | teacher_assignments | idem | **R** (E1-7) | `tenantScopeService`, `paginatedSchoolReads.resolveReadContext` |
| 7 | Notes : `POST /api/notes` (création, modification) | Notes:CREATE / UPDATE | Admin School, Directeur, Proviseur, Préfet (établissement) ; Enseignant (affectées) | ci-contre | teacher_assignments (FOR SHARE) | `upsertGrade` | **R** (E1-11 : écriture hors classe ; E4-11, E4-13 : pas de sérialisation) | `gradeWritePath`, `assertGradeActionScope`, revalidation en transaction |
| 8 | Évaluations : `GET /api/evaluations`, `POST`, `PATCH /api/evaluations/:id` | Notes:* (évaluations) | idem | idem | idem | idem | **R** (E1-7) | `listSchoolEvaluations` sur la portée ; `upsertEvaluationFromLegacy` revalidée |
| 9 | Présences : `GET /api/presences`, `/students/:id/presences`, `POST /api/presences` | Présences:* | établissement ; Enseignant (affectées) ; Surveillant | ci-contre | teacher_assignments | `presenceSchoolScope` | **R** (E1-7) | `presenceListStaysStudentScoped`, `teacherHasActiveAssignmentForClassId` (`writeAuthority`), revalidation |
| 10 | Bulletin : `/students/:id/report`, `report.pdf` | Élèves:READ / Notes:READ | idem | idem | idem | idem | **P** | `operationScope` (fiche élève autorisée) |
| 11 | Synchronisation Mobile L1 : `/mobile-sync/l1/students`, `/classes` | Élèves:READ / Classes:READ | idem | idem | teacher_assignments | `mobileSyncScope` | **R** (E1-8) | `loadSyncCarrierScope` par rôle porteur |
| 12 | Tableau de bord : `/dashboard/school-kpis` | Élèves / Classes / Enseignants / Paiements / Présences / Documents :READ | par module | par module | teacher_assignments | `schoolDashboardKpis` | **R** (E1-9) | `scopeKpiAccess` (porteurs par module) |
| 13 | Documents élève : liste, fichier, dépôt, vérification, archivage | Élèves:* + Documents:* | Documents:* : rôles établissement ; Enseignant : Documents:READ | ci-contre | — | service + `enrollmentSchoolScope` | **P** (E4-14 : portée Élèves d'un rôle sans Documents) ; écriture sous clé de lecture | arbitrage CTO n°1 + porteurs du jeton Documents |
| 14 | Cartes élève : `GET /students/:id/cards`, précontrôle de lot par classe | Élèves:READ | établissement ; Enseignant | ci-contre | teacher_assignments | `studentCardsHttpScope` (école) | **R** (E7-2, aussi mono-rôle Enseignant) | arbitrage CTO n°2 |
| 15 | Planning : `GET /course-schedules` (dont `course-options`), remplacements et options | Planning de cours:READ / Remplacements:* | Admin School, Préfet (établissement) ; Enseignant (ses cours) | ci-contre | teacher_assignments / school_courses | `planningSchoolScope` | **R** (E7-3, y compris primaire Enseignant) | arbitrage CTO n°3 (`teacherRestrictedByScope`) |
| 16 | Appel par carte (`studentCardRollCall.resolveRollCallScope`) | Présences:CREATE / UPDATE | idem | par rôle (déjà) | teacher_assignments | oui | — | inchangé (déjà par rôle porteur) |
| 17 | Vérification de carte (`studentCardVerification`) | Élèves:READ / Présences | idem | restreint dès qu'un rôle TEACHER est présent | teacher_assignments | oui | — (plus strict que D5) | inchangé ; risque résiduel « plus strict » documenté |
| 18 | Progression pédagogique (`pedagogicalProgressAccess`) | Progression | par rôle | par rôle (déjà) | teacher_assignments | oui | — (rôle personnalisé traité « staff » : non exécutable, rôles personnalisés non admissibles seuls) | inchangé, documenté |
| 19 | Export de données (`data-export`) | libellé Admin School + permission | Admin School | établissement | — | oui | — | inchangé |
| 20 | Messagerie (`communicationsMessagesService.classifyActor`) | Communication | classification restrictive | — | — | oui | — | inchangé |
| 21 | Menus back-office (`backOfficeAccessService` l. 439) | affichage | — | — | — | — | — (UI seulement) | inchangé |
| 22 | `teacherNotesWriteAccess.assertBackOfficeWriter` | — | — | — | — | — | — (code mort, aucun appelant) | inchangé |
| 23 | `fallbackRepository` (moteur mémoire) | — | — | — | état BO | — | — (hors production PostgreSQL) | `filterRows` suit la même portée d'opération quand elle est présente |
| 24 | Paiements / finance | Paiements:* (relues en direct) | Comptable, Admin School… | établissement | — | `financeLiveRbac` | — | inchangé |

### Constats hors portée multirôle (consignés)

- **Vérification de carte** : restreinte aux classes affectées dès qu'un rôle TEACHER est présent, même
  si un autre rôle porte la lecture établissement (plus strict que D5, aucun élargissement).
- **Rôles personnalisés** : non admissibles seuls en connexion (Web/Mobile). Portée selon l'arbitrage
  CTO n°4 : porteur → établissement ; non porteur → aucune (banc E3, test `operationScope.customRole`).
  Un rôle créé par l'API RBAC ne reçoit ses droits fonctionnels du moteur canonique que par
  `role_module_permissions` (surcharge RBAC) : sans elle il ne porte rien (comportement existant du
  moteur, inchangé, hors S2).
- **Surveillant seul** : non admis sur le Web (refus d'admission constaté, non ouvert) ; combinaison
  Enseignant + Surveillant exercée par la session Mobile « teacher ».

## 4. Conflits contrat / D5 soumis à arbitrage CTO

| n° | Conflit | Décision CTO | Mise en œuvre |
|---|---|---|---|
| 1 | Documents élève : vérification / archivage (et dépôt, même règle) protégés par la clé de **lecture** `GET /api/students/:id` | Exiger Élèves:UPDATE en S2 | routes sous `PATCH /api/students/:id` ; portée des porteurs de l'action ; en complément, porteurs du jeton `Documents:*` |
| 2 | Cartes élève : aucune portée enseignant (préexistant, aussi mono-rôle) | Appliquer D5 en S2 | `GET /api/students/:id/cards` et précontrôle de lot dans la portée d'opération |
| 3 | Planning / remplacements filtrés par le libellé primaire | Corriger en S2 | `teacherRestrictedByScope` dans `pedagogyService` et `courseScheduleReplacementsService` |
| 5 | Saisie de note `POST /api/notes` (route : `Notes:CREATE` ou `Notes:UPDATE`) : le contrat `verify-pedagogy-management` exigeait qu'un Admin School mono-rôle (natif `Notes:UPDATE` sans `Notes:CREATE`) crée une note ; S2-R5 exige l'action précise (constaté en CI) | Action précise (strict) | première saisie = `Notes:CREATE`, modification = `Notes:UPDATE`, portée par les seuls rôles détenteurs ; contrats ajustés (`verify-pedagogy-management`, `verify-sync-end-to-end`) : l'Admin School sans `Notes:CREATE` est refusé (403, aucune écriture), la saisie de contrôle (tenant, chaîne de synchronisation) passe par le Préfet (`Notes:CREATE`) |
| 4 | Rôle personnalisé porteur d'`Élèves:READ` : les contrats existants FIX-01 (notes administratives), CARTE-PHOTO-02 (photo), PERF-PR2 (indicateurs live) et PERF-PR3 (lectures paginées) exigent la lecture de l'établissement ; la première implémentation S2 ne lui donnait aucune portée (constaté en CI) | Établissement | `customRoleScope` dans `operationScope` (S2-R6). Conséquence D5 assumée : Enseignant + rôle personnalisé porteur lit l'établissement (base : A1 sur Mobile, 403 sur le Web) |

Précision n°1 : sur la base, vérification et archivage étaient déjà refusés à l'Enseignant par le service
(`assertDocumentRight` exige `Documents:UPDATE`) ; le dépôt répondait 500 sur corps vide (erreur
technique, jamais une preuve). L'arbitrage aligne la garde de route sur l'écriture. Le défaut réel trouvé
pendant l'audit est l'élargissement de `Documents:READ` par la portée `Élèves:READ` d'un autre rôle
(E4-14, RED sur la base).

## 5. Autres écarts de comportement assumés

- **Auteur d'une note sur le chemin établissement** : sans clé enseignant explicite, l'acteur devient
  l'auteur si son propre rôle Enseignant porte l'écriture et l'affecte au cours ; sinon 409
  `GRADE_TEACHER_UNRESOLVED` (contrat admin/direction inchangé). Sur la base, Enseignant + Préfet ou
  Enseignant + Comptable de primaire non enseignant recevait 409 dans sa propre classe ; le résultat
  dépendait de l'ordre des rôles.
- **Indicateurs du tableau de bord** : un module porté seulement par l'Enseignant est limité à ses
  classes s'il n'existe aucun module de portée établissement ; sinon il est omis (refus par défaut).
  Exemple Enseignant + Comptable : `students` = `null` au lieu de 4 (base).
- **Indicateurs, appel interne** : la portée par rôle porteur est activée par la route HTTP
  (`carrierScopes`) ; un appel direct du service sans cette option garde le contrat existant (test
  unitaire de base inchangé). Seule la route HTTP appelle ce service.
- **Fixtures de tests existants** (assertions inchangées) : `studentEnrollmentC18`,
  `studentAdministrativeNotes` et `studentAccessCards` donnent à l'Enseignant une affectation vivante
  (`teacher_assignments`) au lieu de la seule affectation déclarée dans le JWT ; `studentAccessCards`
  ajoute le contrôle négatif de l'arbitrage n°2 (élève hors de ses classes → 404). Référence
  `MONO-T1-RBAC-MATRIX.json` régénérée : exactement les 6 cellules de l'arbitrage n°1 ; inventaire
  `MONO-T1-ROUTES` régénéré (clés de route des pièces, numéros de ligne).
- **Dépôt mémoire** (`SOMAFRIK_DB_REQUIRED=false`, scripts `verify-*` en mémoire) : les affectations
  vivantes sont lues dans l'état mémoire, qui y fait foi (`listLiveTeacherClassAssignmentsForSync`,
  établissement vérifié par son code contre l'identifiant, incohérence → refus). Un compte de démonstration
  sans identifiant d'établissement canonique n'a que son code, vérifié par SECURITY-TENANT-01 (inchangé) :
  en mémoire seulement, le résolveur prend l'identifiant de l'établissement de ce code. PostgreSQL :
  inchangé (identifiant canonique toujours posé par `requireAuth`, absence → refus). Constaté en CI
  (`verify-class-student-enrollment`, lecture après refresh).
- **Synchronisation Mobile L1** : contrat existant conservé, plus restrictif que l'arbitrage n°4 : un rôle
  personnalisé, même porteur, n'ouvre aucune donnée synchronisée (`scopeKind=none`, contrats
  `verify:mobile-sync-l1-students` et `verify:classes-management`). L'arbitrage n°4 ne vise que les
  lectures HTTP en conflit (FIX-01, CARTE-PHOTO-02, PERF-PR2, PERF-PR3) ; aucun élargissement de la sync.
- **Garde statique** `scripts/verify-notes-p1-teacher-runtime.js` : l'assertion sur
  `isTeacherPrincipal(principal)` (libellé primaire, cause racine) est remplacée par
  `gradeActionPath(principal, existing) === "assigned"` (action réelle, revue CTO S2-FIX-01), avec deux
  assertions supplémentaires (revalidation en transaction, action revérifiée sous verrou).

## 6. Revue CTO indépendante (S2-FIX-01 à S2-FIX-04)

Base de la revue : `cf4279e9f`. Preuves : banc S2, groupe **E8** (HTTP réel, PostgreSQL jetable), et
`backend/lib/rbacProfilsS2ReviewFixes.test.js` ; RED rejoué sur `cf4279e9f` et sur la base
`088f9098a` (EVIDENCE §1 bis).

| Point | Cause | Correctif | Preuve RED → GREEN |
|---|---|---|---|
| S2-FIX-01 (P1, régression S2) | `gradeWritePath` choisissait le parcours **avant** de connaître l'action : dès que l'Enseignant détenait CREATE ou UPDATE, les gardes d'affectation s'appliquaient, même pour une action détenue par un autre rôle avec la portée établissement | gardes d'affectation **préparées** sans trancher (`teacher_assignments … FOR SHARE`), puis verrou de la note (action réelle), puis `gradeActionAuthority(principal, existing)` : seuls les détenteurs de l'action réelle décident ; ordre des verrous comptes → portées RBAC → affectations → note (commit `3c80855ea`, fusionné) ; aucun détenteur → refus par `assertGradeActionScope`, avant écriture, après la résolution de l'auteur (contrat MONO-T1 `notesPresences` : 409 `GRADE_TEACHER_UNRESOLVED` conservé) | E8-1 (UPDATE établissement en A2) : 403 → 201 ; E8-3b (permutation inverse, CREATE établissement en A2) : 403 → 201 ; E8-2, E8-3c (action détenue par le seul Enseignant hors classe) refusées sans écriture ; contrôles positifs E8-3, E8-3d |
| S2-FIX-02 (P0 potentiel) | `documentTokenHoldersCoverStudent` rendait `true` sans détenteur de portée valide ; le service ne vérifiait ensuite que l'union des permissions. Un jeton `Documents:READ` porté par un rôle sans portée résolue (catalogue d'une autre portée) suffisait, la portée venant d'un autre rôle porteur d'`Élèves:READ` — exactement le défaut D5 | refus explicite sans détenteur couvrant l'élève ; si aucun rôle actif ne détient le jeton, la route rend le refus existant du service (403 `STUDENT_DOC_DENIED`) avant tout accès | E8-7 : Préfet (sans Documents:READ) + rôle personnalisé hors portée détenteur de Documents:READ : pièces de A2 200 → 403 `OPERATION_SCOPE_DENY` ; contrôles positifs avant et après nettoyage |
| S2-FIX-03 (P0, **préexistant sur develop, exploitation démontrée**) | dans `upsertGrade`, si la recherche canonique (établissement + évaluation + élève) ne trouvait rien, la note était cherchée par le seul UUID fourni par le client, sans aucun filtre, puis réécrite (score, évaluation, classe, matière, enseignant) : un Enseignant de l'école A réécrivait une note de l'école B, ou celle d'un autre élève de son établissement | recherche par UUID bornée à l'établissement de l'évaluation ; une note trouvée ainsi n'est jamais la cible (sinon trouvée par la recherche canonique) → 409 `GRADE_TARGET_MISMATCH`, sans écriture ; hors établissement → identifiant ignoré, saisie de la note ciblée (aucune fuite d'existence) | E8-4 (même établissement, autre élève) : 201 et note de A2 déplacée → 409, note intacte. E8-5 (note de l'école B) : 201 et note de B réécrite (base **et** `cf4279e9f`) → 201 sur la seule note A1 ciblée, note de B intacte |
| S2-FIX-04 (P1) | `FallbackRepository.upsertGrade` (mode mémoire, atteint par `POST /api/notes` quand le moteur est `memory`) ne distinguait ni CREATE / UPDATE ni les porteurs, n'appliquait aucune garde d'affectation, et retrouvait la note par le seul identifiant client | même règle qu'en PostgreSQL : cible = élève + évaluation (une seconde saisie est une modification) ; identifiant désignant une autre note → 409 ; `gradeActionPath` ; parcours Enseignant → évaluation de l'établissement de la session, classe dans les affectations vivantes, élève de cette classe ; sans portée vivante → refus explicite | unitaires `rbacProfilsS2ReviewFixes` (5 cas mémoire) : RED sur `cf4279e9f` (écritures acceptées, doublon au lieu d'une modification), GREEN au HEAD |

### Rôle personnalisé sans entrée de catalogue — justification (demandée par la revue)

Règle appliquée (S2-R6, `customRoleScope`) : un rôle personnalisé **porteur** sans **aucune** entrée de
catalogue (`establishment_roles`, tous statuts confondus) a la portée établissement.

1. **Aucune voie d'attribution applicative** : l'API n'attribue un rôle non natif qu'à travers
   `assertEstablishmentRoleAssignable` (entrée de catalogue active exigée, sinon 400 `ROLE_UNKNOWN`) ; un
   rôle créé par l'API reçoit une entrée de catalogue (E3, vérifié). Un rôle sans entrée ne peut donc venir
   que de données antérieures au catalogue (migration `20260816_establishment_roles_canonical`) ou
   d'écritures directes en base (fixtures PERF-PR2 / PERF-PR3).
2. **Borné à l'établissement courant** : le rôle est relu dans `user_roles` de l'établissement vérifié
   (SEC-AUTH-04 / SEC-AUTH-05, SECURITY-TENANT-01 inchangé) ; jamais pays, jamais plateforme (clés
   plateforme écartées), jamais une autre école.
3. **Il doit porter la permission** : ses droits viennent du moteur canonique (`role_module_permissions`,
   priorité établissement > pays > global) ; le moteur l'accepte déjà sur la base
   (`applyEstablishmentCatalogFailClosed` conserve un rôle sans entrée). S2 ne change pas le moteur ;
   refuser toute portée créerait une divergence moteur / portée.
4. **Comportement de la base conservé** : sur la base, ce rôle (non enseignant) lit l'établissement ; les
   contrats PERF-PR2 (indicateurs) et PERF-PR3 (lectures paginées) l'exigent. Aucun élargissement par S2.
5. **Durci par la revue** : une entrée **inactive** (rôle désactivé) n'est plus confondue avec une
   absence d'entrée → aucune portée (fail-closed ; unitaire `operationScope.customRole`, RED sur
   `cf4279e9f`). Entrée ambiguë ou d'une autre portée que `school` → aucune portée ; catalogue illisible →
   refus.

Risque résiduel : un rôle historique sans entrée, s'il en existe en production, garde la portée
établissement qu'il avait déjà. L'inventaire de ces rôles (requête en lecture seule sur `user_roles` sans
entrée `establishment_roles`) relève d'une intervention en production, hors mandat : à arbitrer.

Synchronisation Mobile plus restrictive pour les rôles personnalisés : acceptée provisoirement par la
revue, à traiter ultérieurement (aucun changement en S2).

