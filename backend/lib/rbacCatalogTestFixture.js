"use strict";

/**
 * RBAC-PROFILS-01 / S3 (S3-FIX-02) — fixture de test : catalogue canonique actif.
 *
 * Depuis S3, le moteur de droits ne confère de droits qu'aux rôles reconnus par le catalogue
 * (listRoleCatalogStates) ; un store de test sans catalogue ne donne plus aucun droit aux rôles
 * archivables. Les tests qui simulent un établissement déclarent donc le catalogue canonique
 * réel (rôles système requis, tous actifs), éventuellement complété.
 */

const { listRequiredSystemRoles } = require("./canonicalSystemRoles");

function canonicalCatalogStates(extra = []) {
  return [
    ...listRequiredSystemRoles({ includePlatform: true }).map((role) => ({
      roleCode: role.roleCode,
      roleName: role.roleName,
      scope: role.scope,
      status: "active",
    })),
    ...extra,
  ];
}

/** Méthode `listRoleCatalogStates` à poser sur un store d'établissement de test. */
function canonicalCatalogStatesReader(extra = []) {
  return async () => canonicalCatalogStates(extra);
}

module.exports = { canonicalCatalogStates, canonicalCatalogStatesReader };
