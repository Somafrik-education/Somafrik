# SECURITY-TENANT-01 / LOT 0 — Audit indépendant de l'intégrité multi-tenant (affectations et inscriptions)

| Champ | Valeur |
|---|---|
| Issue de référence | [#1178](https://github.com/Somafrik-education/Somafrik/issues/1178) |
| Base auditée | `develop@1d3429d93b5fd3245e33c3e02628b14d50e37c26` |
| Moteur de preuve | PostgreSQL 16.15, instance loopback, bases jetables créées par `repository.init()` |
| Données de préproduction / production | **Non lues, non modifiées** (lecture soumise au GO CTO) |
| Modification métier | **Aucune** : code, schéma et migrations inchangés. Cette PR ajoute uniquement de la documentation et des scripts SQL d'audit. |
| Statut | **DRAFT / HOLD — NO MERGE** |

## 1. Synthèse

1. **Les anomalies C03a, C03b et C06 sont confirmées sur PostgreSQL réel.** Le défaut est plus large que l'issue ne l'indique : PostgreSQL accepte **10 écritures inter-établissements** sur `teacher_assignments` et `enrollments`, que ce soit par `INSERT`, `UPDATE` ou `ON CONFLICT … DO UPDATE` (§ 4).
2. **Les chemins API actuels sont tenant-safe.** Chaque écriture runtime résout la classe, la matière, l'enseignant et l'élève avec un filtre `school_id` (§ 5). Le risque vient de l'absence de défense en profondeur, pas d'une faille applicative connue.
3. **Un vecteur concret de corruption existe dans les seeds non-production.** `seedAcademicData`, `seed-platform-bulk.js` et `migrate-test-data.js` font `INSERT INTO classes … ON CONFLICT (class_code) DO UPDATE … RETURNING id`. Or `class_code` est unique **globalement**. En cas de collision, l'id renvoyé est celui de la classe de l'autre établissement, puis il est réutilisé dans `enrollments` et `teacher_assignments`. C'est exactement C06 et C03a (§ 5.3).
4. **Les matières partagées n'existent pas.** `subjects.school_id` est `NOT NULL`, le code matière est unique par établissement, et la hiérarchie impose déjà une FK same-school (§ 6.1).
5. **Les triggers finance ne gênent pas.** Aucun trigger ne porte sur `enrollments` ni sur `teacher_assignments`. Le trigger finance qui lit `enrollments` filtre déjà par `school_id` (§ 6.2).
6. **Prototype de faisabilité :** sur un clone jetable, 7 FK composites `(school_id, x_id)` en `NOT VALID` puis `VALIDATE` bloquent les 10 cas inter-établissements. Les écritures témoins légitimes restent acceptées et `repository.init()` reste idempotent (§ 7). Ce n'est **pas** la migration LOT 1.
7. **Hors périmètre, signalé sans correction :** C03e/C07 (cohérence année ↔ classe), UPSERT `materializeBackOfficeAssignment` inexécutable, second boot en échec sur une base seedée démo, autres tables qui référencent `classes` et `subjects` par `id` seul (§ 9).

## 2. Méthode

| Étape | Commande / artefact |
|---|---|
| SHA | `git fetch origin develop && git rev-parse origin/develop` → `1d3429d93b5fd3245e33c3e02628b14d50e37c26` |
| Schéma réel | Base vide `somafrik_tenant01_audit` → `repository.init()` (seed démo non-prod actif) → inventaire `pg_constraint`, `pg_indexes`, `pg_trigger` ([evidence/03](evidence/03-catalog-inventory.txt)) |
| Caractérisation existante | `node --test lib/schoolSetupGuided.audit10.pg.test.js` : 17/17 ok, C03 et C06 « accepted: true » ([evidence/00](evidence/00-audit10-characterization.txt)) |
| Reproduction indépendante | [`repro_cross_tenant_writes.sql`](repro_cross_tenant_writes.sql) : une transaction, savepoints par cas, `ROLLBACK` final. Contrôle après exécution : 0 ligne `T01-*` résiduelle ([evidence/01](evidence/01-repro-baseline-develop.txt)) |
| Données historiques | [`preflight_cross_tenant_readonly.sql`](preflight_cross_tenant_readonly.sql) : `BEGIN TRANSACTION READ ONLY`, comptages agrégés seulement ([evidence/04](evidence/04-preflight-throwaway-db.txt)) |
| Faisabilité | Clone `TEMPLATE` → [`feasibility_composite_fk_prototype.sql`](feasibility_composite_fk_prototype.sql) → rejeu de la reproduction ([evidence/02](evidence/02-repro-with-composite-fk-prototype.txt)) ; verrous mesurés ([evidence/05](evidence/05-lock-modes.txt)) |
| Inventaire des écritures | `rg` multiligne `(INSERT INTO|UPDATE|MERGE INTO)\s*(teacher_assignments|enrollments)` sur tout le dépôt, puis lecture de chaque site |
| PR concurrentes | `GET /pulls?state=open` (70 PR) puis fichiers de chaque PR |

## 3. Schéma actuel (après `repository.init()`)

### 3.1 Tables cibles

| Table | Clés étrangères | Unicité | Triggers |
|---|---|---|---|
| `teacher_assignments` | `school_id → schools(id)`, `teacher_id → teachers(id)`, `class_id → classes(id)`, `subject_id → subjects(id)`, `academic_year_id → academic_years(id)` | `uq_teacher_assignments_active_tuple` (partiel, `status = 'active'`) | aucun |
| `enrollments` | `school_id → schools(id)`, `student_id → students(id)`, `class_id → classes(id)` (**nullable**), `academic_year_id → academic_years(id)` | `UNIQUE (student_id, academic_year_id)` | aucun |

Toutes ces FK ne portent que sur l'`id`. **Aucune ne lie la ligne à l'établissement du parent.**

### 3.2 Cibles possibles d'une FK composite

| Parent | `UNIQUE (school_id, id)` présent au boot ? | Source |
|---|---|---|
| `subjects` | **Oui** : `uq_subjects_school_id_id` | `20261103_subject_hierarchy.sql`, appliqué au boot par `ensureSubjectHierarchySchema` |
| `students` | **Oui** : `students_school_id_id_uidx` | `schema.sql` et `studentAccessCardsSchema.js` |
| `classes` | **Non** | `classes_id_year_school_unique UNIQUE (id, academic_year_id, school_id)` n'existe que via la migration **manuelle** `20261105_report_card_class_scope.sql`, non appliquée au boot. Elle est absente d'une base issue de `init()`. |
| `teachers` | **Non** | — |
| `academic_years` | **Non** (seulement `UNIQUE (school_id, name)`) | — |

### 3.3 Précédents dans le dépôt

- FK composite same-school : `subjects_parent_same_school_fk`, `student_access_cards_student_tenant_fk`, liaisons `report_card_*` → `classes (id, academic_year_id, school_id)`.
- Migration en triplet **preflight / migration / rollback** avec marqueur de propriété (`COMMENT ON CONSTRAINT`) : `20261105_report_card_class_scope.*.sql`.
- Inventaire fail-safe qui lève une exception au lieu de corriger : `20260814_teacher_assignments_active_uniqueness.sql`.
- Trigger de tenant : `payment_items_assert_tenant()` (`financeSchema.js`).

## 4. Reproduction sur PostgreSQL réel

A est un établissement qui a des élèves, B un autre établissement. Toutes les écritures sont faites en SQL direct, sans passer par l'API.

| Cas | Écriture | `develop` | Avec prototype FK composite |
|---|---|---|---|
| TA-OK | Affectation cohérente A/A/A/A | acceptée | **acceptée** |
| **C03a** | `teacher_assignments.class_id` = classe de B | **acceptée** | rejetée (`t01p_ta_class_tenant_fk`) |
| **C03b** | `teacher_assignments.subject_id` = matière de B | **acceptée** | rejetée (`t01p_ta_subject_tenant_fk`) |
| C03c | `teacher_assignments.teacher_id` = enseignant de B | **acceptée** | rejetée (`t01p_ta_teacher_tenant_fk`) |
| C03d | `teacher_assignments.academic_year_id` = année de B | **acceptée** | rejetée (`t01p_ta_year_tenant_fk`) |
| C03u | `UPDATE teacher_assignments SET class_id` = classe de B | **acceptée** | rejetée |
| EN-OK | Inscription cohérente A/A/A | acceptée | **acceptée** |
| **C06** | `enrollments.class_id` = classe de B | **acceptée** | rejetée (`t01p_en_class_tenant_fk`) |
| C06b | `enrollments.student_id` = élève de A sous `school_id` = B | **acceptée** | rejetée (`t01p_en_student_tenant_fk`) |
| C06c | `enrollments.academic_year_id` = année de B | **acceptée** | rejetée (`t01p_en_year_tenant_fk`) |
| C06u | `UPDATE enrollments SET class_id` = classe de B | **acceptée** | rejetée |
| C06x | `ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id` = classe de B | **acceptée** | rejetée |
| C03e | Année de l'affectation ≠ année de la classe (même établissement) | acceptée | acceptée (hors périmètre tenant, § 9) |
| C07 | `classes.academic_year_id` = année de B | acceptée | acceptée (hors périmètre, § 9) |
| C03x | UPSERT `materializeBackOfficeAssignment` | **erreur** `there is no unique or exclusion constraint matching the ON CONFLICT specification` | idem (défaut préexistant, § 9) |

## 5. Inventaire des chemins d'écriture

### 5.1 `teacher_assignments` (runtime)

| Site | Opération | Origine des ids | Verdict tenant |
|---|---|---|---|
| `backend/db/teacherAssignmentsRepository.js:538` `create` | `INSERT` | `resolveReferences` : enseignant, classe et matière filtrés par `school_id = school.id` ; année = `classes.academic_year_id` | Sûr |
| `backend/db/teacherAssignmentsRepository.js:607` `update` | `UPDATE … SET teacher_id, class_id, subject_id, academic_year_id` `WHERE id AND school_id` | `resolveReferences` (idem) | Sûr |
| `backend/db/teacherAssignmentsRepository.js:670` `remove` | `UPDATE SET status = 'deleted'` | aucune référence modifiée | Neutre |
| `backend/db/teacherLifecycleRepository.js:316` `archive` | `UPDATE SET status = 'deleted' WHERE teacher_id` | aucune référence modifiée | Neutre |
| `backend/db/postgresRepository.js:4753` `materializeBackOfficeAssignment` | `INSERT … ON CONFLICT (cols) DO UPDATE SET status` | enseignant `WHERE school_id`, classe `findClassByNormalizedName(school.id)`, matière `ensureSubjectForSchool(school.id)`, année `getCurrentAcademicYear(school.id)` | Sûr côté tenant, mais **inexécutable** (C03x) |
| `backend/db/postgresRepository.js:5813` `seedAcademicData` (seed démo, non-prod) | `INSERT … ON CONFLICT DO NOTHING` | `classIds` issus d'un upsert `classes ON CONFLICT (class_code)` global | **À risque** (§ 5.3) |

### 5.2 `enrollments` (runtime)

| Site | Opération | Origine des ids | Verdict tenant |
|---|---|---|---|
| `backend/db/classStudentsRepository.js:491` `insertStudentWithEnrollment` | `INSERT` | élève créé pour `school.id` ; `classRow` résolu par le dépôt de classes de l'établissement ; année = `classRow.academic_year_id` | Sûr |
| `backend/db/postgresRepository.js:4171` / `:4193` `ensureActiveEnrollment` | `INSERT … ON CONFLICT DO NOTHING` puis `UPDATE SET class_id WHERE student_id AND academic_year_id` | La fonction ne vérifie pas elle-même le tenant de `classId` ni de `studentDbId`. Ses 2 appelants (`:4871`, `:4969`) passent un `classId` issu de `ensureClassForSchool(school_id)` et un élève de cet établissement. | Sûr par ses appelants, **fragile** pour un futur appelant |
| `backend/lib/studentEnrollmentC18.js:339/430/482/522` | `UPDATE … WHERE id AND school_id` ; classe résolue `WHERE … AND school_id = $2` (l. 380–385) | Sûr |
| `backend/db/studentLifecyclePg.js:59` | `UPDATE SET status = 'archived' WHERE school_id AND student_id` | aucune référence modifiée | Neutre |
| `backend/db/financeSchema.js:276` et `migrations/20260827_finance_f3_obligation_lifecycle.sql:5` | `UPDATE SET class_effective_date = enrollment_date` | aucune référence modifiée | Neutre |
| `backend/db/postgresRepository.js:5798` `seedAcademicData` (seed démo, non-prod) | `INSERT … ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id` | `classIds` issus de l'upsert `classes` global | **À risque** (§ 5.3) |

### 5.3 Scripts et outils (hors runtime)

| Script | Table | Constat |
|---|---|---|
| `backend/scripts/seed-platform-bulk.js:267/371/385` | les deux | Même motif à risque : `classes ON CONFLICT (class_code) DO UPDATE … RETURNING id`, puis `enrollments ON CONFLICT DO UPDATE SET class_id` |
| `backend/scripts/migrate-test-data.js:72/171/186` | les deux | Même motif |
| `backend/scripts/verify-*.js`, `bench-p0-web-01-*.js`, `scripts/verify-pre-e1-*.js`, `docs/audits/perf-01/seed.sql` | les deux | Fixtures de vérification : ids créés dans le même établissement. Ils devront rester verts après les contraintes (LOT 4). |
| `scripts/cleanup-e2e-data.js` | les deux | `DELETE … WHERE school_id` : non concerné |
| Tests `*.pg.test.js` (176 fichiers PG au total, ≈ 100 écrivent dans ces tables) | les deux | Fixtures directes, à rejouer au LOT 4 : toute fixture inter-établissements deviendra rouge, ce qui est voulu. |

**Mécanisme du motif à risque :** si `class_code` existe déjà dans un autre établissement, `ON CONFLICT (class_code) DO UPDATE SET name = …` **renomme la classe de l'autre établissement** et renvoie son `id`. L'appelant l'insère alors sous son propre `school_id`. Avec les FK composites, cette écriture échouera au lieu de corrompre silencieusement. Il faudra le vérifier sur les seeds au LOT 2/3.

## 6. Points demandés par le mandat

### 6.1 Matières partagées

- `subjects.school_id UUID NOT NULL` : aucune matière sans établissement.
- `uq_subjects_school_subject_code (school_id, subject_code)` : le code est propre à l'établissement. L'ancienne unicité globale a été supprimée dans `schema.sql` (l. 186–188).
- Les sous-matières sont déjà contraintes same-school par `subjects_parent_same_school_fk`.
- Aucun catalogue global (`is_shared`, `global_subject`, `catalog_subject`) n'existe dans le code. Le référentiel pédagogique par pays (`education_*`) ne crée pas de ligne `subjects` partagée.

**Conclusion :** une FK `(school_id, subject_id) → subjects (school_id, id)` ne casse aucun usage légitime connu.

### 6.2 Triggers finance

- Aucun trigger sur `enrollments` ni sur `teacher_assignments` ([evidence/03](evidence/03-catalog-inventory.txt)).
- `student_fee_obligations_assert_active_enrollment_scope()` (`financeSchema.js` l. 306, redéfini dans `enrollmentC18Schema.js`) **lit** `enrollments` avec `e.school_id = NEW.school_id` et `FOR UPDATE OF e`. Une FK composite n'y change rien.
- `student_fee_obligations.source_enrollment_id → enrollments(id) ON DELETE SET NULL` : sans effet sur `enrollments.class_id`.
- `ensureActiveEnrollment` exécute le changement de classe **et** la synchronisation finance dans la même transaction. Une violation de FK composite annulerait l'ensemble, finance comprise : le comportement est fail-closed. Le LOT 3 devra le prouver par un test, en particulier la non-annulation des obligations.

### 6.3 Concurrence

- Une FK pose un `FOR KEY SHARE` sur la ligne parente à chaque écriture enfant. Une suppression concurrente du parent est donc sérialisée par PostgreSQL, sans fenêtre TOCTOU. Un trigger `assert_tenant` en `READ COMMITTED` devrait verrouiller le parent explicitement pour obtenir la même garantie.
- Aucune écriture du dépôt ne modifie `school_id` d'une classe, d'un enseignant, d'une année, d'une matière ou d'un élève. Le `ON UPDATE NO ACTION` implicite des FK composites ne bloque donc aucun chemin.
- `DELETE FROM subjects` (`postgresRepository.js:6274`) est déjà bloqué par la FK simple si la matière est référencée. Le comportement reste identique.

## 7. Faisabilité mesurée (prototype, clone jetable)

| Mesure | Résultat |
|---|---|
| Création des cibles `UNIQUE (school_id, id)` sur `classes`, `teachers`, `academic_years` | OK |
| `ADD CONSTRAINT … NOT VALID` × 7 puis `VALIDATE CONSTRAINT` × 7 sur données seed (50 inscriptions, 57 affectations) | OK, 7/7 validées |
| Cas inter-établissements après prototype | **10/10 rejetés** ; témoins TA-OK et EN-OK acceptés |
| `repository.init()` sur base vide → prototype → `init()` × 2 | `init ok` × 3, contraintes intactes |
| Verrou `ADD FOREIGN KEY … NOT VALID` | `AccessExclusiveLock` sur l'enfant **et** sur le parent, bref car aucun scan ([evidence/05](evidence/05-lock-modes.txt)) |
| Verrou `VALIDATE CONSTRAINT` | `ShareUpdateExclusiveLock` sur l'enfant : lectures et écritures non bloquées |
| `CREATE UNIQUE INDEX` (non `CONCURRENTLY`) | `ShareLock` sur le parent : bloque les écritures pendant la construction. Négligeable aux volumes actuels, à confirmer par les comptages préprod. |

## 8. Stratégie proposée pour les lots 1 à 3 (soumise au GO CTO)

**Choix recommandé : des FK composites plutôt qu'un trigger.** Elles sont déclaratives et sûres en concurrence, suivent les précédents du dépôt et n'ajoutent aucun code plpgsql à maintenir. Le trigger reste une solution de repli, si le CTO exige un message d'erreur métier ou une règle que la FK ne peut pas exprimer.

### 8.1 Forme de la migration (LOT 1)

Un triplet, sur le modèle de `20261105_report_card_class_scope` :

1. **`…_tenant_integrity.preflight.sql`**, en lecture seule : les comptages du § 4 et du script `preflight_cross_tenant_readonly.sql`.
2. **`…_tenant_integrity.sql`**, transactionnel :
   - garde initiale : `RAISE EXCEPTION` si l'un des comptages inter-établissements est supérieur à 0. **Rien n'est appliqué** et aucune donnée n'est supprimée ni réattribuée ;
   - `CREATE UNIQUE INDEX IF NOT EXISTS` sur `classes`, `teachers` et `academic_years (school_id, id)` ;
   - les FK composites en `NOT VALID`, puis `VALIDATE CONSTRAINT` dans la même migration, puisque la garde a prouvé 0 écart ;
   - un marqueur `COMMENT ON CONSTRAINT` pour que le rollback ne supprime que les objets créés par cette migration ;
   - de l'idempotence : `pg_constraint` est vérifiée avant chaque `ADD`, sur le modèle de `l1_constraint_ready`.
3. **`…_tenant_integrity.rollback.sql`** : `DROP CONSTRAINT IF EXISTS` des seules FK marquées, puis `DROP INDEX IF EXISTS` des seuls index créés. **Aucun effet sur les données.**

**Décision CTO n° 1 :** appliquer la migration au boot (comme `subject_hierarchy`, qui protège automatiquement chaque environnement et chaque base de test) ou manuellement (comme `report_card_class_scope`, ce qui laisse le contrôle du moment d'application). Recommandation : **au boot, avec une garde fail-closed**, faute de quoi les tests PG (176 fichiers), qui créent leur base par `init()`, ne prouveraient pas les contraintes. Conséquence à accepter : une base de production contenant des écarts **refuserait de démarrer** tant que les écarts ne sont pas résolus, d'où l'importance du précontrôle préalable.

### 8.2 LOT 2 — `teacher_assignments`

4 FK : classe, matière, enseignant et année, chacune avec `school_id`. Tests PG RED puis GREEN sur les cas C03a–d, C03u et C03x. Ces tests ne réparent pas C03x : ils documentent l'état et laissent la réparation à une décision CTO. Il faut aussi rejouer `teacherAssignmentsRepository` (create, update, remove), `teacherLifecycleRepository.archive` et les tests de synchronisation mobile des affectations.

### 8.3 LOT 3 — `enrollments`

3 FK : élève, classe et année, chacune avec `school_id`. `class_id NULL` reste permis, car `MATCH SIMPLE` ignore une FK dont une colonne est nulle : les inscriptions sans classe (C18) sont préservées. Tests PG RED puis GREEN sur C06, C06b, C06c, C06u et C06x, plus la réinscription, le transfert (C18), l'archivage et une course entre transfert et obligation finance (`financeObligationApplyTransferRace.pg.test.js`).

### 8.4 Ordonnancement et retour arrière

| Étape | Bloquant ? | Retour arrière |
|---|---|---|
| Précontrôle préprod puis prod (lecture seule, GO CTO) | Non | — |
| Migration sur préprod au SHA identifié | Oui, si écart > 0 (refus explicite) | rollback SQL ; données intactes |
| Smoke préprod (LOT 5) | — | rollback SQL ou redéploiement du SHA précédent |
| Production | **Hors mandat** (aucune manipulation de prod) | — |

## 9. Constats hors périmètre (signalés, non corrigés)

Je n'ai rien corrigé ici : le mandat interdit d'élargir le périmètre sans autorisation du CTO.

| # | Constat | Gravité proposée | Preuve |
|---|---|---|---|
| H1 | **C03x** : `materializeBackOfficeAssignment` (`postgresRepository.js:4753`) fait `ON CONFLICT (teacher_id, class_id, subject_id, academic_year_id, assignment_role)` alors que la seule unicité est l'index **partiel** `uq_teacher_assignments_active_tuple`. PostgreSQL rejette systématiquement l'instruction. L'erreur n'a pas de `statusCode` : l'appelant (`postgresRepository.js` ≈ l. 4418) range donc chaque affectation dans `rejected[]`. Aucune affectation n'est jamais matérialisée par ce chemin, et l'échec reste silencieux côté HTTP. | P2 fonctionnel | evidence/01, cas C03x |
| H2 | Les seeds `classes ON CONFLICT (class_code) DO UPDATE` peuvent renommer la classe d'un autre établissement et provoquer C03a/C06 (§ 5.3). | P2 (non-prod) | lecture de code |
| H3 | **C03e** : `teacher_assignments.academic_year_id` peut différer de `classes.academic_year_id`, et de même pour `enrollments`. Ce n'est pas une fuite inter-tenant mais une incohérence intra-tenant. Une FK `(class_id, academic_year_id, school_id) → classes` couvrirait les deux, mais elle contraint davantage. | Décision CTO | evidence/01 |
| H4 | **C07** : `classes.academic_year_id` peut pointer vers l'année d'un autre établissement. C'est la racine de toutes les FK de classe. | P2 intégrité | evidence/01 |
| H5 | D'autres tables référencent `classes(id)` ou `subjects(id)` sans `school_id` : `school_courses`, `class_head_teachers`, `grades`, `evaluations`, `exams`, `attendance`, `course_schedule*`, `attendance_roll_calls`, `student_card_batches`, `fee_grids`, `student_fee_obligations`, `report_cards`, `promotion_decisions`, `announcements.target_class_id`. Il faudrait un audit dédié. | À évaluer | inventaire `REFERENCES classes(id)` |
| H6 | Le second `repository.init()` sur une base seedée démo échoue en `CANONICAL_SCHOOL_COURSE_AMBIGUOUS` (`teacherCourseCanonicalReconcile.js:285`). C'est reproduit sur un clone **sans** contraintes, donc préexistant. | P3 (non-prod) | logs locaux |

## 10. PR concurrentes (ouvertes au 2026-12-08)

| PR | Fichiers recoupés | Interaction |
|---|---|---|
| [#1181](https://github.com/Somafrik-education/Somafrik/pull/1181) `fix/assignment-canonical-course-1179` (HEAD `f532fa52`) | `backend/db/teacherAssignmentsRepository.js`, `backend/lib/teacherAssignmentsRepository.test.js` | Matérialise `school_courses` lors des affectations. Elle ne change pas les `INSERT`/`UPDATE` de `teacher_assignments`. Les conflits textuels sont possibles au LOT 2 ; la PR devra être rejouée avec les FK composites. |
| [#1195](https://github.com/Somafrik-education/Somafrik/pull/1195) `fix/parite-web-mobile-recovery-01` (HEAD `6dd4d563`, `dirty`) | `backend/db/postgresRepository.js` | Aucun chemin d'écriture TA/EN touché d'après le diff. Risque de conflit textuel seulement. |
| [#1200](https://github.com/Somafrik-education/Somafrik/pull/1200) `fix/rbac-login-01-custom-roles` (HEAD `a6a189fa`) | `backend/db/postgresRepository.js`, nouvelle migration `20261123_*` | Hors domaine (rôles). Ordre des migrations à surveiller. |
| [#1180](https://github.com/Somafrik-education/Somafrik/pull/1180) | aucun fichier recoupé | Même issue #1179 (planning et affectations). Les parcours de ses tests seront à rejouer. |
| #908–#917, #1058, #648 | `schema.sql` ou d'autres migrations | Domaines NFC, bulletins et push. Aucun recoupement de table. |

## 11. Risques

| Risque | Mitigation proposée |
|---|---|
| Écarts historiques en préprod ou en prod : la migration refuse de s'appliquer, ou le boot refuse de démarrer si la migration est appliquée au boot | Précontrôle lecture seule **avant** tout déploiement (GO CTO), puis procédure de correction dédiée (GO CTO, sauvegarde) |
| Fixtures de test ou scripts qui écrivent volontairement ou accidentellement en inter-établissements | Rejeu complet des suites PG au LOT 4. Une fixture rouge est corrigée dans la fixture, jamais en désactivant le test. |
| Verrou `AccessExclusiveLock` bref sur `classes`, `teachers`, `academic_years`, `subjects` et `students` lors de l'`ADD … NOT VALID` | `SET LOCAL lock_timeout`, application hors pointe ; volumes à confirmer par le précontrôle |
| Conflits textuels avec #1181, #1195 et #1200 | Rebase sur `develop` à chaque lot, puis diff CTO |
| H1 : la synchronisation back-office des affectations ne matérialise déjà aucune affectation | Décision CTO : correctif séparé ou inclusion au LOT 2 |

## 12. Décisions attendues du CTO

1. GO pour exécuter `preflight_cross_tenant_readonly.sql` sur la **préproduction** (lecture seule, comptages), puis sur la production.
2. Choix FK composite (recommandé) ou trigger.
3. Application au boot (recommandé) ou manuelle (§ 8.1).
4. Inclusion ou non de H3 (cohérence année ↔ classe) dans les LOT 2 et 3.
5. Traitement de H1 et H2 : correctif séparé ou intégré au lot concerné.

---

SECURITY-TENANT-01 / LOT 0 — DRAFT / HOLD — PRÊT POUR DIFF CTO INDÉPENDANT.
