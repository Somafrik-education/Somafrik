"use strict";

/**
 * RBAC-PROFILS-01 / S1-BIS — garde de contrôle de compte : mécanique fail-closed.
 * Le comportement complet (droits, portées, concurrence) est prouvé en HTTP réel sur
 * PostgreSQL jetable : rbacProfilsAccountProtection.http.pg.test.js.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ACCOUNT_CONTROL_FORBIDDEN,
  evaluateAccountControl,
  assertAccountControl,
  recordAccountControlRefusal,
} = require("./accountControlGuard");

const ACTOR = "11111111-1111-4111-8111-111111111111";
const TARGET = "22222222-2222-4222-8222-222222222222";

function fakeTx(overrides = {}) {
  const calls = [];
  return {
    calls,
    async lockUsersForDelegation(ids) {
      calls.push(["lock", ids]);
    },
    async getUserById(id) {
      return { id, school_id: "school-a" };
    },
    async listActiveUserRoleScopes() {
      return [];
    },
    async getDelegationActorState() {
      return { status: "active" };
    },
    async getSchoolById(id) {
      return { id, school_code: "CD-2026-0001", country_id: "cd" };
    },
    ...overrides,
  };
}

test("opération inconnue : erreur de programmation, jamais un succès", async () => {
  await assert.rejects(() => evaluateAccountControl(fakeTx(), { sub: ACTOR }, { operation: "grant", targetUserId: TARGET }));
});

test("acteur ou cible non résolus : refus", async () => {
  assert.equal((await evaluateAccountControl(fakeTx(), {}, { operation: "resetPassword", targetUserId: TARGET })).allowed, false);
  assert.equal((await evaluateAccountControl(fakeTx(), { sub: ACTOR }, { operation: "resetPassword" })).allowed, false);
  const missing = await evaluateAccountControl(fakeTx({ getUserById: async () => null }), { sub: ACTOR }, {
    operation: "resetPassword",
    targetUserId: TARGET,
  });
  assert.deepEqual([missing.allowed, missing.reason], [false, "TARGET_UNRESOLVED"]);
});

test("primitive absente : 403 fail-closed, aucune écriture possible", async () => {
  const tx = fakeTx();
  delete tx.listActiveUserRoleScopes;
  await assert.rejects(
    () => assertAccountControl(tx, { sub: ACTOR }, { operation: "resetPassword", targetUserId: TARGET }),
    (error) => error.code === ACCOUNT_CONTROL_FORBIDDEN && error.statusCode === 403,
  );
});

test("acteur et cible verrouillés ensemble ; contrôle tenant rejoué sur la ligne verrouillée", async () => {
  const tx = fakeTx({ listActiveUserRoleScopes: async () => [{ role_key: "TEACHER", school_id: "school-b" }] });
  let replayed = null;
  const decision = await evaluateAccountControl(tx, { sub: ACTOR }, {
    operation: "resetPassword",
    targetUserId: TARGET,
    assertTarget: (row, keys) => {
      replayed = { row: row.id, keys };
    },
  });
  assert.deepEqual(tx.calls[0], ["lock", [ACTOR, TARGET]]);
  assert.deepEqual(replayed, { row: TARGET, keys: ["TEACHER"] });
  // Rôle porté dans un autre établissement que celui du compte : inclusion non démontrable.
  assert.deepEqual([decision.allowed, decision.reason], [false, "TARGET_ROLES_OUTSIDE_SCHOOL"]);
});

test("son propre compte : autorisé seulement si l'acteur reste actif", async () => {
  const self = await evaluateAccountControl(fakeTx(), { sub: ACTOR }, { operation: "updateLoginIdentity", targetUserId: ACTOR });
  assert.equal(self.allowed, true);
  const suspended = await evaluateAccountControl(
    fakeTx({ getDelegationActorState: async () => ({ status: "suspended" }) }),
    { sub: ACTOR },
    { operation: "updateLoginIdentity", targetUserId: ACTOR },
  );
  assert.deepEqual([suspended.allowed, suspended.reason], [false, "ACTOR_INACTIVE"]);
});

test("journal du refus : écrit hors transaction, sans secret", async () => {
  const written = [];
  const store = { recordAuditDetached: async (entry) => written.push(entry) };
  const error = Object.assign(new Error("refus"), {
    code: ACCOUNT_CONTROL_FORBIDDEN,
    details: { reason: "EXCEEDS_ACTOR", roleKey: "PROVISEUR", excess: [{ permission: "Années Académiques:UPDATE" }] },
  });
  await recordAccountControlRefusal(store, { sub: ACTOR, token: "secret-token" }, error, {
    operation: "resetPassword",
    targetUserId: TARGET,
    schoolCode: "CD-2026-0001",
  });
  assert.equal(written.length, 1);
  assert.equal(written[0].action, "account_control_refused");
  assert.deepEqual(written[0].newValue.excess, ["Années Académiques:UPDATE"]);
  assert.doesNotMatch(JSON.stringify(written[0]), /secret-token|"(password|pin|temporaryPassword|token)"/i);
  // Autres erreurs : rien n'est journalisé ici.
  await recordAccountControlRefusal(store, { sub: ACTOR }, new Error("autre"), {});
  assert.equal(written.length, 1);
});
