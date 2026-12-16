"use strict";

/**
 * PEDAGO-DEMO-RESET-01 — compatibilité demo:reset / wipeDatabase avec l'historique
 * pédagogique immuable (PostgreSQL réel, bases jetables, aucun mock).
 *
 * Vérifie :
 *   - reset Démo complet autorisé (gardes + jeton transactionnel) ;
 *   - refus du wipe hors contexte Démo (données intactes) ;
 *   - refus des mutations d'historique hors jeton ;
 *   - aucun contournement via DISABLE TRIGGER / session_replication_role dans le correctif.
 */

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { Pool } = require("pg");
const { createPostgresRepository } = require("../db/repositoryFactory");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent";
const DB_PREFIX = "somafrik_pedago_demo_reset_it";
const created = [];
const BACKEND = path.resolve(__dirname, "..");

function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

async function createDatabase(suffix) {
  const name = `${DB_PREFIX}_${suffix}`;
  assert.match(name, /^somafrik_pedago_demo_reset_it_[a-z0-9_]+$/);
  const admin = new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres"), max: 1 });
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    assert.equal(existing.rowCount, 0, `base ${name} déjà présente`);
    await admin.query(`CREATE DATABASE ${name}`);
    created.push(name);
  } finally {
    await admin.end();
  }
  return name;
}

async function boot(name) {
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(withDatabase(DATABASE_URL, name));
  try {
    await repo.init();
  } finally {
    await repo.pool.end().catch(() => {});
  }
}

after(async () => {
  if (!created.length) return;
  const admin = new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres"), max: 1 });
  try {
    for (const name of created) {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
});

test("PEDAGO-DEMO-RESET-01 : correctif sans DISABLE TRIGGER ni session_replication_role", () => {
  const wipeSrc = fs.readFileSync(path.join(BACKEND, "scripts/seed-platform-bulk.js"), "utf8");
  const fnSrc = fs.readFileSync(path.join(BACKEND, "db/migrations/20261216_pedagogical_progress.sql"), "utf8");
  const wipeFn = wipeSrc.slice(
    wipeSrc.indexOf("async function wipeDatabase"),
    wipeSrc.indexOf("async function insertCountries"),
  );
  assert.match(wipeFn, /assertDemoResetSafety/);
  assert.match(wipeFn, /somafrik\.demo_destructive_reset/);
  assert.match(wipeFn, /set_config/);
  assert.doesNotMatch(wipeFn, /session_replication_role\s*=/i);
  assert.doesNotMatch(wipeFn, /DISABLE\s+TRIGGER/i);
  assert.match(fnSrc, /somafrik\.demo_destructive_reset/);
  assert.doesNotMatch(fnSrc, /session_replication_role\s*=/i);
  assert.doesNotMatch(fnSrc, /DISABLE\s+TRIGGER/i);
  // UPDATE/DELETE restent refusés même sous jeton (seule branche TRUNCATE).
  assert.match(fnSrc, /IF TG_OP = 'TRUNCATE'/);
});

test("PEDAGO-DEMO-RESET-01 : wipe --fresh hors gardes Démo refusé ; données inchangées", { skip }, async () => {
  const name = await createDatabase("unauthorized");
  await boot(name);
  const url = withDatabase(DATABASE_URL, name);
  const pool = new Pool({ connectionString: url });
  try {
    await pool.query(
      `INSERT INTO countries (name, iso_code, phone_code, currency)
       VALUES ('RDC','CD','+243','CDF') ON CONFLICT (iso_code) DO NOTHING`,
    );
    const beforeCountries = (await pool.query("SELECT count(*)::int AS n FROM countries")).rows[0].n;
    assert.ok(beforeCountries >= 1);

    const run = spawnSync(process.execPath, ["scripts/seed-platform-bulk.js", "--fresh"], {
      cwd: BACKEND,
      env: {
        ...process.env,
        APP_ENV: "production",
        DATABASE_URL: url,
        SOMAFRIK_SKIP_DEMO_SEED: "true",
        SOMAFRIK_DEMO_RESET_CONFIRM: "",
        SOMAFRIK_DEMO_DATABASE_URL_MARKER: "",
      },
      encoding: "utf8",
    });
    assert.notEqual(run.status, 0);
    assert.match(`${run.stdout}\n${run.stderr}`, /Reset Démo refusé/);
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM countries")).rows[0].n,
      beforeCountries,
      "échec wipe : countries intactes",
    );
    await assert.rejects(pool.query("TRUNCATE pedago_progress_events CASCADE"), /PEDAGO_HISTORY_IMMUTABLE/);
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 : demo:reset complet PostgreSQL 16 sous gardes Démo", { skip }, async () => {
  const name = await createDatabase("authorized");
  await boot(name);
  const url = withDatabase(DATABASE_URL, name);

  const env = {
    ...process.env,
    APP_ENV: "demo",
    SOMAFRIK_SKIP_DEMO_SEED: "true",
    SOMAFRIK_DEMO_RESET_CONFIRM: "RESET_DEMO_DATA",
    SOMAFRIK_DEMO_DATABASE_URL_MARKER: "somafrik_pedago_demo_reset_it",
    DATABASE_URL: url,
    DEMO_INTERNAL_SEED_PIN: "CI_DEMO_RESET_TEST_VALUE_1234567890",
    JWT_SECRET: "ci-test-secret-with-enough-length-for-production-checks",
    NODE_ENV: "test",
  };

  const run = spawnSync(process.execPath, ["scripts/reset-demo-environment.js"], {
    cwd: BACKEND,
    env,
    encoding: "utf8",
  });
  if (run.status !== 0) {
    console.error(run.stdout);
    console.error(run.stderr);
  }
  assert.equal(run.status, 0, `demo:reset exit ${run.status}`);
  assert.match(`${run.stdout}\n${run.stderr}`, /Dataset public Démo vérifié/);

  const pool = new Pool({ connectionString: url });
  try {
    const counts = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM schools) AS schools,
         (SELECT count(*)::int FROM classes) AS classes,
         (SELECT count(*)::int FROM students) AS students,
         (SELECT count(*)::int FROM teachers) AS teachers,
         (SELECT count(*)::int FROM pedago_progress_events) AS pedago_events,
         (SELECT count(*)::int FROM pedago_validation_decisions) AS pedago_decisions`,
    );
    assert.equal(counts.rows[0].schools, 1);
    assert.equal(counts.rows[0].classes, 10);
    assert.equal(counts.rows[0].students, 200);
    assert.equal(counts.rows[0].teachers, 20);
    assert.equal(counts.rows[0].pedago_events, 0);
    assert.equal(counts.rows[0].pedago_decisions, 0);

    // Après reset, l'immutabilité hors jeton reste active (CASCADE pour franchir la FK vide).
    await assert.rejects(
      pool.query("TRUNCATE pedago_progress_events CASCADE"),
      /PEDAGO_HISTORY_IMMUTABLE/,
    );
  } finally {
    await pool.end();
  }
});
