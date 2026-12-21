# PEDAGO-PROGRESSION-01 — LOT 0 — Audit architectural et fonctionnel

> **Statut : AUDIT ONLY — DRAFT — NO MERGE.**
> Documentation uniquement : aucun code applicatif, aucune migration, aucune table, aucune donnée, aucune permission modifiés.
> Environnement Démo publique hors périmètre. Attente du GO CTO avant toute implémentation.

| Élément | Valeur |
|---|---|
| Dépôt | `Somafrik-education/Somafrik` |
| Branche auditée | `develop` |
| **SHA exact audité** | **`0b270c7ffc2653f9bef71d045606d14be45b996f`** (`fix(mobile): update cross-spawn to 7.1.2 (#1223) (#1224)`) |
| Date | 16/12/2026 |
| Méthode | Lecture statique du dépôt (schémas, migrations, services, routes, écrans Web/Mobile, workflows CI), lecture des issues/PR ouvertes. Aucune exécution contre une base réelle. |

---

## 0. Synthèse exécutive

1. **Aucun module existant** de table des matières, cahier de textes, journal de classe ou progression de programme : recherche exhaustive (`cahier`, `syllabus`, `chapter`, `curriculum`, `lesson`, `progression`, `journal de classe`) sans résultat applicatif. Le module est **entièrement additif** ; il n'y a pas d'entité à dédupliquer.
2. **Ancre canonique disponible : `school_courses`** (école × classe × matière, `status active|archived`, unicité active `(school_id, class_id, subject_id)`). L'année scolaire est portée par `classes.academic_year_id` (pas de colonne année sur `school_courses`).
3. **Infrastructure de notifications réutilisable telle quelle** : outbox PostgreSQL `communication_event_outbox` (clé `event_key UNIQUE`, `ON CONFLICT DO NOTHING`, insertion par trigger **dans la transaction métier** → visible seulement après COMMIT), worker, `communication_notifications` + `notification_recipients` (PK `(notification_id, user_id)` = déduplication par destinataire), fan-out PUSH/EMAIL `communication_channel_deliveries`, préférences établissement `school_notification_settings` et utilisateur `user_communication_preferences`, push Expo. **Aucun second système à créer.**
4. **RBAC réutilisable** : matrice `role_module_permissions` (rôle × portée × module × CRUD) + catalogue `functional_modules`. Le précédent `roll_call` (NFC-ROLES-ACCESS-01) montre le patron pour un droit métier non-CRUD : **un module fonctionnel dédié, aucun droit par défaut**. C'est le patron recommandé pour la validation paramétrable.
5. **Dépendances réelles, aucune bloquante pour PR 1** : (a) SECURITY-TENANT-01 LOT 1 (#1215/#1211) — les index `UNIQUE (school_id, id)` sur `classes`, `school_courses`, `academic_years` n'existent pas encore, donc pas de FK composite tenant possible vers ces tables aujourd'hui ; (b) #1179/#1181 — des affectations sans `school_courses` existent : un cours non matérialisé n'aura pas de table des matières ; (c) #1025 MONO — risque de conflit sur `backend/server.js`.
6. **Recommandations clés** : méthode de calcul **A (pondération égale par chapitre) par défaut**, C (poids pédagogique) en option ; parents et élèves voient **la progression validée en principal et la progression déclarée en secondaire, explicitement libellée** ; notifications début/fin uniquement, jamais sur variation de pourcentage ; **3 PR d'implémentation** (au lieu de 4).

---

## 1. SHA exact de develop

`0b270c7ffc2653f9bef71d045606d14be45b996f` — vérifié par `git rev-parse origin/develop` après `git fetch`. Toute PR d'implémentation devra re-vérifier ce point de départ ; le diff CTO indépendant porte sur le HEAD exact de chaque PR contre `develop`.

---

## 2. Inventaire des fonctionnalités existantes

| Domaine | Existe ? | Constat |
|---|---|---|
| Table des matières / chapitres / programme | **Non** | Aucune table, route, écran. |
| Cahier de textes / journal de classe | **Non** | Seule occurrence « cahier » : un texte de test et un texte marketing. |
| Cours canoniques | Oui | `school_courses` (LOT 5). |
| Matières (+ sous-matières) | Oui | `subjects` + `parent_subject_id` (BULLETIN-MODEL-01, 20261103). **À ne pas confondre** avec les sous-chapitres. |
| Classes / années / périodes | Oui | `classes`, `academic_years`, `terms`. |
| Affectations enseignants | Oui | `teacher_assignments` (+ `assignment_role`, unicité active), `class_head_teachers`, `school_courses.teacher_id`. |
| Remplacements | Oui (par occurrence) | `course_schedule_replacements` (Planning V2) : remplacement **d'une séance**, pas d'un cours. |
| Inscriptions élèves | Oui | `enrollments` (UNIQUE `(student_id, academic_year_id)`). |
| Relations parent–enfant | Oui | `contacts.user_id` → `contact_relations(parent_student, active)` → `students`. Autorité fail-closed : `backend/lib/parentScope.js`. |
| RBAC | Oui | `role_module_permissions`, `functional_modules`, `establishment_roles(+display_label)`, `establishment_role_permissions`, `user_roles`. |
| Paramètres établissement | Oui | `school_settings` (flags booléens par colonne). |
| Paramètres **par classe** | **Non** | Aucune table de configuration par classe. |
| Notifications | Oui | Domaine C4 (voir §10). |
| Journal d'activité technique | Oui | `audit_logs` via `AuditService.record(req, action, entityType, entityId, meta)`. |
| Idempotence HTTP | Oui | `idempotency_keys` + `IdempotencyService` / `withIdempotency` ; Mobile envoie `Idempotency-Key` (`Mobile/src/services/httpClient.ts`). |
| File hors ligne Mobile | Oui | `Mobile/src/lib/outbox.ts` + `OutboxRuntime.tsx` (notes, présences, messages) ; cache L1 SQLCipher `Mobile/src/offline/l1`. |

---

## 3. Cartographie des composants et chemins de fichiers

### 3.1 Backend — données

| Composant | Table(s) PostgreSQL | Fichier(s) | Réutilisable | Manquant |
|---|---|---|---|---|
| Cours canonique | `school_courses` | `backend/db/pedagogySchema.js`, `backend/db/schoolCoursesRepository.js`, `backend/db/pedagogyPgStore.js` | Ancre FK de la table des matières ; `status archived` | `academic_year_id` dénormalisé ; `UNIQUE (school_id, id)` |
| Matières | `subjects` | `backend/db/schema.sql`, `subjectHierarchySchema.js`, `subjectHierarchyPgStore.js` | Libellé matière, hiérarchie | — |
| Classes | `classes` | `schema.sql`, `classesRepository.js`, `backend/lib/canonicalClassHttp.js` | `academic_year_id`, `status` | Config par classe ; `UNIQUE (school_id, id)` |
| Années scolaires | `academic_years`, `terms` | `schema.sql`, `backend/lib/academicYearSchoolScope.js` | `is_current`, `status` | — |
| Affectations | `teacher_assignments`, `class_head_teachers` | `schema.sql`, `teacherAssignmentsRepository.js`, `classHeadTeachersRepository.js`, `pedagogyPgStore.findActiveTeacherAssignment` | Règle « enseignant affecté » = `school_courses.teacher_id` **OU** affectation active (classe, matière) — `pedagogyPgStore.js` l. 433-445 | — |
| Inscriptions | `enrollments` | `schema.sql`, `enrollmentC18Schema.js`, `classStudentsRepository.js` | Périmètre élève | — |
| Parent–enfant | `contacts`, `contact_relations` | `backend/db/clientsSchema.js`, `clientsPgStore.js` (`listParentUserIdsForStudent` l. 841, `listClassParentUserIds` l. 1571, `listClassStudentUserIds` l. 1548), `backend/lib/parentScope.js`, `parentChildren.js`, `parentNotesScope.js` | Requêtes tenant fail-closed | Variante « parents de la classe **avec liste des enfants** » (voir §10.5) |
| RBAC | `functional_modules`, `role_module_permissions`, `establishment_roles`, `establishment_role_permissions`, `user_roles` | `backend/db/migrations/20260823_functional_rbac_canonical.sql`, `backend/lib/functionalModulesCatalog.js`, `functionalRbacService.js`, `functionalRbacResolution.js`, `canonicalSystemRoles.js`, `backend/services/rbacService.js`, `coursesRbacPolicy.js` (patron `routePermissions`) | Modules `Module:ACTION`, portée `school`, fail-closed | 2 nouveaux modules (§5) |
| Paramètres établissement | `school_settings` | `schoolSettingsSchema.js`, `schoolSettingsPgStore.js`, migrations `20261005/20261021/20261109_school_settings_*` | Patron « flag FALSE par défaut » | Flag maître du module |
| Notifications | `communication_event_outbox`, `communication_notifications`, `notification_recipients`, `communication_channel_deliveries`, `school_notification_settings`, `user_communication_preferences`, `mobile_push_devices`, `mobile_push_receipts` | `backend/db/communicationsNotificationsSchema.js`, `backend/lib/communicationsNotificationsService.js` (`eventSpec` l. 592), `communicationsNotificationsWorker.js`, `communicationChannelFanout.js`, `schoolNotificationPolicy.js` (mapping l. 51-57), `communicationsPreferences.js`, `communicationsNavigationTargets.js`, `expoPushService.js`, `expoPushReceiptsWorker.js` | Tout | 2 à 4 `event_key`, 1 producteur outbox, 1 branche `eventSpec`, 1 cible de navigation |
| Journal technique | `audit_logs` | `backend/services/auditService.js` | Historisation technique des décisions | — |
| Plateforme (Superadmin) | `notifications` (plateforme), `platformPersonalDataDeny.js`, `allPrivilegesSchoolDomainDeny.js` | — | Patron de refus d'accès aux données d'école pour le Superadmin | Ajout des nouvelles routes à la liste de refus |

### 3.2 Backend — routes existantes pertinentes (`backend/server.js`, 8 327 lignes)

| Route | Usage pour ce module |
|---|---|
| `GET /api/courses`, `GET /api/course-schedules?projection=course-options` | Liste des cours ; la projection `course-options` est **déjà** le point d'entrée « mes cours » enseignant. |
| `GET/PATCH /api/school-settings` | Flag maître établissement. |
| `GET /api/students/:id/notes`, `/presences`, `GET /api/notes?studentId=` | Patron d'accès Parent/Élève (`assertParentNotesStudentAccess`, `resolveAuthorizedStudentForPrincipal`). |
| `GET/PUT /api/me/communication-preferences`, `GET/PATCH/PUT /api/backoffice/establishments/:schoolCode/notification-settings` | Préférences de notification. |
| `GET /api/backoffice/rbac/*`, `PATCH /api/backoffice/rbac/permissions` | Paramétrage des droits (déjà générique sur `functional_modules`). |
| `GET /api/dashboard/school-kpis`, `/school-activities` | Point d'intégration éventuel d'un indicateur (sans refonte). |
| `GET /api/audit` | Historique technique. |

### 3.3 Web (`web/src`)

| Écran / composant existant | Réutilisation |
|---|---|
| `pages/ParentDashboardPage.tsx` (sélecteur d'enfant, `parentLinkedStudents`, `formatParentClassLabel`) | Ajouter une carte « Journal de classe » ; réutiliser le sélecteur d'enfant. |
| `pages/GradesEvaluationsPage.tsx`, `pages/PresencesPage.tsx` (tests `*.parentIsolation.test.tsx`) | Patron d'isolation Parent. |
| `pages/NotificationsPage.tsx`, `lib/notificationNavigation.ts` | Ajout d'une cible `pedagogical_progress`. |
| `pages/PermissionsPage.tsx` | Les nouveaux modules apparaissent automatiquement via le catalogue. |
| `pages/parametres/*`, `pages/ConfigurationPage.tsx` | Écran d'activation par classe. |
| `components/layout/Sidebar.tsx`, `useVisibleNavItems.ts`, `lib/domainPermissions.ts`, `components/PermissionRoute.tsx` | Entrées de navigation conditionnées aux droits. |
| `components/ui/*` (Card, Badge, DataTable, Modal, ConfirmDialog, PromptDialog), `components/dashboard/SchoolDashboardSecondaryWidgets.tsx` (barre de progression existante) | Composants graphiques. |

### 3.4 Mobile natif Expo (`Mobile/src`)

| Écran / composant existant | Réutilisation |
|---|---|
| `navigation/AppNavigator.tsx`, `BottomTabsNavigator.tsx`, `roleTabCatalog.ts` (max 4 onglets métier), `RoleNavigationDrawer.tsx`, `domain/security/permissions.ts` (`canReadRoute`) | Ajout de routes ; **pas d'onglet supplémentaire** (limite de 4) → entrée par le tiroir et l'accueil. |
| `components/StudentSwitcher.tsx` | Sélection d'enfant Parent. |
| `screens/InternalNotificationsScreen.tsx`, `lib/pushNotificationDestinations.ts`, `components/PushNotificationsRuntime.tsx` | Destination push `pedagogical_progress`. |
| `lib/outbox.ts`, `components/OutboxRuntime.tsx`, `services/httpClient.ts` (`Idempotency-Key`) | Mise à jour de progression hors ligne (voir §14, cas 14). |
| `offline/l1/*` | Lecture hors ligne du journal (option, PR ultérieure). |
| `components/ExpandableEntityCard.tsx`, `StatusBadge.tsx`, `QueryStateView.tsx`, `ScreenScrollView.tsx`, `ChoiceChips.tsx` | Composants graphiques. |
| `screens/TeacherGradesScreen.tsx`, `ClassesScreen.tsx`, `StudentNotesScreen.tsx` | Patrons d'écran enseignant / parent. |

### 3.5 CI (`.github/workflows`)

`pr-gates.yml` (Scope → Quality : lint, typecheck, build, contrat Parent E2E ; Secrets ; Core tests + shards PG), `ci.yml`, `security.yml`, `rbac-http-live.yml`, `communications-c4.yml`, `mobile-push-n1.yml`, `tenant-revalidation.yml`. `merge-authorization.yml` (R15) est **suspendu** (GOV-PAUSE-02) : la barrière reste l'approbation CTO du dernier push. Un futur workflow ciblé `pedago-progression.yml` est proposé en §17 (calqué sur `communications-c4.yml`).

---

## 4. Schéma relationnel proposé

### 4.1 Principes

- **PostgreSQL source canonique**, aucune lecture/écriture de `backoffice_state` (BackOffice legacy).
- **Additif uniquement** : nouvelles tables + 1 colonne `school_settings` + élargissement de 2 CHECK de `school_notification_settings`. Aucune colonne existante modifiée, aucune donnée réécrite.
- **Chaque table porte `school_id NOT NULL`**. Isolation tenant garantie : (1) par les requêtes (jointures sur `school_id`, patron `clientsPgStore`), (2) par FK composites **internes au module** (`(school_id, id)` des tables nouvelles), (3) par un trigger `BEFORE INSERT OR UPDATE` qui vérifie la cohérence `school_id` avec `school_courses`/`classes` tant que les index `UNIQUE (school_id, id)` de SECURITY-TENANT-01 LOT 1 ne sont pas livrés (voir Q-CTO 3).
- **Historique protégé** : tables d'événements append-only (trigger refusant `UPDATE`/`DELETE`), suppression logique (`archived_at`) pour les chapitres.

### 4.2 Entités (noms indicatifs)

```
schools 1─* pedago_class_settings *─1 classes (classe → academic_year)
                                     │
school_courses 1─* pedago_programs (versionné, 1 actif par cours)
                        │
                        1─* pedago_chapters (arbre 2 niveaux : chapitre / sous-chapitre)
                                 │
                                 1─* pedago_progress_events (append-only : journal + source)
                                 1─* pedago_validation_decisions (append-only)
communication_event_outbox ◄── trigger sur pedago_progress_events (événements notifiables)
```

**`pedago_class_settings`** — activation par classe (et donc par année, la classe étant annuelle)
- `id UUID PK`, `school_id UUID NOT NULL → schools`, `class_id UUID NOT NULL → classes`
- `enabled BOOLEAN NOT NULL DEFAULT FALSE`, `weighting_method TEXT NOT NULL DEFAULT 'equal' CHECK (IN ('equal','hours','weight'))`
- `self_validation_allowed BOOLEAN NOT NULL DEFAULT FALSE`, `parent_visibility TEXT NOT NULL DEFAULT 'validated_and_declared' CHECK (IN ('validated_only','validated_and_declared'))`
- `enabled_at`, `enabled_by`, `disabled_at`, `disabled_by`, `version INTEGER NOT NULL DEFAULT 1`, `created_at`, `updated_at`
- `UNIQUE (school_id, class_id)`. **Absence de ligne = module inactif** → classes existantes inchangées.

**`pedago_programs`** — table des matières d'un cours, versionnée
- `id UUID PK`, `school_id`, `school_course_id → school_courses`, `class_id`, `academic_year_id` (dénormalisés, vérifiés par trigger contre `school_courses`/`classes`)
- `version_no INTEGER NOT NULL`, `status TEXT CHECK (IN ('active','superseded','archived'))`, `created_by`, `created_at`, `updated_at`, `row_version BIGINT NOT NULL DEFAULT 1`
- `UNIQUE (school_id, school_course_id, version_no)` ; **index unique partiel** `(school_id, school_course_id) WHERE status = 'active'`
- `UNIQUE (school_id, id)` (cible des FK composites internes)

**`pedago_chapters`** — chapitres et sous-chapitres
- `id UUID PK`, `school_id`, `program_id`, `parent_chapter_id NULL` (FK composite `(school_id, program_id, parent_chapter_id)` ; **un seul niveau** de sous-chapitre, garanti par trigger)
- `title TEXT NOT NULL CHECK (btrim(title) <> '')`, `description`, `objectives TEXT`, `display_order INTEGER NOT NULL`
- `planned_hours NUMERIC(6,2) NULL CHECK (planned_hours IS NULL OR planned_hours > 0)`, `weight NUMERIC(6,2) NOT NULL DEFAULT 1 CHECK (weight > 0)`
- `planned_start_date`, `planned_end_date` (`CHECK planned_end_date >= planned_start_date`), `actual_start_date`, `actual_end_date`
- **État pédagogique** `teaching_status TEXT NOT NULL DEFAULT 'not_started' CHECK (IN ('not_started','in_progress','completed'))`
- **État de validation** `validation_status TEXT NOT NULL DEFAULT 'none' CHECK (IN ('none','pending','validated','correction_requested'))`
- `declared_percent SMALLINT NOT NULL DEFAULT 0 CHECK (declared_percent BETWEEN 0 AND 100)`
- `validated_percent SMALLINT NULL CHECK (validated_percent BETWEEN 0 AND 100)`, `validated_at`, `validated_by`
- `teacher_comment_public TEXT`, `internal_comment TEXT` (**jamais** exposé Parent/Élève)
- `row_version BIGINT NOT NULL DEFAULT 1` (verrou optimiste), `archived_at`, `archived_by`, `created_at`, `updated_at`
- Cohérences par CHECK : `teaching_status='not_started' ⇒ declared_percent=0` ; `teaching_status='completed' ⇒ declared_percent=100` ; `validation_status='validated' ⇒ validated_percent IS NOT NULL`.
- Index : `(school_id, program_id, parent_chapter_id, display_order) WHERE archived_at IS NULL` (unique), `(school_id, validation_status) WHERE validation_status='pending'` (file de validation).

**`pedago_progress_events`** — source du journal de classe (append-only)
- `id UUID PK`, `school_id`, `chapter_id`, `program_id`, `school_course_id`, `class_id`, `academic_year_id` (snapshots pour filtres rapides)
- `event_type TEXT CHECK (IN ('chapter_started','progress_declared','chapter_completed','submitted','validated','correction_requested','chapter_reopened','chapter_added','chapter_archived','program_version_created'))`
- `declared_percent`, `validated_percent`, `covered_topics TEXT` (notions abordées), `public_note TEXT`, `internal_note TEXT`
- `actor_user_id`, `actor_teacher_id NULL`, `occurred_on DATE NOT NULL` (date pédagogique), `created_at`
- `client_mutation_id UUID NULL` + `UNIQUE (school_id, client_mutation_id)` (rejeu Mobile hors ligne)
- `is_public BOOLEAN NOT NULL` (calculé : `progress_declared`, `chapter_*`, `validated` publics ; `submitted`, `correction_requested` internes par défaut)
- Index : `(school_id, class_id, academic_year_id, occurred_on DESC, id DESC)`, `(school_id, school_course_id, occurred_on DESC)`.
- Trigger : refus `UPDATE`/`DELETE` (sauf rôle de maintenance explicite).

**`pedago_validation_decisions`** — historique des décisions (append-only)
- `id`, `school_id`, `chapter_id`, `decision TEXT CHECK (IN ('validated','correction_requested','validation_revoked'))`, `validated_percent`, `reason TEXT` (**obligatoire** si `correction_requested` ou `validation_revoked` : `CHECK`), `decided_by_user_id`, `decided_role_keys TEXT[]` (snapshot des rôles au moment de la décision), `submitted_event_id`, `chapter_row_version`, `created_at`.

**Événements de notification** : **pas de nouvelle table**. Le producteur est un trigger `AFTER INSERT ON pedago_progress_events` qui insère dans `communication_event_outbox` (voir §10).

### 4.3 Versionnement du programme

- Modifications « mineures » (titre, description, ordre, dates prévisionnelles, ajout d'un chapitre, archivage d'un chapitre non commencé) : **sur la version active**, tracées par `chapter_added` / `chapter_archived` dans le journal.
- Modification « structurelle » après validation d'au moins un chapitre (suppression d'un chapitre validé, changement de pondération) : **création d'une nouvelle version** (`status superseded` pour l'ancienne), copie des chapitres avec leurs états. Les validations antérieures restent lisibles dans l'historique.

### 4.4 Archivage

- Chapitre : jamais de `DELETE` → `archived_at`. Un chapitre archivé sort du calcul de pourcentage (le dénominateur change : signalé dans le journal).
- Cours archivé (`school_courses.status = 'archived'`) ou classe inactive : programme passé en lecture seule (contrôle applicatif), données conservées.
- `ON DELETE RESTRICT` partout (aucune cascade qui effacerait l'historique).

---

## 5. Modèle de permissions RBAC

### 5.1 Constat

- Autorité live : `role_module_permissions` (CRUD par module, portée `global|country|school`) + `establishment_role_permissions`. `canonicalSystemRoles.js` interdit d'utiliser la carte statique comme autorité runtime.
- Clés canoniques de rôle (`TEACHER`, `PREFET_ETUDES`, `PRINCIPAL`, `PROVISEUR`, `SCHOOL_ADMIN`…) distinctes des `display_label` (ADMIN-02B) : **les libellés personnalisés ne remplacent jamais les clés**.
- Un droit métier non-CRUD est modélisé par **un module dédié** (précédents `roll_call`, `entry_control`), **sans droit par défaut**.

### 5.2 Modules proposés (catalogue `functionalModulesCatalog.js`)

| `moduleKey` | `moduleName` (préfixe de jeton) | CREATE | READ | UPDATE | DELETE |
|---|---|---|---|---|---|
| `pedagogical_progress` | `Progression pédagogique` | Créer chapitres, déclarer progression, soumettre | Consulter programmes, progression, journal (périmètre) | Modifier chapitres, rouvrir | Archiver un chapitre |
| `pedagogical_progress_validation` | `Progression pédagogique — Valider` | Valider / demander correction / révoquer | File des validations, historique des décisions | — | — |

- **Activation par classe** : `Paramètres Établissement:UPDATE` (module `school_settings` existant), pas de nouveau jeton.
- **Supervision pédagogique** (tableau de bord toutes classes) = `Progression pédagogique:READ` **sans** restriction d'affectation pour les rôles non-enseignants ; un principal porteur du rôle `TEACHER` uniquement est restreint à ses cours (règle d'affectation, §5.3).
- **Consultation des historiques** = `Progression pédagogique:READ` (journal public) ; décisions internes = `Progression pédagogique — Valider:READ`.

### 5.3 Règles d'autorisation backend (en plus du jeton)

| Opération | Jeton | Règle de périmètre |
|---|---|---|
| Lire un programme | `Progression pédagogique:READ` | Même `school_id` ; enseignant : cours affecté ; parent : enfant lié **inscrit** dans la classe pour l'année ; élève : sa propre inscription. |
| Créer/modifier chapitres, déclarer | `…:CREATE/UPDATE` | Module activé pour la classe **et** (enseignant affecté au cours — `school_courses.teacher_id` OU `teacher_assignments` active classe+matière+année — **ou** rôle non-enseignant porteur du jeton). |
| Valider / corriger | `Progression pédagogique — Valider:CREATE` | Même école ; **auto-validation interdite par défaut** : refus si l'utilisateur est l'auteur de la dernière soumission **ou** est enseignant affecté au cours, sauf `self_validation_allowed = TRUE` sur la classe. |
| Superadmin / Admin Pays | — | **Refus** sur toutes les routes du module (ajout à `allPrivilegesSchoolDomainDeny.js` / `platformPersonalDataDeny.js`). Supervision technique uniquement (santé worker, compteurs agrégés sans contenu). |

### 5.4 Validation par classe / remplacement temporaire

- **V1 recommandée** : le validateur est défini **par rôle** (matrice RBAC de l'école). Pas de table d'affectation nominative de validateur.
- **V2 (si arbitrage CTO)** : table `pedago_validator_scopes (school_id, user_id, class_id NULL, valid_from, valid_to)` pour restreindre un validateur à un ensemble de classes et gérer un intérim daté. Non nécessaire pour la première livraison.
- Changement des permissions : l'évaluation est **live** (session liée, `liveRbacPrincipalAuthority.js`) → effet immédiat ; les décisions passées gardent `decided_role_keys`.

---

## 6. Workflow pédagogique

```
not_started ──start──► in_progress ──declare(0..100)──► in_progress ──complete──► completed
     ▲                                                                              │
     └──────────────────────────── reopen (motif obligatoire) ◄─────────────────────┘
```

- `start` : `actual_start_date` = date du jour (modifiable), événement `chapter_started` → **notification**.
- `declare` : met à jour `declared_percent` (strictement entre 0 et 100 en cours), `covered_topics`, `public_note`. Événement `progress_declared` → journal, **pas de notification**.
- `complete` : `declared_percent = 100`, `actual_end_date`. Événement `chapter_completed` → **notification** « terminé (déclaré par l'enseignant) ».
- `reopen` : retour `in_progress`, motif obligatoire, `validation_status` remis à `none` si validé (voir §14 cas 9/15). Événement `chapter_reopened` (journal ; notification non envoyée par défaut).
- Toutes les transitions : verrou optimiste `row_version` (409 en cas de conflit), une transaction = mise à jour du chapitre + insertion de l'événement.

## 7. Workflow de validation

```
validation_status : none ──submit──► pending ──validate──► validated
                                        │                    │
                                        └─request_correction─► correction_requested ──resubmit──► pending
                    validated ──revoke (motif)──► none (ou correction_requested)
```

- La soumission est possible pour un chapitre `in_progress` (validation intermédiaire du pourcentage) ou `completed`.
- `validate` fige `validated_percent = declared_percent` **au moment de la soumission** (référence `submitted_event_id` + `chapter_row_version`) : si l'enseignant modifie entre-temps, la validation est refusée (409) et doit être relancée.
- `request_correction` : motif obligatoire, visible de l'enseignant, **interne** par défaut (pas exposé aux parents).
- Toute décision : ligne `pedago_validation_decisions` + événement journal + `audit_logs` (`AuditService.record`).

---

## 8. Méthode de calcul des pourcentages

| Méthode | Formule (chapitres de 1er niveau non archivés) | Avantages | Inconvénients |
|---|---|---|---|
| **A — égale** | `Σ pct_i / n` | Simple, compréhensible par les parents, aucune saisie supplémentaire | Un chapitre court pèse autant qu'un long |
| B — heures | `Σ pct_i × h_i / Σ h_i` | Reflète le volume réel | Heures souvent non renseignées ; chapitres sans heures exclus ou fallback |
| C — poids | `Σ pct_i × w_i / Σ w_i` | Souple, couvre B (w = heures) | Saisie supplémentaire, débat sur les poids |

**Recommandation : A par défaut** (`weighting_method = 'equal'`), C disponible par classe (B = cas particulier de C, poids = heures ; inutile d'en faire une 3e méthode distincte si `planned_hours` peut pré-remplir `weight`).

Règles :
- Sous-chapitres : le % d'un chapitre parent = moyenne (même méthode) de ses sous-chapitres ; un chapitre sans sous-chapitre porte son propre %.
- **Trois valeurs distinctes** :
  - progression **déclarée** = calcul sur `declared_percent` ;
  - progression **validée** = calcul sur `validated_percent` (non validé = 0) ;
  - **reste à réaliser** = `100 − progression déclarée` (et indiqué séparément `100 − validée`).
- Exemple de la maquette : 5 chapitres, 100/100/60/0/0 → déclarée 52 % ; validée (2 validés) 40 %. ✔ cohérent.
- **Calcul à la lecture** (pas de colonne agrégée stockée) : ensembles petits (≤ ~50 chapitres/cours), une requête agrégée suffit ; évite les incohérences de cache.
- **Changement de pondération** : modifie rétroactivement tous les pourcentages affichés → (1) événement journal `program_version_created`, (2) nouvelle version du programme si des chapitres sont déjà validés, (3) les décisions de validation restent attachées au chapitre (pas au % global), donc rien n'est « dé-validé ».
- Libellé obligatoire : « Couverture du programme » — **ne mesure ni les résultats ni la maîtrise des élèves**. Aucun lien avec notes, moyennes, bulletins.

---

## 9. Architecture du journal de classe

- **Source unique** : `pedago_progress_events` (append-only). Le journal est une **projection en lecture** : `GET …/journal` joint `classes`, `subjects`, `school_courses`, `pedago_chapters`, `teachers/users` (nom affiché).
- **Distinct du journal d'audit technique** : `audit_logs` reste la trace technique (IP, user-agent, ancienne/nouvelle valeur) ; le journal pédagogique ne contient que des faits pédagogiques lisibles.
- **Filtrage de visibilité côté backend** (jamais côté client) : Parent/Élève ne reçoivent que `is_public = TRUE` et les colonnes publiques (`public_note`, `covered_topics`) ; `internal_note`, `internal_comment`, motifs de correction ne sont **jamais sérialisés** pour ces rôles (DTO distinct, test rouge dédié).
- Filtres : année scolaire (obligatoire, défaut = courante), classe, cours/matière, période (`terms`), type d'événement, enseignant (staff uniquement). Pagination keyset `(occurred_on, id)` (patron `paginationService`).
- Libellés générés : « 16 déc. — Mathématiques : début du chapitre *Les fractions* », « … progression du chapitre *La conjugaison* à 50 % », « … chapitre *Les fractions* terminé (déclaré) », « … progression validée ».

---

## 10. Architecture des notifications

### 10.1 Réutilisation intégrale du domaine C4

Producteur → `communication_event_outbox` → worker (`communicationsNotificationsWorker.js`) → `eventSpec()` → `communication_notifications` + `notification_recipients` → fan-out `communication_channel_deliveries` (PUSH Expo / EMAIL) → filtrage par `school_notification_settings` et `user_communication_preferences`.

### 10.2 Événements

| `event_type` outbox | `event_key` (préférences) | Destinataires par défaut | Statut |
|---|---|---|---|
| `pedagogy.chapter.started` | `CHAPTER_STARTED` | PARENT, STUDENT (classe) | **Obligatoire** |
| `pedagogy.chapter.completed` | `CHAPTER_COMPLETED` | PARENT, STUDENT | **Obligatoire** — texte « terminé (déclaré par l'enseignant) » |
| `pedagogy.progress.submitted` | `PROGRESS_SUBMITTED` | SCHOOL_ADMIN (porteurs du jeton Valider) | Complémentaire, recommandé |
| `pedagogy.progress.validated` | `PROGRESS_VALIDATED` | TEACHER (+ PARENT/STUDENT si fin de chapitre validée, désactivé par défaut) | Complémentaire |
| `pedagogy.progress.correction_requested` | `PROGRESS_CORRECTION` | TEACHER uniquement | Complémentaire, recommandé |

`progress_declared` et `chapter_reopened` : **jamais notifiés** (exigence : pas de notification sur variation de %).

### 10.3 Idempotence, transactions, concurrence

- Producteur = **trigger `AFTER INSERT ON pedago_progress_events`** (patron `somafrik_enqueue_communication_event` / `somafrik_enqueue_teacher_replacement_event`) : l'insertion outbox est dans la même transaction que la transition → **émission seulement après COMMIT** (le worker ne voit que des lignes validées), rollback = aucun événement.
- `event_key = '<event_type>:<chapter_id>:<cycle>'` où `cycle` = compteur de démarrages du chapitre (incrémenté à chaque `reopen`). Conséquences : double clic / rejeu Mobile / retry HTTP → même clé → `ON CONFLICT DO NOTHING` ; une **réouverture puis nouveau démarrage** produit légitimement un nouvel événement (cycle+1).
- Retries : déjà gérés par le worker (`attempts`, `available_at`, `last_error`) et par les livraisons PUSH (`dispatch_started_at`, reçus Expo).
- Transitions concurrentes : verrou optimiste sur le chapitre ; seule la transaction gagnante insère l'événement.

### 10.4 Préférences

- Élargir les 2 CHECK de `school_notification_settings` (`event_key IN (…)` et `school_notification_settings_event_recipient_chk`) — précédent : `20261110_attendance_roll_calls_staff_mode.sql` (`DROP CONSTRAINT IF EXISTS` + recréation, idempotent). **Attention** : le CHECK `event_key IN (...)` est **inline et non nommé** (nom implicite `school_notification_settings_event_key_check`) : la migration doit le retrouver via `pg_constraint` plutôt que par nom supposé.
- Ajouter le mapping dans `schoolNotificationPolicy.js` (l. 51-57) et dans les écrans `SchoolNotificationSettingsScreen.tsx` / page Web équivalente.
- Défaut : activé IN_APP + PUSH pour `CHAPTER_STARTED`/`CHAPTER_COMPLETED` uniquement **pour les classes où le module est activé** (aucun effet sur les autres classes).

### 10.5 Ciblage et parent multi-enfants

- `listClassParentUserIds` renvoie `DISTINCT user_id` : la déduplication est acquise (PK `(notification_id, user_id)`) mais **le contexte enfant est perdu**. Proposer une requête dédiée `listClassParentRecipientsWithChildren(schoolId, classId, academicYearId)` → `(user_id, array_agg(student_id))`, et stocker `recipient_context = { classId, studentIds: [...] }`.
- Un parent ayant 2 enfants dans la même classe reçoit **une seule** notification « Mathématiques — 6e A : … (concerne : Awa, Jean) » ; deux enfants dans deux classes différentes = deux événements distincts (un par classe), donc deux notifications, chacune avec son contexte.
- Élèves : `listClassStudentUserIds` (inscription active de l'année). Les élèves transférés hors de la classe ne sont plus ciblés.
- Navigation : nouvelle cible `{ type: "pedagogical_progress", classId, schoolCourseId, chapterId, studentIds }` dans `communicationsNavigationTargets.js`, `web/src/lib/notificationNavigation.ts`, `Mobile/src/lib/pushNotificationDestinations.ts`. À l'ouverture, le parent arrive sur l'enfant de `studentIds[0]` (sélecteur pré-positionné), **après revérification backend** du lien.

---

## 11. Proposition des routes API

Préfixe `/api/v2/pedagogical-progress` (cohérent avec `/api/v2/*` récents). Chaque route : `requireAuth` + `requirePermission("<VERB> <path>")` + mapping explicite dans une politique dédiée `backend/lib/pedagogicalProgressRbacPolicy.js` (patron `coursesRbacPolicy.js`, fail-closed) + contrôle de périmètre en base. **Aucun `school_id` accepté du client** (`ignoreClientScope`).

| Verbe | Route | Jeton | Usage |
|---|---|---|---|
| GET | `/classes/settings?academicYearId=` | `Paramètres Établissement:READ` | État d'activation par classe |
| PUT | `/classes/:classId/settings` | `Paramètres Établissement:UPDATE` | Activer/désactiver, méthode, visibilité, auto-validation |
| GET | `/courses?classId=&academicYearId=&mine=1` | `Progression pédagogique:READ` | Cours + % déclaré/validé (périmètre) |
| GET | `/courses/:schoolCourseId/program` | `…:READ` | Table des matières (DTO public ou staff selon le rôle) |
| POST | `/courses/:schoolCourseId/program/chapters` | `…:CREATE` | Ajouter chapitre / sous-chapitre |
| PATCH | `/chapters/:chapterId` | `…:UPDATE` | Modifier (If-Match `row_version`) |
| POST | `/chapters/:chapterId/archive` | `…:DELETE` | Archivage logique |
| POST | `/chapters/:chapterId/reorder` | `…:UPDATE` | Ordre |
| POST | `/chapters/:chapterId/start` · `/progress` · `/complete` · `/reopen` · `/submit` | `…:CREATE` / `…:UPDATE` (reopen) | Transitions (Idempotency-Key + `clientMutationId`) |
| GET | `/validations?status=pending&classId=` | `Progression pédagogique — Valider:READ` | File de validation |
| POST | `/chapters/:chapterId/validate` · `/request-correction` · `/revoke-validation` | `…Valider:CREATE` | Décisions |
| GET | `/chapters/:chapterId/history` | `…:READ` (+ `…Valider:READ` pour les décisions internes) | Historique |
| GET | `/journal?academicYearId=&classId=&schoolCourseId=&from=&to=&cursor=` | `…:READ` | Journal staff |
| GET | `/students/:studentId/overview?academicYearId=` | `…:READ` | Parent/Élève : cours + % (assert lien parent ou identité élève) |
| GET | `/students/:studentId/journal?…` | `…:READ` | Parent/Élève : journal public |
| GET | `/dashboard?academicYearId=&groupBy=class|teacher|course` | `…:READ` (rôles non-enseignants) | Indicateurs §7 du mandat |

Codes : 403 hors périmètre, **404 pour un identifiant d'une autre école ou d'un enfant non lié** (pas de fuite d'existence, anti-IDOR), 409 conflit de version / transition invalide, 422 validation (pourcentage, motif manquant).

---

## 12. Proposition des écrans Web et Mobile natif

| Profil | Web (`web/src/pages/pedagogicalProgress/*`) | Mobile natif (`Mobile/src/screens/*`) |
|---|---|---|
| Administration | Paramètres → « Progression pédagogique » : liste des classes de l'année + interrupteurs, méthode, visibilité, auto-validation | `PedagogicalProgressSettingsScreen` (depuis Paramètres) |
| Administration | Tableau de bord de supervision (par classe / enseignant / cours, retards, en attente) | `PedagogicalSupervisionScreen` (vue compacte, filtres classe) |
| Enseignant | « Mes cours » → cours → table des matières éditable (glisser-déposer pour l'ordre) | `TeacherCoursesProgressScreen` → `CourseProgramScreen` → `ChapterEditSheet` (ordre par boutons ↑/↓, pas de glisser-déposer) |
| Enseignant | Fiche chapitre : démarrer, déclarer % (curseur par pas de 5 + saisie), notions, observation publique, terminer, soumettre | `ChapterProgressScreen` (fonctionne hors ligne via outbox) |
| Validateur | File des validations, détail (avant/après, historique), Valider / Demander correction (motif) | `ValidationQueueScreen`, `ValidationDetailScreen` |
| Parent | Carte « Journal de classe » sur `ParentDashboardPage` + page dédiée : sélecteur d'enfant, cours + barres validée/déclarée, détail chapitres (terminés / en cours / à venir), fil chronologique | `ClassJournalScreen` (entrée tiroir + carte d'accueil ; `StudentSwitcher`), `CourseProgressDetailScreen` |
| Élève | Même page en lecture, périmètre propre | Mêmes écrans, sans sélecteur |
| Tous | Notifications → deep link | Destination push |

Mobile : la barre d'onglets est limitée à 4 onglets métier (`MAX_FLOATING_ROLE_TABS`) → **pas de nouvel onglet** ; entrée par le tiroir et une carte sur l'accueil. Composants réutilisés listés en §3.3/§3.4. Aucune adaptation « responsive » du Web : écrans natifs dédiés.

---

## 13. Risques de sécurité et de régression

| # | Risque | Gravité | Mesure |
|---|---|---|---|
| R1 | IDOR inter-écoles sur `chapterId`/`schoolCourseId` | P0 | Toutes les requêtes filtrent `school_id` du principal ; 404 uniforme ; tests rouges HTTP PG avec 2 écoles. |
| R2 | Parent accédant à la classe d'un enfant non lié / à un ancien enfant | P0 | `parentScope.js` (contact_relations active) **+** inscription active de l'année sur la classe ; jamais les `studentIds` du JWT seuls. |
| R3 | Fuite de commentaires internes aux parents | P0 | DTO public séparé, test qui sérialise et vérifie l'absence des champs internes. |
| R4 | Auto-validation | P1 | Règle backend §5.3 + test. |
| R5 | Superadmin lisant des données pédagogiques | P1 | Ajout des routes aux listes de refus plateforme + test. |
| R6 | Absence de FK composite tenant vers `classes`/`school_courses` | P1 | Trigger de cohérence `school_id` (§4.1) jusqu'à SECURITY-TENANT-01 LOT 1. |
| R7 | Rafale de notifications (rejeu, double clic, réouverture) | P1 | `event_key` déterministe + cycle (§10.3). |
| R8 | Élargissement CHECK `school_notification_settings` mal ciblé (contrainte inline non nommée) | P1 | Recherche par définition dans `pg_constraint`, migration idempotente + test de re-exécution. |
| R9 | Conflits sur `backend/server.js` avec MONO (#1025) | P2 | Routes dans un module `backend/lib/pedagogicalProgressRoutes.js` monté par une seule ligne dans `server.js`. |
| R10 | Régression sur notes, présences, finances, bulletins | P2 | Aucun trigger/colonne sur ces tables ; test de non-régression ciblé (suite existante C4 + notes parent). |
| R11 | Classes existantes modifiées | P2 | Absence de ligne `pedago_class_settings` = inactif ; aucune donnée seedée par défaut. |
| R12 | Cours non matérialisés (#1179) | P2 | Cours absent = pas de programme ; message explicite ; dépend du correctif #1181. |

---

## 14. Cas métier particuliers

| # | Cas | Comportement recommandé | Risque |
|---|---|---|---|
| 1 | Remplacement d'un enseignant (séance) | `course_schedule_replacements` est par occurrence : **ne donne pas** le droit d'éditer le programme. Le remplaçant peut déclarer si un administrateur l'ajoute en affectation (`assignment_role` ≠ primary) ou si un staff porteur du jeton saisit pour lui. | Remplaçant bloqué → prévoir le chemin staff. |
| 2 | Changement d'enseignant en cours d'année | Le programme appartient au **cours**, pas à l'enseignant : le nouvel enseignant hérite de l'état ; les événements gardent `actor_teacher_id` historique. | Aucun si autorisation calculée en live. |
| 3 | Cours à plusieurs enseignants | Toute affectation active (classe+matière+année) autorise la déclaration ; verrou optimiste contre l'écrasement. | Désaccords → historique visible. |
| 4 | Même matière dans plusieurs classes | Un programme par `school_course` (donc par classe). **Option** « copier la table des matières depuis une autre classe » (copie, pas partage) en PR 2. | Partage implicite = couplage dangereux ; refusé. |
| 5 | Transfert d'un élève | Le parent/élève voit la classe de l'**inscription active de l'année sélectionnée** ; après transfert, il voit le programme de la nouvelle classe ; l'historique de l'ancienne classe n'est plus exposé (choix prudent, à confirmer Q-CTO 6). | Fuite si on se base sur un cache Mobile → revalidation serveur. |
| 6 | Parent multi-enfants | Données toujours filtrées par `studentId` sélectionné, autorisé côté backend ; notifications groupées par classe avec contexte enfants (§10.5). | Mélange visuel → sélecteur obligatoire. |
| 7 | Modification du programme en cours d'année | Mineure sur version active ; structurelle → nouvelle version (§4.3). | Recalcul du % → événement journal explicite. |
| 8 | Ajout / suppression d'un chapitre | Ajout libre ; « suppression » = archivage ; chapitre validé : archivage soumis à `…:DELETE` + nouvelle version. | % qui baisse/monte : journalisé. |
| 9 | Réouverture d'un chapitre terminé | `reopen` avec motif ; validation remise à `none` ; décision `validation_revoked` si elle était validée ; pas de notification parent par défaut. | Notifications contradictoires → aucune. |
| 10 | Refus de validation | `correction_requested` + motif obligatoire, visible enseignant ; l'enseignant modifie puis resoumet. | — |
| 11 | Désactivation puis réactivation | `enabled = FALSE` : écrans masqués, écritures refusées, notifications non émises, **données conservées** ; réactivation = reprise intégrale. | Événements outbox déjà en file : le worker revérifie l'activation avant envoi. |
| 12 | Changement d'année scolaire | Classes annuelles → nouvelles classes = nouveau réglage, nouveaux cours, nouveaux programmes. Option « reprendre la table des matières de l'année précédente » (copie, états remis à zéro). | Classes reconduites sous le même nom : ne jamais rattacher par nom. |
| 13 | Deux enseignants modifient simultanément | `row_version` / If-Match → 409 avec état courant ; Mobile propose de recharger. | Perte silencieuse évitée. |
| 14 | Perte de connexion Mobile | Transitions mises en `outbox` avec `clientMutationId` + `Idempotency-Key` ; rejeu idempotent ; conflit 409 affiché dans la liste de synchronisation (patron `OfflineRollCallSyncList`). Création/édition de chapitres : **en ligne uniquement** en V1. | Rejeu tardif sur un état validé → 409. |
| 15 | Modification rétroactive d'une progression validée | Interdite directement : il faut `reopen` (révoque la validation) ou une décision `validation_revoked` du validateur. | — |
| 16 | Archivage du cours ou de la classe | Lecture seule, historique consultable par le staff ; parents : visible pour l'année concernée tant que l'inscription existe. | — |
| 17 | Changement des permissions du validateur | Effet immédiat (RBAC live) sur les décisions futures ; décisions passées intactes avec `decided_role_keys`. | — |

---

## 15. Plan minimal de PR

Le mandat suggérait 4 PR d'implémentation ; **3 suffisent** sans perte de sécurité. L'intégration finale/smoke n'est pas une PR de code : c'est une recette sur la dernière PR.

| PR | Contenu | Dépend de | Parallélisable |
|---|---|---|---|
| **PR 0** (celle-ci) | Rapport LOT 0 | — | — |
| **PR 1 — Socle backend** | Migration additive (5 tables + flag + triggers append-only/cohérence), 2 modules RBAC, politique de routes, service + routes API complètes (activation, programme, transitions, validation, journal, vues parent/élève, dashboard), refus plateforme, `audit_logs`. **Pas de notifications.** Tests mémoire + PG + HTTP RBAC/IDOR. | GO CTO | — |
| **PR 2 — Écrans Web + Mobile** | Tous les écrans §12 (admin, enseignant, validateur, parent, élève), outbox Mobile, navigation, deep links prêts. | PR 1 mergée (contrat API figé) | Web et Mobile en parallèle dans la même PR ou en 2 sous-PR si le CTO préfère des diffs plus courts. |
| **PR 3 — Notifications** | Producteur outbox, `eventSpec`, ciblage parents avec enfants, élargissement CHECK préférences, cibles de navigation, réglages Web/Mobile, workflow CI `pedago-progression.yml`, smoke préprod. | PR 1 ; peut être développée **en parallèle de PR 2** (fichiers disjoints : `communications*` vs écrans) ; merge après PR 2 pour les deep links. | Oui avec PR 2 |

---

## 16. Stratégie de migration non destructive

- Fichier unique `backend/db/migrations/2026MMDD_pedagogical_progress.sql` + `….rollback.sql` + `….preflight.sql` (patron BULLETIN-MODEL-01 / report_card_catalog), chargé par un `backend/db/pedagogicalProgressSchema.js` (patron `attendanceRollCallsSchema.js` : une source SQL unique pour migration et démarrage).
- 100 % `CREATE … IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS … DEFAULT FALSE`, `DO $$ … IF NOT EXISTS (pg_constraint) …`. **Idempotent** (test de double exécution).
- **Aucun backfill**, aucune donnée créée pour les écoles existantes, aucune modification de migrations existantes.
- Rollback : suppression des seuls objets du module (tables vides ou export préalable obligatoire si non vides) ; restauration du CHECK des préférences à sa liste d'origine **seulement** si aucune ligne n'utilise les nouvelles clés.
- Préflight préprod : vérifie l'absence d'objets homonymes, la présence de `school_courses`, `communication_event_outbox`, la version de PostgreSQL.
- Ordre de déploiement : migration (PR 1) → code backend → écrans (PR 2) → élargissement préférences + producteur (PR 3). Chaque étape est sans effet visible tant que `enabled = FALSE`.

---

## 17. Matrice des tests ciblés

| Domaine | Test | Type |
|---|---|---|
| Schéma | Double exécution de la migration ; CHECK pourcentages (−1, 101) ; cohérence statut/% ; append-only (UPDATE/DELETE refusés) ; trigger tenant (`school_id` incohérent refusé) | PG |
| Calcul | A/C, sous-chapitres, archivés exclus, maquette 52 % / 40 % | Unitaire |
| Workflow | Toutes transitions valides/invalides ; 409 `row_version` ; reopen révoque | Unitaire + PG |
| Validation | Auto-validation refusée par défaut / autorisée si flag ; motif obligatoire ; validation sur version périmée → 409 | HTTP PG |
| RBAC | Matrice route × rôle (fail-closed, route sans mapping refusée) ; rôle personnalisé avec jeton Valider ; libellé personnalisé sans effet | HTTP PG (`rbac-http-live`) |
| Tenant / IDOR | École A ↔ école B sur chaque route (404) ; Superadmin refusé | HTTP PG |
| Parent | Enfant non lié → 404 ; 2 enfants → données séparées ; enfant transféré ; DTO sans champs internes | HTTP PG + Web/Mobile |
| Élève | Accès à sa classe uniquement ; aucune écriture (403) | HTTP PG |
| Activation | Inactif → 403 écriture / masqué ; désactivation conserve les données ; classes existantes inchangées | HTTP PG |
| Notifications | 1 événement par démarrage/fin ; rejeu même clé = 0 ; reopen + restart = 1 nouveau ; aucune notif sur `progress_declared` ; parent 2 enfants même classe = 1 notification avec 2 `studentIds` ; rollback transaction = 0 outbox ; préférences désactivées = 0 livraison | PG (suite C4) |
| Mobile | Outbox hors ligne rejouée une fois ; 409 affiché ; deep link | Jest Mobile |
| Non-régression | Suites existantes notes/présences/finances/bulletins/C4 vertes, contrat Parent E2E | CI existante |

---

## 18. Dépendances réelles avec les autres chantiers ouverts

| Chantier | Nature | Bloquant ? |
|---|---|---|
| **SECURITY-TENANT-01** (#1178, #1211, #1215, #1217, #1219, #1222) | Les index `UNIQUE (school_id, id)` sur `classes`, `school_courses`, `academic_years` (cible des FK composites) relèvent de LOT 1, non livré. Le module peut démarrer avec un trigger de cohérence et basculer en FK composites ensuite. Aucun usage des upserts `user_code` mis en cause. | **Non** (dépendance partielle) |
| **REG-PLANNING-COURS-01** (#1179, PR #1180/#1181) | Des affectations sans `school_courses` existent ; pas de cours = pas de programme. | Non bloquant pour PR 1 ; à merger avant la recette préprod |
| **H6** (#1214) `CANONICAL_SCHOOL_COURSE_AMBIGUOUS` au second boot démo | Touche la matérialisation des cours sur base démo. | Non (Démo hors périmètre) ; à surveiller en CI |
| **MONO-L0** (#1025) modularisation du backend | Conflits possibles sur `server.js`. | Non ; mitigé par un module de routes séparé |
| **RBAC-LOGIN-01** (#1200) rôles personnalisés à la connexion Web | Le validateur paramétrable repose sur des rôles personnalisés correctement reconnus. | Non pour les rôles système ; requis pour un validateur à rôle personnalisé sur Web |
| **PARENT-STUDENT-MOB-UX-01** (#1113), **PARITE-WEB-MOBILE-RECOVERY-01** (#1195) | Mêmes écrans Parent/Élève Mobile. | Non ; coordination de fichiers en PR 2 |
| **PLANNING-MOBILE-CALENDAR** (#1095) | Patron destination push. | Non |
| CI Full Nightly (#1225) en échec | Bruit CI possible. | Non |

**Conclusion : aucune dépendance bloquante démontrée.** Le chantier peut démarrer sans attendre SECURITY-TENANT-01.

---

## 19. Questions d'arbitrage CTO

1. **Méthode de calcul par défaut** : A (égale) par défaut + C (poids) optionnel par classe — confirmer. Faut-il exposer B (heures) comme option distincte ?
2. **Visibilité parents/élèves** : validée en principal + déclarée en secondaire (libellée) par défaut, avec option établissement « validée uniquement » — confirmer.
3. **FK composites tenant** : (a) trigger de cohérence maintenant et FK composites après SECURITY-TENANT-01 LOT 1 (**recommandé**), ou (b) créer dès PR 1 les index `UNIQUE (school_id, id)` sur `school_courses`/`classes` (risque de collision avec LOT 1) ?
4. **Sous-chapitres** : un seul niveau (recommandé) ou arbre libre ?
5. **Auto-validation** : interdite par défaut, autorisable par classe — confirmer. Les directeurs qui enseignent peuvent-ils valider leurs propres cours ?
6. **Élève transféré** : le parent conserve-t-il la lecture du journal de l'ancienne classe pour la période fréquentée ?
7. **Notifications complémentaires** : activer `PROGRESS_SUBMITTED` (validateurs) et `PROGRESS_CORRECTION` (enseignant) dès PR 3 ? Notifier les parents lors de la **validation** d'une fin de chapitre (désactivé par défaut) ?
8. **Validateurs par ensemble de classes / intérim daté** : différer en V2 (recommandé) ?
9. **Hors ligne Mobile** : transitions de progression uniquement (recommandé) ou aussi édition de chapitres ?
10. **Découpage** : 3 PR (recommandé) ; PR 2 unique Web+Mobile ou scindée ?
11. **Activation par défaut des préférences de notification** (IN_APP + PUSH) pour les nouvelles clés lorsqu'une classe active le module — confirmer.

---

## 20. Première PR d'implémentation proposée

**PEDAGO-PROGRESSION-01 / PR 1 — Socle backend (DRAFT, NO MERGE)**

Périmètre :
- `backend/db/migrations/2026MMDD_pedagogical_progress{,.preflight,.rollback}.sql`, `backend/db/pedagogicalProgressSchema.js`, branchement au boot dans `postgresRepository.js` (1 appel).
- `backend/lib/functionalModulesCatalog.js` : 2 modules, **aucun droit par défaut** (sauf `SCHOOL_ADMIN` si arbitré).
- `backend/lib/pedagogicalProgressRbacPolicy.js`, `pedagogicalProgressService.js` (transitions, calcul, DTO publics/staff), `pedagogicalProgressPgStore.js`, `pedagogicalProgressRoutes.js` (monté par une ligne dans `server.js`).
- Refus plateforme (Superadmin / Admin Pays) dans les listes existantes.
- Tests : unitaires (calcul, transitions), PG (migration idempotente, contraintes, append-only, tenant), HTTP (RBAC route × rôle, IDOR 2 écoles, parent lié/non lié, élève, auto-validation).

Hors périmètre de PR 1 : écrans, notifications, préférences, données de démo.

Critères d'acceptation : CI `pr-gates` verte, suites PG vertes, aucune modification des tables notes/présences/finances/bulletins, `enabled = FALSE` pour toutes les classes après migration, diff CTO indépendant sur le HEAD exact.

---

*PEDAGO-PROGRESSION-01 — LOT 0 — AUDIT ONLY — DRAFT — NO MERGE. Attente du GO CTO.*
