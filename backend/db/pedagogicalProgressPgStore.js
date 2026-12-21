"use strict";

/**
 * PEDAGO-PROGRESSION-01 — accès PostgreSQL (source canonique). Toutes les requêtes sont bornées par
 * school_id. Les fonctions « ForUpdate / ForShare » ne s'utilisent que dans une transaction.
 *
 * Ordre de verrouillage d'une écriture (anti-interblocage) :
 *   school_settings (SHARE) → pedago_class_settings (SHARE) → school_courses (SHARE)
 *   → pedago_programs (UPDATE) → pedago_chapters (UPDATE).
 * Le paramétrage prend school_settings / pedago_class_settings en UPDATE : une désactivation attend la
 * fin des écritures en cours et les écritures suivantes la voient.
 */

const CHAPTER_COLUMNS = `
  ch.id::text AS id, ch.school_id::text AS school_id, ch.program_id::text AS program_id,
  ch.parent_chapter_id::text AS parent_chapter_id, ch.title, ch.description, ch.objectives,
  ch.display_order, ch.planned_hours, ch.weight, ch.planned_start_date::text AS planned_start_date,
  ch.planned_end_date::text AS planned_end_date, ch.actual_start_date::text AS actual_start_date,
  ch.actual_end_date::text AS actual_end_date, ch.teaching_status, ch.validation_status,
  ch.declared_percent, ch.validated_percent, ch.cycle, ch.progress_version,
  ch.submitted_progress_version, ch.submitted_percent, ch.submitted_at, ch.submitted_by::text AS submitted_by,
  ch.validated_at, ch.validated_by::text AS validated_by, ch.covered_topics, ch.public_note,
  ch.row_version, ch.archived_at, ch.archive_reason, ch.created_at, ch.updated_at`;

const PROGRAM_COLUMNS = `
  p.id::text AS id, p.school_id::text AS school_id, p.school_course_id::text AS school_course_id,
  p.class_id::text AS class_id, p.subject_id::text AS subject_id, p.academic_year_id::text AS academic_year_id,
  p.weighting_method, p.status, p.structure_version, p.row_version, p.created_at, p.updated_at`;

const COURSE_COLUMNS = `
  sc.id::text AS id, sc.school_id::text AS school_id, sc.class_id::text AS class_id,
  sc.subject_id::text AS subject_id, sc.teacher_id::text AS teacher_id, sc.course_code,
  lower(coalesce(sc.status, 'active')) AS status,
  c.name AS class_name, c.class_code, lower(coalesce(c.status, 'active')) AS class_status,
  c.academic_year_id::text AS academic_year_id, s.name AS subject_name`;

function lockClause(lock) {
  if (lock === "update") return " FOR UPDATE";
  if (lock === "share") return " FOR SHARE";
  return "";
}

function toChapter(row) {
  if (!row) return null;
  const num = (value) => (value === null || value === undefined ? null : Number(value));
  return {
    id: row.id,
    schoolId: row.school_id,
    programId: row.program_id,
    parentChapterId: row.parent_chapter_id ?? null,
    title: row.title,
    description: row.description ?? null,
    objectives: row.objectives ?? null,
    displayOrder: Number(row.display_order ?? 0),
    plannedHours: num(row.planned_hours),
    weight: num(row.weight),
    plannedStartDate: row.planned_start_date ?? null,
    plannedEndDate: row.planned_end_date ?? null,
    actualStartDate: row.actual_start_date ?? null,
    actualEndDate: row.actual_end_date ?? null,
    teachingStatus: row.teaching_status,
    validationStatus: row.validation_status,
    declaredPercent: Number(row.declared_percent ?? 0),
    validatedPercent: num(row.validated_percent),
    cycle: Number(row.cycle),
    progressVersion: Number(row.progress_version),
    submittedProgressVersion: num(row.submitted_progress_version),
    submittedPercent: num(row.submitted_percent),
    submittedAt: row.submitted_at ?? null,
    submittedBy: row.submitted_by ?? null,
    validatedAt: row.validated_at ?? null,
    validatedBy: row.validated_by ?? null,
    coveredTopics: row.covered_topics ?? null,
    publicNote: row.public_note ?? null,
    rowVersion: Number(row.row_version),
    archivedAt: row.archived_at ?? null,
    archiveReason: row.archive_reason ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function toProgram(row) {
  if (!row) return null;
  return {
    id: row.id,
    schoolId: row.school_id,
    schoolCourseId: row.school_course_id,
    classId: row.class_id,
    subjectId: row.subject_id,
    academicYearId: row.academic_year_id,
    weightingMethod: row.weighting_method,
    status: row.status,
    structureVersion: Number(row.structure_version),
    rowVersion: Number(row.row_version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function readSchoolSettings(db, schoolId, lock) {
  const row = await db.one(
    `SELECT pedagogical_progress_enabled, pedagogical_progress_families_validated_only
       FROM school_settings WHERE school_id = $1::uuid${lockClause(lock)}`,
    [schoolId],
  );
  return {
    exists: Boolean(row),
    enabled: Boolean(row?.pedagogical_progress_enabled),
    familiesValidatedOnly: Boolean(row?.pedagogical_progress_families_validated_only),
  };
}

async function readClassSettings(db, schoolId, classId, lock) {
  const row = await db.one(
    `SELECT id::text AS id, class_id::text AS class_id, academic_year_id::text AS academic_year_id, enabled,
            self_validation_allowed, row_version, enabled_at, disabled_at, updated_at
       FROM pedago_class_settings WHERE school_id = $1::uuid AND class_id = $2::uuid${lockClause(lock)}`,
    [schoolId, classId],
  );
  if (!row) return null;
  return {
    id: row.id,
    classId: row.class_id,
    academicYearId: row.academic_year_id,
    enabled: Boolean(row.enabled),
    selfValidationAllowed: Boolean(row.self_validation_allowed),
    rowVersion: Number(row.row_version),
    enabledAt: row.enabled_at,
    disabledAt: row.disabled_at,
    updatedAt: row.updated_at,
  };
}

async function readCourse(db, schoolId, schoolCourseId, lock) {
  if (!isUuid(schoolCourseId)) return null;
  // Verrou uniquement sur la ligne du cours (OF sc) : classes et matières restent lisibles.
  const lockSql = lock === "share" ? " FOR SHARE OF sc" : "";
  return db.one(
    `SELECT ${COURSE_COLUMNS}
       FROM school_courses sc
       JOIN classes c ON c.id = sc.class_id AND c.school_id = sc.school_id
       JOIN subjects s ON s.id = sc.subject_id AND s.school_id = sc.school_id
      WHERE sc.id = $1::uuid AND sc.school_id = $2::uuid${lockSql}`,
    [schoolCourseId, schoolId],
  );
}

async function listCourses(db, schoolId, { academicYearId, classId, teacherId }) {
  const params = [schoolId];
  const where = ["sc.school_id = $1::uuid"];
  if (academicYearId) {
    params.push(academicYearId);
    where.push(`c.academic_year_id = $${params.length}::uuid`);
  }
  if (classId) {
    params.push(classId);
    where.push(`sc.class_id = $${params.length}::uuid`);
  }
  if (teacherId) {
    params.push(teacherId);
    const idx = params.length;
    where.push(`(sc.teacher_id = $${idx}::uuid OR EXISTS (
      SELECT 1 FROM teacher_assignments ta
       WHERE ta.teacher_id = $${idx}::uuid AND ta.school_id = sc.school_id
         AND ta.class_id = sc.class_id AND ta.subject_id = sc.subject_id AND ta.status = 'active'))`);
  }
  return db.all(
    `SELECT ${COURSE_COLUMNS},
            p.id::text AS program_id, p.weighting_method, p.structure_version, p.row_version AS program_row_version,
            coalesce(pcs.enabled, FALSE) AS class_enabled
       FROM school_courses sc
       JOIN classes c ON c.id = sc.class_id AND c.school_id = sc.school_id
       JOIN subjects s ON s.id = sc.subject_id AND s.school_id = sc.school_id
       LEFT JOIN pedago_programs p
              ON p.school_id = sc.school_id AND p.school_course_id = sc.id AND p.status = 'active'
       LEFT JOIN pedago_class_settings pcs ON pcs.school_id = sc.school_id AND pcs.class_id = sc.class_id
      WHERE ${where.join(" AND ")}
      ORDER BY c.name, s.name, sc.course_code`,
    params,
  );
}

async function readActiveProgramForCourse(db, schoolId, schoolCourseId, lock) {
  const row = await db.one(
    `SELECT ${PROGRAM_COLUMNS} FROM pedago_programs p
      WHERE p.school_id = $1::uuid AND p.school_course_id = $2::uuid AND p.status = 'active'${lockClause(lock)}`,
    [schoolId, schoolCourseId],
  );
  return toProgram(row);
}

async function readProgram(db, schoolId, programId, lock) {
  if (!isUuid(programId)) return null;
  const row = await db.one(
    `SELECT ${PROGRAM_COLUMNS} FROM pedago_programs p
      WHERE p.school_id = $1::uuid AND p.id = $2::uuid${lockClause(lock)}`,
    [schoolId, programId],
  );
  return toProgram(row);
}

async function readChapter(db, schoolId, chapterId, lock) {
  if (!isUuid(chapterId)) return null;
  const row = await db.one(
    `SELECT ${CHAPTER_COLUMNS} FROM pedago_chapters ch
      WHERE ch.school_id = $1::uuid AND ch.id = $2::uuid${lockClause(lock)}`,
    [schoolId, chapterId],
  );
  return toChapter(row);
}

async function listChapters(db, schoolId, programId, { includeArchived = false } = {}) {
  const rows = await db.all(
    `SELECT ${CHAPTER_COLUMNS} FROM pedago_chapters ch
      WHERE ch.school_id = $1::uuid AND ch.program_id = $2::uuid
        ${includeArchived ? "" : "AND ch.archived_at IS NULL"}
      ORDER BY ch.parent_chapter_id NULLS FIRST, ch.display_order, ch.created_at, ch.id`,
    [schoolId, programId],
  );
  return rows.map(toChapter);
}

async function hasActiveChildren(db, schoolId, chapterId) {
  const row = await db.one(
    `SELECT 1 AS ok FROM pedago_chapters
      WHERE school_id = $1::uuid AND parent_chapter_id = $2::uuid AND archived_at IS NULL LIMIT 1`,
    [schoolId, chapterId],
  );
  return Boolean(row?.ok);
}

async function nextDisplayOrder(db, schoolId, programId, parentChapterId) {
  const row = await db.one(
    `SELECT coalesce(max(display_order) + 1, 0) AS next FROM pedago_chapters
      WHERE school_id = $1::uuid AND program_id = $2::uuid
        AND parent_chapter_id IS NOT DISTINCT FROM $3::uuid AND archived_at IS NULL`,
    [schoolId, programId, parentChapterId ?? null],
  );
  return Number(row?.next ?? 0);
}

async function findEventByMutation(db, schoolId, clientMutationId) {
  if (!clientMutationId) return null;
  return db.one(
    `SELECT id::text AS id, event_type, chapter_id::text AS chapter_id, program_id::text AS program_id,
            school_course_id::text AS school_course_id, actor_user_id::text AS actor_user_id,
            client_mutation_fingerprint
       FROM pedago_progress_events WHERE school_id = $1::uuid AND client_mutation_id = $2::uuid`,
    [schoolId, clientMutationId],
  );
}

const CHAPTER_PATCH_COLUMNS = Object.freeze({
  title: "title",
  description: "description",
  objectives: "objectives",
  displayOrder: "display_order",
  plannedHours: "planned_hours",
  weight: "weight",
  plannedStartDate: "planned_start_date",
  plannedEndDate: "planned_end_date",
  actualStartDate: "actual_start_date",
  actualEndDate: "actual_end_date",
  teachingStatus: "teaching_status",
  validationStatus: "validation_status",
  declaredPercent: "declared_percent",
  validatedPercent: "validated_percent",
  cycle: "cycle",
  progressVersion: "progress_version",
  submittedProgressVersion: "submitted_progress_version",
  submittedPercent: "submitted_percent",
  submittedAt: "submitted_at",
  submittedBy: "submitted_by",
  validatedAt: "validated_at",
  validatedBy: "validated_by",
  coveredTopics: "covered_topics",
  publicNote: "public_note",
  archivedAt: "archived_at",
  archivedBy: "archived_by",
  archiveReason: "archive_reason",
});

/** Mise à jour d'un chapitre : row_version + 1, updated_by / updated_at, patch partiel. */
async function updateChapter(db, schoolId, chapterId, patch, actorUserId) {
  const sets = [];
  const params = [schoolId, chapterId, actorUserId];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const column = CHAPTER_PATCH_COLUMNS[key];
    if (!column) throw new Error(`updateChapter: champ inconnu ${key}`);
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  }
  const row = await db.one(
    `UPDATE pedago_chapters ch
        SET ${sets.length ? `${sets.join(", ")}, ` : ""}row_version = ch.row_version + 1,
            updated_by = $3::uuid, updated_at = NOW()
      WHERE ch.school_id = $1::uuid AND ch.id = $2::uuid
      RETURNING ${CHAPTER_COLUMNS}`,
    params,
  );
  return toChapter(row);
}

async function insertChapter(db, values) {
  const row = await db.one(
    `INSERT INTO pedago_chapters AS ch (
        school_id, program_id, parent_chapter_id, title, description, objectives, display_order,
        planned_hours, weight, planned_start_date, planned_end_date, created_by, updated_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10::date, $11::date, $12::uuid, $12::uuid)
     RETURNING ${CHAPTER_COLUMNS}`,
    [
      values.schoolId, values.programId, values.parentChapterId ?? null, values.title,
      values.description ?? null, values.objectives ?? null, values.displayOrder,
      values.plannedHours ?? null, values.weight ?? 1, values.plannedStartDate ?? null,
      values.plannedEndDate ?? null, values.actorUserId,
    ],
  );
  return toChapter(row);
}

async function insertProgram(db, values) {
  const row = await db.one(
    `INSERT INTO pedago_programs AS p (
        school_id, school_course_id, class_id, subject_id, academic_year_id, weighting_method, created_by, updated_by)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7::uuid, $7::uuid)
     RETURNING ${PROGRAM_COLUMNS}`,
    [
      values.schoolId, values.schoolCourseId, values.classId, values.subjectId,
      values.academicYearId, values.weightingMethod, values.actorUserId,
    ],
  );
  return toProgram(row);
}

async function bumpProgram(db, schoolId, programId, { weightingMethod, structureChanged }, actorUserId) {
  const row = await db.one(
    `UPDATE pedago_programs p
        SET weighting_method = coalesce($3, p.weighting_method),
            structure_version = p.structure_version + CASE WHEN $4::boolean THEN 1 ELSE 0 END,
            row_version = p.row_version + 1, updated_by = $5::uuid, updated_at = NOW()
      WHERE p.school_id = $1::uuid AND p.id = $2::uuid
      RETURNING ${PROGRAM_COLUMNS}`,
    [schoolId, programId, weightingMethod ?? null, Boolean(structureChanged), actorUserId],
  );
  return toProgram(row);
}

async function insertEvent(db, event) {
  return db.one(
    `INSERT INTO pedago_progress_events (
        id, school_id, chapter_id, program_id, school_course_id, class_id, subject_id, academic_year_id,
        event_type, visibility, cycle, progress_version, structure_version, declared_percent,
        previous_declared_percent, validated_percent, teaching_status, validation_status,
        covered_topics, public_note, internal_note, details, chapter_title, parent_chapter_title,
        subject_name, class_name, actor_user_id, actor_role_keys, actor_display_name, occurred_on,
        notification_key, client_mutation_id, client_mutation_fingerprint)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7::uuid, $8::uuid,
        $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23, $24,
        $25, $26, $27::uuid, $28::text[], $29, $30::date, $31, $32::uuid, $33)
     RETURNING id::text AS id, created_at`,
    [
      event.id, event.schoolId, event.chapterId ?? null, event.programId, event.schoolCourseId,
      event.classId, event.subjectId, event.academicYearId, event.eventType, event.visibility,
      event.cycle ?? null, event.progressVersion ?? null, event.structureVersion ?? null,
      event.declaredPercent ?? null, event.previousDeclaredPercent ?? null, event.validatedPercent ?? null,
      event.teachingStatus ?? null, event.validationStatus ?? null, event.coveredTopics ?? null,
      event.publicNote ?? null, event.internalNote ?? null, JSON.stringify(event.details ?? {}),
      event.chapterTitle ?? null, event.parentChapterTitle ?? null, event.subjectName, event.className,
      event.actorUserId ?? null, event.actorRoleKeys ?? [], event.actorDisplayName ?? null,
      event.occurredOn, event.notificationKey ?? null, event.clientMutationId ?? null,
      event.clientMutationId ? (event.clientMutationFingerprint ?? null) : null,
    ],
  );
}

async function insertDecision(db, decision) {
  return db.one(
    `INSERT INTO pedago_validation_decisions (
        school_id, chapter_id, program_id, event_id, decision, submitted_percent, validated_percent,
        progress_version, structure_version, cycle, weighting_method, chapter_weight, chapter_planned_hours,
        chapter_title, reason, submitted_by, submitted_at, decided_by, decided_role_keys)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
        $16::uuid, $17, $18::uuid, $19::text[])
     RETURNING id::text AS id`,
    [
      decision.schoolId, decision.chapterId, decision.programId, decision.eventId, decision.decision,
      decision.submittedPercent ?? null, decision.validatedPercent ?? null, decision.progressVersion,
      decision.structureVersion, decision.cycle, decision.weightingMethod, decision.chapterWeight,
      decision.chapterPlannedHours ?? null, decision.chapterTitle, decision.reason ?? null,
      decision.submittedBy ?? null, decision.submittedAt ?? null, decision.decidedBy, decision.decidedRoleKeys ?? [],
    ],
  );
}

async function insertAudit(db, { schoolId, userId, action, entityType, entityId, newValue, meta }) {
  await db.query(
    `INSERT INTO audit_logs (school_id, user_id, action, entity_type, entity_id, new_value, ip_address, user_agent)
     VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, $7, $8)`,
    [
      schoolId, userId ?? null, action, entityType, entityId ?? null,
      JSON.stringify(newValue ?? {}), meta?.ipAddress ?? null, meta?.userAgent ?? null,
    ],
  );
}

const EVENT_COLUMNS = `
  e.id::text AS id, e.chapter_id::text AS chapter_id, e.program_id::text AS program_id,
  e.school_course_id::text AS school_course_id, e.class_id::text AS class_id, e.subject_id::text AS subject_id,
  e.academic_year_id::text AS academic_year_id, e.event_type, e.visibility, e.cycle, e.progress_version,
  e.structure_version, e.declared_percent, e.previous_declared_percent, e.validated_percent,
  e.teaching_status, e.validation_status, e.covered_topics, e.public_note, e.internal_note, e.details,
  e.chapter_title, e.parent_chapter_title, e.subject_name, e.class_name, e.actor_user_id::text AS actor_user_id,
  e.actor_role_keys, e.actor_display_name, e.occurred_on::text AS occurred_on, e.created_at,
  e.created_at::text AS created_at_cursor, e.notification_key`;

/**
 * Journal (événements, du plus récent au plus ancien). Filtres : classe, cours, chapitre, période,
 * visibilité, types ; périmètre enseignant (cours affectés) ; pagination par curseur.
 */
async function listEvents(db, schoolId, filters = {}) {
  const params = [schoolId];
  const where = ["e.school_id = $1::uuid"];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace(/\?/g, `$${params.length}`));
  };
  if (filters.classId) add("e.class_id = ?::uuid", filters.classId);
  if (filters.academicYearId) add("e.academic_year_id = ?::uuid", filters.academicYearId);
  if (filters.schoolCourseId) add("e.school_course_id = ?::uuid", filters.schoolCourseId);
  if (filters.chapterId) add("e.chapter_id = ?::uuid", filters.chapterId);
  if (filters.from) add("e.occurred_on >= ?::date", filters.from);
  if (filters.to) add("e.occurred_on <= ?::date", filters.to);
  if (filters.visibility) add("e.visibility = ?", filters.visibility);
  if (Array.isArray(filters.eventTypes) && filters.eventTypes.length) add("e.event_type = ANY(?::text[])", filters.eventTypes);
  if (filters.teacherId) {
    add(`EXISTS (
      SELECT 1 FROM school_courses sc
       WHERE sc.id = e.school_course_id AND sc.school_id = e.school_id
         AND (sc.teacher_id = ?::uuid OR EXISTS (
           SELECT 1 FROM teacher_assignments ta
            WHERE ta.teacher_id = ?::uuid AND ta.school_id = sc.school_id AND ta.class_id = sc.class_id
              AND ta.subject_id = sc.subject_id AND ta.status = 'active')))`, filters.teacherId);
  }
  if (filters.cursor) {
    params.push(filters.cursor.occurredOn, filters.cursor.createdAt, filters.cursor.id);
    const base = params.length - 2;
    where.push(`(e.occurred_on, e.created_at, e.id) < ($${base}::date, $${base + 1}::timestamptz, $${base + 2}::uuid)`);
  }
  params.push(filters.limit ?? 50);
  return db.all(
    `SELECT ${EVENT_COLUMNS} FROM pedago_progress_events e
      WHERE ${where.join(" AND ")}
      ORDER BY e.occurred_on DESC, e.created_at DESC, e.id DESC
      LIMIT $${params.length}`,
    params,
  );
}

async function listChapterEvents(db, schoolId, chapterId) {
  return db.all(
    `SELECT ${EVENT_COLUMNS} FROM pedago_progress_events e
      WHERE e.school_id = $1::uuid AND e.chapter_id = $2::uuid
      ORDER BY e.created_at, e.id`,
    [schoolId, chapterId],
  );
}

async function listChapterDecisions(db, schoolId, chapterId) {
  return db.all(
    `SELECT d.id::text AS id, d.event_id::text AS event_id, d.decision, d.submitted_percent, d.validated_percent,
            d.progress_version, d.structure_version, d.cycle, d.weighting_method, d.chapter_weight,
            d.chapter_planned_hours, d.chapter_title, d.reason, d.submitted_by::text AS submitted_by,
            d.submitted_at, d.decided_by::text AS decided_by, d.decided_role_keys, d.created_at
       FROM pedago_validation_decisions d
      WHERE d.school_id = $1::uuid AND d.chapter_id = $2::uuid
      ORDER BY d.created_at, d.id`,
    [schoolId, chapterId],
  );
}

/** Chapitres en attente de validation (périmètre : établissement ou cours affectés). */
async function listPendingChapters(db, schoolId, { teacherId, classId } = {}) {
  const params = [schoolId];
  const where = ["ch.school_id = $1::uuid", "ch.validation_status = 'pending'", "ch.archived_at IS NULL", "p.status = 'active'"];
  if (classId) {
    params.push(classId);
    where.push(`p.class_id = $${params.length}::uuid`);
  }
  if (teacherId) {
    params.push(teacherId);
    const idx = params.length;
    where.push(`(sc.teacher_id = $${idx}::uuid OR EXISTS (
      SELECT 1 FROM teacher_assignments ta
       WHERE ta.teacher_id = $${idx}::uuid AND ta.school_id = sc.school_id AND ta.class_id = sc.class_id
         AND ta.subject_id = sc.subject_id AND ta.status = 'active'))`);
  }
  const rows = await db.all(
    `SELECT ${CHAPTER_COLUMNS}, p.school_course_id::text AS school_course_id, p.class_id::text AS class_id,
            c.name AS class_name, s.name AS subject_name, parent.title AS parent_title,
            coalesce(pcs.self_validation_allowed, FALSE) AS self_validation_allowed
       FROM pedago_chapters ch
       JOIN pedago_programs p ON p.school_id = ch.school_id AND p.id = ch.program_id
       JOIN school_courses sc ON sc.id = p.school_course_id AND sc.school_id = p.school_id
       JOIN classes c ON c.id = p.class_id
       JOIN subjects s ON s.id = p.subject_id
       LEFT JOIN pedago_chapters parent ON parent.school_id = ch.school_id AND parent.id = ch.parent_chapter_id
       LEFT JOIN pedago_class_settings pcs ON pcs.school_id = p.school_id AND pcs.class_id = p.class_id
      WHERE ${where.join(" AND ")}
      ORDER BY ch.submitted_at, ch.id`,
    params,
  );
  return rows.map((row) => ({
    ...toChapter(row),
    schoolCourseId: row.school_course_id,
    classId: row.class_id,
    className: row.class_name,
    subjectName: row.subject_name,
    parentTitle: row.parent_title ?? null,
  }));
}

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value ?? ""));
}

module.exports = {
  isUuid,
  toChapter,
  toProgram,
  readSchoolSettings,
  readClassSettings,
  readCourse,
  listCourses,
  readActiveProgramForCourse,
  readProgram,
  readChapter,
  listChapters,
  hasActiveChildren,
  nextDisplayOrder,
  findEventByMutation,
  updateChapter,
  insertChapter,
  insertProgram,
  bumpProgram,
  insertEvent,
  insertDecision,
  insertAudit,
  listEvents,
  listChapterEvents,
  listChapterDecisions,
  listPendingChapters,
};
