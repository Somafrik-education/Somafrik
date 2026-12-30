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

/**
 * RBAC-PROFILS-01 / S3 (S3-FIX-04) — déclare au catalogue (PostgreSQL), comme
 * POST /backoffice/rbac/roles (establishmentRolesService.createRole → insertRole), les rôles
 * personnalisés qu'une fixture attribue directement en SQL. Par l'API, aucune affectation d'un
 * rôle personnalisé n'existe sans entrée active au catalogue (assertGrantableRole →
 * assertEstablishmentRoleAssignable, sinon 400 ROLE_UNKNOWN) ; depuis D2, une clé sans entrée
 * ne confère aucun droit.
 *
 * Permissions de catalogue : les jetons des droits déjà posés pour la clé
 * (role_module_permissions), aucun de plus ; un rôle sans droit reste sans permission (et donc
 * sans droit, règle existante applyEstablishmentCatalogFailClosed). Idempotent.
 */
async function declareCatalogRoles(pool, roleKeys) {
  const { createEstablishmentRolesPgStore } = require("../db/establishmentRolesPgStore");
  const { crudFromRow, flattenModulesToTokens } = require("./functionalRbacResolution");
  const repo = {
    query: (sql, params) => pool.query(sql, params),
    one: async (sql, params) => (await pool.query(sql, params)).rows[0] ?? null,
    all: async (sql, params) => (await pool.query(sql, params)).rows,
  };
  const store = createEstablishmentRolesPgStore(repo);
  for (const roleKey of roleKeys) {
    const existing = await repo.one("SELECT id FROM establishment_roles WHERE upper(role_code) = upper($1)", [roleKey]);
    if (existing) continue;
    const grants = await repo.all(
      `SELECT module_key, can_create, can_read, can_update, can_delete FROM role_module_permissions
       WHERE upper(role_key) = upper($1) AND status = 'active'`,
      [roleKey],
    );
    const modules = {};
    for (const grant of grants) {
      const crud = crudFromRow(grant);
      const current = modules[grant.module_key] ?? {};
      modules[grant.module_key] = {
        canCreate: Boolean(current.canCreate || crud.canCreate),
        canRead: Boolean(current.canRead || crud.canRead),
        canUpdate: Boolean(current.canUpdate || crud.canUpdate),
        canDelete: Boolean(current.canDelete || crud.canDelete),
      };
    }
    const permissions = flattenModulesToTokens(modules);
    await store.insertRole({ roleCode: roleKey, roleName: roleKey, scope: "school", permissions, delegationPermissions: permissions });
  }
}

module.exports = { canonicalCatalogStates, canonicalCatalogStatesReader, declareCatalogRoles };
