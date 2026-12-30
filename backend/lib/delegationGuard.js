"use strict";

/**
 * RBAC-PROFILS-01 / S1 — délégation contrôlée (arbitrage CTO D4).
 *
 * Règle : un acteur ne peut attribuer, retirer ou réactiver un rôle que si les
 * droits effectifs de ce rôle, dans l'établissement cible, sont couverts par ses
 * propres droits effectifs dans ce même établissement :
 *
 *   pour chaque jeton Module:ACTION du rôle cible, au moins un rôle ACTIF de
 *   l'acteur porte ce jeton avec une portée métier couvrant celle du rôle cible.
 *
 * - Droits effectifs : moteur RBAC canonique (`resolveEffectivePermissionsForPrincipal`,
 *   précédence établissement > pays > global, capacités héritées), évalué rôle par
 *   rôle dans la transaction de l'écriture. Aucun moteur parallèle.
 * - Rôles de l'acteur : relus en base (user_roles actifs de l'établissement cible),
 *   jamais depuis le jeton ni depuis le client.
 * - Identité des rôles : clé canonique du catalogue (`role_code`), jamais un libellé
 *   visible. Rôle cible absent, archivé, dupliqué ou dont la clé est ambiguë ⇒ refus.
 * - Portée métier (D5, réutilisée sans être refondue — S2) : TEACHER = classes
 *   affectées, PARENT = famille, STUDENT = soi ; autre rôle natif d'établissement =
 *   établissement. Rôle personnalisé : établissement côté cible (majorant), non
 *   garanti côté acteur (aucune couverture). Toute incertitude joue contre l'acteur.
 * - Exceptions plateforme explicites et bornées (vérifiées sur les rôles actifs en
 *   base, pas sur le libellé de session) : Superadmin ⇒ COUNTRY_ADMIN, SCHOOL_ADMIN ;
 *   Admin Pays ⇒ SCHOOL_ADMIN. Autorité administrative de délégation SCHOOL_ADMIN,
 *   bornée à quatre rôles natifs et quatre droits, sans droit d'exécution
 *   (SCHOOL_ADMIN_DELEGATION_AUTHORITY, arbitrage CTO). Aucune autre exception.
 * - Atomicité : comptes acteur et cible verrouillés (ordre stable), verrous
 *   consultatifs partagés sur les portées RBAC concernées (exclusifs côté écriture de
 *   matrice) et lignes du catalogue en FOR SHARE, le tout dans la transaction de
 *   l'écriture : une décision ne peut pas s'appuyer sur un état modifié avant COMMIT.
 */

const { createFunctionalRbacPgStore } = require("../db/functionalRbacPgStore");
const { createClientsError, parsePayload, resolvePrincipalCountryCode, toDbStatus } = require("./clientsManagement");
const { getCountryCodeFromScope } = require("./countryScope");
const { toRoleKey, isKnownRoleKey } = require("./userRoleLifecycle");
const { functionalRbacScopeLockKey } = require("./functionalRbacManagement");

const PRIVILEGE_ESCALATION = "PRIVILEGE_ESCALATION";

const DELEGATION_REASON = Object.freeze({
  EXCEEDS_ACTOR: "EXCEEDS_ACTOR",
  ACTOR_UNRESOLVED: "ACTOR_UNRESOLVED",
  ACTOR_NOT_IN_TARGET_SCHOOL: "ACTOR_NOT_IN_TARGET_SCHOOL",
  TARGET_UNRESOLVED: "TARGET_UNRESOLVED",
  TARGET_NOT_ASSIGNABLE: "TARGET_NOT_ASSIGNABLE",
  TARGET_SCHOOL_UNRESOLVED: "TARGET_SCHOOL_UNRESOLVED",
  RESOLUTION_UNAVAILABLE: "RESOLUTION_UNAVAILABLE",
  // Révision 4 : autorité de l'acteur revalidée sous verrou, dans la transaction.
  ACTOR_INACTIVE: "ACTOR_INACTIVE",
  ACTOR_NOT_AUTHORIZED: "ACTOR_NOT_AUTHORIZED",
  ACTOR_SCOPE_CHANGED: "ACTOR_SCOPE_CHANGED",
});

const BUSINESS_SCOPE = Object.freeze({
  ESTABLISHMENT: "establishment",
  ASSIGNED_CLASSES: "assigned_classes",
  FAMILY: "family",
  SELF: "self",
});

/** Rôles dont la portée métier est restreinte (par clé canonique, jamais par libellé). */
const RESTRICTED_BUSINESS_SCOPE = Object.freeze({
  TEACHER: BUSINESS_SCOPE.ASSIGNED_CLASSES,
  PARENT: BUSINESS_SCOPE.FAMILY,
  STUDENT: BUSINESS_SCOPE.SELF,
});

/** Exceptions plateforme D4, explicites et bornées. */
const PLATFORM_DELEGATION_EXCEPTIONS = Object.freeze({
  SUPER_ADMIN: Object.freeze(["COUNTRY_ADMIN", "SCHOOL_ADMIN"]),
  COUNTRY_ADMIN: Object.freeze(["SCHOOL_ADMIN"]),
});

/**
 * Autorité administrative de délégation (arbitrage CTO, distincte des permissions
 * d'exécution) : un SCHOOL_ADMIN actif dans l'établissement cible peut attribuer
 * ces rôles NATIFS bien qu'il ne détienne pas les droits listés, qu'il ne peut
 * toujours pas exercer (gouvernance pédagogique : pas de suppression d'enseignants
 * ni d'affectations ; bulletins C+R+U ; pas de création d'évaluations — Notes:CREATE,
 * contrat MONO-T1 « admin établissement : pas de permission de création »). Bornes :
 *   - acteur : SCHOOL_ADMIN relu en base dans l'établissement cible, et uniquement lui ;
 *   - cible : clé native exacte (code catalogue identique), jamais un rôle personnalisé ;
 *   - jetons : uniquement ceux listés ; tout autre excédent reste refusé ;
 *   - aucun autre établissement (rôles de l'acteur lus dans l'établissement cible).
 */
const SCHOOL_ADMIN_DELEGATION_AUTHORITY = Object.freeze({
  PROVISEUR: Object.freeze(["Affectations:DELETE", "Bulletins:DELETE", "Notes:CREATE"]),
  PRINCIPAL: Object.freeze(["Affectations:DELETE", "Bulletins:DELETE", "Notes:CREATE"]),
  PREFET_ETUDES: Object.freeze(["Affectations:DELETE", "Bulletins:DELETE", "Enseignants:DELETE", "Notes:CREATE"]),
  TEACHER: Object.freeze(["Notes:CREATE"]),
});

const DELEGATION_OPERATIONS = Object.freeze([
  "grant",
  "revoke",
  "provision",
  "reassign",
  "reactivate",
  "catalogue",
  // RBAC-PROFILS-01 / S1-BIS : contrôle d'un compte tiers (accountControlGuard), droits
  // d'EXÉCUTION seuls (aucune autorité de délégation).
  "resetPassword",
  "updateLoginIdentity",
  "updateTeacherLoginIdentity",
]);

/**
 * Révision 4 : droit d'effectuer l'opération elle-même, revalidé dans la transaction
 * avec la même règle que la porte HTTP (`rbacService.canAccess`), mais sur les rôles
 * et la matrice relus sous verrou. La création d'enseignant passe par l'attribution :
 * elle exige donc aussi le droit d'attribuer. Le catalogue (lecture) n'écrit rien.
 */
const OPERATION_ROUTE_KEYS = Object.freeze({
  grant: "POST /api/backoffice/users/:userId/roles/grant",
  revoke: "POST /api/backoffice/users/:userId/roles/revoke",
  provision: "POST /api/backoffice/users/provision",
  reassign: "POST /api/backoffice/users/:userId/reassign-school",
  reactivate: "PATCH /api/backoffice/users/:userId",
  // Révision 5 : la création d'un enseignant (identité + attribution TEACHER) exige
  // AUSSI le droit de création, revalidé sous verrou avec celui d'attribution.
  createTeacher: "POST /api/backoffice/users/create-teacher",
  // S1-BIS : chaque opération de contrôle de compte est rattachée à la clé de sa route.
  resetPassword: "POST /api/users/:id/reset-password",
  updateLoginIdentity: "PATCH /api/backoffice/users/:userId",
  updateTeacherLoginIdentity: "PATCH /api/teachers/:teacherCode",
});

/** Opérations dont le droit est exigé : l'opération elle-même + celles imposées par le serveur. */
function requiredOperationsOf(operation, alsoRequire) {
  const extra = Array.isArray(alsoRequire) ? alsoRequire : [];
  for (const key of extra) {
    if (!OPERATION_ROUTE_KEYS[key]) throw new Error(`droit d'opération inconnu : ${key}`);
  }
  return [...new Set([operation, ...extra])];
}

function asTrimmed(value) {
  return String(value ?? "").trim();
}

function actorIdOf(principal) {
  return asTrimmed(principal?.sub || principal?.id || principal?.userId);
}

const REFUSAL_MESSAGES = Object.freeze({
  TARGET_NOT_ASSIGNABLE: "Délégation refusée : ce rôle n’est plus attribuable dans un établissement.",
  EXCEEDS_ACTOR: "Délégation refusée : ce rôle donne des droits que vous ne détenez pas dans cet établissement.",
  ACTOR_INACTIVE: "Délégation refusée : votre compte n'est plus actif.",
  ACTOR_NOT_AUTHORIZED: "Délégation refusée : vous ne détenez plus le droit d'effectuer cette opération.",
  ACTOR_SCOPE_CHANGED: "Délégation refusée : votre périmètre a changé.",
});

function escalationError(reason, details = {}) {
  const message =
    REFUSAL_MESSAGES[reason] ?? "Délégation refusée : droits ou périmètre impossibles à établir de façon fiable.";
  return createClientsError(403, message, PRIVILEGE_ESCALATION, { reason, ...details });
}

function isPrivilegeEscalationError(error) {
  return error?.code === PRIVILEGE_ESCALATION;
}

function businessScopeOf(roleKey, side) {
  const key = toRoleKey(roleKey);
  if (RESTRICTED_BUSINESS_SCOPE[key]) return RESTRICTED_BUSINESS_SCOPE[key];
  if (isKnownRoleKey(key)) return BUSINESS_SCOPE.ESTABLISHMENT;
  // Rôle personnalisé : portée non garantie par le code actuel (S2).
  return side === "target" ? BUSINESS_SCOPE.ESTABLISHMENT : null;
}

/**
 * Seule la portée établissement couvre une autre portée. Deux portées restreintes de
 * même catégorie (ex. deux enseignants) ne prouvent pas que les périmètres réels
 * (classes affectées, famille, soi) sont inclus l'un dans l'autre : refus
 * (fail-closed, révision 4). La comparaison des périmètres réels relève de S2.
 */
function scopeCovers(actorScope, targetScope) {
  if (!actorScope || !targetScope) return false;
  return actorScope === BUSINESS_SCOPE.ESTABLISHMENT;
}

/**
 * Catalogue : une clé n'est résolue que si une seule entrée active s'y rattache,
 * par son code ou par son nom canonique ; deux entrées distinctes ⇒ ambiguïté.
 */
function indexCatalog(rows = []) {
  const byCode = new Map();
  const byName = new Map();
  for (const row of rows) {
    const status = asTrimmed(row.status).toLowerCase() || "active";
    if (status !== "active") continue;
    const id = String(row.id ?? row.role_code ?? row.roleCode ?? "");
    const codeKey = toRoleKey(row.role_code ?? row.roleCode);
    const nameKey = toRoleKey(row.role_name ?? row.roleName);
    if (codeKey) byCode.set(codeKey, [...(byCode.get(codeKey) ?? []), { id, row }]);
    if (nameKey) byName.set(nameKey, [...(byName.get(nameKey) ?? []), { id, row }]);
  }
  return {
    resolve(roleKey) {
      const key = toRoleKey(roleKey);
      // Clé native = code ; clé d'un rôle personnalisé = nom canonique (assertGrantableRole).
      // Résolue seulement si UNE entrée active y correspond, par code ou par nom.
      const matches = this.matches(key);
      return matches.length === 1 ? matches[0] : null;
    },
    matches(roleKey) {
      const key = toRoleKey(roleKey);
      const found = new Map();
      for (const entry of [...(byCode.get(key) ?? []), ...(byName.get(key) ?? [])]) found.set(entry.id, entry.row);
      return [...found.values()];
    },
  };
}

/**
 * Clé sous laquelle une entrée de catalogue serait attribuée (même dérivation que
 * assertGrantableRole : clé native, sinon nom canonique du catalogue).
 */
function grantKeyOfCatalogRole(role = {}) {
  const code = role.roleCode ?? role.role_code ?? role.roleKey;
  if (isKnownRoleKey(code)) return toRoleKey(code);
  return toRoleKey(role.roleName ?? role.role_name ?? code);
}

function permissionTokens(resolved) {
  return new Set(Array.isArray(resolved?.permissions) ? resolved.permissions.map(String) : []);
}

/**
 * Contexte transactionnel attendu (fourni par les stores clients) :
 *   delegationRepository()                  dépôt lié à la transaction (moteur RBAC)
 *   listActiveUserRoleKeysForSchool(id, s)  rôles actifs relus en base
 *   listActiveUserRoleKeys(id)              (plateforme)
 *   listDelegationCatalogRows()             catalogue (FOR SHARE en PostgreSQL)
 *   lockDelegationRbacScopes(keys)          verrous consultatifs partagés (PostgreSQL)
 *   lockUsersForDelegation(ids)             verrou de ligne des comptes (FOR UPDATE)
 *   getDelegationActorState(id)             statut et profil de l'acteur relus en base
 * Toute primitive absente ⇒ refus (fail-closed).
 */
async function resolveRoleRights(repo, roleKey, school) {
  const { resolveEffectivePermissionsForPrincipal } = require("./functionalRbacService");
  // Évaluation interne d'un jeu de rôles explicite (aucun sujet, aucun jeton).
  const resolved = await resolveEffectivePermissionsForPrincipal(repo, {
    roleKeys: [roleKey],
    schoolId: school.id,
    schoolCode: school.code,
  });
  const keys = (resolved?.roleKeys ?? []).map((key) => toRoleKey(key));
  if (!keys.includes(toRoleKey(roleKey))) return null;
  return resolved;
}

function requirePrimitive(tx, name) {
  if (typeof tx?.[name] !== "function") {
    throw escalationError(DELEGATION_REASON.RESOLUTION_UNAVAILABLE, { primitive: name });
  }
  return tx[name].bind(tx);
}

function rbacScopeStore(repo) {
  if (!repo) return null;
  if (typeof repo.getFunctionalRbacStore === "function") return repo.getFunctionalRbacStore();
  if (typeof repo.query === "function") return createFunctionalRbacPgStore(repo);
  return null;
}

function actorCountryOf(state) {
  const profile = parsePayload(state?.profile_payload ?? state?.profilePayload);
  return asTrimmed(
    getCountryCodeFromScope(profile.countryScope) || getCountryCodeFromScope(profile.countryCode) || "",
  ).toUpperCase();
}

/**
 * Verrouille l'acteur (FOR UPDATE, déjà détenu si l'appelant l'a pris) puis relit son
 * état : une suspension, un archivage ou un retrait de rôle concurrent est sérialisé
 * avant la décision. Compte absent ou non actif ⇒ refus.
 */
async function lockAndReadActor(tx, actorId) {
  const lockUsers = requirePrimitive(tx, "lockUsersForDelegation");
  const readActor = requirePrimitive(tx, "getDelegationActorState");
  await lockUsers([actorId]);
  const state = await readActor(actorId);
  if (!state) return { reason: DELEGATION_REASON.ACTOR_UNRESOLVED };
  const status = asTrimmed(state.status);
  if (!status || toDbStatus(status) !== "active") return { reason: DELEGATION_REASON.ACTOR_INACTIVE };
  return { state };
}

/** Droit d'effectuer l'opération, recalculé sur les rôles relus (même règle que la porte HTTP). */
async function actorHoldsOperationRight(repo, principal, operations, roleKeys, scope = {}) {
  const routeKeys = (Array.isArray(operations) ? operations : [operations])
    .map((operation) => OPERATION_ROUTE_KEYS[operation])
    .filter(Boolean);
  if (!routeKeys.length) return true;
  if (!repo || !roleKeys.length) return false;
  const { resolveEffectivePermissionsForPrincipal } = require("./functionalRbacService");
  const { RbacService } = require("../services/rbacService");
  const resolved = await resolveEffectivePermissionsForPrincipal(repo, {
    roleKeys,
    schoolId: scope.schoolId ?? null,
    schoolCode: scope.schoolCode ?? null,
    countryCode: scope.countryCode ?? null,
  });
  const permissions = Array.isArray(resolved?.permissions) ? resolved.permissions : [];
  const rbac = new RbacService();
  // Chaque droit exigé doit être détenu (jamais l'un OU l'autre).
  return routeKeys.every((routeKey) => rbac.canAccess({ ...principal, permissions }, routeKey));
}

async function schoolCountryCodeOf(repo, schoolCode) {
  const store = rbacScopeStore(repo);
  if (!store || !schoolCode) return "";
  const resolved = await store.resolveCountryAndSchool({ schoolCode });
  return asTrimmed(resolved?.school?.country_code ?? resolved?.country?.code).toUpperCase();
}

async function platformException(tx, actorId, targetKey) {
  const listAll = requirePrimitive(tx, "listActiveUserRoleKeys");
  const live = ((await listAll(actorId)) ?? []).map((key) => toRoleKey(key));
  for (const [platformKey, allowed] of Object.entries(PLATFORM_DELEGATION_EXCEPTIONS)) {
    if (live.includes(platformKey) && allowed.includes(targetKey)) {
      return { exception: `PLATFORM_${platformKey}`, platformKey };
    }
  }
  return null;
}

/**
 * Révision 4 : l'exception plateforme ne vaut que pour un compte actif (déjà vérifié),
 * dont le rôle est relu en base, dans son périmètre pays relu en base, et qui détient
 * encore le droit d'effectuer l'opération.
 */
async function revalidatePlatformActor(tx, principal, { operations, platformKey, state, school }) {
  const repo = requirePrimitive(tx, "delegationRepository")();
  if (!repo) return DELEGATION_REASON.RESOLUTION_UNAVAILABLE;
  let countryCode = null;
  if (platformKey === "COUNTRY_ADMIN") {
    countryCode = actorCountryOf(state);
    if (!countryCode || countryCode !== resolvePrincipalCountryCode(principal)) {
      return DELEGATION_REASON.ACTOR_SCOPE_CHANGED;
    }
    const schoolCode = asTrimmed(school?.school_code ?? school?.schoolCode ?? school?.code);
    if (schoolCode && schoolCode !== "*") {
      const schoolCountry = await schoolCountryCodeOf(repo, schoolCode);
      if (schoolCountry !== countryCode) return DELEGATION_REASON.ACTOR_SCOPE_CHANGED;
    }
  }
  const allowed = await actorHoldsOperationRight(repo, principal, operations, [platformKey], { countryCode });
  return allowed ? null : DELEGATION_REASON.ACTOR_NOT_AUTHORIZED;
}

/**
 * RBAC-PROFILS-01 / S3 — vrai si au moins une entrée du catalogue désigne le rôle et
 * qu'aucune n'est active (même définition que le moteur de droits, roleArchiveGuard).
 */
function isArchivedOnlyTarget(catalogRows, targetKey) {
  const { isArchivedRoleKey } = require("./roleArchiveGuard");
  const entries = (catalogRows ?? []).map((row) => ({
    roleCode: row.role_code ?? row.roleCode,
    roleName: row.role_name ?? row.roleName,
    status: row.status,
  }));
  return isArchivedRoleKey(entries, targetKey);
}

/**
 * RBAC-PROFILS-01 / S3 (arbitrage CTO, dérogation ciblée) — révocation d'un rôle archivé :
 * établissement résolu par le moteur, au moins un rôle canonique de l'acteur porteur de
 * droits, droit d'effectuer la révocation. Appelée après le verrou et la relecture de
 * l'acteur, ses rôles dans l'établissement et le verrou des portées RBAC (evaluateDelegation).
 */
async function evaluateArchivedRoleRevocation(tx, principal, { actorKeys, catalog, schoolId, schoolCode, operations }) {
  const repo = requirePrimitive(tx, "delegationRepository")();
  if (!repo) return { allowed: false, reason: DELEGATION_REASON.RESOLUTION_UNAVAILABLE };
  if (typeof repo.query === "function") {
    const scopeStore =
      typeof repo.getFunctionalRbacStore === "function" ? repo.getFunctionalRbacStore() : createFunctionalRbacPgStore(repo);
    const resolvedScope = await scopeStore.resolveCountryAndSchool({ schoolCode });
    if (String(resolvedScope?.school?.id ?? "") !== schoolId) {
      return { allowed: false, reason: DELEGATION_REASON.TARGET_SCHOOL_UNRESOLVED };
    }
  }
  const scopeSchool = { id: schoolId, code: schoolCode };
  let carriers = 0;
  for (const roleKey of actorKeys) {
    if (!catalog.resolve(roleKey)) continue;
    if (await resolveRoleRights(repo, roleKey, scopeSchool)) carriers += 1;
  }
  if (!carriers) return { allowed: false, reason: DELEGATION_REASON.ACTOR_UNRESOLVED };
  if (!(await actorHoldsOperationRight(repo, principal, operations, actorKeys, { schoolId, schoolCode }))) {
    return { allowed: false, reason: DELEGATION_REASON.ACTOR_NOT_AUTHORIZED };
  }
  return { allowed: true, actorRoleKeys: actorKeys, exception: "ARCHIVED_ROLE_REVOCATION" };
}

/**
 * Évalue (sans lever) la délégation d'un rôle. `lock` : verrouillage transactionnel.
 * @returns {Promise<{allowed: boolean, reason?: string, excess?: object[], exception?: string}>}
 */
async function evaluateDelegation(
  tx,
  principal,
  { operation, targetRoleKey, requestedRole, school, lock = true, alsoRequire = [], executionOnly = false },
) {
  if (!DELEGATION_OPERATIONS.includes(operation)) {
    throw new Error(`opération de délégation inconnue : ${operation}`);
  }
  const operations = requiredOperationsOf(operation, alsoRequire);
  const targetKey = toRoleKey(targetRoleKey);
  const actorId = actorIdOf(principal);
  if (!targetKey) return { allowed: false, reason: DELEGATION_REASON.TARGET_UNRESOLVED };
  if (!actorId) return { allowed: false, reason: DELEGATION_REASON.ACTOR_UNRESOLVED };

  // Écriture : l'acteur est verrouillé et relu AVANT toute décision.
  let actorState = null;
  if (lock) {
    const actor = await lockAndReadActor(tx, actorId);
    if (actor.reason) return { allowed: false, reason: actor.reason };
    actorState = actor.state;
  }

  const platform = await platformException(tx, actorId, targetKey);
  if (platform) {
    if (lock) {
      const refusal = await revalidatePlatformActor(tx, principal, {
        operations,
        platformKey: platform.platformKey,
        state: actorState,
        school,
      });
      if (refusal) return { allowed: false, reason: refusal };
    }
    return { allowed: true, exception: platform.exception };
  }

  const schoolId = asTrimmed(school?.id);
  const schoolCode = asTrimmed(school?.school_code ?? school?.schoolCode ?? school?.code);
  if (!schoolId || !schoolCode || schoolCode === "*") {
    return { allowed: false, reason: DELEGATION_REASON.TARGET_SCHOOL_UNRESOLVED };
  }

  const listForSchool = requirePrimitive(tx, "listActiveUserRoleKeysForSchool");
  const listCatalog = requirePrimitive(tx, "listDelegationCatalogRows");
  const delegationRepository = requirePrimitive(tx, "delegationRepository");

  const actorKeys = [...new Set(((await listForSchool(actorId, schoolId)) ?? []).map((key) => toRoleKey(key)).filter(Boolean))];
  if (!actorKeys.length) return { allowed: false, reason: DELEGATION_REASON.ACTOR_NOT_IN_TARGET_SCHOOL };

  if (lock) {
    const lockScopes = requirePrimitive(tx, "lockDelegationRbacScopes");
    const countryId = asTrimmed(school?.country_id ?? school?.countryId) || null;
    const keys = [];
    for (const roleKey of [...actorKeys, targetKey]) {
      keys.push(functionalRbacScopeLockKey({ roleKey, scopeType: "global", countryId: null, schoolId: null }));
      if (countryId) keys.push(functionalRbacScopeLockKey({ roleKey, scopeType: "country", countryId, schoolId: null }));
      keys.push(functionalRbacScopeLockKey({ roleKey, scopeType: "school", countryId, schoolId }));
    }
    await lockScopes([...new Set(keys)].sort());
  }

  const catalogRows = await listCatalog({ lock });
  const catalog = indexCatalog(catalogRows);
  const resolvedTarget = catalog.resolve(targetKey);
  if (!resolvedTarget) {
    // RBAC-PROFILS-01 / S3 (arbitrage CTO) : révocation d'un rôle dont toutes les entrées du
    // catalogue sont archivées (état antérieur à S3). Ce rôle ne confère plus aucun droit
    // (S3-R2) : rien à comparer. Tous les autres contrôles de l'acteur restent exigés.
    if (operation === "revoke" && lock && isArchivedOnlyTarget(catalogRows, targetKey)) {
      return evaluateArchivedRoleRevocation(tx, principal, { actorKeys, catalog, schoolId, schoolCode, operations });
    }
    return { allowed: false, reason: DELEGATION_REASON.TARGET_UNRESOLVED };
  }
  // Relecture sous le même verrou que le catalogue : un changement concurrent
  // de school_assignable ne doit pas permettre une attribution périmée.
  if ((operation === "grant" || operation === "catalogue") &&
      (resolvedTarget.school_assignable ?? resolvedTarget.schoolAssignable) !== true) {
    return { allowed: false, reason: DELEGATION_REASON.TARGET_NOT_ASSIGNABLE };
  }
  // La saisie du client (libellé, code) ne doit désigner qu'une seule entrée, la même.
  const requestedKey = toRoleKey(requestedRole);
  if (requestedKey && requestedKey !== targetKey && !isKnownRoleKey(requestedKey)) {
    const requestedMatches = catalog.matches(requestedKey);
    if (requestedMatches.length !== 1 || requestedMatches[0] !== resolvedTarget) {
      return { allowed: false, reason: DELEGATION_REASON.TARGET_UNRESOLVED };
    }
  }

  const repo = delegationRepository();
  if (!repo) return { allowed: false, reason: DELEGATION_REASON.RESOLUTION_UNAVAILABLE };
  const scopeSchool = { id: schoolId, code: schoolCode };

  // Le moteur canonique résout l'établissement par son code : s'il ne retombe pas
  // exactement sur l'établissement cible, les surcharges établissement seraient
  // ignorées en silence. Refus (PostgreSQL ; le store mémoire dérive ses
  // identifiants du code et reste cohérent avec lui-même).
  if (typeof repo.query === "function") {
    const scopeStore =
      typeof repo.getFunctionalRbacStore === "function" ? repo.getFunctionalRbacStore() : createFunctionalRbacPgStore(repo);
    const resolvedScope = await scopeStore.resolveCountryAndSchool({ schoolCode });
    if (String(resolvedScope?.school?.id ?? "") !== schoolId) {
      return { allowed: false, reason: DELEGATION_REASON.TARGET_SCHOOL_UNRESOLVED };
    }
  }

  const target = await resolveRoleRights(repo, targetKey, scopeSchool);
  if (!target) return { allowed: false, reason: DELEGATION_REASON.TARGET_UNRESOLVED };
  const targetScope = businessScopeOf(targetKey, "target");

  const carriers = [];
  for (const roleKey of actorKeys) {
    if (!catalog.resolve(roleKey)) continue; // rôle acteur non canonique : aucun droit délégable
    const rights = await resolveRoleRights(repo, roleKey, scopeSchool);
    if (!rights) continue;
    carriers.push({ roleKey, scope: businessScopeOf(roleKey, "actor"), tokens: permissionTokens(rights) });
  }
  if (!carriers.length) return { allowed: false, reason: DELEGATION_REASON.ACTOR_UNRESOLVED };
  if (lock && !(await actorHoldsOperationRight(repo, principal, operations, actorKeys, { schoolId, schoolCode }))) {
    return { allowed: false, reason: DELEGATION_REASON.ACTOR_NOT_AUTHORIZED };
  }

  const targetRow = catalog.resolve(targetKey);
  // S1-BIS : un contrôle de compte se mesure aux droits d'EXÉCUTION de l'acteur ;
  // l'autorité de délégation de l'Admin School n'en est pas un.
  const authority =
    !executionOnly &&
    carriers.some((carrier) => carrier.roleKey === "SCHOOL_ADMIN") &&
    toRoleKey(targetRow?.role_code ?? targetRow?.roleCode) === targetKey &&
    Object.prototype.hasOwnProperty.call(SCHOOL_ADMIN_DELEGATION_AUTHORITY, targetKey)
      ? SCHOOL_ADMIN_DELEGATION_AUTHORITY[targetKey]
      : [];
  const delegatedByAuthority = [];
  const excess = [];
  for (const token of [...permissionTokens(target)].sort()) {
    const holders = carriers.filter((carrier) => carrier.tokens.has(token));
    if (holders.some((carrier) => scopeCovers(carrier.scope, targetScope))) continue;
    if (authority.includes(token)) {
      delegatedByAuthority.push(token);
      continue;
    }
    excess.push({
      permission: token,
      targetScope,
      actorScopes: holders.map((carrier) => carrier.scope ?? "unresolved"),
    });
  }
  if (excess.length) return { allowed: false, reason: DELEGATION_REASON.EXCEEDS_ACTOR, excess };
  return {
    allowed: true,
    actorRoleKeys: actorKeys,
    targetScope,
    ...(delegatedByAuthority.length ? { exception: "SCHOOL_ADMIN_DELEGATION_AUTHORITY", delegatedByAuthority } : {}),
  };
}

/**
 * RBAC-PROFILS-01 / S1-BIS — autorité de l'acteur seule (cible sans aucun rôle actif) :
 * compte verrouillé et relu (statut), rôles relus dans l'établissement, portées RBAC
 * verrouillées, droit d'effectuer l'opération. Aucune comparaison de droits (la cible n'en a pas).
 */
async function evaluateActorAuthority(tx, principal, { operation, school }) {
  if (!DELEGATION_OPERATIONS.includes(operation)) {
    throw new Error(`opération de délégation inconnue : ${operation}`);
  }
  const actorId = actorIdOf(principal);
  if (!actorId) return { allowed: false, reason: DELEGATION_REASON.ACTOR_UNRESOLVED };
  const actor = await lockAndReadActor(tx, actorId);
  if (actor.reason) return { allowed: false, reason: actor.reason };
  const schoolId = asTrimmed(school?.id);
  const schoolCode = asTrimmed(school?.school_code ?? school?.schoolCode ?? school?.code);
  if (!schoolId || !schoolCode || schoolCode === "*") {
    return { allowed: false, reason: DELEGATION_REASON.TARGET_SCHOOL_UNRESOLVED };
  }
  const listForSchool = requirePrimitive(tx, "listActiveUserRoleKeysForSchool");
  const actorKeys = [...new Set(((await listForSchool(actorId, schoolId)) ?? []).map((key) => toRoleKey(key)).filter(Boolean))];
  if (!actorKeys.length) return { allowed: false, reason: DELEGATION_REASON.ACTOR_NOT_IN_TARGET_SCHOOL };
  const lockScopes = requirePrimitive(tx, "lockDelegationRbacScopes");
  const countryId = asTrimmed(school?.country_id ?? school?.countryId) || null;
  const keys = [];
  for (const roleKey of actorKeys) {
    keys.push(functionalRbacScopeLockKey({ roleKey, scopeType: "global", countryId: null, schoolId: null }));
    if (countryId) keys.push(functionalRbacScopeLockKey({ roleKey, scopeType: "country", countryId, schoolId: null }));
    keys.push(functionalRbacScopeLockKey({ roleKey, scopeType: "school", countryId, schoolId }));
  }
  await lockScopes([...new Set(keys)].sort());
  const repo = requirePrimitive(tx, "delegationRepository")();
  if (!repo) return { allowed: false, reason: DELEGATION_REASON.RESOLUTION_UNAVAILABLE };
  if (!(await actorHoldsOperationRight(repo, principal, [operation], actorKeys, { schoolId, schoolCode }))) {
    return { allowed: false, reason: DELEGATION_REASON.ACTOR_NOT_AUTHORIZED };
  }
  return { allowed: true, actorRoleKeys: actorKeys };
}

/** Lève 403 PRIVILEGE_ESCALATION si la délégation n'est pas couverte. */
async function assertDelegationWithinAuthority(tx, principal, { operation, targetRoleKey, requestedRole, school, alsoRequire = [] }) {
  const decision = await evaluateDelegation(tx, principal, { operation, targetRoleKey, requestedRole, school, lock: true, alsoRequire });
  if (!decision.allowed) {
    throw escalationError(decision.reason, {
      operation,
      roleKey: toRoleKey(targetRoleKey),
      ...(decision.excess ? { excess: decision.excess } : {}),
    });
  }
  return decision;
}

/**
 * Journal du refus, hors de la transaction métier annulée (le refus doit survivre
 * au ROLLBACK). Aucun secret ni jeton : acteur, cible, rôle, motif, excédent.
 */
async function recordDelegationRefusal(store, principal, error, { operation, targetUserId, schoolCode, auditMeta }) {
  if (!isPrivilegeEscalationError(error)) return;
  const writer = typeof store?.recordAuditDetached === "function" ? store.recordAuditDetached.bind(store) : null;
  if (!writer) return;
  try {
    await writer({
      schoolCode: schoolCode && schoolCode !== "*" ? schoolCode : null,
      userId: actorIdOf(principal) || null,
      action: "delegation_refused",
      entityType: "user_role",
      entityId: targetUserId ? String(targetUserId) : null,
      oldValue: null,
      newValue: {
        operation,
        code: PRIVILEGE_ESCALATION,
        reason: error.details?.reason ?? null,
        roleKey: error.details?.roleKey ?? null,
        excess: (error.details?.excess ?? []).map((entry) => entry.permission),
        actor: actorIdOf(principal) || null,
        refusedAt: new Date().toISOString(),
      },
      ipAddress: auditMeta?.ipAddress,
      userAgent: auditMeta?.userAgent,
    });
  } catch {
    // Le refus HTTP reste prioritaire : l'échec du journal ne doit pas l'annuler.
  }
}

module.exports = {
  PRIVILEGE_ESCALATION,
  DELEGATION_REASON,
  BUSINESS_SCOPE,
  RESTRICTED_BUSINESS_SCOPE,
  PLATFORM_DELEGATION_EXCEPTIONS,
  SCHOOL_ADMIN_DELEGATION_AUTHORITY,
  OPERATION_ROUTE_KEYS,
  businessScopeOf,
  scopeCovers,
  indexCatalog,
  grantKeyOfCatalogRole,
  evaluateDelegation,
  evaluateActorAuthority,
  assertDelegationWithinAuthority,
  recordDelegationRefusal,
  isPrivilegeEscalationError,
};
