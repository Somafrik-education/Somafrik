"use strict";

/**
 * RBAC-PROFILS-01 / S3 — archivage et révocation des rôles.
 *
 * Règles (une seule définition, partagée par l'archivage et le moteur de droits) :
 *   - S3-R1 : un rôle encore attribué (affectation active, non révoquée, dans n'importe quel
 *     établissement) n'est jamais archivé : 409 ROLE_HAS_ACTIVE_ASSIGNMENTS. Les affectations
 *     se retirent d'abord explicitement ; l'archivage ne révoque, ne supprime ni ne modifie rien
 *     d'autre que l'entrée du catalogue (aucune cascade).
 *   - S3-R2 : un rôle archivé ne confère aucun droit, même à une session ouverte avant son
 *     archivage et même si une affectation subsiste (données antérieures à S3) : le moteur
 *     relit le catalogue à chaque requête.
 *   - S3-R3 : un octroi et un archivage du même rôle sont sérialisés sur le catalogue : la garde
 *     de délégation S1 pose un FOR SHARE sur tout le catalogue et relit le rôle sous ce verrou ;
 *     l'archivage pose un FOR UPDATE sur l'entrée puis compte les affectations validées. La
 *     revérification propre à l'octroi (assertCatalogRoleStillGrantable de #1200) relève de C1.
 *   - Rôles système protégés (SUPER_ADMIN, COUNTRY_ADMIN, SCHOOL_ADMIN) : jamais archivables
 *     (règle existante), jamais écartés ici.
 *
 * Correspondance entre une clé de rôle et les entrées du catalogue : clé canonique
 * (toRoleKey) ou code normalisé (normalizeRoleCode, aligné sur somafrik_normalize_role_code)
 * du code ou du nom de l'entrée. Un rôle n'est « archivé » que si au moins une entrée lui
 * correspond et qu'aucune n'est active ; un rôle sans entrée garde le comportement existant.
 */

const { toRoleKey, toRoleLabel } = require("./userRoleLifecycle");
const { normalizeRoleCode } = require("./establishmentRolesManagement");
const { PROTECTED_SYSTEM_ROLE_KEYS } = require("./functionalRbacManagement");

function upperKey(value) {
  return String(toRoleKey(value) || "").toUpperCase();
}

function isProtectedRoleKey(roleKey) {
  return PROTECTED_SYSTEM_ROLE_KEYS.has(upperKey(roleKey));
}

function entryStatus(entry) {
  return String(entry?.status ?? "").trim().toLowerCase() === "active" ? "active" : "archived";
}

/** Entrées du catalogue qui désignent `roleKey`. */
function catalogEntriesForRoleKey(entries, roleKey) {
  const key = upperKey(roleKey);
  if (!key) return [];
  const label = toRoleLabel(key);
  const wanted = new Set([normalizeRoleCode(key), normalizeRoleCode(roleKey), label ? normalizeRoleCode(label) : ""].filter(Boolean));
  return (entries || []).filter((entry) => {
    const code = entry?.roleCode ?? entry?.role_code;
    const name = entry?.roleName ?? entry?.role_name;
    return (
      upperKey(code) === key ||
      upperKey(name) === key ||
      wanted.has(normalizeRoleCode(code)) ||
      wanted.has(normalizeRoleCode(name))
    );
  });
}

/** Vrai si au moins une entrée désigne le rôle et qu'aucune n'est active. */
function isArchivedRoleKey(entries, roleKey) {
  if (isProtectedRoleKey(roleKey)) return false;
  const matches = catalogEntriesForRoleKey(entries, roleKey);
  return matches.length > 0 && matches.every((entry) => entryStatus(entry) !== "active");
}

/**
 * S3-R2 — rôles à écarter du calcul des droits. Catalogue illisible : rôles personnalisés
 * (dont les droits dépendent du catalogue) écartés, rôles natifs conservés.
 */
async function withoutArchivedRoleKeys(repo, roleKeys, { isKnownRoleKey } = {}) {
  const keys = Array.isArray(roleKeys) ? roleKeys : [];
  if (!keys.length) return keys;
  const store = typeof repo?.getEstablishmentRolesStore === "function" ? repo.getEstablishmentRolesStore() : null;
  if (!store || typeof store.listRoleCatalogStates !== "function") return keys;
  let entries;
  try {
    entries = await store.listRoleCatalogStates();
  } catch {
    entries = null;
  }
  if (!Array.isArray(entries)) {
    return keys.filter((roleKey) => isProtectedRoleKey(roleKey) || (isKnownRoleKey ? isKnownRoleKey(upperKey(roleKey)) : false));
  }
  return keys.filter((roleKey) => !isArchivedRoleKey(entries, roleKey));
}

module.exports = {
  catalogEntriesForRoleKey,
  isArchivedRoleKey,
  withoutArchivedRoleKeys,
};
