"use strict";

/**
 * PEDAGO-DEMO-RESET-01 / rév. 2 — gardes process (identité / autorisation distincte).
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  assertDemoResetSafety,
  DEMO_RESET_AUTHORIZATION_ENV,
  DEMO_RESET_APPROVED_TARGET_ENV,
} = require("./demoResetSafety");

const base = Object.freeze({
  APP_ENV: "demo",
  NODE_ENV: "test",
  SOMAFRIK_SKIP_DEMO_SEED: "true",
  SOMAFRIK_DEMO_RESET_CONFIRM: "RESET_DEMO_DATA",
  DATABASE_URL: "postgresql://localhost:5432/somafrik_demo_ci",
  SOMAFRIK_DEMO_DATABASE_URL_MARKER: "somafrik_demo",
  [DEMO_RESET_AUTHORIZATION_ENV]: "true",
  [DEMO_RESET_APPROVED_TARGET_ENV]: "localhost:5432/somafrik_demo_ci",
  SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: "1234567890123456789",
  SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: "16384",
});

test("assertDemoResetSafety accepte une approbation d'identité complète", () => {
  const safety = assertDemoResetSafety(base);
  assert.equal(safety.marker, "somafrik_demo");
  assert.equal(safety.endpoint, "localhost:5432/somafrik_demo_ci");
  assert.deepEqual(safety.approval, {
    systemIdentifier: "1234567890123456789",
    database: "somafrik_demo_ci",
    databaseOid: "16384",
  });
});

test("assertDemoResetSafety refuse NODE_ENV=production", () => {
  assert.throws(
    () => assertDemoResetSafety({ ...base, NODE_ENV: "production" }),
    /NODE_ENV=production/,
  );
});

test("assertDemoResetSafety refuse sans autorisation distincte", () => {
  assert.throws(
    () => assertDemoResetSafety({ ...base, [DEMO_RESET_AUTHORIZATION_ENV]: "false" }),
    /SOMAFRIK_DEMO_RESET_AUTHORIZED=true/,
  );
});

test("assertDemoResetSafety refuse un endpoint trompeur", () => {
  assert.throws(
    () =>
      assertDemoResetSafety({
        ...base,
        [DEMO_RESET_APPROVED_TARGET_ENV]: "localhost:5432/somafrik_demo",
      }),
    /endpoint approuvé/,
  );
});

test("assertDemoResetSafety refuse une URL ambiguë (param host)", () => {
  assert.throws(
    () =>
      assertDemoResetSafety({
        ...base,
        DATABASE_URL: "postgresql://localhost:5432/somafrik_demo_ci?host=other",
        [DEMO_RESET_APPROVED_TARGET_ENV]: "localhost:5432/somafrik_demo_ci",
      }),
    /paramètre d'URL/,
  );
});
