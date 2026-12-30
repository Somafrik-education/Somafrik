"use strict";

const { BusinessError } = require("../services/authService");
const { principalHasRole, principalHasAnyRole, principalRoleList } = require("./userRoleLifecycle");
const { operationScopeOf, scopeCoversClass, scopeForTokens } = require("./operationScope");
const {
  principalIsParentOrStudent,
  collectLinkedStudentKeys,
  studentMatchesLinkedKeys,
} = require("./parentScope");

const SUPER_ADMIN_ROLES = new Set(["Super Administrateur Somafrik", "Super Administrateur OKAFRIK"]);

const SCHOOL_WIDE_STUDENT_READ_ROLES = new Set([
  "Admin School",
  "Préfet des études",
  "Proviseur",
  "Directeur",
  "Secrétaire",
  "Surveillant",
  "Comptable",
]);

/** Métadonnées classes : Admin Pays reste lecteur établissement, pas l'annuaire élèves. */
const SCHOOL_WIDE_CLASS_READ_ROLES = new Set([...SCHOOL_WIDE_STUDENT_READ_ROLES, "Admin Pays"]);

/** Statuts d'affectation explicitement actifs (tout le reste = fail-closed). */
const ACTIVE_ASSIGNMENT_STATUSES = new Set(["active", "actif", "open", "ouverte"]);

/**
 * @param {string} role
 * @returns {boolean}
 */
function isParentOrStudentRole(role = "") {
  const key = String(role ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  return key.includes("parent") || key.includes("eleve") || key.includes("etudiant");
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function asRef(value) {
  return String(value ?? "").trim();
}

/**
 * Fail-closed : seul un statut explicitement actif autorise.
 * Absent, vide, inconnu ou inactif → false.
 * @param {unknown} status
 * @returns {boolean}
 */
function isExplicitlyActiveAssignmentStatus(status) {
  const normalized = String(status ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
  if (!normalized) {
    return false;
  }
  return ACTIVE_ASSIGNMENT_STATUSES.has(normalized);
}

/**
 * @param {object} assignment
 * @returns {boolean}
 */
function isActiveTeacherAssignment(assignment) {
  if (!assignment || typeof assignment !== "object") {
    return false;
  }
  return isExplicitlyActiveAssignmentStatus(
    assignment.status ?? assignment.assignmentStatus ?? assignment.assignment_status,
  );
}

/**
 * Normalise le contexte classe (string legacy = className).
 * @param {string | { classCode?: string, classId?: string, className?: string } | null | undefined} classContext
 * @returns {{ classCode: string, classId: string, className: string }}
 */
function normalizeClassContext(classContext) {
  if (typeof classContext === "string") {
    return { classCode: "", classId: "", className: asRef(classContext) };
  }
  const ctx = classContext && typeof classContext === "object" ? classContext : {};
  return {
    classCode: asRef(ctx.classCode ?? ctx.class_code),
    classId: asRef(ctx.classId ?? ctx.class_id),
    className: asRef(ctx.className ?? ctx.class_name ?? ctx.name),
  };
}

/**
 * Ne conserve que les affectations explicitement actives.
 * Les agrégats top-level (classCodes / classIds / classNames) ne sont pas utilisés
 * pour l'autorisation : une entrée inactive dans assignments ne doit pas fuir via classCodes.
 *
 * @param {{ assignments?: object[] }} principal
 * @returns {{ classCodes: Set<string>, classIds: Set<string>, activeAssignments: object[] }}
 */
function collectTeacherAssignmentRefs(principal = {}) {
  const classCodes = new Set();
  const classIds = new Set();
  const activeAssignments = [];

  for (const assignment of principal.assignments ?? []) {
    if (!isActiveTeacherAssignment(assignment)) {
      continue;
    }
    activeAssignments.push(assignment);
    const code = asRef(assignment?.classCode ?? assignment?.class_code);
    const id = asRef(assignment?.classId ?? assignment?.class_id);
    if (code) classCodes.add(code);
    if (id) classIds.add(id);
  }

  return { classCodes, classIds, activeAssignments };
}

/**
 * Filtre les affectations pour le principal JWT (buildPrincipal / login).
 * @param {object[]} assignments
 * @returns {object[]}
 */
function filterActiveTeacherAssignments(assignments = []) {
  return (Array.isArray(assignments) ? assignments : []).filter(isActiveTeacherAssignment);
}

/**
 * Enseignant (routes élèves PG) : exige une affectation active avec identité stable
 * (classCode ou classId). Jamais d'autorisation par className seul.
 *
 * @param {{ role?: string, assignments?: object[] }} principal
 * @param {string | { classCode?: string, classId?: string, className?: string }} classContext
 * @returns {boolean}
 */
function teacherHasActiveClassAssignment(principal, classContext) {
  if (!principal || !principalHasRole(principal, "Enseignant")) {
    return false;
  }

  const target = normalizeClassContext(classContext);
  if (!target.classCode && !target.classId) {
    // Pas d'identité stable côté ressource → refus (pas de fallback nom).
    return false;
  }

  const { classCodes, classIds } = collectTeacherAssignmentRefs(principal);
  if (!classCodes.size && !classIds.size) {
    return false;
  }

  if (target.classCode && classCodes.has(target.classCode)) {
    return true;
  }
  if (target.classId && (classIds.has(target.classId) || classCodes.has(target.classId))) {
    return true;
  }
  return false;
}

/**
 * RBAC-PROFILS-01 / S2 (D5) — décision de portée multirôle.
 *
 * Les fonctions ci-dessous ne décident plus d'après le libellé, le rôle primaire ou
 * les affectations du JWT : elles lisent `principal.operationScope`, attachée par
 * requirePermission et résolue rôle porteur par rôle porteur (lib/operationScope.js).
 * Sans portée résolue : refus (fail-closed). Seuls les rôles plateforme (sans
 * établissement vérifié) gardent leur contrat existant (Admin Pays : métadonnées
 * de classes uniquement).
 */
function resolvedScope(principal) {
  const scope = operationScopeOf(principal) ?? singleRoleCompatibilityScope(principal, SCHOOL_WIDE_STUDENT_READ_ROLES);
  return scope?.resolved ? scope : null;
}

/**
 * Appelants internes sans portée d'opération (hors routes HTTP à portée) : un principal
 * MONO-rôle garde le contrat historique — sans union de rôles, aucune portée ne peut
 * venir d'un rôle qui ne détient pas la permission. Multirôle ou sans rôle : null
 * (refus). Les routes HTTP à portée attachent toujours `operationScope`.
 */
function singleRoleCompatibilityScope(principal, schoolWideRoles) {
  const roles = principalRoleList(principal);
  if (roles.length !== 1) return null;
  const isParentOrStudent = principalIsParentOrStudent(principal);
  const teacher = principalHasRole(principal, "Enseignant");
  const { classCodes, classIds } = teacher
    ? collectTeacherAssignmentRefs(principal)
    : { classCodes: new Set(), classIds: new Set() };
  const establishment = principalHasAnyRole(principal, schoolWideRoles);
  if (!establishment && !teacher && !isParentOrStudent) return null;
  return {
    resolved: true,
    establishment,
    teacher,
    family: isParentOrStudent,
    self: false,
    classIds: [...classIds],
    classCodes: [...classCodes],
  };
}

function linkedKeysForScope(scope, principal) {
  if (!scope?.family && !scope?.self) return null;
  return new Set(collectLinkedStudentKeys(principal));
}

function rowInScope(scope, linkedKeys, row) {
  if (scope.establishment) return true;
  if (scope.teacher && scopeCoversClass(scope, row)) return true;
  if (linkedKeys && studentMatchesLinkedKeys(row, linkedKeys)) return true;
  return false;
}

/**
 * @param {{ operationScope?: object }} principal
 * @param {string | { classCode?: string, classId?: string }} classContext
 * @returns {boolean}
 */
function principalHasClassAccess(principal, classContext) {
  const scope = resolvedScope(principal);
  if (!scope) return false;
  if (scope.establishment) return true;
  return scope.teacher && scopeCoversClass(scope, normalizeClassContext(classContext));
}

/**
 * Filtre / refuse la liste des élèves d'une classe selon la portée de l'opération.
 *
 * @param {{ operationScope?: object, studentIds?: string[] }} principal
 * @param {string | { classCode?: string, classId?: string, className?: string }} classContext
 * @param {object[]} rows
 * @param {(students: object[], principal: object, studentRef: string) => object | undefined} resolveAuthorizedStudent
 * @returns {object[]}
 */
function scopeClassStudentsForPrincipal(principal, classContext, rows, resolveAuthorizedStudent) {
  if (!principal) {
    throw new BusinessError(403, "Accès refusé: principal requis.");
  }
  const scope = resolvedScope(principal);
  if (!scope) {
    throw new BusinessError(403, "Accès refusé: rôle hors périmètre.");
  }
  if (scope.establishment) {
    return rows;
  }
  if (scope.teacher && scopeCoversClass(scope, normalizeClassContext(classContext))) {
    return rows;
  }
  if (scope.family || scope.self) {
    const scoped = (rows ?? []).filter((row) => {
      const ref =
        row?.id ??
        row?.publicId ??
        row?.matricule ??
        row?.studentCode ??
        row?.studentUuid ??
        row?.student_uuid;
      return Boolean(resolveAuthorizedStudent([row], principal, ref));
    });
    if (scoped.length) {
      return scoped;
    }
  }
  throw new BusinessError(403, "Accès refusé: classe hors périmètre.");
}

/**
 * Filtre la liste établissement (annuaire) selon la portée de l'opération :
 * établissement entier seulement si un rôle de portée établissement porte la permission ;
 * sinon classes affectées (affectations actives relues en base) et/ou élèves liés.
 *
 * @param {{ operationScope?: object, studentIds?: string[] }} principal
 * @param {object[]} rows
 * @returns {object[]}
 */
function scopeSchoolStudentsForPrincipal(principal, rows) {
  if (!principal) {
    throw new BusinessError(403, "Accès refusé: principal requis.");
  }
  const scope = resolvedScope(principal);
  if (!scope) {
    throw new BusinessError(403, "Accès refusé: rôle hors périmètre.");
  }
  if (scope.establishment) {
    return rows;
  }
  const linkedKeys = linkedKeysForScope(scope, principal);
  if (scope.teacher && !scope.classIds.length && !scope.classCodes.length && !linkedKeys) {
    throw new BusinessError(403, "Accès refusé: aucune classe affectée.");
  }
  return (rows ?? []).filter((row) => rowInScope(scope, linkedKeys, row));
}

function classRowRefs(row) {
  return {
    classCode: asRef(row?.classCode ?? row?.class_code ?? row?.publicId),
    classId: asRef(row?.classId ?? row?.class_id ?? row?.id),
  };
}

/**
 * Filtre GET /api/classes : établissement si un rôle de portée établissement porte
 * Classes:READ ; sinon classes affectées (identité stable, jamais className) et/ou
 * classes des élèves liés. Rôles plateforme : contrat existant (Admin Pays).
 *
 * @param {{ operationScope?: object }} principal
 * @param {object[]} rows
 * @returns {object[]}
 */
function scopeSchoolClassesForPrincipal(principal, rows) {
  if (!principal) {
    throw new BusinessError(403, "Accès refusé: principal requis.");
  }
  const scope = operationScopeOf(principal) ?? singleRoleCompatibilityScope(principal, SCHOOL_WIDE_CLASS_READ_ROLES);
  if (!scope || !scope.resolved) {
    throw new BusinessError(403, "Accès refusé: rôle hors périmètre.");
  }
  if (scope.establishment) {
    return rows;
  }
  const familyCodes = new Set(
    scope.family || scope.self ? (principal.classCodes ?? []).map(asRef).filter(Boolean) : [],
  );
  const familyIds = new Set(
    scope.family || scope.self ? (principal.classIds ?? []).map(asRef).filter(Boolean) : [],
  );
  return (rows ?? []).filter((row) => {
    const refs = classRowRefs(row);
    if (scope.teacher && scopeCoversClass(scope, refs)) return true;
    return Boolean((refs.classCode && familyCodes.has(refs.classCode)) || (refs.classId && familyIds.has(refs.classId)));
  });
}

/**
 * Autorise l'accès à un dossier élève (lecture ou action ciblée) selon la portée de
 * l'opération de la route : la permission d'écriture d'une route d'écriture n'est
 * jamais élargie par la portée de lecture d'un autre rôle.
 *
 * @param {object | null | undefined} student
 * @param {object} principal
 * @param {string} studentRef
 * @param {(students: object[], principal: object, studentRef: string) => object | undefined} resolveAuthorizedStudent
 * @returns {object | undefined}
 */
function authorizeStudentReadForPrincipal(student, principal, studentRef, resolveAuthorizedStudent) {
  if (!student) {
    return undefined;
  }
  const scope = resolvedScope(principal);
  if (!scope) {
    return undefined;
  }
  const linkedKeys = linkedKeysForScope(scope, principal);
  const target = {
    classCode: student.classCode ?? student.class_code,
    classId: student.classId ?? student.class_id,
  };
  const allowed =
    scope.establishment ||
    (scope.teacher && scopeCoversClass(scope, target)) ||
    Boolean(linkedKeys && studentMatchesLinkedKeys(student, linkedKeys));
  if (!allowed) {
    return undefined;
  }
  return resolveAuthorizedStudent([student], principal, studentRef);
}

/**
 * RBAC-PROFILS-01 / S2 (D5) : une pièce d'élève n'est accessible que si les rôles actifs qui
 * détiennent eux-mêmes le jeton documentaire requis (Documents:READ / CREATE / UPDATE)
 * couvrent l'élève ; la portée d'Élèves:* d'un autre rôle ne l'élargit jamais.
 * Sans portée d'opération : contrat existant. Fail-closed (revue CTO S2-FIX-02) : aucun
 * rôle détenteur du jeton avec une portée valide couvrant l'élève ⇒ refus, y compris
 * lorsque le jeton n'est porté que par un rôle sans portée résolue.
 *
 * @param {{ operationScope?: object }} principal
 * @param {object} studentRow fiche élève autorisée (classCode / classId)
 * @param {string} token
 * @returns {boolean}
 */
function documentTokenHoldersCoverStudent(principal, studentRow, token) {
  const op = operationScopeOf(principal);
  if (!op) return true;
  if (!op.resolved) return false;
  const holders = scopeForTokens(op, [token]);
  if (!holders.establishment && !holders.teacher && !holders.family && !holders.self) return false;
  const scope = { ...holders, resolved: true, classIds: op.classIds, classCodes: op.classCodes };
  return rowInScope(scope, linkedKeysForScope(scope, principal), studentRow);
}

module.exports = {
  documentTokenHoldersCoverStudent,
  SUPER_ADMIN_ROLES,
  SCHOOL_WIDE_STUDENT_READ_ROLES,
  SCHOOL_WIDE_CLASS_READ_ROLES,
  ACTIVE_ASSIGNMENT_STATUSES,
  isParentOrStudentRole,
  isExplicitlyActiveAssignmentStatus,
  isActiveTeacherAssignment,
  normalizeClassContext,
  collectTeacherAssignmentRefs,
  filterActiveTeacherAssignments,
  teacherHasActiveClassAssignment,
  principalHasClassAccess,
  scopeClassStudentsForPrincipal,
  scopeSchoolStudentsForPrincipal,
  scopeSchoolClassesForPrincipal,
  authorizeStudentReadForPrincipal,
};
