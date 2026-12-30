"use strict";

/**
 * RBAC-PROFILS-01 / S1 — règles pures du garde de délégation (révision 4).
 * Les scénarios HTTP PostgreSQL sont dans rbacProfilsSecurity.http.pg.test.js.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { BUSINESS_SCOPE, businessScopeOf, scopeCovers, OPERATION_ROUTE_KEYS } = require("./delegationGuard");

test("portée établissement : couvre toute portée", () => {
  for (const target of Object.values(BUSINESS_SCOPE)) {
    assert.equal(scopeCovers(BUSINESS_SCOPE.ESTABLISHMENT, target), true, target);
  }
});

test("portées restreintes : ne couvrent rien, même de même catégorie (fail-closed)", () => {
  for (const actor of [BUSINESS_SCOPE.ASSIGNED_CLASSES, BUSINESS_SCOPE.FAMILY, BUSINESS_SCOPE.SELF]) {
    for (const target of Object.values(BUSINESS_SCOPE)) {
      assert.equal(scopeCovers(actor, target), false, `${actor} → ${target}`);
    }
  }
  assert.equal(scopeCovers(businessScopeOf("TEACHER", "actor"), businessScopeOf("TEACHER", "target")), false);
});

test("portée inconnue ou rôle personnalisé côté acteur : ne couvre rien", () => {
  assert.equal(scopeCovers(null, BUSINESS_SCOPE.ESTABLISHMENT), false);
  assert.equal(scopeCovers(BUSINESS_SCOPE.ESTABLISHMENT, null), false);
  assert.equal(businessScopeOf("CENSEUR_PERSONNALISE", "actor"), null);
});

test("droit d'opération : chaque écriture est rattachée à la clé de sa route HTTP", () => {
  const { RbacService } = require("../services/rbacService");
  const service = new RbacService();
  for (const [operation, routeKey] of Object.entries(OPERATION_ROUTE_KEYS)) {
    if (operation === "updateTeacherLoginIdentity") continue; // module Enseignants : test dédié ci-dessous
    assert.ok(service.canAccess({ role: "Admin School", permissions: ["Utilisateurs:UPDATE", "Utilisateurs:CREATE"] }, routeKey), operation);
    assert.equal(service.canAccess({ role: "Admin School", permissions: ["Utilisateurs:READ"] }, routeKey), false, operation);
  }
  assert.equal(OPERATION_ROUTE_KEYS.catalogue, undefined, "le catalogue (lecture) n'exige pas de droit d'écriture");
});

test("création d'enseignant : exige Utilisateurs:CREATE, l'attribution exige Utilisateurs:UPDATE (révision 5)", () => {
  const { RbacService } = require("../services/rbacService");
  const service = new RbacService();
  const updateOnly = { role: "Admin School", permissions: ["Utilisateurs:READ", "Utilisateurs:UPDATE"] };
  assert.equal(service.canAccess(updateOnly, OPERATION_ROUTE_KEYS.grant), true);
  assert.equal(service.canAccess(updateOnly, OPERATION_ROUTE_KEYS.createTeacher), false);
});

test("S1-BIS : identifiant de connexion d'un enseignant rattaché à la route du module Enseignants", () => {
  const { RbacService } = require("../services/rbacService");
  const service = new RbacService();
  const routeKey = OPERATION_ROUTE_KEYS.updateTeacherLoginIdentity;
  assert.equal(service.canAccess({ role: "Préfet des études", permissions: ["Enseignants:UPDATE"] }, routeKey), true);
  assert.equal(service.canAccess({ role: "Préfet des études", permissions: ["Enseignants:READ", "Utilisateurs:UPDATE"] }, routeKey), false);
});
