"use strict";

/**
 * RBAC-PROFILS-01 / S2 — arbitrage CTO : portée d'un rôle personnalisé porteur.
 * Porteur attribué dans l'établissement ⇒ établissement (comme sur la base), sauf
 * catalogue relu ambigu ou d'une autre portée que « school » ⇒ aucune portée ;
 * catalogue illisible ⇒ refus (fail-closed). Un rôle non porteur n'apporte rien.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveOperationScope } = require("./operationScope");

const USER = "55555555-5555-4555-8555-555555555555";
const SCHOOL = "66666666-6666-4666-8666-666666666666";
const ROUTE = "GET /api/students";

function repoFor({ keys, permissionsByRole, catalog, catalogError }) {
  return {
    listActiveUserRoleKeysForSchool: async () => keys,
    listActiveUserRoleKeys: async () => keys,
    userHasRoleHistory: async () => true,
    resolveEffectivePermissions: async ({ roleKeys }) => ({
      roleKeys,
      permissions: permissionsByRole[roleKeys[0]] ?? [],
    }),
    listLiveTeacherClassAssignmentsForSync: async () => [{ classId: "c-1", classCode: "A1", status: "active" }],
    listRoleCatalogScopeRows: async () => {
      if (catalogError) throw new Error("catalogue indisponible");
      return catalog ?? [];
    },
  };
}

const principal = { sub: USER, schoolId: SCHOOL, schoolCode: "S2-A", role: "Enseignant" };

test("rôle personnalisé porteur sans entrée de catalogue : portée établissement", async () => {
  const scope = await resolveOperationScope(
    repoFor({ keys: ["CONSEILLER"], permissionsByRole: { CONSEILLER: ["Élèves:READ"] } }),
    principal,
    ROUTE,
  );
  assert.equal(scope.resolved, true);
  assert.equal(scope.establishment, true);
});

test("rôle personnalisé porteur, catalogue « school » unique : portée établissement", async () => {
  const scope = await resolveOperationScope(
    repoFor({
      keys: ["CONSEILLER"],
      permissionsByRole: { CONSEILLER: ["Élèves:READ"] },
      catalog: [{ id: 1, role_code: "CONSEILLER", role_name: "Conseiller", status: "active", scope: "school" }],
    }),
    principal,
    ROUTE,
  );
  assert.equal(scope.establishment, true);
});

test("catalogue d'une autre portée, ambigu ou entrée inactive : aucune portée (refus sans autre porteur)", async () => {
  for (const catalog of [
    // Revue CTO : rôle désactivé dans le catalogue ≠ rôle sans entrée de catalogue.
    [{ id: 1, role_code: "CONSEILLER", role_name: "Conseiller", status: "inactive", scope: "school" }],
    [{ id: 1, role_code: "CONSEILLER", role_name: "Conseiller", status: "active", scope: "platform" }],
    [
      { id: 1, role_code: "CONSEILLER", role_name: "Conseiller A", status: "active", scope: "school" },
      { id: 2, role_code: "AUTRE", role_name: "Conseiller", status: "active", scope: "school" },
    ],
  ]) {
    const scope = await resolveOperationScope(
      repoFor({ keys: ["CONSEILLER"], permissionsByRole: { CONSEILLER: ["Élèves:READ"] }, catalog }),
      principal,
      ROUTE,
    );
    assert.equal(scope.resolved, false, JSON.stringify(catalog));
    assert.equal(scope.establishment, false);
  }
});

test("catalogue illisible : résolution refusée (fail-closed)", async () => {
  const scope = await resolveOperationScope(
    repoFor({ keys: ["CONSEILLER"], permissionsByRole: { CONSEILLER: ["Élèves:READ"] }, catalogError: true }),
    principal,
    ROUTE,
  );
  assert.equal(scope.resolved, false);
  assert.equal(scope.establishment, false);
});

test("Enseignant + rôle personnalisé non porteur : classes affectées seulement", async () => {
  const scope = await resolveOperationScope(
    repoFor({
      keys: ["TEACHER", "CONSEILLER"],
      permissionsByRole: { TEACHER: ["Élèves:READ"], CONSEILLER: ["Annonces:READ"] },
    }),
    principal,
    ROUTE,
  );
  assert.equal(scope.resolved, true);
  assert.equal(scope.establishment, false);
  assert.equal(scope.teacher, true);
  assert.deepEqual([...scope.classCodes], ["A1"]);
});

test("dépôt mémoire : établissement déduit du code vérifié ; PostgreSQL : identifiant absent ⇒ refus", async () => {
  const base = repoFor({ keys: ["TEACHER"], permissionsByRole: { TEACHER: ["Élèves:READ"] } });
  const withoutId = { sub: USER, schoolCode: "S2-A", role: "Enseignant" };
  const memory = await resolveOperationScope(
    { ...base, engine: "memory", getSchoolByCode: async (code) => (code === "S2-A" ? { id: SCHOOL } : null) },
    withoutId,
    ROUTE,
  );
  assert.equal(memory.resolved, true);
  assert.equal(memory.teacher, true);
  const pg = await resolveOperationScope({ ...base, getSchoolByCode: async () => ({ id: SCHOOL }) }, withoutId, ROUTE);
  assert.equal(pg.resolved, false);
  const unknown = await resolveOperationScope(
    { ...base, engine: "memory", getSchoolByCode: async () => null },
    withoutId,
    ROUTE,
  );
  assert.equal(unknown.resolved, false);
});
