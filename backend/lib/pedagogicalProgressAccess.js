"use strict";

/**
 * PEDAGO-PROGRESSION-01 — résolution de l'acteur et de son périmètre (relue en base à chaque requête).
 *
 * - Établissement : rattachement canonique du compte (enrollmentSchoolScope, users.school_id) ;
 *   jamais un en-tête ou un paramètre client.
 * - Rôles : rôles ACTIFS du compte dans cet établissement (user_roles), jamais les revendications du
 *   jeton seules ; Superadmin et Admin Pays refusés (aucun accès aux contenus pédagogiques).
 * - Droits : évalués RÔLE PAR RÔLE (même pipeline que les permissions effectives, overrides
 *   pays / établissement compris, fail-closed). Une opération n'est permise que si UN rôle détient le
 *   droit ET que la cible est dans le périmètre de CE rôle :
 *     • PARENT / STUDENT : lecture familiale seulement (enfant lié / élève lui-même), jamais d'écriture ;
 *     • TEACHER : cours affectés uniquement (school_courses.teacher_id ou affectation active) ;
 *     • tout autre rôle scolaire : établissement entier.
 *   Un compte multirôle n'obtient donc jamais le périmètre d'un rôle grâce au droit d'un autre.
 */

const { isPlatformAdminPrincipal } = require("./platformPersonalDataGuard");
const { PEDAGO_ERROR, createHttpError } = require("./pedagogicalProgressWorkflow");

const PLATFORM_ROLE_KEYS = Object.freeze(new Set(["SUPER_ADMIN", "COUNTRY_ADMIN"]));
const FAMILY_ROLE_KEYS = Object.freeze(new Set(["PARENT", "STUDENT"]));
const TEACHER_ROLE_KEY = "TEACHER";

/** Inscription courante (même vocabulaire que les autres modules : ENROLLED historique, active canonique). */
const CURRENT_ENROLLMENT_STATUSES = Object.freeze(new Set(["enrolled", "active"]));
/** Ancienne classe de l'année : accès borné à la période de présence prouvée. */
const FORMER_ENROLLMENT_STATUSES = Object.freeze(new Set(["transferred", "closed", "withdrawn"]));
/** Année passée achevée normalement : toute l'année de la classe. */
const PAST_YEAR_FULL_STATUSES = Object.freeze(new Set(["completed", "graduated", "enrolled", "active"]));

function forbidden(message, code = PEDAGO_ERROR.FORBIDDEN) {
  return createHttpError(403, message, code);
}

function normalizeKey(value) {
  return String(value ?? "").trim().toUpperCase();
}

function roleCategory(roleKey) {
  if (FAMILY_ROLE_KEYS.has(roleKey)) return "family";
  if (roleKey === TEACHER_ROLE_KEY) return "teacher";
  return "staff";
}

async function readLiveRoleKeys(repo, userId, schoolId, principal) {
  const { loadLiveRoleState } = require("./liveRoleState");
  const live = await loadLiveRoleState(repo, userId, { schoolId });
  if (live.status === "active") return live.keys.map(normalizeKey).filter(Boolean);
  if (live.status === "legacy") {
    const keys = new Set();
    for (const value of Array.isArray(principal?.roleKeys) ? principal.roleKeys : []) keys.add(normalizeKey(value));
    if (principal?.role) keys.add(normalizeKey(principal.role));
    keys.delete("");
    return [...keys];
  }
  return [];
}

async function permissionsOfRole(repo, roleKey, schoolCode, schoolId) {
  try {
    const { resolveEffectivePermissionsForPrincipal } = require("./functionalRbacService");
    const resolved = await resolveEffectivePermissionsForPrincipal(repo, { roleKeys: [roleKey], schoolCode, schoolId });
    return new Set(Array.isArray(resolved?.permissions) ? resolved.permissions : []);
  } catch {
    return new Set();
  }
}

/**
 * Acteur relu en base. `principal` = principal HTTP enrichi du rattachement d'établissement
 * (attachEnrollmentMembershipScope).
 */
async function resolveActor(repo, principal) {
  if (!principal || isPlatformAdminPrincipal(principal)) {
    throw forbidden(
      "Progression pédagogique : aucun accès pour les rôles plateforme (Superadmin, Admin Pays).",
      PEDAGO_ERROR.PLATFORM_DENIED,
    );
  }
  const { resolveEnrollmentSchoolScope } = require("./enrollmentSchoolScope");
  const scope = resolveEnrollmentSchoolScope(principal);
  if (!scope || scope.mode !== "school" || !scope.schoolId) {
    throw forbidden("Accès refusé : établissement hors périmètre.");
  }
  const schoolId = String(scope.schoolId).toLowerCase();
  const reference = String(principal.sub ?? principal.id ?? "").trim();
  let userId = null;
  if (reference && typeof repo.resolveCanonicalUserIdForSchool === "function") {
    userId = await repo.resolveCanonicalUserIdForSchool(reference, schoolId);
  }
  if (!userId) throw forbidden("Accès refusé : compte non rattaché à cet établissement.");

  return buildActor(repo, { userId, schoolId, schoolCode: principal.schoolCode ?? scope.loginCode, principal });
}

/**
 * Acteur d'un compte déjà rattaché à l'établissement (rôles vivants, droits par rôle).
 * Partagé par la résolution HTTP (resolveActor) et la distribution des notifications (PR 3),
 * pour que les deux appliquent exactement les mêmes droits. `principal` sert uniquement au
 * repli des comptes historiques sans rôles vivants ; absent → aucun rôle (fail-closed).
 * `permissionCache` (facultatif) mutualise la lecture des droits par rôle.
 */
async function buildActor(repo, { userId, schoolId, schoolCode, principal = null, permissionCache = null }) {
  const roleKeys = (await readLiveRoleKeys(repo, userId, schoolId, principal)).sort();
  if (roleKeys.some((key) => PLATFORM_ROLE_KEYS.has(key))) {
    throw forbidden(
      "Progression pédagogique : aucun accès pour les rôles plateforme (Superadmin, Admin Pays).",
      PEDAGO_ERROR.PLATFORM_DENIED,
    );
  }
  const roles = [];
  for (const key of roleKeys) {
    let permissions = permissionCache?.get(key);
    if (!permissions) {
      permissions = await permissionsOfRole(repo, key, schoolCode, schoolId);
      permissionCache?.set(key, permissions);
    }
    roles.push({ key, category: roleCategory(key), permissions });
  }
  const user = await repo.one(
    "SELECT first_name, last_name FROM users WHERE id = $1::uuid LIMIT 1",
    [userId],
  );
  const displayName = [user?.first_name, user?.last_name].filter(Boolean).join(" ").trim() || null;

  let teacherIdPromise = null;
  const actor = {
    userId,
    schoolId,
    schoolCode,
    roleKeys,
    roles,
    displayName,
    /** Rôles (par catégorie) qui détiennent le jeton, pris isolément. */
    holders(token) {
      const result = { staff: [], teacher: [], family: [] };
      for (const role of roles) if (role.permissions.has(token)) result[role.category].push(role.key);
      return result;
    },
    async teacherId() {
      if (!teacherIdPromise) {
        teacherIdPromise = typeof repo.resolveTeacherPgIdForPrincipal === "function"
          ? repo.resolveTeacherPgIdForPrincipal({ sub: userId }, schoolId).catch(() => null)
          : Promise.resolve(null);
      }
      return teacherIdPromise;
    },
  };
  return actor;
}

/** Le compte (via son fiche enseignant) est-il affecté au cours ? */
async function isAssignedTeacher(db, actor, course) {
  if (!actor.roleKeys.includes(TEACHER_ROLE_KEY)) return false;
  const teacherId = await actor.teacherId();
  if (!teacherId) return false;
  if (course.teacher_id && String(course.teacher_id) === String(teacherId)) return true;
  const row = await db.one(
    `SELECT 1 AS ok FROM teacher_assignments ta
      WHERE ta.teacher_id = $1::uuid AND ta.school_id = $2::uuid
        AND ta.class_id = $3::uuid AND ta.subject_id = $4::uuid AND ta.status = 'active'
      LIMIT 1`,
    [teacherId, actor.schoolId, course.class_id, course.subject_id],
  );
  return Boolean(row?.ok);
}

/**
 * Accès personnel / enseignant à un cours pour un jeton donné. Renvoie l'autorité retenue
 * ("staff" | "teacher") ou lève 403. Les rôles famille ne passent jamais par ici.
 */
async function authorizeCourse(db, actor, course, token, { denyMessage } = {}) {
  const holders = actor.holders(token);
  if (holders.staff.length) return { authority: "staff", roleKey: holders.staff[0] };
  if (holders.teacher.length && await isAssignedTeacher(db, actor, course)) {
    return { authority: "teacher", roleKey: TEACHER_ROLE_KEY };
  }
  throw forbidden(denyMessage ?? "Accès refusé : cours hors de votre périmètre.");
}

/** Filtre SQL du périmètre de lecture d'une liste de cours (null = établissement entier). */
async function courseListScope(actor, token) {
  const holders = actor.holders(token);
  if (holders.staff.length) return { authority: "staff", teacherId: null };
  if (holders.teacher.length) {
    const teacherId = await actor.teacherId();
    if (!teacherId) return { authority: "teacher", teacherId: null, empty: true };
    return { authority: "teacher", teacherId };
  }
  throw forbidden("Accès refusé : droit insuffisant pour vos rôles.");
}

/** Droit de paramétrage : rôle scolaire non familial détenant le jeton. */
function authorizeSettings(actor, token) {
  const holders = actor.holders(token);
  if (!holders.staff.length && !holders.teacher.length) {
    throw forbidden("Paramétrage réservé aux rôles autorisés de l'établissement.");
  }
}

function studentNotFound() {
  return createHttpError(404, "Élève introuvable.", PEDAGO_ERROR.NOT_FOUND);
}

/**
 * Autorité familiale sur un élève : « parent », « student » ou null.
 * Autorité canonique existante (classStudentsRepository) : mêmes règles que la synchronisation
 * Parent / Élève — contacts.user_id → contact_relations active du même établissement ; identité
 * élève = students.user_id (repli code seulement si user_id NULL), compte du même établissement.
 * Partagée par authorizeStudent (HTTP) et la distribution des notifications (PR 3).
 */
async function familyAuthority(db, actor, studentId, holders) {
  const id = String(studentId ?? "").trim().toLowerCase();
  if (holders.family.includes("PARENT") && typeof db.listLiveParentLinkedStudentIdsForSync === "function") {
    const linked = await db.listLiveParentLinkedStudentIdsForSync(actor.userId, actor.schoolId);
    if ((linked ?? []).some((row) => String(row?.studentId ?? "").toLowerCase() === id)) return "parent";
  }
  if (holders.family.includes("STUDENT") && typeof db.listLiveSelfStudentIdForSync === "function") {
    const self = await db.listLiveSelfStudentIdForSync(actor.userId, actor.schoolId);
    if (String(self?.studentId ?? "").toLowerCase() === id) return "student";
  }
  return null;
}

/**
 * Accès familial (ou personnel) à un élève. Renvoie { authority, studentId, viaRoleKey }.
 * Élève non lié : 404 (aucune fuite d'existence). `db` = dépôt PostgreSQL (méthodes canoniques
 * requises ; absentes → aucun accès familial, fail-closed).
 */
async function authorizeStudent(db, actor, studentId, token) {
  const id = String(studentId ?? "").trim().toLowerCase();
  if (!/^[0-9a-f-]{36}$/.test(id)) throw studentNotFound();
  const student = await db.one(
    "SELECT id::text AS id FROM students WHERE id = $1::uuid AND school_id = $2::uuid LIMIT 1",
    [id, actor.schoolId],
  );
  if (!student?.id) throw studentNotFound();

  const holders = actor.holders(token);
  if (holders.staff.length) return { authority: "staff", studentId: id, viaRoleKey: holders.staff[0] };
  const family = await familyAuthority(db, actor, id, holders);
  if (family) return { authority: family, studentId: id, viaRoleKey: family === "parent" ? "PARENT" : "STUDENT" };
  if (!holders.family.length) throw forbidden("Accès refusé : droit insuffisant pour vos rôles.");
  throw studentNotFound();
}

function toDateText(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/**
 * Fenêtre de consultation d'une classe pour un élève, une année donnée.
 * - inscription courante : classe entière ;
 * - ancienne classe (transfert, clôture, retrait) : période de présence prouvée seulement
 *   [date d'effet de classe | date d'inscription, date de transfert | clôture] ; sans preuve : refus ;
 * - année passée achevée : classe entière.
 * L'historique des changements de classe en cours d'année n'est pas structuré : une classe antérieure
 * non portée par l'inscription n'est jamais prouvable, donc jamais accessible.
 */
async function resolveStudentClassWindow(db, schoolId, studentId, academicYearId) {
  const year = academicYearId
    ? await db.one(
      "SELECT id::text AS id, is_current FROM academic_years WHERE id = $1::uuid AND school_id = $2::uuid LIMIT 1",
      [academicYearId, schoolId],
    )
    : await db.one(
      `SELECT id::text AS id, is_current FROM academic_years
        WHERE school_id = $1::uuid AND is_current = TRUE
        ORDER BY start_date DESC NULLS LAST LIMIT 1`,
      [schoolId],
    );
  if (!year?.id) throw forbidden("Aucune année scolaire consultable.", PEDAGO_ERROR.FAMILY_ACCESS_DENIED);
  const enrollment = await db.one(
    `SELECT e.class_id::text AS class_id, lower(e.status) AS status, e.enrollment_date,
            e.class_effective_date, e.transferred_at, e.closed_at
       FROM enrollments e
      WHERE e.school_id = $1::uuid AND e.student_id = $2::uuid AND e.academic_year_id = $3::uuid
      LIMIT 1`,
    [schoolId, studentId, year.id],
  );
  const denied = () => forbidden(
    "Accès refusé : aucune période de présence vérifiable dans cette classe.",
    PEDAGO_ERROR.FAMILY_ACCESS_DENIED,
  );
  if (!enrollment?.class_id) throw denied();
  const status = String(enrollment.status ?? "");
  if (CURRENT_ENROLLMENT_STATUSES.has(status) && year.is_current) {
    return { classId: enrollment.class_id, academicYearId: year.id, access: "full", from: null, to: null };
  }
  if (!year.is_current && PAST_YEAR_FULL_STATUSES.has(status)) {
    return { classId: enrollment.class_id, academicYearId: year.id, access: "full", from: null, to: null };
  }
  if (FORMER_ENROLLMENT_STATUSES.has(status)) {
    const from = toDateText(enrollment.class_effective_date) ?? toDateText(enrollment.enrollment_date);
    const to = toDateText(enrollment.transferred_at) ?? toDateText(enrollment.closed_at);
    if (!from || !to || to < from) throw denied();
    return { classId: enrollment.class_id, academicYearId: year.id, access: "period", from, to };
  }
  throw denied();
}

module.exports = {
  buildActor,
  familyAuthority,
  PLATFORM_ROLE_KEYS,
  FAMILY_ROLE_KEYS,
  TEACHER_ROLE_KEY,
  resolveActor,
  isAssignedTeacher,
  authorizeCourse,
  courseListScope,
  authorizeSettings,
  authorizeStudent,
  resolveStudentClassWindow,
};
