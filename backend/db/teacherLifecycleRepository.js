"use strict";

const {
  createTeacherHttpError,
  parseAndValidateDate,
  isExactTeacherCivilIdentity,
} = require("../lib/teachersManagement");
const { validateTeacherSchoolEntry } = require("../lib/teacherEntryRules");
const {
  assertUniqueUserLoginIdentity,
  isUsersLoginIdentityUniquenessViolation,
} = require("../lib/usersLoginIdentity");
const { acquireTeacherSchoolCreationLock, sqlTeacherPublicCodeEquals } = require("../lib/teacherCodeAllocation");
const { teacherAuditScope, writeTransactionalAudit } = require("../lib/teacherTransactionalAudit");

const FORBIDDEN_PATCH_KEYS = Object.freeze([
  "id",
  "schoolCode",
  "school_code",
  "schoolId",
  "school_id",
  "role",
  "teacherCode",
  "teacher_code",
  "identifier",
  "publicId",
  "public_id",
  "userId",
  "user_id",
  "userCode",
  "user_code",
  "password",
  "temporaryPassword",
  "temporary_password",
  "passwordHash",
  "password_hash",
  "pinHash",
  "pin_hash",
  "hash",
  "hashes",
  "mustChangePassword",
  "must_change_password",
  "assignments",
  "assignedClasses",
  "classCode",
  "class_code",
  "classId",
  "class_id",
  "subjectId",
  "subject_id",
  "subjectCode",
  "subject_code",
]);

function asOptionalString(value, field, maxLength) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    throw createTeacherHttpError(400, `${field} doit être une chaîne.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw createTeacherHttpError(400, `${field} trop long (max ${maxLength}).`);
  }
  return trimmed || null;
}

function requireNonEmptyIfPresent(value, field, maxLength) {
  if (value === undefined) return undefined;
  const normalized = asOptionalString(value, field, maxLength);
  if (!normalized) {
    throw createTeacherHttpError(400, `${field} ne peut pas être vide.`);
  }
  return normalized;
}

function normalizeGender(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const normalized = String(value).trim();
  if (!["Masculin", "Féminin", "Autre"].includes(normalized)) {
    throw createTeacherHttpError(400, "gender invalide.");
  }
  return normalized;
}

function validateTeacherUpdateInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createTeacherHttpError(400, "Corps de requête invalide.");
  }
  for (const key of FORBIDDEN_PATCH_KEYS) {
    if (Object.hasOwn(body, key)) {
      throw createTeacherHttpError(400, `${key} ne peut pas être modifié.`);
    }
  }
  const patch = {
    firstName: requireNonEmptyIfPresent(body.firstName ?? body.first_name, "firstName", 120),
    lastName: requireNonEmptyIfPresent(body.lastName ?? body.last_name, "lastName", 120),
    phone: asOptionalString(body.phone, "phone", 40),
    email: asOptionalString(body.email, "email", 200),
    speciality: asOptionalString(body.speciality ?? body.specialty ?? body.mainSubject, "speciality", 200),
    gender: normalizeGender(body.gender),
    birthDate:
      body.birthDate !== undefined || body.birth_date !== undefined
        ? parseAndValidateDate(body.birthDate ?? body.birth_date, "birthDate", { required: true })
        : undefined,
    entryDate:
      body.entryDate !== undefined || body.entry_date !== undefined || body.hireDate !== undefined || body.hire_date !== undefined
        ? parseAndValidateDate(body.entryDate ?? body.entry_date ?? body.hireDate ?? body.hire_date, "entryDate", {
            required: true,
          })
        : undefined,
  };
  if (!Object.values(patch).some((value) => value !== undefined)) {
    throw createTeacherHttpError(400, "Aucun champ enseignant modifiable fourni.");
  }
  return patch;
}

function formatIsoDate(value) {
  if (!value) return "";
  if (typeof value === "string") {
    const iso = value.match(/^(\d{4}-\d{2}-\d{2})/);
    if (iso) return iso[1];
    const fr = value.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (fr) return `${fr[3]}-${fr[2]}-${fr[1]}`;
    return value.slice(0, 10);
  }
  return new Date(value).toISOString().slice(0, 10);
}

function teacherSnapshot(row) {
  return {
    teacherCode: row.teacher_code,
    userId: row.user_id,
    firstName: row.first_name,
    lastName: row.last_name,
    email: row.email,
    phone: row.phone,
    birthDate: formatIsoDate(row.birth_date),
    gender: row.gender,
    speciality: row.speciality,
    entryDate: formatIsoDate(row.hire_date),
    status: row.teacher_status,
    userStatus: row.user_status,
  };
}

/** Identifiant de connexion normalisé (comparaison d'un changement réel). */
function loginIdentityValue(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * @param {object} [options]
 *   assertLoginIdentityControl(tx, userId, principal, { schoolId }) — RBAC-PROFILS-01 / S1-BIS :
 *     contrôle de compte (accountControlGuard) quand l'email ou le téléphone de connexion change ;
 *   recordLoginIdentityRefusal(error, principal, meta) — journal du refus APRÈS rollback.
 *   Sans ces options, tout changement d'identifiant de connexion est refusé (fail-closed).
 */
function createTeacherLifecycleRepository(db, options = {}) {
  async function requireSchool(schoolCode) {
    const code = String(schoolCode ?? "").trim().toUpperCase();
    if (!code || code === "*") {
      throw createTeacherHttpError(400, "schoolCode établissement requis.");
    }
    const school = await db.getSchoolByCode(code);
    if (!school) throw createTeacherHttpError(404, "Établissement introuvable.");
    return school;
  }

  async function lockedTeacher(scope, schoolId, teacherCode) {
    const row = await scope.one(
      `SELECT t.id AS teacher_id, t.teacher_code, t.user_id, t.speciality, t.hire_date,
              t.status AS teacher_status, u.first_name, u.last_name, u.email, u.phone,
              u.birth_date, u.gender, u.status AS user_status, s.school_code
       FROM teachers t
       JOIN users u ON u.id = t.user_id
       JOIN schools s ON s.id = t.school_id
       WHERE t.school_id = $1 AND ${sqlTeacherPublicCodeEquals("t", "$2")}
       FOR UPDATE OF t, u`,
      [schoolId, teacherCode],
    );
    if (
      !row ||
      ["deleted", "archived"].includes(String(row.teacher_status ?? "").toLowerCase()) ||
      ["deleted", "archived"].includes(String(row.user_status ?? "").toLowerCase())
    ) {
      throw createTeacherHttpError(404, "Enseignant introuvable.");
    }
    return row;
  }

  async function assertCivilIdentityAvailable(scope, schoolId, currentTeacherCode, candidate) {
    const rows = await scope.all(
      `SELECT t.teacher_code, u.first_name, u.last_name, u.birth_date, u.gender
       FROM teachers t
       JOIN users u ON u.id = t.user_id
       WHERE t.school_id = $1
         AND t.teacher_code <> $2
         AND COALESCE(t.status, 'active') NOT IN ('deleted', 'archived')
         AND COALESCE(u.status, 'active') NOT IN ('deleted', 'archived')`,
      [schoolId, currentTeacherCode],
    );
    if (rows.some((row) => isExactTeacherCivilIdentity(candidate, {
      firstName: row.first_name,
      lastName: row.last_name,
      birthDate: formatIsoDate(row.birth_date),
      gender: row.gender,
    }))) {
      throw createTeacherHttpError(409, "Une fiche enseignant canonique existe déjà pour cette identité.", "TEACHER_CANON_AMBIGUOUS");
    }
  }

  async function assertNoActivePedagogy(scope, teacherId, schoolId) {
    const activeRefs = await scope.one(
      `SELECT
         (SELECT COUNT(*)::int FROM teacher_assignments ta
          WHERE ta.teacher_id = $1 AND ta.school_id = $2 AND ta.status = 'active') AS assignments,
         (SELECT COUNT(*)::int FROM school_courses sc
          WHERE sc.teacher_id = $1 AND sc.status = 'active') AS courses,
         (SELECT COUNT(*)::int FROM course_schedule_slots css
          WHERE css.teacher_id = $1 AND css.ends_at > NOW()) AS schedules`,
      [teacherId, schoolId],
    );
    let weekly = 0;
    const weeklyTable = await scope.one(`SELECT to_regclass('public.course_schedule_weekly_slots') AS rel`);
    if (weeklyTable?.rel) {
      const weeklyRow = await scope.one(
        `SELECT COUNT(*)::int AS count
         FROM course_schedule_weekly_slots
         WHERE teacher_id = $1 AND status = 'active'`,
        [teacherId],
      );
      weekly = Number(weeklyRow?.count ?? 0);
    }
    if (Number(activeRefs?.assignments ?? 0) > 0 || Number(activeRefs?.courses ?? 0) > 0 || Number(activeRefs?.schedules ?? 0) > 0 || weekly > 0) {
      throw createTeacherHttpError(
        409,
        "Cet enseignant possède encore des affectations, cours ou créneaux actifs. Retirez-les avant de l'archiver.",
        "TEACHER_ACTIVE_PEDAGOGY_REFERENCES",
      );
    }
  }

  return {
    async update(teacherCodeParam, body, schoolCode, principal = {}, auditMeta = {}) {
      const teacherCode = String(teacherCodeParam ?? "").trim();
      if (!teacherCode) throw createTeacherHttpError(400, "teacherCode invalide.");
      const school = await requireSchool(schoolCode);
      const patch = validateTeacherUpdateInput(body);

      const performUpdate = () => db.withTransaction(async (tx) => {
        const scope = teacherAuditScope(db, tx);
        await acquireTeacherSchoolCreationLock(scope, school.id);
        // RBAC-PROFILS-01 / S1-BIS : changement d'identifiant de connexion ⇒ contrôle du compte
        // AVANT le verrou du module (acteur et cible verrouillés dans un ordre stable), puis
        // vérification sous verrou que le compte lié est inchangé.
        const preview = await scope.one(
          `SELECT t.user_id, u.email, u.phone
           FROM teachers t JOIN users u ON u.id = t.user_id
           WHERE t.school_id = $1 AND ${sqlTeacherPublicCodeEquals("t", "$2")}`,
          [school.id, teacherCode],
        );
        const loginChange = (row) =>
          (patch.email !== undefined && loginIdentityValue(patch.email) !== loginIdentityValue(row?.email)) ||
          (patch.phone !== undefined && loginIdentityValue(patch.phone) !== loginIdentityValue(row?.phone));
        let controlledUserId = null;
        const controlLoginIdentity = async (userId) => {
          if (typeof options.assertLoginIdentityControl !== "function") {
            throw createTeacherHttpError(
              403,
              "Contrôle du compte indisponible : identifiant de connexion non modifiable.",
              "ACCOUNT_CONTROL_FORBIDDEN",
            );
          }
          await options.assertLoginIdentityControl(tx, userId, principal, { schoolId: school.id });
          controlledUserId = String(userId);
        };
        if (preview?.user_id && loginChange(preview)) await controlLoginIdentity(preview.user_id);
        const current = await lockedTeacher(scope, school.id, teacherCode);
        if (loginChange(current) && controlledUserId !== String(current.user_id)) {
          await controlLoginIdentity(current.user_id);
        }
        const next = {
          firstName: patch.firstName ?? current.first_name,
          lastName: patch.lastName ?? current.last_name,
          email: patch.email !== undefined ? patch.email : current.email,
          phone: patch.phone !== undefined ? patch.phone : current.phone,
          birthDate: patch.birthDate ?? formatIsoDate(current.birth_date),
          gender: patch.gender !== undefined ? patch.gender : current.gender,
          speciality: patch.speciality !== undefined ? patch.speciality : current.speciality,
          entryDate: patch.entryDate ?? formatIsoDate(current.hire_date),
        };
        if (!next.email && !next.phone) {
          throw createTeacherHttpError(400, "Au moins un moyen de contact est requis (phone ou email).");
        }
        const ageError = validateTeacherSchoolEntry({ birthDate: next.birthDate, entryDate: next.entryDate });
        if (ageError) throw createTeacherHttpError(400, ageError);

        await assertCivilIdentityAvailable(scope, school.id, teacherCode, next);
        try {
          await assertUniqueUserLoginIdentity(scope, {
            schoolId: school.id,
            email: next.email,
            phone: next.phone,
            excludeUserId: current.user_id,
          });
          await scope.one(
            `UPDATE users
             SET first_name = $2, last_name = $3, email = $4, phone = $5,
                 birth_date = $6, gender = $7, updated_at = NOW()
             WHERE id = $1
             RETURNING id`,
            [current.user_id, next.firstName, next.lastName, next.email, next.phone, next.birthDate || null, next.gender],
          );
        } catch (error) {
          if (error?.code === "USER_LOGIN_IDENTITY_DUPLICATE" || isUsersLoginIdentityUniquenessViolation(error)) {
            throw createTeacherHttpError(409, "Un compte avec cet email ou ce téléphone existe déjà.", "TEACHER_LOGIN_IDENTITY_DUPLICATE");
          }
          throw error;
        }
        await scope.one(
          `UPDATE teachers
           SET speciality = $2, hire_date = $3, updated_at = NOW()
           WHERE id = $1
           RETURNING id`,
          [current.teacher_id, next.speciality, next.entryDate || null],
        );

        const updated = await lockedTeacher(scope, school.id, teacherCode);
        await writeTransactionalAudit(scope, tx, {
          principal,
          auditMeta,
          action: "update_teacher",
          entityType: "teacher",
          entityId: teacherCode,
          oldValue: teacherSnapshot(current),
          newValue: teacherSnapshot(updated),
          schoolCode: school.school_code ?? schoolCode,
        });
        return teacherSnapshot(updated);
      });
      try {
        return await performUpdate();
      } catch (error) {
        if (error?.code === "ACCOUNT_CONTROL_FORBIDDEN" && typeof options.recordLoginIdentityRefusal === "function") {
          await options.recordLoginIdentityRefusal(error, principal, {
            operation: "updateTeacherLoginIdentity",
            schoolCode: school.school_code ?? schoolCode,
            auditMeta,
          });
        }
        throw error;
      }
    },

    async archive(teacherCodeParam, schoolCode, principal = {}, auditMeta = {}) {
      const teacherCode = String(teacherCodeParam ?? "").trim();
      if (!teacherCode) throw createTeacherHttpError(400, "teacherCode invalide.");
      const school = await requireSchool(schoolCode);

      return db.withTransaction(async (tx) => {
        const scope = teacherAuditScope(db, tx);
        await acquireTeacherSchoolCreationLock(scope, school.id);
        // Même verrou que les mutations d'affectation : une création ne peut
        // pas passer entre la vérification des références et l'archivage.
        await scope.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          `teacher-assignment:${school.id}`,
        ]);
        const current = await lockedTeacher(scope, school.id, teacherCode);
        await assertNoActivePedagogy(scope, current.teacher_id, school.id);

        await scope.query(
          `UPDATE sessions
           SET revoked_at = NOW(), revoke_reason = 'teacher_archived'
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [current.user_id],
        );
        await scope.one(
          `UPDATE teachers SET status = 'archived', updated_at = NOW() WHERE id = $1 RETURNING id`,
          [current.teacher_id],
        );
        await scope.one(
          `UPDATE users SET status = 'archived', updated_at = NOW() WHERE id = $1 RETURNING id`,
          [current.user_id],
        );

        const archived = { ...teacherSnapshot(current), status: "archived", userStatus: "archived" };
        await writeTransactionalAudit(scope, tx, {
          principal,
          auditMeta,
          action: "archive_teacher",
          entityType: "teacher",
          entityId: teacherCode,
          oldValue: teacherSnapshot(current),
          newValue: archived,
          schoolCode: school.school_code ?? schoolCode,
        });
        return { teacherCode, archived: true };
      });
    },
  };
}

module.exports = {
  FORBIDDEN_PATCH_KEYS,
  validateTeacherUpdateInput,
  createTeacherLifecycleRepository,
};
