"use strict";

const { toRoleKey } = require("./userRoleLifecycle");
const { findCanonicalLinkedStudent } = require("./studentRoleLock");

const ACTIVE_STATUSES = new Set(["actif", "active"]);
const UNAFFECTED = new Set(["", "sans affectation"]);
const PLATFORM_BACKFILL_ROLE_KEYS = new Set(["SUPER_ADMIN", "COUNTRY_ADMIN"]);

function asRef(value) {
  return String(value ?? "").trim();
}

function normalizeCode(value) {
  return asRef(value).toUpperCase();
}

function schoolIdForAccount(schools, schoolCode) {
  const wanted = normalizeCode(schoolCode);
  if (!wanted || wanted === "*") {
    return "";
  }
  const match = (schools ?? []).find((row) => {
    const keys = [
      row?.code,
      row?.schoolCode,
      row?.school_code,
      row?.loginCode,
      row?.login_code,
      row?.publicId,
    ]
      .map(normalizeCode)
      .filter(Boolean);
    return keys.includes(wanted);
  });
  return asRef(match?.id ?? match?.schoolId ?? match?.school_id);
}

function isActiveAccount(user) {
  const status = asRef(user?.status).toLowerCase();
  return !status || ACTIVE_STATUSES.has(status);
}

function roleKeysFromAccount(user) {
  const labels = [user?.role, ...(Array.isArray(user?.secondaryRoles) ? user.secondaryRoles : [])];
  const keys = [];
  for (const label of labels) {
    const trimmed = asRef(label);
    if (!trimmed || UNAFFECTED.has(trimmed.toLowerCase())) {
      continue;
    }
    const key = toRoleKey(trimmed);
    if (key) keys.push(key);
  }
  return [...new Set(keys)];
}

function hasActiveRole(tables, userId, schoolId, roleKey) {
  return (tables.userRoles ?? []).some(
    (row) =>
      String(row.user_id ?? "") === userId &&
      String(row.school_id ?? "") === schoolId &&
      row.role_key === roleKey &&
      row.status === "active" &&
      !row.revoked_at,
  );
}

/** SEC-RBAC-REVOKE-01 — même règle que PostgreSQL : une révocation explicite n'est jamais renversée. */
function hasRevokedRole(tables, userId, schoolId, roleKey) {
  return (tables.userRoles ?? []).some(
    (row) =>
      String(row.user_id ?? "") === userId &&
      String(row.school_id ?? "") === schoolId &&
      String(row.role_key ?? "").toUpperCase() === String(roleKey).toUpperCase() &&
      row.status === "revoked",
  );
}

/**
 * Miroir mémoire du backfill PostgreSQL `user_roles` depuis `users.role`.
 * Comptes seed rattachés à un établissement ; comptes plateforme (`schoolCode=*`) :
 * leurs seuls rôles plateforme, school_id NULL (comme PostgreSQL).
 * Ne lit jamais `principal.role` / JWT : le resolver live lit ensuite `user_roles`.
 *
 * @param {{ schools?: object[], userRoles?: object[] }} tables
 * @param {object[]} userAccounts
 * @returns {number} nombre de lignes insérées
 */
function backfillMemoryUserRolesFromSeedAccounts(tables, userAccounts = []) {
  if (!tables || !Array.isArray(tables.userRoles)) {
    return 0;
  }
  let inserted = 0;
  for (const user of userAccounts) {
    if (!isActiveAccount(user)) {
      continue;
    }
    const userId = asRef(user?.id);
    const schoolId = schoolIdForAccount(tables.schools, user?.schoolCode);
    if (!userId) {
      continue;
    }
    // RBAC-PROFILS-01 / S1 : comme PostgreSQL (school_id NULL), un compte plateforme
    // (schoolCode « * ») porte ses rôles plateforme dans user_roles. Le contrôle de
    // délégation D4 ne vérifie les compétences plateforme que sur cette source.
    const platformAccount = normalizeCode(user?.schoolCode) === "*";
    if (!schoolId && !platformAccount) {
      continue;
    }
    if (platformAccount) {
      for (const roleKey of roleKeysFromAccount(user).filter((key) => PLATFORM_BACKFILL_ROLE_KEYS.has(key))) {
        if (hasActiveRole(tables, userId, "", roleKey) || hasRevokedRole(tables, userId, "", roleKey)) continue;
        tables.userRoles.push({
          id: `seed-role-${userId}-platform-${roleKey}`,
          user_id: userId,
          school_id: null,
          role_key: roleKey,
          granted_by: null,
          granted_at: new Date(0),
          revoked_at: null,
          revoked_by: null,
          status: "active",
        });
        inserted += 1;
      }
      continue;
    }
    const linked = findCanonicalLinkedStudent(tables.students, userId);
    for (const roleKey of roleKeysFromAccount(user)) {
      if (hasActiveRole(tables, userId, schoolId, roleKey)) {
        continue;
      }
      if (hasRevokedRole(tables, userId, schoolId, roleKey)) {
        continue;
      }
      if (linked && roleKey !== "STUDENT") {
        continue;
      }
      tables.userRoles.push({
        id: `seed-role-${userId}-${schoolId}-${roleKey}`,
        user_id: userId,
        school_id: schoolId,
        role_key: roleKey,
        granted_by: null,
        granted_at: new Date(0),
        revoked_at: null,
        revoked_by: null,
        status: "active",
      });
      inserted += 1;
    }
  }
  return inserted;
}

module.exports = {
  backfillMemoryUserRolesFromSeedAccounts,
  schoolIdForAccount,
};
