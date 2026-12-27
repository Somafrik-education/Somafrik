"use strict";

/**
 * PEDAGO-PROGRESSION-01 — couverture de la politique de routes (complément de
 * routePermissionsCoverage.test.js, qui ne relit que server.js).
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const policy = require("./pedagogicalProgressRbacPolicy");
const { RbacService, routePermissions } = require("../services/rbacService");
const guard = require("./platformPersonalDataGuard");
const { FUNCTIONAL_MODULES } = require("./functionalModulesCatalog");

const ROUTES_SOURCE = fs.readFileSync(path.join(__dirname, "pedagogicalProgressRoutes.js"), "utf8");

function declaredRoutes() {
  return [...ROUTES_SOURCE.matchAll(/app\.(get|post|put|patch|delete)\("([^"]+)", requireAuth, requirePermission\("([^"]+)"\)/g)]
    .map(([, verb, routePath, routeKey]) => ({ method: verb.toUpperCase(), path: routePath, routeKey }));
}

test("chaque route déclarée a une clé identique à son verbe + chemin et figure dans la politique", () => {
  const declared = declaredRoutes();
  assert.equal(declared.length, policy.ROUTES.length);
  for (const route of declared) {
    assert.equal(route.routeKey, `${route.method} ${route.path}`);
    assert.ok(policy.PEDAGOGICAL_PROGRESS_ROUTE_KEYS.includes(route.routeKey), route.routeKey);
  }
  assert.equal(new Set(declared.map((route) => route.routeKey)).size, declared.length);
});

test("chaque clé est mappée dans routePermissions avec un seul jeton du module", () => {
  for (const route of policy.ROUTES) {
    const tokens = routePermissions[route.routeKey];
    assert.deepEqual(tokens, [route.permission], route.routeKey);
  }
});

test("aucun accès implicite : ni ALL_PRIVILEGES ni COUNTRY_PRIVILEGES ne suffisent ; jeton exact requis", () => {
  const rbac = new RbacService();
  for (const route of policy.ROUTES) {
    assert.equal(rbac.canAccess({ permissions: ["ALL_PRIVILEGES"] }, route.routeKey), false, route.routeKey);
    assert.equal(rbac.canAccess({ permissions: ["COUNTRY_PRIVILEGES"] }, route.routeKey), false, route.routeKey);
    assert.equal(rbac.canAccess({ permissions: [] }, route.routeKey), false, route.routeKey);
    assert.equal(rbac.canAccess({ permissions: [route.permission] }, route.routeKey), true, route.routeKey);
  }
});

test("Superadmin et Admin Pays : toutes les routes refusées avant le périmètre établissement", () => {
  const superAdmin = { role: "Super Administrateur Somafrik", roleKeys: ["SUPER_ADMIN"], permissions: ["ALL_PRIVILEGES"] };
  const countryAdmin = { role: "Administrateur Pays", roleKeys: ["COUNTRY_ADMIN"], permissions: ["COUNTRY_PRIVILEGES"], countryCode: "CD" };
  for (const route of policy.ROUTES) {
    assert.equal(guard.isPlatformPersonalDataForbidden(superAdmin, route.routeKey), true, route.routeKey);
    assert.equal(guard.isPlatformPersonalDataForbidden(countryAdmin, route.routeKey), true, route.routeKey);
    const concrete = route.path.replace(/:[A-Za-z]+/g, "00000000-0000-4000-8000-000000000000");
    assert.equal(guard.isPlatformPersonalDataForbiddenHttp(countryAdmin, route.method, concrete), true, concrete);
  }
  assert.equal(guard.isPersonalDataPermissionToken(policy.PROGRESS.READ), true);
  assert.equal(guard.isPersonalDataPermissionToken(policy.VALIDATION.CREATE), true);
});

test("catalogue fonctionnel : deux modules distincts, Web et Mobile", () => {
  for (const key of [policy.PROGRESS_MODULE_KEY, policy.VALIDATION_MODULE_KEY]) {
    const entry = FUNCTIONAL_MODULES.find((module) => module.moduleKey === key);
    assert.ok(entry, key);
    assert.equal(entry.appliesWeb, true);
    assert.equal(entry.appliesMobile, true);
  }
});
