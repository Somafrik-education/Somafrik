"use strict";

/**
 * RBAC-PROFILS-01 — S2 — portée d'une opération par permission et par rôle porteur (D5).
 *
 * L'union des permissions des rôles actifs reste celle du moteur RBAC canonique
 * (requirePermission). La PORTÉE d'une opération est en revanche déterminée
 * exclusivement par les rôles actifs qui détiennent, pris isolément, la permission
 * exigée par cette opération dans l'établissement courant :
 *
 *   1. rôles actifs relus en base (SEC-AUTH-05 : retirés / indisponibles ⇒ refus,
 *      compte historique sans user_roles ⇒ rôle de connexion) ;
 *   2. établissement courant = identifiant canonique vérifié par requireAuth ;
 *   3. permissions de CHAQUE rôle résolues par le moteur canonique
 *      (resolveEffectivePermissionsForPrincipal, priorité établissement > pays > global) ;
 *   4. rôles porteurs = rôles dont les permissions propres ouvrent la route
 *      (rbacService.canAccess appliqué rôle par rôle) ou détiennent le jeton d'action ;
 *   5. portée métier de chaque porteur (businessScopeOf) : établissement, classes
 *      affectées (affectations actives relues en base), famille, soi ; rôle
 *      personnalisé porteur ⇒ établissement (arbitrage CTO S2, contrats existants),
 *      sauf catalogue ambigu ou d'une autre portée que « school » ⇒ aucune portée ;
 *   6. union des seules portées des porteurs.
 *
 * Jamais : libellé ou rôle primaire, ordre des rôles, rôle choisi au login Mobile,
 * données déclarées par le client, permissions ou affectations du JWT.
 * Toute résolution ambiguë ou indisponible ⇒ refus (fail-closed).
 */

const { BUSINESS_SCOPE, businessScopeOf, indexCatalog } = require("./delegationGuard");
const { toRoleKey, toRoleLabel, isPlatformRoleKey } = require("./userRoleLifecycle");

const OPERATION_SCOPE_DENY = "OPERATION_SCOPE_DENY";

const DENY_REASON = Object.freeze({
  NO_PRINCIPAL: "no_principal",
  NO_SCHOOL: "school_unverified",
  ROLES_REVOKED: "roles_revoked",
  ROLES_UNAVAILABLE: "roles_unavailable",
  PERMISSIONS_UNAVAILABLE: "permissions_unavailable",
  ASSIGNMENTS_UNAVAILABLE: "assignments_unavailable",
  NO_CARRIER: "no_carrier",
});

/**
 * Routes dont le traitement dépend d'une portée multirôle (élèves, classes,
 * inscriptions, notes, évaluations, présences). requirePermission y attache
 * `principal.operationScope` ; les consommateurs refusent sans elle (fail-closed).
 */
const OPERATION_SCOPED_ROUTE_KEYS = Object.freeze(new Set([
  "GET /api/students",
  "GET /api/students/:id",
  "PATCH /api/students/:id",
  "DELETE /api/students/:id",
  "GET /api/students/:studentId/enrollments",
  "POST /api/students/:studentId/enrollments/:enrollmentId/validate",
  "POST /api/students/:studentId/enrollments/:enrollmentId/assign-class",
  "POST /api/students/:studentId/enrollments/:enrollmentId/transfer",
  "POST /api/students/:studentId/enrollments/:enrollmentId/close",
  "GET /api/parents/relations",
  "GET /api/classes",
  "GET /api/classes/:classCode/students",
  "GET /api/mobile-sync/l1/students",
  "GET /api/mobile-sync/l1/classes",
  "POST /api/notes",
  "POST /api/evaluations",
  "PATCH /api/evaluations/:evaluationId",
  "POST /api/presences",
  "GET /api/notes",
  "GET /api/students/:id/notes",
  "GET /api/evaluations",
  "GET /api/presences",
  "GET /api/students/:id/presences",
  "GET /api/students/:id/report",
  "GET /api/students/:id/report.pdf",
  // Arbitrage CTO D5 n°2 : cartes d'un élève et précontrôle de lot par classe.
  "GET /api/students/:id/cards",
  // Arbitrage CTO D5 n°3 : planning et remplacements (restriction enseignant par rôle porteur).
  "GET /api/course-schedules",
  "GET /api/course-schedule-replacements",
  "GET /api/course-schedule-replacements/options",
]));

/** Statuts d'affectation explicitement actifs (même règle que classStudentsAuthz). */
const ACTIVE_ASSIGNMENT_STATUSES = new Set(["active", "actif", "open", "ouverte"]);

let defaultRbacService = null;
function rbacServiceInstance() {
  if (!defaultRbacService) {
    const { RbacService } = require("../services/rbacService");
    defaultRbacService = new RbacService();
  }
  return defaultRbacService;
}

function asRef(value) {
  return String(value ?? "").trim();
}

function denied(routeKey, reason) {
  return Object.freeze({
    routeKey,
    resolved: false,
    reason,
    establishment: false,
    teacher: false,
    family: false,
    self: false,
    classIds: Object.freeze([]),
    classCodes: Object.freeze([]),
    carriers: Object.freeze([]),
    roles: Object.freeze([]),
  });
}

/**
 * Dépôt mémoire uniquement : un compte sans identifiant d'établissement canonique n'a
 * que son code, vérifié par requireAuth (SEC-TENANT-01/02, inchangé) contre le compte ;
 * l'identifiant est celui de l'établissement de ce code. PostgreSQL : jamais (requireAuth
 * pose toujours l'identifiant canonique vérifié), absence ⇒ refus.
 */
async function memorySchoolIdFromVerifiedCode(repo, principal) {
  if (repo?.engine !== "memory" || typeof repo?.getSchoolByCode !== "function") return "";
  const code = asRef(principal?.schoolCode);
  if (!code || code === "*") return "";
  const school = await repo.getSchoolByCode(code);
  return asRef(school?.id);
}

async function readLiveRoleKeys(repo, principal, schoolId) {
  const { loadLiveRoleState } = require("./liveRoleState");
  const live = await loadLiveRoleState(repo, asRef(principal?.sub ?? principal?.id), { schoolId });
  if (live.status === "active") {
    return { keys: [...new Set(live.keys.map(toRoleKey).filter(Boolean))].sort() };
  }
  if (live.status === "legacy") {
    // SEC-AUTH-05 : compte jamais migré dans user_roles ⇒ rôle de connexion uniquement.
    const keys = new Set();
    for (const value of Array.isArray(principal?.roleKeys) ? principal.roleKeys : []) keys.add(toRoleKey(value));
    for (const value of Array.isArray(principal?.roles) ? principal.roles : []) keys.add(toRoleKey(value));
    if (principal?.role) keys.add(toRoleKey(principal.role));
    keys.delete("");
    return { keys: [...keys].sort() };
  }
  return { reason: live.status === "revoked" ? DENY_REASON.ROLES_REVOKED : DENY_REASON.ROLES_UNAVAILABLE };
}

/** Permissions propres d'un rôle, par le moteur canonique (aucun sujet, aucun jeton). */
async function permissionsOfRole(repo, roleKey, principal) {
  // Même moteur que requirePermission (repository.resolveEffectivePermissions →
  // resolveEffectivePermissionsForPrincipal), sur un jeu de rôles explicite : aucun
  // sujet, aucun jeton, donc aucun rôle relu ailleurs que dans ce seul rôle.
  const label = toRoleLabel(roleKey) || roleKey;
  const explicit = {
    roleKeys: [roleKey],
    roles: [label],
    role: label,
    schoolCode: principal?.schoolCode,
    countryCode: principal?.countryCode,
  };
  let resolved;
  if (typeof repo?.resolveEffectivePermissions === "function") {
    resolved = await repo.resolveEffectivePermissions(explicit);
    if (!Array.isArray(resolved?.permissions)) return null;
    if (!Array.isArray(resolved?.roleKeys)) return resolved.permissions;
  } else {
    const { resolveEffectivePermissionsForPrincipal } = require("./functionalRbacService");
    resolved = await resolveEffectivePermissionsForPrincipal(repo, explicit);
  }
  const keys = (resolved?.roleKeys ?? []).map(toRoleKey);
  // Rôle écarté par le catalogue (fail-closed du moteur) : aucune permission.
  if (!keys.includes(roleKey)) return [];
  return Array.isArray(resolved?.permissions) ? resolved.permissions : null;
}

/**
 * Catalogue des rôles d'établissement relu en base ; dépôt sans catalogue ⇒ vide.
 * `active` : entrées actives ; `any` : toutes les entrées, quel que soit leur statut
 * (une entrée inactive n'est jamais confondue avec une absence d'entrée).
 */
async function readRoleCatalog(repo) {
  if (typeof repo?.listRoleCatalogScopeRows !== "function") return { active: indexCatalog([]), any: indexCatalog([]) };
  const rows = await repo.listRoleCatalogScopeRows();
  if (!Array.isArray(rows)) throw new Error("ROLE_CATALOG_UNAVAILABLE");
  return { active: indexCatalog(rows), any: indexCatalog(rows.map((row) => ({ ...row, status: "active" }))) };
}

/**
 * Arbitrage CTO S2 : un rôle personnalisé PORTEUR de la permission (attribué dans
 * l'établissement courant, relu en base) a la portée établissement, comme sur la base,
 * sauf si le catalogue relu le contredit : entrées ambiguës ou entrée d'une autre
 * portée que « school » ⇒ aucune portée (fail-closed).
 */
function customRoleScope(catalog, roleKey) {
  const matches = catalog.active.matches(roleKey);
  if (!matches.length) {
    // Entrée de catalogue présente mais inactive (rôle désactivé) : aucune portée (fail-closed).
    if (catalog.any.matches(roleKey).length) return null;
    // Aucune entrée, quel que soit le statut : rôle historique antérieur au catalogue, attribué
    // dans l'établissement courant (user_roles relu) ; le moteur canonique l'accepte (droits
    // role_module_permissions). Portée établissement, comme sur la base (justification : AUDIT §6).
    return BUSINESS_SCOPE.ESTABLISHMENT;
  }
  if (matches.length > 1) return null;
  return asRef(matches[0].scope).toLowerCase() === "school" ? BUSINESS_SCOPE.ESTABLISHMENT : null;
}

function roleCarriesRoute(principal, roleKey, permissions, routeKey) {
  const label = toRoleLabel(roleKey) || roleKey;
  return rbacServiceInstance().canAccess(
    { ...principal, role: label, roles: [label], roleKeys: [roleKey], permissions },
    routeKey,
  );
}

async function readLiveAssignments(repo, userId, schoolId, schoolCode) {
  if (typeof repo?.listLiveTeacherClassAssignmentsForSync !== "function") return null;
  // schoolCode : seul le dépôt mémoire l'exige (vérifié contre schoolId) ; PostgreSQL l'ignore.
  const rows = await repo.listLiveTeacherClassAssignmentsForSync(userId, schoolId, schoolCode);
  if (!Array.isArray(rows)) return null;
  const classIds = new Set();
  const classCodes = new Set();
  for (const row of rows) {
    const status = asRef(row?.status).toLowerCase();
    if (!ACTIVE_ASSIGNMENT_STATUSES.has(status)) continue;
    const id = asRef(row?.classId ?? row?.class_id);
    const code = asRef(row?.classCode ?? row?.class_code);
    if (id) classIds.add(id);
    if (code) classCodes.add(code);
  }
  return { classIds: [...classIds].sort(), classCodes: [...classCodes].sort() };
}

function unionOf(carriers) {
  const scopes = new Set(carriers.map((carrier) => carrier.scope).filter(Boolean));
  return {
    establishment: scopes.has(BUSINESS_SCOPE.ESTABLISHMENT),
    teacher: scopes.has(BUSINESS_SCOPE.ASSIGNED_CLASSES),
    family: scopes.has(BUSINESS_SCOPE.FAMILY),
    self: scopes.has(BUSINESS_SCOPE.SELF),
  };
}

/**
 * Rôles actifs de l'établissement courant, chacun avec ses permissions propres et sa
 * portée métier, plus les affectations vivantes si un rôle à portée « classes
 * affectées » est actif. Base commune de resolveOperationScope et des agrégats
 * multi-modules (tableau de bord).
 * @returns {Promise<{ resolved: boolean, reason: string|null, roles: object[], classIds: string[], classCodes: string[] }>}
 */
async function resolveLiveRoleScopes(repo, principal) {
  const fail = (reason) => ({ resolved: false, reason, roles: [], classIds: [], classCodes: [] });
  if (!principal) return fail(DENY_REASON.NO_PRINCIPAL);
  let schoolId = asRef(principal.schoolId);
  if (!schoolId) {
    try {
      schoolId = await memorySchoolIdFromVerifiedCode(repo, principal);
    } catch {
      return fail(DENY_REASON.NO_SCHOOL);
    }
  }
  if (!schoolId) return fail(DENY_REASON.NO_SCHOOL);

  let live;
  try {
    live = await readLiveRoleKeys(repo, principal, schoolId);
  } catch {
    return fail(DENY_REASON.ROLES_UNAVAILABLE);
  }
  if (!live.keys) return fail(live.reason);

  const roles = [];
  let catalog = null;
  for (const roleKey of live.keys) {
    // Rôles plateforme : jamais de portée scolaire dérivée ici (contrats existants inchangés).
    if (isPlatformRoleKey(roleKey)) continue;
    let permissions;
    try {
      permissions = await permissionsOfRole(repo, roleKey, principal);
    } catch {
      return fail(DENY_REASON.PERMISSIONS_UNAVAILABLE);
    }
    if (!permissions) return fail(DENY_REASON.PERMISSIONS_UNAVAILABLE);
    let scope = businessScopeOf(roleKey, "actor");
    if (!scope && permissions.length) {
      try {
        catalog = catalog ?? await readRoleCatalog(repo);
      } catch {
        return fail(DENY_REASON.PERMISSIONS_UNAVAILABLE);
      }
      scope = customRoleScope(catalog, roleKey);
    }
    roles.push(Object.freeze({
      roleKey,
      scope,
      permissions: Object.freeze([...permissions]),
    }));
  }

  let classIds = [];
  let classCodes = [];
  if (roles.some((role) => role.scope === BUSINESS_SCOPE.ASSIGNED_CLASSES)) {
    let assignments;
    try {
      assignments = await readLiveAssignments(repo, asRef(principal.sub ?? principal.id), schoolId, asRef(principal.schoolCode));
    } catch {
      return fail(DENY_REASON.ASSIGNMENTS_UNAVAILABLE);
    }
    if (!assignments) return fail(DENY_REASON.ASSIGNMENTS_UNAVAILABLE);
    classIds = assignments.classIds;
    classCodes = assignments.classCodes;
  }
  return { resolved: true, reason: null, roles, classIds, classCodes };
}

/**
 * @param {object} repo dépôt canonique (ou dépôt lié à la transaction d'écriture)
 * @param {object} principal principal HTTP après requireAuth (schoolId vérifié)
 * @param {string} routeKey clé de route rbacService (permission exigée)
 */
async function resolveOperationScope(repo, principal, routeKey) {
  const live = await resolveLiveRoleScopes(repo, principal);
  if (!live.resolved) return denied(routeKey, live.reason);
  const carriers = live.roles.filter((role) =>
    roleCarriesRoute(principal, role.roleKey, [...role.permissions], routeKey));
  const union = unionOf(carriers);
  if (!union.establishment && !union.teacher && !union.family && !union.self) {
    return denied(routeKey, DENY_REASON.NO_CARRIER);
  }
  return Object.freeze({
    routeKey,
    resolved: true,
    reason: null,
    ...union,
    classIds: Object.freeze([...live.classIds]),
    classCodes: Object.freeze([...live.classCodes]),
    carriers: Object.freeze(carriers.map((carrier) => Object.freeze({ roleKey: carrier.roleKey, scope: carrier.scope }))),
    roles: Object.freeze(live.roles),
  });
}

/** Portée attachée par requirePermission, ou null si la route n'en calcule pas. */
function operationScopeOf(principal) {
  const scope = principal?.operationScope;
  return scope && typeof scope === "object" && typeof scope.resolved === "boolean" ? scope : null;
}

/** La classe (identité stable : classId / classCode) est-elle dans les affectations vivantes ? */
function scopeCoversClass(scope, classContext = {}) {
  if (!scope?.resolved) return false;
  const code = asRef(classContext.classCode ?? classContext.class_code);
  const id = asRef(classContext.classId ?? classContext.class_id);
  if (!code && !id) return false;
  const codes = new Set(scope.classCodes);
  const ids = new Set(scope.classIds);
  return Boolean((code && codes.has(code)) || (id && (ids.has(id) || codes.has(id))));
}

/**
 * Portée d'une action précise (ex. Notes:CREATE vs Notes:UPDATE) : seuls les rôles
 * qui détiennent eux-mêmes l'un des jetons comptent. ALL_PRIVILEGES d'un rôle
 * établissement vaut détention.
 */
function scopeForTokens(scope, tokens = []) {
  if (!scope?.resolved) return { establishment: false, teacher: false, family: false, self: false };
  const wanted = new Set([...tokens, "ALL_PRIVILEGES"]);
  const holders = scope.roles.filter((role) => role.permissions.some((token) => wanted.has(token)));
  return unionOf(holders);
}

/**
 * Écritures pédagogiques (notes, évaluations, présences) : la garde d'affectation
 * enseignant s'applique sauf si un rôle porteur de portée établissement détient
 * lui-même l'action. Sans portée résolue : `fallback` (appelants internes hors HTTP).
 * @returns {"establishment"|"assigned"|"denied"|"fallback"}
 */
function writeAuthority(principal, tokens = null) {
  const scope = operationScopeOf(principal);
  if (!scope) return "fallback";
  if (!scope.resolved) return "denied";
  const decision = tokens ? scopeForTokens(scope, tokens) : scope;
  if (decision.establishment) return "establishment";
  if (decision.teacher) return "assigned";
  return "denied";
}

/**
 * Lecture restreinte aux cours de l'enseignant (planning, remplacements) : décidée par les
 * rôles porteurs de la permission de la route, jamais par le libellé du rôle primaire.
 * Sans portée (appelant interne hors HTTP) : contrat historique `legacyIsTeacher`.
 * @returns {boolean} true ⇒ restreindre aux cours de l'enseignant ; refus si aucun porteur
 */
function teacherRestrictedByScope(principal, legacyIsTeacher) {
  const authority = writeAuthority(principal);
  if (authority === "fallback") return Boolean(legacyIsTeacher(principal));
  if (authority === "establishment") return false;
  if (authority === "assigned") return true;
  throw operationScopeDenied();
}

function operationScopeDenied(message = "Accès refusé : action hors du périmètre de vos rôles.") {
  const { BusinessError } = require("../services/authService");
  const error = new BusinessError(403, message);
  error.code = OPERATION_SCOPE_DENY;
  return error;
}

/**
 * Revalidation dans la transaction d'écriture (S1 / S1-BIS) : l'acteur est verrouillé
 * (FOR SHARE : un retrait de rôle concurrent, qui prend FOR UPDATE, attend), puis les
 * portées RBAC de ses rôles (verrou consultatif partagé : une écriture de matrice
 * concurrente attend), puis la portée est relue sous ces verrous. Ordre canonique :
 * comptes → portées RBAC → lignes métier. Sans portée HTTP : aucun effet.
 *
 * @returns {Promise<object>} principal portant la portée relue
 */
async function revalidateOperationScopeInTransaction(tx, principal) {
  const current = operationScopeOf(principal);
  if (!current) return principal;
  const userId = asRef(principal.sub ?? principal.id);
  const schoolId = asRef(principal.schoolId);
  if (!userId || !schoolId || typeof tx?.one !== "function") {
    return { ...principal, operationScope: denied(current.routeKey, DENY_REASON.ROLES_UNAVAILABLE) };
  }
  await tx.one("SELECT id FROM users WHERE id::text = $1 FOR SHARE", [userId]);
  const school = await tx.one("SELECT country_id FROM schools WHERE id::text = $1", [schoolId]);
  const roleRows = await tx.all(
    "SELECT DISTINCT role_key FROM user_roles WHERE user_id::text = $1 AND (school_id IS NULL OR school_id::text = $2)",
    [userId, schoolId],
  );
  const { functionalRbacScopeLockKey } = require("./functionalRbacManagement");
  const countryId = asRef(school?.country_id) || null;
  const keys = new Set();
  for (const row of roleRows ?? []) {
    const roleKey = toRoleKey(row.role_key);
    if (!roleKey) continue;
    keys.add(functionalRbacScopeLockKey({ roleKey, scopeType: "global", countryId: null, schoolId: null }));
    if (countryId) keys.add(functionalRbacScopeLockKey({ roleKey, scopeType: "country", countryId, schoolId: null }));
    keys.add(functionalRbacScopeLockKey({ roleKey, scopeType: "school", countryId, schoolId }));
  }
  for (const key of [...keys].sort()) {
    await tx.one("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 88224601)) AS locked", [key]);
  }
  const fresh = await resolveOperationScope(tx, principal, current.routeKey);
  return { ...principal, operationScope: fresh };
}

/** Une revalidation par transaction et par principal (lots : présences d'une classe). */
const revalidatedByTransaction = new WeakMap();
async function revalidateOncePerTransaction(tx, principal) {
  if (!operationScopeOf(principal) || !tx || typeof tx !== "object") return principal;
  let memo = revalidatedByTransaction.get(tx);
  if (!memo) {
    memo = new WeakMap();
    revalidatedByTransaction.set(tx, memo);
  }
  if (!memo.has(principal)) memo.set(principal, revalidateOperationScopeInTransaction(tx, principal));
  return memo.get(principal);
}

module.exports = {
  OPERATION_SCOPE_DENY,
  OPERATION_SCOPED_ROUTE_KEYS,
  DENY_REASON,
  resolveLiveRoleScopes,
  resolveOperationScope,
  revalidateOperationScopeInTransaction,
  revalidateOncePerTransaction,
  operationScopeOf,
  operationScopeDenied,
  scopeCoversClass,
  scopeForTokens,
  writeAuthority,
  teacherRestrictedByScope,
};
