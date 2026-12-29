"use strict";

/**
 * RBAC-PROFILS-01 / S1-BIS — protection des comptes contre la prise de contrôle indirecte.
 *
 * Pouvoir administrer un compte ne permet pas d'en prendre le contrôle. Réinitialiser le
 * mot de passe d'un tiers ou modifier un identifiant de connexion (email, téléphone) exige,
 * dans la transaction de l'écriture et après verrouillage (acteur et cible, ordre stable) :
 *   1. un acteur actif (compte relu sous verrou) ;
 *   2. ses rôles actifs relus en base (jamais le JWT, le client ni le libellé) ;
 *   3. le droit effectif d'exécuter l'opération (clé de route, même règle que la porte HTTP) ;
 *   4. une cible dans le périmètre (contrôle tenant rejoué sur la ligne verrouillée) ;
 *   5. l'intégralité des droits effectifs de la cible : TOUS ses rôles actifs ;
 *   6. pour chaque rôle de la cible, droits et portées ⊆ droits d'EXÉCUTION de l'acteur
 *      (moteur canonique de S1, evaluateDelegation, sans l'autorité de délégation S1).
 * Exception plateforme bornée (arbitrage CTO) : Superadmin → Admin Pays / Admin School,
 * Admin Pays → Admin School de son pays (pays relu en base), et seulement si la cible ne
 * détient AUCUN autre rôle. Rôles de la cible dans un autre établissement que le sien :
 * inclusion non démontrable (S2) ⇒ refus.
 *
 * Refus : 403 ACCOUNT_CONTROL_FORBIDDEN (les refus tenant et de permission de route gardent
 * leurs codes existants), transaction annulée, refus journalisé APRÈS le rollback.
 */

const { createClientsError } = require("./clientsManagement");
const { evaluateDelegation, evaluateActorAuthority } = require("./delegationGuard");
const { toRoleKey, isKnownRoleKey } = require("./userRoleLifecycle");

const ACCOUNT_CONTROL_FORBIDDEN = "ACCOUNT_CONTROL_FORBIDDEN";
const ACCOUNT_CONTROL_OPERATIONS = Object.freeze(["resetPassword", "updateLoginIdentity", "updateTeacherLoginIdentity"]);

const ACCOUNT_CONTROL_REASON = Object.freeze({
  TARGET_UNRESOLVED: "TARGET_UNRESOLVED",
  TARGET_ROLES_OUTSIDE_SCHOOL: "TARGET_ROLES_OUTSIDE_SCHOOL",
  TARGET_MULTIROLE_PLATFORM_EXCEPTION: "TARGET_MULTIROLE_PLATFORM_EXCEPTION",
  TARGET_ROLE_STATE_UNAVAILABLE: "TARGET_ROLE_STATE_UNAVAILABLE",
  TARGET_LEGACY_ROLE_UNRESOLVED: "TARGET_LEGACY_ROLE_UNRESOLVED",
  RESOLUTION_UNAVAILABLE: "RESOLUTION_UNAVAILABLE",
});

const REFUSAL_MESSAGES = Object.freeze({
  EXCEEDS_ACTOR: "Contrôle du compte refusé : ce compte détient des droits que vous n'exercez pas.",
  ACTOR_INACTIVE: "Contrôle du compte refusé : votre compte n'est plus actif.",
  ACTOR_NOT_AUTHORIZED: "Contrôle du compte refusé : vous ne détenez plus le droit d'effectuer cette opération.",
  ACTOR_SCOPE_CHANGED: "Contrôle du compte refusé : votre périmètre a changé.",
  TARGET_MULTIROLE_PLATFORM_EXCEPTION: "Contrôle du compte refusé : ce compte détient d'autres rôles que celui géré par la plateforme.",
});

function asTrimmed(value) {
  return String(value ?? "").trim();
}

function actorIdOf(principal) {
  return asTrimmed(principal?.sub || principal?.id || principal?.userId);
}

function accountControlError(reason, details = {}) {
  const message = REFUSAL_MESSAGES[reason] ?? "Contrôle du compte refusé : droits ou périmètre impossibles à établir de façon fiable.";
  return createClientsError(403, message, ACCOUNT_CONTROL_FORBIDDEN, { reason, ...details });
}

function isAccountControlError(error) {
  return error?.code === ACCOUNT_CONTROL_FORBIDDEN;
}

function requirePrimitive(tx, name) {
  if (typeof tx?.[name] !== "function") {
    throw accountControlError(ACCOUNT_CONTROL_REASON.RESOLUTION_UNAVAILABLE, { primitive: name });
  }
  return tx[name].bind(tx);
}

/**
 * Droits effectifs de la cible quand elle n'a aucun rôle actif (SEC-AUTH-05, lib/liveRoleState.js),
 * lus sous le verrou de son compte :
 *  - historique user_roles présent  → « revoked » : aucun droit (rôles réellement retirés) ;
 *  - absence d'historique établie   → « legacy » : compte jamais migré, son rôle de connexion
 *    (users.role) s'applique intégralement et doit être couvert ;
 *  - toute incertitude (primitive absente, erreur, réponse non booléenne, rôle de connexion
 *    inconnu) → refus (fail-closed).
 */
async function resolveRolelessTarget(tx, target) {
  if (typeof tx?.userHasRoleHistory !== "function") {
    return { reason: ACCOUNT_CONTROL_REASON.TARGET_ROLE_STATE_UNAVAILABLE };
  }
  let history;
  try {
    history = await tx.userHasRoleHistory(target.id);
  } catch {
    return { reason: ACCOUNT_CONTROL_REASON.TARGET_ROLE_STATE_UNAVAILABLE };
  }
  if (history === true) return { status: "revoked", roleKeys: [] };
  if (history !== false) return { reason: ACCOUNT_CONTROL_REASON.TARGET_ROLE_STATE_UNAVAILABLE };
  const legacyKey = toRoleKey(target.role);
  if (!legacyKey || !isKnownRoleKey(legacyKey)) {
    return { reason: ACCOUNT_CONTROL_REASON.TARGET_LEGACY_ROLE_UNRESOLVED };
  }
  return { status: "legacy", roleKeys: [legacyKey] };
}

/**
 * Évalue (sans lever) le contrôle d'un compte tiers. `tx` : store clients lié à la transaction.
 * `assertTarget(lockedRow, roleKeys)` : contrôle tenant de l'appelant, rejoué sous verrou (lève).
 */
async function evaluateAccountControl(tx, principal, { operation, targetUserId, assertTarget } = {}) {
  if (!ACCOUNT_CONTROL_OPERATIONS.includes(operation)) {
    throw new Error(`opération de contrôle de compte inconnue : ${operation}`);
  }
  const actorId = actorIdOf(principal);
  const targetId = asTrimmed(targetUserId);
  if (!actorId) return { allowed: false, reason: "ACTOR_UNRESOLVED" };
  if (!targetId) return { allowed: false, reason: ACCOUNT_CONTROL_REASON.TARGET_UNRESOLVED };

  // Verrou des deux comptes, ordre stable (le store trie les identifiants).
  await requirePrimitive(tx, "lockUsersForDelegation")([actorId, targetId]);
  const target = await requirePrimitive(tx, "getUserById")(targetId);
  if (!target) return { allowed: false, reason: ACCOUNT_CONTROL_REASON.TARGET_UNRESOLVED };
  const scopes = (await requirePrimitive(tx, "listActiveUserRoleScopes")(target.id)) ?? [];
  let roleKeys = [...new Set(scopes.map((row) => toRoleKey(row.role_key)).filter(Boolean))].sort();
  let roleState = "active";
  if (!roleKeys.length && String(target.id) !== actorId) {
    // P0-01 (révision 2) : « aucun rôle actif » n'est pas « aucun droit ».
    const roleless = await resolveRolelessTarget(tx, target);
    if (roleless.reason) return { allowed: false, reason: roleless.reason, roleKeys: [] };
    roleState = roleless.status;
    roleKeys = roleless.roleKeys;
  }
  if (typeof assertTarget === "function") await assertTarget(target, roleKeys);

  if (String(target.id) === actorId) {
    // Son propre compte : pas de prise de contrôle d'un tiers ; l'acteur doit rester actif.
    const state = await requirePrimitive(tx, "getDelegationActorState")(actorId);
    const status = asTrimmed(state?.status).toLowerCase();
    if (!state || !["active", "actif"].includes(status)) return { allowed: false, reason: "ACTOR_INACTIVE" };
    return { allowed: true, self: true, roleKeys, roleState };
  }

  const targetSchoolId = asTrimmed(target.school_id);
  if (scopes.some((row) => row.school_id && asTrimmed(row.school_id) !== targetSchoolId)) {
    // Rôles portés dans un autre établissement : inclusion non démontrable avant S2.
    return { allowed: false, reason: ACCOUNT_CONTROL_REASON.TARGET_ROLES_OUTSIDE_SCHOOL, roleKeys };
  }
  const school = targetSchoolId ? await requirePrimitive(tx, "getSchoolById")(targetSchoolId) : null;

  if (roleState === "revoked") {
    // Rôles réellement retirés : la cible n'a aucun droit ; seul le droit de l'acteur compte.
    const decision = await evaluateActorAuthority(tx, principal, { operation, school });
    return decision.allowed ? { allowed: true, roleKeys, roleState } : { ...decision, roleKeys, roleState };
  }

  const exceptions = [];
  for (const roleKey of roleKeys) {
    const decision = await evaluateDelegation(tx, principal, {
      operation,
      targetRoleKey: roleKey,
      school,
      lock: true,
      executionOnly: true,
    });
    if (!decision.allowed) return { ...decision, roleKey, roleKeys, roleState };
    if (decision.exception) exceptions.push(decision.exception);
  }
  // Exception plateforme : seulement pour un compte qui ne détient que ce rôle.
  if (exceptions.length && roleKeys.length !== 1) {
    return { allowed: false, reason: ACCOUNT_CONTROL_REASON.TARGET_MULTIROLE_PLATFORM_EXCEPTION, roleKeys };
  }
  return { allowed: true, roleKeys, roleState, ...(exceptions.length ? { exception: exceptions[0] } : {}) };
}

/** Lève 403 ACCOUNT_CONTROL_FORBIDDEN si le contrôle du compte n'est pas couvert. */
async function assertAccountControl(tx, principal, options = {}) {
  const decision = await evaluateAccountControl(tx, principal, options);
  if (!decision.allowed) {
    throw accountControlError(decision.reason, {
      operation: options.operation,
      targetUserId: asTrimmed(options.targetUserId) || null,
      ...(decision.roleKey ? { roleKey: decision.roleKey } : {}),
      ...(decision.excess ? { excess: decision.excess } : {}),
    });
  }
  return decision;
}

/**
 * Journal du refus, sur une connexion distincte, APRÈS le rollback de la transaction
 * métier (qui tenait les verrous) : aucun interblocage, preuve conservée. Aucun secret.
 */
async function recordAccountControlRefusal(store, principal, error, { operation, targetUserId, schoolCode, auditMeta } = {}) {
  if (!isAccountControlError(error)) return;
  const writer = typeof store?.recordAuditDetached === "function" ? store.recordAuditDetached.bind(store) : null;
  if (!writer) return;
  try {
    await writer({
      schoolCode: schoolCode && schoolCode !== "*" ? schoolCode : null,
      userId: actorIdOf(principal) || null,
      action: "account_control_refused",
      entityType: "user",
      entityId: targetUserId || error.details?.targetUserId ? String(targetUserId || error.details.targetUserId) : null,
      oldValue: null,
      newValue: {
        operation: operation ?? error.details?.operation ?? null,
        code: ACCOUNT_CONTROL_FORBIDDEN,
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
  ACCOUNT_CONTROL_FORBIDDEN,
  ACCOUNT_CONTROL_OPERATIONS,
  ACCOUNT_CONTROL_REASON,
  evaluateAccountControl,
  assertAccountControl,
  recordAccountControlRefusal,
  isAccountControlError,
};
