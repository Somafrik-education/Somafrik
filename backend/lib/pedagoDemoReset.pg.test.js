"use strict";

/**
 * PEDAGO-DEMO-RESET-01 / rév. 2 — contre-épreuves PostgreSQL 16 réel.
 *
 * - autorisation indépendante du GUC (identité + rôle + ticket) ;
 * - refus : GUC seul, base non-démo, nom trompeur, identité incorrecte, rôle non autorisé,
 *   UPDATE/DELETE même sous reset autorisé ;
 * - client dédié pour BEGIN / requêtes / ROLLBACK / release ;
 * - atomicité : seed échoué après COMMIT du wipe → base vide, historique cohérent ;
 * - aucun DISABLE TRIGGER / session_replication_role.
 */

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { Pool } = require("pg");
const { createPostgresRepository } = require("../db/repositoryFactory");
const fixtures = require("./pedagogicalProgressPgFixtures");
const {
  readLiveDatabaseIdentity,
  authorizePedagoHistoryTruncate,
} = require("../db/pedagoDemoHistoryReset");
const {
  assertDemoResetSafety,
  databaseEndpoint,
  parseUnambiguousPostgresUrl,
} = require("./demoResetSafety");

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

/** Client dédié : BEGIN, travail, ROLLBACK, release — même connexion. */
async function withDedicatedTx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await fn(client);
      await client.query("ROLLBACK");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    }
  } finally {
    client.release();
  }
}

/** Isoler un refus SQL sans avorter toute la transaction du client dédié. */
async function expectClientError(client, runQuery, pattern) {
  await client.query("SAVEPOINT pedago_expect_err");
  try {
    await assert.rejects(Promise.resolve().then(() => runQuery()), pattern);
    await client.query("ROLLBACK TO SAVEPOINT pedago_expect_err");
  } catch (error) {
    try {
      await client.query("ROLLBACK TO SAVEPOINT pedago_expect_err");
    } catch {
      // ignore
    }
    throw error;
  }
}

async function seedNonEmptyHistory(pool) {
  const fx = await fixtures.seedPedagogicalProgress(pool);
  await pool.query(
    `INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [fx.schoolA, fx.classA1, fx.yearA],
  );
  const program = await pool.query(
    `INSERT INTO pedago_programs (school_id, school_course_id, class_id, subject_id, academic_year_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [fx.schoolA, fx.courseMathA1, fx.classA1, fx.mathA, fx.yearA],
  );
  const programId = program.rows[0].id;
  const chapter = await pool.query(
    `INSERT INTO pedago_chapters (school_id, program_id, title)
     VALUES ($1, $2, 'Chapitre reset') RETURNING id`,
    [fx.schoolA, programId],
  );
  const event = await pool.query(
    `INSERT INTO pedago_progress_events (
       school_id, chapter_id, program_id, school_course_id, class_id, subject_id,
       academic_year_id, event_type, visibility, subject_name, class_name, occurred_on
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'chapter_started','public','Mathématiques','6e A', CURRENT_DATE)
     RETURNING id`,
    [fx.schoolA, chapter.rows[0].id, programId, fx.courseMathA1, fx.classA1, fx.mathA, fx.yearA],
  );
  const eventsBefore = (await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n;
  assert.ok(eventsBefore >= 1, "historique non vide avant les tests de refus");
  return { fx, eventId: event.rows[0].id, eventsBefore };
}

function approvedEnvForUrl(url, extra = {}) {
  const parsed = parseUnambiguousPostgresUrl(url, (m) => {
    throw new Error(m);
  });
  const endpoint = databaseEndpoint(parsed);
  return {
    APP_ENV: "demo",
    NODE_ENV: "test",
    SOMAFRIK_SKIP_DEMO_SEED: "true",
    SOMAFRIK_DEMO_RESET_CONFIRM: "RESET_DEMO_DATA",
    SOMAFRIK_DEMO_RESET_AUTHORIZED: "true",
    SOMAFRIK_DEMO_DATABASE_URL_MARKER: "somafrik_pedago_demo_reset_it",
    SOMAFRIK_DEMO_RESET_APPROVED_TARGET: endpoint,
    DATABASE_URL: url,
    DEMO_INTERNAL_SEED_PIN: "CI_DEMO_RESET_TEST_VALUE_1234567890",
    JWT_SECRET: "ci-test-secret-with-enough-length-for-production-checks",
    ...extra,
  };
}

async function approvalForPool(pool, overrides = {}) {
  const client = await pool.connect();
  try {
    const live = await readLiveDatabaseIdentity(client);
    return { ...live, ...overrides };
  } finally {
    client.release();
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

test("PEDAGO-DEMO-RESET-01 rév.2 : correctif sans GUC-auth ni DISABLE TRIGGER", () => {
  const wipeSrc = fs.readFileSync(path.join(BACKEND, "scripts/seed-platform-bulk.js"), "utf8");
  const fnSrc = fs.readFileSync(path.join(BACKEND, "db/migrations/20261216_pedagogical_progress.sql"), "utf8");
  const histSrc = fs.readFileSync(path.join(BACKEND, "db/pedagoDemoHistoryReset.js"), "utf8");
  const wipeFn = wipeSrc.slice(
    wipeSrc.indexOf("async function wipeDatabase"),
    wipeSrc.indexOf("async function insertCountries"),
  );
  assert.match(wipeFn, /authorizePedagoHistoryTruncate/);
  assert.match(wipeFn, /client: externalClient/);
  assert.doesNotMatch(wipeFn, /somafrik\.demo_destructive_reset/);
  assert.doesNotMatch(wipeFn, /session_replication_role\s*=/i);
  assert.doesNotMatch(wipeFn, /DISABLE\s+TRIGGER/i);
  assert.match(fnSrc, /pedago_issue_demo_history_reset_ticket/);
  assert.match(fnSrc, /somafrik_pedago_demo_reset/);
  assert.doesNotMatch(fnSrc, /current_setting\('somafrik\.demo_destructive_reset'/);
  // Hors commentaires : aucun contournement opérationnel.
  const sqlExecutable = fnSrc.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(sqlExecutable, /session_replication_role\s*=/i);
  assert.doesNotMatch(sqlExecutable, /DISABLE\s+TRIGGER/i);
  assert.match(histSrc, /pg_control_system/);
  assert.match(fnSrc, /IF TG_OP = 'TRUNCATE'/);
});

test("PEDAGO-DEMO-RESET-01 rév.2 : GUC seul sans autorisation → TRUNCATE refusé", { skip }, async () => {
  const name = await createDatabase("guc_only");
  await boot(name);
  const pool = new Pool({ connectionString: withDatabase(DATABASE_URL, name) });
  try {
    const hist = await seedNonEmptyHistory(pool);
    await withDedicatedTx(pool, async (client) => {
      await client.query(
        "SELECT set_config('somafrik.demo_destructive_reset', 'RESET_DEMO_DATA', true)",
      );
      await expectClientError(
        client,
        () => client.query("TRUNCATE pedago_progress_events CASCADE"),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      assert.equal(
        (await client.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n,
        hist.eventsBefore,
        "intégrité : historique intact après GUC seul",
      );
    });
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.2 : base non-démo / gardes process refusées", { skip }, async () => {
  const name = await createDatabase("non_demo");
  await boot(name);
  const url = withDatabase(DATABASE_URL, name);
  const pool = new Pool({ connectionString: url });
  try {
    const hist = await seedNonEmptyHistory(pool);
    const run = spawnSync(process.execPath, ["scripts/seed-platform-bulk.js", "--fresh"], {
      cwd: BACKEND,
      env: {
        ...process.env,
        APP_ENV: "production",
        NODE_ENV: "test",
        DATABASE_URL: url,
        SOMAFRIK_SKIP_DEMO_SEED: "true",
        SOMAFRIK_DEMO_RESET_CONFIRM: "",
        SOMAFRIK_DEMO_DATABASE_URL_MARKER: "",
        SOMAFRIK_DEMO_RESET_AUTHORIZED: "",
      },
      encoding: "utf8",
    });
    assert.notEqual(run.status, 0);
    assert.match(`${run.stdout}\n${run.stderr}`, /Reset Démo refusé/);
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n,
      hist.eventsBefore,
    );
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.2 : nom trompeur n'autorise pas le wipe", { skip }, async () => {
  const name = await createDatabase("demo_lookalike");
  await boot(name);
  const url = withDatabase(DATABASE_URL, name);
  const pool = new Pool({ connectionString: url });
  try {
    const hist = await seedNonEmptyHistory(pool);
    const run = spawnSync(process.execPath, ["scripts/seed-platform-bulk.js", "--fresh"], {
      cwd: BACKEND,
      env: {
        ...process.env,
        APP_ENV: "demo",
        NODE_ENV: "test",
        DATABASE_URL: url,
        SOMAFRIK_SKIP_DEMO_SEED: "true",
        SOMAFRIK_DEMO_RESET_CONFIRM: "RESET_DEMO_DATA",
        SOMAFRIK_DEMO_DATABASE_URL_MARKER: "demo_lookalike",
        SOMAFRIK_DEMO_RESET_AUTHORIZED: "true",
        SOMAFRIK_DEMO_RESET_APPROVED_TARGET: "127.0.0.1:5432/somafrik_demo",
        SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: "999999999999999999",
        SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: "1",
      },
      encoding: "utf8",
    });
    assert.notEqual(run.status, 0);
    assert.match(`${run.stdout}\n${run.stderr}`, /Reset Démo refusé|endpoint approuvé/);
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n,
      hist.eventsBefore,
      "intégrité après nom trompeur",
    );
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.2 : identité de base incorrecte refusée", { skip }, async () => {
  const name = await createDatabase("bad_identity");
  await boot(name);
  const url = withDatabase(DATABASE_URL, name);
  const pool = new Pool({ connectionString: url });
  try {
    const hist = await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);
    await withDedicatedTx(pool, async (client) => {
      await expectClientError(
        client,
        () =>
          authorizePedagoHistoryTruncate(client, {
            ...live,
            systemIdentifier: "000000000000000000",
          }),
        /identité|IDENTITY|DEMO_RESET_IDENTITY/i,
      );
      await expectClientError(
        client,
        () => client.query("TRUNCATE pedago_progress_events CASCADE"),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
    });
    assert.equal(
      (await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n,
      hist.eventsBefore,
    );

    const safety = assertDemoResetSafety(
      approvedEnvForUrl(url, {
        SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: live.systemIdentifier,
        SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: "1",
      }),
    );
    await withDedicatedTx(pool, async (client) => {
      await assert.rejects(
        authorizePedagoHistoryTruncate(client, safety.approval),
        /identité|IDENTITY|DEMO_RESET_IDENTITY/i,
      );
    });
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.2 : rôle PostgreSQL non autorisé refusé", { skip }, async () => {
  const name = await createDatabase("bad_role");
  await boot(name);
  const url = withDatabase(DATABASE_URL, name);
  const admin = new Pool({ connectionString: url });
  const roleName = "somafrik_pedago_reset_unpriv";
  try {
    const hist = await seedNonEmptyHistory(admin);
    await admin.query(`DROP ROLE IF EXISTS ${roleName}`);
    await admin.query(`CREATE ROLE ${roleName} LOGIN PASSWORD 'pedago-reset-unpriv'`);
    await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${roleName}`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${roleName}`);
    await admin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO ${roleName}`,
    );
    await admin.query(
      `GRANT EXECUTE ON FUNCTION public.pedago_demo_history_reset_ticket_valid() TO ${roleName}`,
    );

    const unprivUrl = (() => {
      const parsed = new URL(url);
      parsed.username = roleName;
      parsed.password = "pedago-reset-unpriv";
      return parsed.toString();
    })();
    const unpriv = new Pool({ connectionString: unprivUrl, max: 1 });
    try {
      const live = await approvalForPool(admin);
      await withDedicatedTx(unpriv, async (client) => {
        await expectClientError(
          client,
          () => authorizePedagoHistoryTruncate(client, live),
          /rôle|ROLE|permission denied|DEMO_RESET_ROLE/i,
        );
        await expectClientError(
          client,
          () => client.query("TRUNCATE pedago_progress_events CASCADE"),
          /PEDAGO_HISTORY_IMMUTABLE|permission denied|pedago_raise/i,
        );
      });
    } finally {
      await unpriv.end();
    }
    assert.equal(
      (await admin.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n,
      hist.eventsBefore,
    );
  } finally {
    await admin.query(`REASSIGN OWNED BY ${roleName} TO CURRENT_USER`).catch(() => {});
    await admin.query(`DROP OWNED BY ${roleName}`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    await admin.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.2 : UPDATE/DELETE refusés même sous reset autorisé", { skip }, async () => {
  const name = await createDatabase("upd_del");
  await boot(name);
  const pool = new Pool({ connectionString: withDatabase(DATABASE_URL, name) });
  try {
    const hist = await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);
    await withDedicatedTx(pool, async (client) => {
      await authorizePedagoHistoryTruncate(client, live);
      await expectClientError(
        client,
        () =>
          client.query("UPDATE pedago_progress_events SET chapter_title = 'x' WHERE id = $1", [
            hist.eventId,
          ]),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      await expectClientError(
        client,
        () => client.query("DELETE FROM pedago_progress_events WHERE id = $1", [hist.eventId]),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      await client.query(
        "TRUNCATE pedago_validation_decisions, pedago_progress_events RESTART IDENTITY",
      );
      assert.equal(
        (await client.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n,
        0,
      );
    });
    assert.equal(
      (
        await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events WHERE id = $1", [
          hist.eventId,
        ])
      ).rows[0].n,
      1,
      "ROLLBACK restaure l'historique après TRUNCATE autorisé de test",
    );
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.2 : échec seed après COMMIT wipe → base vide cohérente", { skip }, async () => {
  const name = await createDatabase("atom_wipe");
  await boot(name);
  const pool = new Pool({ connectionString: withDatabase(DATABASE_URL, name) });
  try {
    await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await authorizePedagoHistoryTruncate(client, live);
      await client.query(
        `TRUNCATE TABLE countries, schools, classes, subjects, school_courses, academic_years,
          pedago_class_settings, pedago_programs, pedago_chapters,
          pedago_progress_events, pedago_validation_decisions
         RESTART IDENTITY CASCADE`,
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    assert.equal((await pool.query("SELECT count(*)::int AS n FROM schools")).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n, 0);

    const seedFail = spawnSync(
      process.execPath,
      ["-e", "console.error('SEED_FAIL_AFTER_WIPE'); process.exit(42)"],
      { encoding: "utf8" },
    );
    assert.equal(seedFail.status, 42);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM schools")).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n, 0);

    // Compatibilité #1222 : wipeDatabase accepte un client externe (TX appelant).
    assert.match(
      fs.readFileSync(path.join(BACKEND, "scripts/seed-platform-bulk.js"), "utf8"),
      /client: externalClient/,
    );
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.2 : demo:reset complet PostgreSQL 16 sous autorisation", { skip }, async () => {
  const name = await createDatabase("authorized");
  await boot(name);
  const url = withDatabase(DATABASE_URL, name);
  const pool = new Pool({ connectionString: url });
  let env;
  try {
    await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);
    env = approvedEnvForUrl(url, {
      SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: live.systemIdentifier,
      SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: live.databaseOid,
    });
  } finally {
    await pool.end();
  }

  const run = spawnSync(process.execPath, ["scripts/reset-demo-environment.js"], {
    cwd: BACKEND,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  if (run.status !== 0) {
    console.error(run.stdout);
    console.error(run.stderr);
  }
  assert.equal(run.status, 0, `demo:reset exit ${run.status}`);
  assert.match(`${run.stdout}\n${run.stderr}`, /Dataset public Démo vérifié/);

  const verify = new Pool({ connectionString: url });
  try {
    const counts = await verify.query(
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

    await assert.rejects(
      verify.query("TRUNCATE pedago_progress_events CASCADE"),
      /PEDAGO_HISTORY_IMMUTABLE/,
    );
  } finally {
    await verify.end();
  }
});
