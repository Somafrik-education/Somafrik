"use strict";

/**
 * PEDAGO-PROGRESSION-01 — service du socle backend (PR 1).
 *
 * Chaque écriture : une transaction, verrous dans l'ordre du store, contrôle de version optimiste,
 * événement(s) immuable(s) avec libellés figés, décision de validation le cas échéant, audit.
 * Aucune notification n'est émise (PR 3) : les identifiants stables sont seulement préparés.
 */

const crypto = require("node:crypto");
const notifications = require("./pedagogicalProgressNotifications");
const store = require("../db/pedagogicalProgressPgStore");
const access = require("./pedagogicalProgressAccess");
const { PROGRESS, VALIDATION, SETTINGS } = require("./pedagogicalProgressRbacPolicy");
const { computeProgramProgress, WEIGHTING_METHODS, NOT_PROVIDED_LABEL, validatedProgramStatus } = require("./pedagogicalProgressCalculation");
const {
  PEDAGO_ERROR,
  createHttpError,
  planProgressTransition,
  readOptionalText,
  readReason,
  readExpectedVersion,
  assertExpectedVersion,
} = require("./pedagogicalProgressWorkflow");

/** Garde d'activation : tant que les écrans (PR 2) et notifications (PR 3) n'existent pas, aucune activation. */
const ACTIVATION_ENV = "SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION";

/** Contexte de distribution propre à chaque événement (jamais de note interne ni de motif). */
function notificationExtra(planned, before, chapter, actor) {
  switch (planned.eventType) {
    case "submitted":
      return { submittedBy: actor.userId };
    case "validated":
      return { submittedBy: before.submittedBy ?? null, validatedPercent: planned.validatedPercent ?? chapter.validatedPercent ?? null };
    case "correction_requested":
      return { submittedBy: before.submittedBy ?? null };
    case "chapter_reopened":
      return {
        previousValidated: planned.details?.previousValidatedPercent !== null && planned.details?.previousValidatedPercent !== undefined,
        submissionInvalidated: Boolean(planned.details?.submissionInvalidated),
      };
    default:
      return {};
  }
}

function activationAllowed() {
  return String(process.env[ACTIVATION_ENV] ?? "").trim().toLowerCase() === "allowed";
}

const notFound = (what = "Ressource") => createHttpError(404, `${what} introuvable.`, PEDAGO_ERROR.NOT_FOUND);
const invalid = (message) => createHttpError(400, message, PEDAGO_ERROR.INVALID_INPUT);

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function isoOrNull(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function readUuidOrNull(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim().toLowerCase();
  if (!store.isUuid(text)) throw invalid(`${label} invalide.`);
  return text;
}

function readClientMutationId(body) {
  return readUuidOrNull(body?.clientMutationId, "clientMutationId");
}

function readBoolean(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw invalid(`${label} doit être un booléen.`);
  return value;
}

function readDateOrNull(value, label) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
    throw invalid(`${label} invalide (AAAA-MM-JJ).`);
  }
  return text;
}

function readPositiveNumberOrNull(value, label, { allowNull = true } = {}) {
  if (value === undefined) return undefined;
  if (value === null || value === "") {
    if (!allowNull) throw invalid(`${label} est obligatoire.`);
    return null;
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > 9999) throw invalid(`${label} doit être un nombre strictement positif.`);
  return Math.round(number * 100) / 100;
}

function readTitle(value, { required }) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !value.trim()) throw invalid("Le titre du chapitre est obligatoire.");
  const title = value.trim();
  if (title.length > 300) throw invalid("Le titre du chapitre dépasse 300 caractères.");
  return title;
}

/** Erreurs PostgreSQL du module → réponses HTTP stables (aucun détail SQL exposé). */
function mapDbError(error) {
  if (!error || error.statusCode) return error;
  const message = String(error.message ?? "");
  const pedago = /^(PEDAGO_[A-Z_]+):\s*(.*)$/.exec(message);
  if (error.code === "23514" && pedago) {
    return createHttpError(409, pedago[2] || "Opération refusée.", pedago[1]);
  }
  if (error.code === "23514") return createHttpError(400, "Données incohérentes.", PEDAGO_ERROR.INVALID_INPUT);
  if (error.code === "23505") {
    if (String(error.constraint ?? "").includes("active_course")) {
      return createHttpError(409, "Un programme actif existe déjà pour ce cours.", "PEDAGO_PROGRAM_EXISTS");
    }
    return createHttpError(409, "Opération déjà enregistrée.", PEDAGO_ERROR.VERSION_CONFLICT);
  }
  if (error.code === "23503") return createHttpError(409, "Référence incohérente.", "PEDAGO_TENANT_MISMATCH");
  if (error.code === "22P02") return invalid("Identifiant invalide.");
  return error;
}

function chapterStaffDto(chapter, figures) {
  return {
    id: chapter.id,
    programId: chapter.programId,
    parentChapterId: chapter.parentChapterId,
    title: chapter.title,
    description: chapter.description,
    objectives: chapter.objectives,
    displayOrder: chapter.displayOrder,
    plannedHours: chapter.plannedHours,
    weight: chapter.weight,
    plannedStartDate: chapter.plannedStartDate,
    plannedEndDate: chapter.plannedEndDate,
    actualStartDate: chapter.actualStartDate,
    actualEndDate: chapter.actualEndDate,
    teachingStatus: figures?.teachingStatus ?? chapter.teachingStatus,
    validationStatus: chapter.validationStatus,
    declaredPercent: figures?.declaredPercent ?? chapter.declaredPercent,
    validatedPercent: figures ? figures.validatedPercent : chapter.validatedPercent,
    remainingPercent: figures?.remainingPercent ?? (100 - chapter.declaredPercent),
    derived: Boolean(figures?.derived),
    late: Boolean(figures?.late),
    cycle: chapter.cycle,
    progressVersion: chapter.progressVersion,
    submittedProgressVersion: chapter.submittedProgressVersion,
    submittedPercent: chapter.submittedPercent,
    submittedAt: isoOrNull(chapter.submittedAt),
    submittedBy: chapter.submittedBy,
    validatedAt: isoOrNull(chapter.validatedAt),
    validatedBy: chapter.validatedBy,
    coveredTopics: chapter.coveredTopics,
    publicNote: chapter.publicNote,
    rowVersion: chapter.rowVersion,
    archivedAt: isoOrNull(chapter.archivedAt),
    archiveReason: chapter.archiveReason,
  };
}

function programDto(program) {
  if (!program) return null;
  return {
    id: program.id,
    schoolCourseId: program.schoolCourseId,
    classId: program.classId,
    subjectId: program.subjectId,
    academicYearId: program.academicYearId,
    weightingMethod: program.weightingMethod,
    status: program.status,
    structureVersion: program.structureVersion,
    rowVersion: program.rowVersion,
  };
}

function progressSummary(progress) {
  const { chapters: _chapters, ...summary } = progress;
  return summary;
}

function courseDto(course) {
  return {
    schoolCourseId: course.id,
    courseCode: course.course_code,
    classId: course.class_id,
    className: course.class_name,
    subjectId: course.subject_id,
    subjectName: course.subject_name,
    academicYearId: course.academic_year_id,
    status: course.status,
    classStatus: course.class_status,
  };
}

function eventStaffDto(row) {
  return {
    id: row.id,
    eventType: row.event_type,
    visibility: row.visibility,
    chapterId: row.chapter_id,
    programId: row.program_id,
    schoolCourseId: row.school_course_id,
    classId: row.class_id,
    subjectId: row.subject_id,
    academicYearId: row.academic_year_id,
    cycle: row.cycle,
    progressVersion: row.progress_version,
    structureVersion: row.structure_version,
    declaredPercent: row.declared_percent,
    previousDeclaredPercent: row.previous_declared_percent,
    validatedPercent: row.validated_percent,
    teachingStatus: row.teaching_status,
    validationStatus: row.validation_status,
    coveredTopics: row.covered_topics,
    publicNote: row.public_note,
    internalNote: row.internal_note,
    details: row.details ?? {},
    chapterTitle: row.chapter_title,
    parentChapterTitle: row.parent_chapter_title,
    subjectName: row.subject_name,
    className: row.class_name,
    actorUserId: row.actor_user_id,
    actorRoleKeys: row.actor_role_keys ?? [],
    actorDisplayName: row.actor_display_name,
    occurredOn: row.occurred_on,
    createdAt: isoOrNull(row.created_at),
    notificationKey: row.notification_key,
  };
}

/** Journal familial : uniquement des champs publics, jamais de note interne, d'acteur ou de détail. */
function eventFamilyDto(row, { validatedOnly }) {
  const dto = {
    id: row.id,
    eventType: row.event_type,
    occurredOn: row.occurred_on,
    subjectName: row.subject_name,
    className: row.class_name,
    chapterTitle: row.chapter_title,
    parentChapterTitle: row.parent_chapter_title,
    validatedPercent: row.validated_percent,
    coveredTopics: row.covered_topics,
  };
  if (!validatedOnly) {
    dto.declaredPercent = row.declared_percent;
    dto.teachingStatus = row.teaching_status;
    dto.publicNote = row.public_note;
  }
  return dto;
}

const FAMILY_VALIDATION_STATUS = Object.freeze({
  none: "not_submitted",
  pending: "pending_validation",
  validated: "validated",
  // Une demande de correction est une information interne : la famille voit « non validée ».
  correction_requested: "not_validated",
});

function encodeCursor(row) {
  if (!row) return null;
  return Buffer.from(JSON.stringify([row.occurred_on, row.created_at_cursor, row.id])).toString("base64url");
}

function decodeCursor(value) {
  if (!value) return null;
  try {
    const [occurredOn, createdAt, id] = JSON.parse(Buffer.from(String(value), "base64url").toString("utf8"));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn) || !store.isUuid(id) || !createdAt) throw new Error("cursor");
    return { occurredOn, createdAt, id };
  } catch {
    throw invalid("Curseur invalide.");
  }
}

function readLimit(value) {
  if (value === undefined || value === null || value === "") return 50;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 200) throw invalid("limit doit être compris entre 1 et 200.");
  return number;
}

function createPedagogicalProgressService({ repository }) {
  const repo = repository;
  if (!repo || typeof repo.withTransaction !== "function" || typeof repo.one !== "function" || repo.engine === "memory") {
    return {
      unavailable: true,
    };
  }

  async function withTx(fn) {
    try {
      return await repo.withTransaction(fn);
    } catch (error) {
      throw mapDbError(error);
    }
  }

  async function currentYearId(db, schoolId) {
    const row = await db.one(
      `SELECT id::text AS id FROM academic_years WHERE school_id = $1::uuid AND is_current = TRUE
        ORDER BY start_date DESC NULLS LAST LIMIT 1`,
      [schoolId],
    );
    return row?.id ?? null;
  }

  async function audit(db, actor, action, entityType, entityId, newValue, meta) {
    await store.insertAudit(db, {
      schoolId: actor.schoolId,
      userId: actor.userId,
      action: `PEDAGO_PROGRESS_${action}`,
      entityType,
      entityId,
      newValue,
      meta,
    });
  }

  function moduleActive(schoolSettings, classSettings) {
    return Boolean(schoolSettings?.enabled && classSettings?.enabled);
  }

  /**
   * Charge et verrouille le périmètre d'une écriture (ordre du store), puis contrôle droits et état.
   */
  async function lockWriteScope(tx, actor, { schoolCourseId, programId, chapterId }, token) {
    const sid = actor.schoolId;
    let courseId = schoolCourseId;
    if (chapterId) {
      const peek = await store.readChapter(tx, sid, chapterId);
      if (!peek) throw notFound("Chapitre");
      programId = peek.programId;
    }
    if (programId) {
      const peek = await store.readProgram(tx, sid, programId);
      if (!peek) throw notFound("Programme");
      courseId = peek.schoolCourseId;
    }
    const peekCourse = await store.readCourse(tx, sid, courseId);
    if (!peekCourse) throw notFound("Cours");

    const schoolSettings = await store.readSchoolSettings(tx, sid, "share");
    const classSettings = await store.readClassSettings(tx, sid, peekCourse.class_id, "share");
    const course = await store.readCourse(tx, sid, courseId, "share");
    const program = programId ? await store.readProgram(tx, sid, programId, "update") : null;
    const chapter = chapterId ? await store.readChapter(tx, sid, chapterId, "update") : null;

    const authority = await access.authorizeCourse(tx, actor, course, token);
    if (!moduleActive(schoolSettings, classSettings)) {
      throw createHttpError(409, "Progression pédagogique désactivée pour cette classe : écritures suspendues.", PEDAGO_ERROR.MODULE_DISABLED);
    }
    if (course.status !== "active" || course.class_status !== "active") {
      throw createHttpError(409, "Cours ou classe archivé : lecture seule.", PEDAGO_ERROR.READ_ONLY);
    }
    if (program && program.status !== "active") {
      throw createHttpError(409, "Programme archivé : lecture seule.", PEDAGO_ERROR.READ_ONLY);
    }
    return { schoolSettings, classSettings, course, program, chapter, authority };
  }

  async function parentTitleOf(db, schoolId, chapter) {
    if (!chapter?.parentChapterId) return null;
    const row = await db.one(
      "SELECT title FROM pedago_chapters WHERE school_id = $1::uuid AND id = $2::uuid",
      [schoolId, chapter.parentChapterId],
    );
    return row?.title ?? null;
  }

  function baseEvent(actor, ctx, program) {
    return {
      schoolId: actor.schoolId,
      programId: program.id,
      schoolCourseId: ctx.course.id,
      classId: ctx.course.class_id,
      subjectId: ctx.course.subject_id,
      academicYearId: ctx.course.academic_year_id,
      subjectName: ctx.course.subject_name,
      className: ctx.course.class_name,
      actorUserId: actor.userId,
      actorRoleKeys: actor.roleKeys,
      actorDisplayName: actor.displayName,
      structureVersion: program.structureVersion,
    };
  }

  async function programState(db, actor, program) {
    const chapters = await store.listChapters(db, actor.schoolId, program.id);
    const progress = computeProgramProgress({ weightingMethod: program.weightingMethod, chapters, today: todayIso() });
    return {
      program: programDto(program),
      progress: progressSummary(progress),
      chapters: chapters.map((chapter) => chapterStaffDto(chapter, progress.chapters[chapter.id])),
    };
  }

  /**
   * Empreinte d'une opération rejouable : opération, cible exacte (cours / programme / chapitre)
   * et charge utile normalisée (clés triées, clientMutationId exclu).
   */
  function mutationFingerprint(operation, target, body) {
    const canonical = (value) => {
      if (Array.isArray(value)) return value.map(canonical);
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.keys(value).sort()
          .filter((key) => key !== "clientMutationId" && value[key] !== undefined)
          .map((key) => [key, canonical(value[key])]));
      }
      return value;
    };
    const payload = JSON.stringify({ operation, target, body: canonical(body ?? {}) });
    return crypto.createHash("sha256").update(payload).digest("hex");
  }

  /**
   * Rejeu par clientMutationId : l'événement connu doit correspondre exactement à l'opération,
   * au cours autorisé, à la cible, à l'acteur et à la charge utile. Toute divergence → 409
   * générique, sans aucune donnée de l'opération d'origine.
   */
  async function replayIfKnown(tx, actor, clientMutationId, expectation) {
    if (!clientMutationId) return null;
    const known = await store.findEventByMutation(tx, actor.schoolId, clientMutationId);
    if (!known) return null;
    const same = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
    const matches = known.event_type === expectation.eventType
      && same(known.school_course_id, expectation.schoolCourseId)
      && same(known.actor_user_id, actor.userId)
      && (expectation.chapterId ? same(known.chapter_id, expectation.chapterId) : true)
      && (expectation.programId ? same(known.program_id, expectation.programId) : true)
      && Boolean(known.client_mutation_fingerprint)
      && known.client_mutation_fingerprint === expectation.fingerprint;
    if (!matches) {
      throw createHttpError(409, "clientMutationId déjà utilisé pour une autre opération.", PEDAGO_ERROR.MUTATION_REPLAY_MISMATCH);
    }
    return known;
  }

  function replayMismatch() {
    return createHttpError(409, "clientMutationId déjà utilisé pour une autre opération.", PEDAGO_ERROR.MUTATION_REPLAY_MISMATCH);
  }

  // ---------------------------------------------------------------------------
  // Paramétrage (activation établissement / classe, option familles, auto-validation)
  // ---------------------------------------------------------------------------

  async function getSettings(actor, query) {
    access.authorizeSettings(actor, SETTINGS.READ);
    const sid = actor.schoolId;
    const yearId = readUuidOrNull(query?.academicYearId, "academicYearId") ?? await currentYearId(repo, sid);
    const school = await store.readSchoolSettings(repo, sid);
    const classes = yearId
      ? await repo.all(
        `SELECT c.id::text AS class_id, c.name, c.class_code, lower(coalesce(c.status, 'active')) AS status,
                pcs.enabled, pcs.self_validation_allowed, pcs.row_version, pcs.enabled_at, pcs.disabled_at
           FROM classes c
           LEFT JOIN pedago_class_settings pcs ON pcs.school_id = c.school_id AND pcs.class_id = c.id
          WHERE c.school_id = $1::uuid AND c.academic_year_id = $2::uuid
          ORDER BY c.name, c.class_code`,
        [sid, yearId],
      )
      : [];
    return {
      school: { enabled: school.enabled, familiesValidatedOnly: school.familiesValidatedOnly, configured: school.exists },
      activationAllowed: activationAllowed(),
      academicYearId: yearId,
      classes: classes.map((row) => ({
        classId: row.class_id,
        className: row.name,
        classCode: row.class_code,
        classStatus: row.status,
        configured: row.row_version !== null && row.row_version !== undefined,
        enabled: Boolean(row.enabled),
        selfValidationAllowed: Boolean(row.self_validation_allowed),
        rowVersion: row.row_version === null || row.row_version === undefined ? null : Number(row.row_version),
        enabledAt: isoOrNull(row.enabled_at),
        disabledAt: isoOrNull(row.disabled_at),
      })),
    };
  }

  function assertActivationAllowed(turningOn) {
    if (turningOn && !activationAllowed()) {
      throw createHttpError(
        409,
        "Activation verrouillée : les écrans et notifications de la progression pédagogique ne sont pas encore livrés.",
        "PEDAGO_ACTIVATION_LOCKED",
      );
    }
  }

  async function updateSchoolSettings(actor, body, meta) {
    access.authorizeSettings(actor, SETTINGS.UPDATE);
    const enabled = readBoolean(body?.enabled, "enabled");
    const familiesValidatedOnly = readBoolean(body?.familiesValidatedOnly, "familiesValidatedOnly");
    if (enabled === undefined && familiesValidatedOnly === undefined) throw invalid("Aucune modification demandée.");
    return withTx(async (tx) => {
      const current = await store.readSchoolSettings(tx, actor.schoolId, "update");
      if (!current.exists) {
        throw createHttpError(409, "Paramètres de l'établissement absents : configurez d'abord l'établissement.", "PEDAGO_SCHOOL_SETTINGS_MISSING");
      }
      assertActivationAllowed(enabled === true && !current.enabled);
      await tx.query(
        `UPDATE school_settings
            SET pedagogical_progress_enabled = coalesce($2, pedagogical_progress_enabled),
                pedagogical_progress_families_validated_only = coalesce($3, pedagogical_progress_families_validated_only),
                updated_at = NOW()
          WHERE school_id = $1::uuid`,
        [actor.schoolId, enabled ?? null, familiesValidatedOnly ?? null],
      );
      const next = await store.readSchoolSettings(tx, actor.schoolId);
      await audit(tx, actor, "SCHOOL_SETTINGS_UPDATED", "school_settings", actor.schoolId, {
        before: { enabled: current.enabled, familiesValidatedOnly: current.familiesValidatedOnly },
        after: { enabled: next.enabled, familiesValidatedOnly: next.familiesValidatedOnly },
      }, meta);
      return { school: { enabled: next.enabled, familiesValidatedOnly: next.familiesValidatedOnly, configured: true } };
    });
  }

  async function updateClassSettings(actor, classId, body, meta) {
    access.authorizeSettings(actor, SETTINGS.UPDATE);
    const id = readUuidOrNull(classId, "classId");
    if (!id) throw notFound("Classe");
    const enabled = readBoolean(body?.enabled, "enabled");
    const selfValidationAllowed = readBoolean(body?.selfValidationAllowed, "selfValidationAllowed");
    if (enabled === undefined && selfValidationAllowed === undefined) throw invalid("Aucune modification demandée.");
    return withTx(async (tx) => {
      const klass = await tx.one(
        `SELECT id::text AS id, academic_year_id::text AS academic_year_id FROM classes
          WHERE id = $1::uuid AND school_id = $2::uuid FOR SHARE`,
        [id, actor.schoolId],
      );
      if (!klass) throw notFound("Classe");
      let current = await store.readClassSettings(tx, actor.schoolId, id, "update");
      if (current) {
        assertExpectedVersion(current.rowVersion, readExpectedVersion(body?.expectedRowVersion), "expectedRowVersion", {
          enabled: current.enabled,
          selfValidationAllowed: current.selfValidationAllowed,
          rowVersion: current.rowVersion,
        });
      }
      const wasEnabled = Boolean(current?.enabled);
      assertActivationAllowed(enabled === true && !wasEnabled);
      if (!current) {
        await tx.query(
          `INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id, created_by, updated_by)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $4::uuid)
           ON CONFLICT (school_id, class_id) DO NOTHING`,
          [actor.schoolId, id, klass.academic_year_id, actor.userId],
        );
        current = await store.readClassSettings(tx, actor.schoolId, id, "update");
        if (current.rowVersion !== 1) {
          throw createHttpError(409, "Paramétrage modifié entre-temps. Rechargez puis recommencez.", PEDAGO_ERROR.VERSION_CONFLICT);
        }
      }
      const turningOn = enabled === true && !current.enabled;
      const turningOff = enabled === false && current.enabled;
      await tx.query(
        `UPDATE pedago_class_settings
            SET enabled = coalesce($3, enabled),
                self_validation_allowed = coalesce($4, self_validation_allowed),
                enabled_at = CASE WHEN $5::boolean THEN NOW() ELSE enabled_at END,
                enabled_by = CASE WHEN $5::boolean THEN $7::uuid ELSE enabled_by END,
                disabled_at = CASE WHEN $6::boolean THEN NOW() ELSE disabled_at END,
                disabled_by = CASE WHEN $6::boolean THEN $7::uuid ELSE disabled_by END,
                row_version = row_version + 1, updated_by = $7::uuid, updated_at = NOW()
          WHERE school_id = $1::uuid AND class_id = $2::uuid`,
        [actor.schoolId, id, enabled ?? null, selfValidationAllowed ?? null, turningOn, turningOff, actor.userId],
      );
      const next = await store.readClassSettings(tx, actor.schoolId, id);
      await audit(tx, actor, "CLASS_SETTINGS_UPDATED", "pedago_class_settings", next.id, {
        classId: id,
        before: { enabled: wasEnabled, selfValidationAllowed: Boolean(current.selfValidationAllowed) },
        after: { enabled: next.enabled, selfValidationAllowed: next.selfValidationAllowed },
      }, meta);
      return {
        classSettings: {
          classId: id,
          academicYearId: next.academicYearId,
          enabled: next.enabled,
          selfValidationAllowed: next.selfValidationAllowed,
          rowVersion: next.rowVersion,
          enabledAt: isoOrNull(next.enabledAt),
          disabledAt: isoOrNull(next.disabledAt),
        },
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Lecture personnel / enseignant
  // ---------------------------------------------------------------------------

  async function listCourses(actor, query) {
    const scope = await access.courseListScope(actor, PROGRESS.READ);
    if (scope.empty) return { academicYearId: null, courses: [] };
    const sid = actor.schoolId;
    const yearId = readUuidOrNull(query?.academicYearId, "academicYearId") ?? await currentYearId(repo, sid);
    const classId = readUuidOrNull(query?.classId, "classId");
    const school = await store.readSchoolSettings(repo, sid);
    const rows = yearId ? await store.listCourses(repo, sid, { academicYearId: yearId, classId, teacherId: scope.teacherId }) : [];
    const courses = [];
    for (const row of rows) {
      let progress = computeProgramProgress({ chapters: [] });
      if (row.program_id) {
        const chapters = await store.listChapters(repo, sid, row.program_id);
        progress = computeProgramProgress({ weightingMethod: row.weighting_method, chapters, today: todayIso() });
      }
      courses.push({
        ...courseDto(row),
        moduleActive: Boolean(school.enabled && row.class_enabled),
        programId: row.program_id ?? null,
        progress: progressSummary(progress),
      });
    }
    return { academicYearId: yearId, authority: scope.authority, courses };
  }

  async function getCourseProgram(actor, schoolCourseId) {
    const sid = actor.schoolId;
    const course = await store.readCourse(repo, sid, schoolCourseId);
    if (!course) throw notFound("Cours");
    const authority = await access.authorizeCourse(repo, actor, course, PROGRESS.READ);
    const school = await store.readSchoolSettings(repo, sid);
    const classSettings = await store.readClassSettings(repo, sid, course.class_id);
    const program = await store.readActiveProgramForCourse(repo, sid, course.id);
    const base = {
      course: courseDto(course),
      authority: authority.authority,
      moduleActive: moduleActive(school, classSettings),
      selfValidationAllowed: Boolean(classSettings?.selfValidationAllowed),
    };
    if (!program) {
      return {
        ...base,
        program: null,
        progress: progressSummary(computeProgramProgress({ chapters: [] })),
        chapters: [],
      };
    }
    return { ...base, ...(await programState(repo, actor, program)) };
  }

  async function authorizeChapterRead(db, actor, chapterId, token) {
    const chapter = await store.readChapter(db, actor.schoolId, chapterId);
    if (!chapter) throw notFound("Chapitre");
    const program = await store.readProgram(db, actor.schoolId, chapter.programId);
    const course = await store.readCourse(db, actor.schoolId, program.schoolCourseId);
    await access.authorizeCourse(db, actor, course, token);
    return { chapter, program, course };
  }

  async function getChapterHistory(actor, chapterId) {
    const { chapter, program, course } = await authorizeChapterRead(repo, actor, chapterId, PROGRESS.READ);
    const events = await store.listChapterEvents(repo, actor.schoolId, chapter.id);
    const decisions = await store.listChapterDecisions(repo, actor.schoolId, chapter.id);
    return {
      course: courseDto(course),
      program: programDto(program),
      chapter: chapterStaffDto(chapter),
      events: events.map(eventStaffDto),
      decisions: decisions.map((row) => ({
        id: row.id,
        eventId: row.event_id,
        decision: row.decision,
        submittedPercent: row.submitted_percent,
        validatedPercent: row.validated_percent,
        progressVersion: row.progress_version,
        structureVersion: row.structure_version,
        cycle: row.cycle,
        weightingMethod: row.weighting_method,
        chapterWeight: row.chapter_weight === null ? null : Number(row.chapter_weight),
        chapterPlannedHours: row.chapter_planned_hours === null ? null : Number(row.chapter_planned_hours),
        chapterTitle: row.chapter_title,
        reason: row.reason,
        submittedBy: row.submitted_by,
        submittedAt: isoOrNull(row.submitted_at),
        decidedBy: row.decided_by,
        decidedRoleKeys: row.decided_role_keys ?? [],
        createdAt: isoOrNull(row.created_at),
      })),
    };
  }

  async function getJournal(actor, query) {
    const scope = await access.courseListScope(actor, PROGRESS.READ);
    const limit = readLimit(query?.limit);
    if (scope.empty) return { events: [], nextCursor: null };
    const schoolCourseId = readUuidOrNull(query?.schoolCourseId, "schoolCourseId");
    if (schoolCourseId) {
      const course = await store.readCourse(repo, actor.schoolId, schoolCourseId);
      if (!course) throw notFound("Cours");
      await access.authorizeCourse(repo, actor, course, PROGRESS.READ);
    }
    const rows = await store.listEvents(repo, actor.schoolId, {
      classId: readUuidOrNull(query?.classId, "classId"),
      academicYearId: readUuidOrNull(query?.academicYearId, "academicYearId"),
      schoolCourseId,
      from: readDateOrNull(query?.from, "from") ?? undefined,
      to: readDateOrNull(query?.to, "to") ?? undefined,
      visibility: query?.visibility === "public" || query?.visibility === "internal" ? query.visibility : undefined,
      teacherId: scope.teacherId,
      cursor: decodeCursor(query?.cursor),
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      events: page.map(eventStaffDto),
      nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]) : null,
    };
  }

  async function listValidations(actor, query) {
    const scope = await access.courseListScope(actor, VALIDATION.READ);
    if (scope.empty) return { pending: [] };
    const rows = await store.listPendingChapters(repo, actor.schoolId, {
      teacherId: scope.teacherId,
      classId: readUuidOrNull(query?.classId, "classId"),
    });
    const pending = [];
    for (const row of rows) {
      const course = await store.readCourse(repo, actor.schoolId, row.schoolCourseId);
      const selfDecision = row.submittedBy === actor.userId || await access.isAssignedTeacher(repo, actor, course);
      const settings = await store.readClassSettings(repo, actor.schoolId, row.classId);
      pending.push({
        ...chapterStaffDto(row),
        schoolCourseId: row.schoolCourseId,
        classId: row.classId,
        className: row.className,
        subjectName: row.subjectName,
        parentTitle: row.parentTitle,
        canDecide: Boolean(actor.holders(VALIDATION.CREATE).staff.length || actor.holders(VALIDATION.CREATE).teacher.length)
          && (!selfDecision || Boolean(settings?.selfValidationAllowed)),
        selfDecision,
      });
    }
    return { pending };
  }

  // ---------------------------------------------------------------------------
  // Écritures de structure (programme, chapitres, ordre, archivage)
  // ---------------------------------------------------------------------------

  async function createProgram(actor, schoolCourseId, body, meta) {
    const weightingMethod = body?.weightingMethod ?? "equal";
    if (!WEIGHTING_METHODS.includes(weightingMethod)) throw invalid("Méthode de pondération invalide.");
    const clientMutationId = readClientMutationId(body);
    if (!store.isUuid(schoolCourseId)) throw notFound("Cours");
    return withTx(async (tx) => {
      const ctx = await lockWriteScope(tx, actor, { schoolCourseId }, PROGRESS.CREATE);
      const fingerprint = mutationFingerprint("create_program", { schoolCourseId: ctx.course.id }, body);
      const known = await replayIfKnown(tx, actor, clientMutationId, {
        eventType: "program_created", schoolCourseId: ctx.course.id, fingerprint,
      });
      if (known) {
        const program = await store.readProgram(tx, actor.schoolId, known.program_id);
        // Le programme rejoué doit appartenir au cours autorisé de cette requête.
        if (!program || String(program.schoolCourseId).toLowerCase() !== String(ctx.course.id).toLowerCase()) throw replayMismatch();
        return { replayed: true, ...(await programState(tx, actor, program)) };
      }
      const existing = await store.readActiveProgramForCourse(tx, actor.schoolId, ctx.course.id, "update");
      if (existing) throw createHttpError(409, "Un programme actif existe déjà pour ce cours.", "PEDAGO_PROGRAM_EXISTS");
      const program = await store.insertProgram(tx, {
        schoolId: actor.schoolId,
        schoolCourseId: ctx.course.id,
        classId: ctx.course.class_id,
        subjectId: ctx.course.subject_id,
        academicYearId: ctx.course.academic_year_id,
        weightingMethod,
        actorUserId: actor.userId,
      });
      const eventId = crypto.randomUUID();
      await store.insertEvent(tx, {
        ...baseEvent(actor, ctx, program),
        id: eventId,
        eventType: "program_created",
        visibility: "internal",
        occurredOn: todayIso(),
        details: { weightingMethod },
        clientMutationId,
        clientMutationFingerprint: fingerprint,
      });
      await audit(tx, actor, "PROGRAM_CREATED", "pedago_programs", program.id, { schoolCourseId: ctx.course.id, weightingMethod }, meta);
      return { statusCode: 201, eventId, ...(await programState(tx, actor, program)) };
    });
  }

  async function updateProgram(actor, programId, body, meta) {
    const weightingMethod = body?.weightingMethod;
    if (!WEIGHTING_METHODS.includes(weightingMethod)) throw invalid("Méthode de pondération invalide.");
    const expected = readExpectedVersion(body?.expectedRowVersion);
    if (!store.isUuid(programId)) throw notFound("Programme");
    return withTx(async (tx) => {
      const ctx = await lockWriteScope(tx, actor, { programId }, PROGRESS.UPDATE);
      assertExpectedVersion(ctx.program.rowVersion, expected, "expectedRowVersion", programDto(ctx.program));
      if (ctx.program.weightingMethod === weightingMethod) return { unchanged: true, ...(await programState(tx, actor, ctx.program)) };
      const program = await store.bumpProgram(tx, actor.schoolId, ctx.program.id, { weightingMethod, structureChanged: true }, actor.userId);
      const eventId = crypto.randomUUID();
      await store.insertEvent(tx, {
        ...baseEvent(actor, ctx, program),
        id: eventId,
        eventType: "weighting_changed",
        visibility: "internal",
        occurredOn: todayIso(),
        details: { from: ctx.program.weightingMethod, to: weightingMethod },
      });
      await audit(tx, actor, "WEIGHTING_CHANGED", "pedago_programs", program.id, { from: ctx.program.weightingMethod, to: weightingMethod }, meta);
      return { eventId, ...(await programState(tx, actor, program)) };
    });
  }

  async function addChapter(actor, programId, body, meta) {
    const values = {
      title: readTitle(body?.title, { required: true }),
      description: readOptionalText(body?.description, "La description") ?? null,
      objectives: readOptionalText(body?.objectives, "Les objectifs") ?? null,
      plannedHours: readPositiveNumberOrNull(body?.plannedHours, "Les heures prévues") ?? null,
      weight: readPositiveNumberOrNull(body?.weight, "Le poids", { allowNull: false }) ?? 1,
      plannedStartDate: readDateOrNull(body?.plannedStartDate, "La date de début prévue") ?? null,
      plannedEndDate: readDateOrNull(body?.plannedEndDate, "La date de fin prévue") ?? null,
      parentChapterId: readUuidOrNull(body?.parentChapterId, "parentChapterId"),
    };
    const clientMutationId = readClientMutationId(body);
    if (!store.isUuid(programId)) throw notFound("Programme");
    return withTx(async (tx) => {
      const ctx = await lockWriteScope(tx, actor, { programId }, PROGRESS.CREATE);
      const fingerprint = mutationFingerprint("add_chapter", { programId: ctx.program.id }, body);
      const known = await replayIfKnown(tx, actor, clientMutationId, {
        eventType: "chapter_added", schoolCourseId: ctx.course.id, programId: ctx.program.id, fingerprint,
      });
      if (known) return { replayed: true, chapterId: known.chapter_id, ...(await programState(tx, actor, ctx.program)) };
      let parentTitle = null;
      if (values.parentChapterId) {
        const parent = await store.readChapter(tx, actor.schoolId, values.parentChapterId, "update");
        if (!parent || parent.programId !== ctx.program.id) throw notFound("Chapitre parent");
        parentTitle = parent.title;
      }
      const chapter = await store.insertChapter(tx, {
        ...values,
        schoolId: actor.schoolId,
        programId: ctx.program.id,
        displayOrder: await store.nextDisplayOrder(tx, actor.schoolId, ctx.program.id, values.parentChapterId),
        actorUserId: actor.userId,
      });
      const program = await store.bumpProgram(tx, actor.schoolId, ctx.program.id, { structureChanged: true }, actor.userId);
      const eventId = crypto.randomUUID();
      await store.insertEvent(tx, {
        ...baseEvent(actor, ctx, program),
        id: eventId,
        chapterId: chapter.id,
        eventType: "chapter_added",
        visibility: "internal",
        occurredOn: todayIso(),
        chapterTitle: chapter.title,
        parentChapterTitle: parentTitle,
        cycle: chapter.cycle,
        details: { weight: chapter.weight, plannedHours: chapter.plannedHours, parentChapterId: chapter.parentChapterId },
        clientMutationId,
        clientMutationFingerprint: fingerprint,
      });
      await audit(tx, actor, "CHAPTER_ADDED", "pedago_chapters", chapter.id, { programId: program.id, title: chapter.title }, meta);
      return { statusCode: 201, chapterId: chapter.id, eventId, ...(await programState(tx, actor, program)) };
    });
  }

  async function updateChapterDetails(actor, chapterId, body, meta) {
    const expected = readExpectedVersion(body?.expectedRowVersion);
    const requested = {
      title: readTitle(body?.title, { required: false }),
      description: readOptionalText(body?.description, "La description"),
      objectives: readOptionalText(body?.objectives, "Les objectifs"),
      plannedHours: readPositiveNumberOrNull(body?.plannedHours, "Les heures prévues"),
      weight: readPositiveNumberOrNull(body?.weight, "Le poids", { allowNull: false }),
      plannedStartDate: readDateOrNull(body?.plannedStartDate, "La date de début prévue"),
      plannedEndDate: readDateOrNull(body?.plannedEndDate, "La date de fin prévue"),
    };
    if (!store.isUuid(chapterId)) throw notFound("Chapitre");
    return withTx(async (tx) => {
      const ctx = await lockWriteScope(tx, actor, { chapterId }, PROGRESS.UPDATE);
      const before = ctx.chapter;
      if (before.archivedAt) throw createHttpError(409, "Chapitre archivé : lecture seule.", PEDAGO_ERROR.READ_ONLY);
      assertExpectedVersion(before.rowVersion, expected, "expectedRowVersion", chapterStaffDto(before));
      const changes = {};
      for (const [key, value] of Object.entries(requested)) {
        if (value === undefined) continue;
        if ((before[key] ?? null) !== (value ?? null)) changes[key] = { from: before[key] ?? null, to: value ?? null };
      }
      if (!Object.keys(changes).length) return { unchanged: true, chapterId: before.id, ...(await programState(tx, actor, ctx.program)) };
      const patch = Object.fromEntries(Object.entries(changes).map(([key, change]) => [key, change.to]));
      const chapter = await store.updateChapter(tx, actor.schoolId, before.id, patch, actor.userId);
      const structureChanged = "weight" in changes || "plannedHours" in changes;
      const program = await store.bumpProgram(tx, actor.schoolId, ctx.program.id, { structureChanged }, actor.userId);
      const eventId = crypto.randomUUID();
      await store.insertEvent(tx, {
        ...baseEvent(actor, ctx, program),
        id: eventId,
        chapterId: chapter.id,
        eventType: "chapter_updated",
        visibility: "internal",
        occurredOn: todayIso(),
        // Libellés de l'événement : titre APRÈS modification ; l'ancien titre reste dans l'historique.
        chapterTitle: chapter.title,
        parentChapterTitle: await parentTitleOf(tx, actor.schoolId, chapter),
        cycle: chapter.cycle,
        progressVersion: chapter.progressVersion,
        details: { changes },
      });
      await audit(tx, actor, "CHAPTER_UPDATED", "pedago_chapters", chapter.id, { changes }, meta);
      return { chapterId: chapter.id, eventId, ...(await programState(tx, actor, program)) };
    });
  }

  async function reorderChapters(actor, programId, body, meta) {
    const expected = readExpectedVersion(body?.expectedStructureVersion, "expectedStructureVersion");
    const parentChapterId = readUuidOrNull(body?.parentChapterId, "parentChapterId");
    const ids = Array.isArray(body?.chapterIds) ? body.chapterIds.map((value) => String(value ?? "").trim().toLowerCase()) : null;
    if (!ids || !ids.length || ids.some((value) => !store.isUuid(value)) || new Set(ids).size !== ids.length) {
      throw invalid("chapterIds doit lister, sans doublon, tous les chapitres actifs du niveau à réordonner.");
    }
    if (!store.isUuid(programId)) throw notFound("Programme");
    return withTx(async (tx) => {
      const ctx = await lockWriteScope(tx, actor, { programId }, PROGRESS.UPDATE);
      assertExpectedVersion(ctx.program.structureVersion, expected, "expectedStructureVersion", programDto(ctx.program));
      const siblings = await tx.all(
        `SELECT id::text AS id, display_order FROM pedago_chapters
          WHERE school_id = $1::uuid AND program_id = $2::uuid
            AND parent_chapter_id IS NOT DISTINCT FROM $3::uuid AND archived_at IS NULL
          FOR UPDATE`,
        [actor.schoolId, ctx.program.id, parentChapterId],
      );
      const siblingIds = new Set(siblings.map((row) => row.id));
      if (siblingIds.size !== ids.length || ids.some((value) => !siblingIds.has(value))) {
        throw invalid("chapterIds doit lister exactement les chapitres actifs de ce niveau.");
      }
      const currentOrder = new Map(siblings.map((row) => [row.id, Number(row.display_order)]));
      for (const [index, id] of ids.entries()) {
        if (currentOrder.get(id) !== index) await store.updateChapter(tx, actor.schoolId, id, { displayOrder: index }, actor.userId);
      }
      const program = await store.bumpProgram(tx, actor.schoolId, ctx.program.id, { structureChanged: true }, actor.userId);
      const eventId = crypto.randomUUID();
      await store.insertEvent(tx, {
        ...baseEvent(actor, ctx, program),
        id: eventId,
        eventType: "chapter_reordered",
        visibility: "internal",
        occurredOn: todayIso(),
        details: { parentChapterId, chapterIds: ids },
      });
      await audit(tx, actor, "CHAPTERS_REORDERED", "pedago_programs", program.id, { parentChapterId, chapterIds: ids }, meta);
      return { eventId, ...(await programState(tx, actor, program)) };
    });
  }

  async function archiveChapter(actor, chapterId, body, meta) {
    const expected = readExpectedVersion(body?.expectedRowVersion);
    const reason = readReason(body?.reason, "Le motif d'archivage");
    if (!store.isUuid(chapterId)) throw notFound("Chapitre");
    return withTx(async (tx) => {
      const ctx = await lockWriteScope(tx, actor, { chapterId }, PROGRESS.DELETE);
      const target = ctx.chapter;
      if (target.archivedAt) throw createHttpError(409, "Chapitre déjà archivé.", PEDAGO_ERROR.INVALID_TRANSITION);
      assertExpectedVersion(target.rowVersion, expected, "expectedRowVersion", chapterStaffDto(target));
      const children = target.parentChapterId
        ? []
        : (await tx.all(
          `SELECT id::text AS id FROM pedago_chapters
            WHERE school_id = $1::uuid AND parent_chapter_id = $2::uuid AND archived_at IS NULL
            ORDER BY display_order, id FOR UPDATE`,
          [actor.schoolId, target.id],
        )).map((row) => row.id);
      const program = await store.bumpProgram(tx, actor.schoolId, ctx.program.id, { structureChanged: true }, actor.userId);
      const parentTitle = await parentTitleOf(tx, actor.schoolId, target);
      const now = new Date().toISOString();
      const eventIds = [];
      // Sous-chapitres d'abord, puis le chapitre lui-même (le parent n'a jamais de progression propre).
      for (const id of [...children, target.id]) {
        const before = id === target.id ? target : await store.readChapter(tx, actor.schoolId, id, "update");
        const patch = { archivedAt: now, archivedBy: actor.userId, archiveReason: reason };
        const wasPending = before.validationStatus === "pending";
        if (wasPending) {
          Object.assign(patch, {
            validationStatus: "none",
            submittedProgressVersion: null,
            submittedPercent: null,
            submittedAt: null,
            submittedBy: null,
          });
        }
        const archived = await store.updateChapter(tx, actor.schoolId, id, patch, actor.userId);
        const eventId = crypto.randomUUID();
        eventIds.push(eventId);
        await store.insertEvent(tx, {
          ...baseEvent(actor, ctx, program),
          id: eventId,
          chapterId: id,
          eventType: "chapter_archived",
          visibility: "internal",
          occurredOn: todayIso(),
          chapterTitle: archived.title,
          parentChapterTitle: id === target.id ? parentTitle : target.title,
          cycle: archived.cycle,
          progressVersion: archived.progressVersion,
          declaredPercent: archived.declaredPercent,
          validatedPercent: archived.validatedPercent,
          teachingStatus: archived.teachingStatus,
          validationStatus: archived.validationStatus,
          internalNote: reason,
          details: { submissionInvalidated: wasPending, cascadeFrom: id === target.id ? null : target.id },
        });
      }
      await audit(tx, actor, "CHAPTER_ARCHIVED", "pedago_chapters", target.id, { reason, children }, meta);
      return { chapterId: target.id, archivedChapterIds: [...children, target.id], eventIds, ...(await programState(tx, actor, program)) };
    });
  }

  // ---------------------------------------------------------------------------
  // Progression et validation (moteur de transitions pur)
  // ---------------------------------------------------------------------------

  const TRANSITIONS = Object.freeze({
    start: { token: PROGRESS.CREATE, eventType: "chapter_started", requiresRowVersion: true },
    progress: { token: PROGRESS.CREATE, eventType: "progress_declared", requiresRowVersion: true },
    complete: { token: PROGRESS.CREATE, eventType: "chapter_completed", requiresRowVersion: true },
    submit: { token: PROGRESS.CREATE, eventType: "submitted", requiresRowVersion: true },
    reopen: { token: PROGRESS.UPDATE, eventType: "chapter_reopened", requiresRowVersion: true },
    validate: { token: VALIDATION.CREATE, eventType: "validated", requiresRowVersion: false, decision: true },
    request_correction: { token: VALIDATION.CREATE, eventType: "correction_requested", requiresRowVersion: false, decision: true },
  });

  async function transition(actor, action, chapterId, body, meta) {
    const spec = TRANSITIONS[action];
    if (!spec) throw invalid("Action inconnue.");
    const clientMutationId = readClientMutationId(body);
    const expectedRow = spec.requiresRowVersion ? readExpectedVersion(body?.expectedRowVersion) : null;
    if (!store.isUuid(chapterId)) throw notFound("Chapitre");
    return withTx(async (tx) => {
      const ctx = await lockWriteScope(tx, actor, { chapterId }, spec.token);
      const fingerprint = mutationFingerprint(action, { chapterId: ctx.chapter.id }, body);
      const known = await replayIfKnown(tx, actor, clientMutationId, {
        eventType: spec.eventType, schoolCourseId: ctx.course.id, programId: ctx.program.id, chapterId: ctx.chapter.id, fingerprint,
      });
      if (known) {
        const chapter = await store.readChapter(tx, actor.schoolId, ctx.chapter.id);
        return { replayed: true, eventId: known.id, chapter: chapterStaffDto(chapter), ...(await programState(tx, actor, ctx.program)) };
      }
      const before = ctx.chapter;
      if (expectedRow !== null) assertExpectedVersion(before.rowVersion, expectedRow, "expectedRowVersion", chapterStaffDto(before));

      let selfValidationBlocked = false;
      if (spec.decision) {
        const selfDecision = before.submittedBy === actor.userId || await access.isAssignedTeacher(tx, actor, ctx.course);
        selfValidationBlocked = selfDecision && !ctx.classSettings.selfValidationAllowed;
      }
      const eventId = crypto.randomUUID();
      const plan = planProgressTransition(action, before, body ?? {}, {
        today: todayIso(),
        now: new Date().toISOString(),
        eventId,
        extraEventId: crypto.randomUUID(),
        actorUserId: actor.userId,
        hasActiveChildren: await store.hasActiveChildren(tx, actor.schoolId, before.id),
        selfValidationBlocked,
      });
      const chapter = await store.updateChapter(tx, actor.schoolId, before.id, plan.patch, actor.userId);
      // Une transition ne modifie pas la structure : le programme garde ses versions (verrou seul).
      const program = ctx.program;
      const parentTitle = await parentTitleOf(tx, actor.schoolId, chapter);
      const events = [];
      for (const [index, planned] of plan.events.entries()) {
        const isPublic = planned.visibility === "public";
        const row = await store.insertEvent(tx, {
          ...baseEvent(actor, ctx, program),
          id: planned.id,
          chapterId: chapter.id,
          eventType: planned.eventType,
          visibility: planned.visibility,
          occurredOn: planned.occurredOn,
          chapterTitle: chapter.title,
          parentChapterTitle: parentTitle,
          cycle: chapter.cycle,
          progressVersion: chapter.progressVersion,
          declaredPercent: chapter.declaredPercent,
          previousDeclaredPercent: planned.previousDeclaredPercent ?? null,
          validatedPercent: planned.validatedPercent ?? chapter.validatedPercent,
          teachingStatus: chapter.teachingStatus,
          validationStatus: chapter.validationStatus,
          coveredTopics: isPublic ? chapter.coveredTopics : null,
          publicNote: isPublic && ["chapter_started", "progress_declared", "chapter_completed"].includes(planned.eventType)
            ? chapter.publicNote
            : null,
          internalNote: planned.internalNote ?? null,
          details: planned.details ?? {},
          notificationKey: planned.notificationKey ?? null,
          clientMutationId: index === 0 ? clientMutationId : null,
          clientMutationFingerprint: index === 0 ? fingerprint : null,
        });
        events.push({ id: row.id, eventType: planned.eventType, visibility: planned.visibility, notificationKey: planned.notificationKey ?? null });
        // PR 3 : événement de notification C4, dans la même transaction que la mutation.
        await notifications.enqueuePedagoNotification(tx, {
          schoolId: actor.schoolId,
          actorUserId: actor.userId,
          pedagoEvent: { ...planned, id: row.id },
          chapter,
          program,
          course: ctx.course,
          extra: notificationExtra(planned, before, chapter, actor),
        });
      }
      if (plan.decision) {
        await store.insertDecision(tx, {
          schoolId: actor.schoolId,
          chapterId: chapter.id,
          programId: program.id,
          eventId: plan.decision.eventId,
          decision: plan.decision.decision,
          submittedPercent: plan.decision.submittedPercent,
          validatedPercent: plan.decision.validatedPercent,
          progressVersion: plan.decision.decision === "validation_revoked" ? before.progressVersion : before.submittedProgressVersion,
          structureVersion: program.structureVersion,
          cycle: before.cycle,
          weightingMethod: program.weightingMethod,
          chapterWeight: before.weight,
          chapterPlannedHours: before.plannedHours,
          chapterTitle: before.title,
          reason: plan.decision.reason,
          submittedBy: plan.decision.submittedBy,
          submittedAt: plan.decision.submittedAt,
          decidedBy: actor.userId,
          decidedRoleKeys: actor.roleKeys,
        });
      }
      await audit(tx, actor, `CHAPTER_${action.toUpperCase()}`, "pedago_chapters", chapter.id, {
        from: { teachingStatus: before.teachingStatus, validationStatus: before.validationStatus, declaredPercent: before.declaredPercent, validatedPercent: before.validatedPercent },
        to: { teachingStatus: chapter.teachingStatus, validationStatus: chapter.validationStatus, declaredPercent: chapter.declaredPercent, validatedPercent: chapter.validatedPercent },
        eventIds: events.map((event) => event.id),
      }, meta);
      return { eventId, events, chapter: chapterStaffDto(chapter), ...(await programState(tx, actor, program)) };
    });
  }

  // ---------------------------------------------------------------------------
  // Lecture familiale (parent lié, élève lui-même) — aussi ouverte au personnel autorisé
  // ---------------------------------------------------------------------------

  async function familyContext(actor, studentId, query) {
    const who = await access.authorizeStudent(repo, actor, studentId, PROGRESS.READ);
    const window = await access.resolveStudentClassWindow(
      repo,
      actor.schoolId,
      who.studentId,
      readUuidOrNull(query?.academicYearId, "academicYearId"),
    );
    const school = await store.readSchoolSettings(repo, actor.schoolId);
    const classSettings = await store.readClassSettings(repo, actor.schoolId, window.classId);
    if (!moduleActive(school, classSettings)) {
      throw createHttpError(403, "Progression pédagogique non activée pour cette classe.", PEDAGO_ERROR.MODULE_DISABLED);
    }
    const klass = await repo.one("SELECT name FROM classes WHERE id = $1::uuid AND school_id = $2::uuid", [window.classId, actor.schoolId]);
    return { who, window, validatedOnly: school.familiesValidatedOnly, className: klass?.name ?? null };
  }

  async function getStudentOverview(actor, studentId, query) {
    const { who, window, validatedOnly, className } = await familyContext(actor, studentId, query);
    if (window.access !== "full") {
      throw createHttpError(
        403,
        "Ancienne classe : seul le journal de la période de présence est consultable.",
        PEDAGO_ERROR.FAMILY_ACCESS_DENIED,
      );
    }
    const rows = await store.listCourses(repo, actor.schoolId, { academicYearId: window.academicYearId, classId: window.classId });
    const courses = [];
    for (const row of rows) {
      if (row.status !== "active" && !row.program_id) continue;
      const chapters = row.program_id ? await store.listChapters(repo, actor.schoolId, row.program_id) : [];
      const progress = computeProgramProgress({ weightingMethod: row.weighting_method ?? "equal", chapters, today: todayIso() });
      const notProvided = progress.status === "not_provided";
      const course = {
        schoolCourseId: row.id,
        subjectName: row.subject_name,
        status: validatedOnly ? validatedProgramStatus(progress) : progress.status,
        statusLabel: notProvided ? NOT_PROVIDED_LABEL : progress.statusLabel,
        // Chiffre principal : progression validée.
        validatedPercent: progress.validatedPercent,
        remainingPercent: notProvided ? null : Math.max(0, Math.round((100 - (validatedOnly ? progress.validatedPercent : progress.declaredPercent)) * 10) / 10),
      };
      if (!validatedOnly) {
        course.declaredPercent = progress.declaredPercent;
        course.declaredStatus = progress.counts.pendingValidation ? "pending_validation" : "declared";
      }
      course.chapters = chapters.map((chapter) => {
        const figures = progress.chapters[chapter.id] ?? {};
        const dto = {
          id: chapter.id,
          parentChapterId: chapter.parentChapterId,
          title: chapter.title,
          displayOrder: chapter.displayOrder,
          validatedPercent: figures.validatedPercent ?? null,
        };
        if (!validatedOnly) {
          dto.declaredPercent = figures.declaredPercent ?? chapter.declaredPercent;
          dto.teachingStatus = figures.teachingStatus ?? chapter.teachingStatus;
          dto.validationStatus = figures.derived ? null : FAMILY_VALIDATION_STATUS[chapter.validationStatus];
          dto.coveredTopics = chapter.coveredTopics;
          dto.publicNote = chapter.publicNote;
          dto.actualStartDate = chapter.actualStartDate;
          dto.actualEndDate = chapter.actualEndDate;
        }
        return dto;
      });
      courses.push(course);
    }
    return {
      studentId: who.studentId,
      academicYearId: window.academicYearId,
      classId: window.classId,
      className,
      validatedOnly,
      courses,
    };
  }

  async function getStudentJournal(actor, studentId, query) {
    const { who, window, validatedOnly, className } = await familyContext(actor, studentId, query);
    const limit = readLimit(query?.limit);
    let from = readDateOrNull(query?.from, "from") ?? null;
    let to = readDateOrNull(query?.to, "to") ?? null;
    if (window.access === "period") {
      from = from && from > window.from ? from : window.from;
      to = to && to < window.to ? to : window.to;
    }
    const rows = await store.listEvents(repo, actor.schoolId, {
      classId: window.classId,
      academicYearId: window.academicYearId,
      visibility: "public",
      eventTypes: validatedOnly ? ["validated"] : undefined,
      from: from ?? undefined,
      to: to ?? undefined,
      cursor: decodeCursor(query?.cursor),
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      studentId: who.studentId,
      academicYearId: window.academicYearId,
      classId: window.classId,
      className,
      access: window.access,
      period: window.access === "period" ? { from: window.from, to: window.to } : null,
      validatedOnly,
      events: page.map((row) => eventFamilyDto(row, { validatedOnly })),
      nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]) : null,
    };
  }

  return {
    unavailable: false,
    resolveActor: (principal) => access.resolveActor(repo, principal),
    getSettings,
    updateSchoolSettings,
    updateClassSettings,
    listCourses,
    getCourseProgram,
    getChapterHistory,
    getJournal,
    listValidations,
    createProgram,
    updateProgram,
    addChapter,
    updateChapterDetails,
    reorderChapters,
    archiveChapter,
    transition,
    getStudentOverview,
    getStudentJournal,
  };
}

module.exports = {
  ACTIVATION_ENV,
  activationAllowed,
  mapDbError,
  createPedagogicalProgressService,
  eventFamilyDto,
  FAMILY_VALIDATION_STATUS,
};
