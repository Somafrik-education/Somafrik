"use strict";

/**
 * PEDAGO-DEMO-RESET-01 / rév. 5 — contre-épreuves PostgreSQL 16 réel.
 *
 * - rév.2 : GUC / non-démo / trompeur / identité / rôle / UPDATE-DELETE ;
 * - rév.4 : pas de GRANT au boot ; ticket lié à la TX ; rôle applicatif non-superuser ;
 * - rév.5 : approbation opérateur en base ; inter-bases même cluster ; ticket idempotent ;
 * - boot concurrent ; pas de réactivation ticket expiré ; boot sans CREATEROLE ;
 * - atomicité wipe→seed ; aucun DISABLE TRIGGER / session_replication_role.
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
const { main: provisionResetRole } = require("../scripts/provision-pedago-demo-reset-role");
const { PEDAGOGICAL_PROGRESS_SCHEMA_SQL } = require("../db/pedagogicalProgressSchema");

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

async function boot(name, { provision = true } = {}) {
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const url = withDatabase(DATABASE_URL, name);
  const repo = createPostgresRepository(url);
  try {
    await repo.init();
  } finally {
    await repo.pool.end().catch(() => {});
  }
  if (!provision) return;
  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    const { rows } = await pool.query("SELECT session_user AS u");
    await provisionGrantee(url, rows[0].u);
  } finally {
    await pool.end();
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

test("PEDAGO-DEMO-RESET-01 rév.5 : pas de GUC-auth, pas de GRANT/DROP boot, approbation PG", () => {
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
  assert.match(fnSrc, /pedago_issue_demo_history_reset_ticket\(\)/);
  assert.match(fnSrc, /pedago_demo_reset_approval/);
  assert.match(fnSrc, /somafrik_pedago_demo_reset/);
  assert.match(fnSrc, /pg_current_xact_id/);
  assert.doesNotMatch(fnSrc, /current_setting\('somafrik\.demo_destructive_reset'/);
  assert.doesNotMatch(fnSrc, /GRANT somafrik_pedago_demo_reset TO %I WITH INHERIT FALSE/);
  assert.match(fnSrc, /Aucune attribution automatique|pas de re-GRANT|REVOKE somafrik_pedago_demo_reset FROM/);
  // Rév.5 : pas de DROP TABLE systématique du ticket (démarrages concurrents).
  const sqlExecutable = fnSrc.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(sqlExecutable, /DROP\s+TABLE\s+IF\s+EXISTS\s+public\.pedago_demo_reset_ticket/i);
  assert.match(fnSrc, /CREATE TABLE IF NOT EXISTS public\.pedago_demo_reset_ticket/);
  assert.doesNotMatch(sqlExecutable, /INSERT\s+INTO\s+public\.pedago_demo_reset_approval/i);
  assert.doesNotMatch(sqlExecutable, /session_replication_role\s*=/i);
  assert.doesNotMatch(sqlExecutable, /DISABLE\s+TRIGGER/i);
  assert.match(histSrc, /pg_control_system/);
  assert.match(histSrc, /Fenêtre d'atomicité|wipe → seed/);
  assert.match(histSrc, /Compatibilité #1222/);
  assert.match(histSrc, /n'écrit JAMAIS|pedago_demo_reset_approval/);
  assert.match(fnSrc, /IF TG_OP = 'TRUNCATE'/);
  const provisionSrc = fs.readFileSync(
    path.join(BACKEND, "scripts/provision-pedago-demo-reset-role.js"),
    "utf8",
  );
  assert.match(provisionSrc, /WITH INHERIT FALSE/);
  assert.match(provisionSrc, /Ne jamais appeler depuis le boot applicatif/);
  assert.match(provisionSrc, /pedago_demo_reset_approval/);
  assert.match(provisionSrc, /pg_control_system/);
  assert.match(provisionSrc, /lockPedagoDemoResetOwnership/);
  const ownerSrc = fs.readFileSync(path.join(BACKEND, "db/pedagoDemoResetOwnership.js"), "utf8");
  assert.match(ownerSrc, /somafrik_pedago_reset_owner/);
  assert.match(ownerSrc, /OWNER TO/);
});

async function provisionGrantee(databaseUrl, grantee) {
  await provisionResetRole({
    DATABASE_URL: databaseUrl,
    SOMAFRIK_DEMO_RESET_PG_GRANTEE: grantee,
  });
}

function roleLoginUrl(baseUrl, roleName, password) {
  const parsed = new URL(baseUrl);
  parsed.username = roleName;
  parsed.password = password;
  return parsed.toString();
}

const PEDAGO_DEMO_RESET_ROLE = "somafrik_pedago_demo_reset";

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
    assert.match(`${run.stdout}\n${run.stderr}`, /Reset Démo refusé|seed-platform-bulk --fresh refusé|DEMO_RESET_NOT_ATOMIC/);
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
    assert.match(`${run.stdout}\n${run.stderr}`, /Reset Démo refusé|endpoint approuvé|seed-platform-bulk --fresh refusé|DEMO_RESET_NOT_ATOMIC/);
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
  // Marqueur #1219 sur base encore vierge, puis provisionnement #1229, puis historique.
  await boot(name, { provision: false });
  const url = withDatabase(DATABASE_URL, name);
  const identityPool = new Pool({ connectionString: url, max: 1 });
  let liveIdentity;
  try {
    liveIdentity = await approvalForPool(identityPool);
  } finally {
    await identityPool.end();
  }
  const bootEnv = {
    ...process.env,
    NODE_ENV: "test",
    SOMAFRIK_SKIP_DEMO_SEED: "false",
    SOMAFRIK_DEMO_SEED_AUTHORIZED: "true",
    DATABASE_URL: url,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: databaseEndpoint(
      parseUnambiguousPostgresUrl(url, (message) => {
        throw new Error(message);
      }),
    ),
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: liveIdentity.systemIdentifier,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: liveIdentity.databaseOid,
  };
  const marked = spawnSync(process.execPath, ["scripts/demo-bootstrap-database.js"], {
    cwd: BACKEND,
    env: bootEnv,
    encoding: "utf8",
  });
  assert.equal(marked.status, 0, `${marked.stdout}\n${marked.stderr}`);
  const granteePool = new Pool({ connectionString: url, max: 1 });
  try {
    const { rows } = await granteePool.query("SELECT session_user AS u");
    await provisionGrantee(url, rows[0].u);
  } finally {
    await granteePool.end();
  }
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

test("PEDAGO-DEMO-RESET-01 rév.4 : boot n'attribue plus le rôle à session_user", { skip }, async () => {
  const name = await createDatabase("no_boot_grant");
  await boot(name, { provision: false });
  const pool = new Pool({ connectionString: withDatabase(DATABASE_URL, name) });
  try {
    const { rows: loginRows } = await pool.query("SELECT session_user AS u");
    const login = loginRows[0].u;
    // pg_has_role() est true pour les superusers même sans GRANT : lire pg_auth_members.
    const { rows } = await pool.query(
      `SELECT EXISTS (
         SELECT 1
           FROM pg_auth_members m
           JOIN pg_roles r ON r.oid = m.roleid
           JOIN pg_roles u ON u.oid = m.member
          WHERE r.rolname = $1 AND u.rolname = $2
       ) AS has_explicit_grant`,
      [PEDAGO_DEMO_RESET_ROLE, login],
    );
    assert.equal(rows[0].has_explicit_grant, false, "aucun GRANT explicite au boot");

    const { rows: su } = await pool.query("SELECT current_setting('is_superuser') AS s");
    if (su[0].s !== "on") {
      const live = await approvalForPool(pool);
      await withDedicatedTx(pool, async (client) => {
        await expectClientError(
          client,
          () => authorizePedagoHistoryTruncate(client, live),
          /permission denied|must be member|DEMO_RESET_ROLE|rôle/i,
        );
      });
    }
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.4 : ticket lié à la TX — invalide après COMMIT", { skip }, async () => {
  const name = await createDatabase("ticket_commit");
  await boot(name);
  const pool = new Pool({ connectionString: withDatabase(DATABASE_URL, name) });
  try {
    await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await authorizePedagoHistoryTruncate(client, live);
      const ticket = await client.query(
        `SELECT backend_pid, tx_id::text AS tx_id FROM pedago_demo_reset_ticket LIMIT 1`,
      );
      assert.equal(ticket.rows.length, 1);
      assert.equal(Number(ticket.rows[0].backend_pid), client.processID);
      assert.ok(ticket.rows[0].tx_id);
      await client.query(
        "TRUNCATE pedago_validation_decisions, pedago_progress_events RESTART IDENTITY",
      );
      await client.query("COMMIT");

      await client.query("BEGIN");
      await expectClientError(
        client,
        () => client.query("TRUNCATE pedago_progress_events CASCADE"),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.4 : ticket lié à la TX — invalide après ROLLBACK", { skip }, async () => {
  const name = await createDatabase("ticket_rollback");
  await boot(name);
  const pool = new Pool({ connectionString: withDatabase(DATABASE_URL, name) });
  try {
    await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await authorizePedagoHistoryTruncate(client, live);
      await client.query("ROLLBACK");

      await client.query("BEGIN");
      await expectClientError(
        client,
        () => client.query("TRUNCATE pedago_progress_events CASCADE"),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.4 : ticket inexploitable sur connexion recyclée (même PID)", { skip }, async () => {
  const name = await createDatabase("ticket_recycle");
  await boot(name);
  const pool = new Pool({
    connectionString: withDatabase(DATABASE_URL, name),
    max: 1,
  });
  try {
    await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);

    let recycledPid;
    const first = await pool.connect();
    try {
      recycledPid = first.processID;
      await first.query("BEGIN");
      await authorizePedagoHistoryTruncate(first, live);
      await first.query("COMMIT");
    } finally {
      first.release();
    }

    const second = await pool.connect();
    try {
      assert.equal(second.processID, recycledPid, "pool max=1 doit recycler le même backend");
      await second.query("BEGIN");
      // Ligne ticket peut encore exister pour ce PID, mais tx_id ≠ pg_current_xact_id().
      await expectClientError(
        second,
        () => second.query("TRUNCATE pedago_progress_events CASCADE"),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
      await second.query("ROLLBACK");
    } finally {
      second.release();
    }
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.4 : rôle applicatif non-superuser non-owner", { skip }, async () => {
  const name = await createDatabase("app_role");
  await boot(name, { provision: false });
  const url = withDatabase(DATABASE_URL, name);
  const admin = new Pool({ connectionString: url });
  const roleName = `app_role_${Date.now().toString(36)}`;
  const password = "app-role-secret";
  try {
    await seedNonEmptyHistory(admin);
    await admin.query(
      `CREATE ROLE ${roleName} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
    );
    await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${roleName}`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${roleName}`);
    await admin.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO ${roleName}`,
    );
    // Explicitement PAS de membership sur somafrik_pedago_demo_reset.

    const unpriv = new Pool({ connectionString: roleLoginUrl(url, roleName, password), max: 1 });
    try {
      const live = await approvalForPool(admin);
      const { rows: su } = await unpriv.query(
        "SELECT current_setting('is_superuser') AS s, session_user AS u",
      );
      assert.equal(su[0].s, "off");
      assert.equal(su[0].u, roleName);

      const { rows: ownership } = await admin.query(
        `SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = 'pedago_progress_events'`,
      );
      assert.notEqual(ownership[0].owner, roleName, "rôle applicatif non propriétaire des objets");

      await withDedicatedTx(unpriv, async (client) => {
        await expectClientError(
          client,
          () => authorizePedagoHistoryTruncate(client, live),
          /permission denied|must be member|DEMO_RESET_ROLE|rôle/i,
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

    // Provision opérateur hors-bande → SET ROLE + TRUNCATE autorisé dans la TX.
    await provisionGrantee(url, roleName);
    const granted = new Pool({ connectionString: roleLoginUrl(url, roleName, password), max: 1 });
    try {
      const live = await approvalForPool(admin);
      await withDedicatedTx(granted, async (client) => {
        await authorizePedagoHistoryTruncate(client, live);
        await client.query(
          "TRUNCATE pedago_validation_decisions, pedago_progress_events RESTART IDENTITY",
        );
        assert.equal(
          (await client.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n,
          0,
        );
      });
    } finally {
      await granted.end();
    }
  } finally {
    await admin.query(`REASSIGN OWNED BY ${roleName} TO CURRENT_USER`).catch(() => {});
    await admin.query(`DROP OWNED BY ${roleName}`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    await admin.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.4 : démarrage sans CREATEROLE (rôle préexistant)", { skip }, async () => {
  const name = await createDatabase("no_createrole");
  await boot(name, { provision: false });
  const url = withDatabase(DATABASE_URL, name);
  const admin = new Pool({ connectionString: url });
  const roleName = `nocreate_${Date.now().toString(36)}`;
  const password = "nocreate-secret";
  try {
    const sql = fs.readFileSync(
      path.join(BACKEND, "db/migrations/20261216_pedagogical_progress.sql"),
      "utf8",
    );
    assert.match(sql, /rolcreaterole|CREATEROLE refusé|provisionnement hors-bande/i);
    assert.match(
      sql,
      /RAISE NOTICE[\s\S]{0,120}somafrik_pedago_demo_reset absent/,
    );

    await admin.query(
      `CREATE ROLE ${roleName} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
    );
    await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${roleName}`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${roleName}`);

    const limited = new Pool({ connectionString: roleLoginUrl(url, roleName, password), max: 1 });
    try {
      const { rows } = await limited.query(
        "SELECT rolcreaterole FROM pg_roles WHERE rolname = current_user",
      );
      assert.equal(rows[0].rolcreaterole, false);

      // Même DO que le boot : rôle déjà présent → pas de CREATE ; REVOKE soft.
      await limited.query(`
        DO $pedago_demo_reset_role$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_pedago_demo_reset') THEN
            BEGIN
              CREATE ROLE somafrik_pedago_demo_reset NOLOGIN;
            EXCEPTION
              WHEN insufficient_privilege THEN
                RAISE NOTICE
                  'PEDAGO-DEMO-RESET-01 : rôle somafrik_pedago_demo_reset absent (CREATEROLE refusé) — provisionnement hors-bande requis';
            END;
          END IF;
          BEGIN
            EXECUTE format('REVOKE somafrik_pedago_demo_reset FROM %I', session_user);
          EXCEPTION
            WHEN undefined_object THEN NULL;
            WHEN insufficient_privilege THEN NULL;
          END;
        END
        $pedago_demo_reset_role$;
      `);

      await assert.rejects(
        limited.query("CREATE ROLE somafrik_pedago_demo_reset_probe NOLOGIN"),
        /permission denied|insufficient_privilege/i,
      );
    } finally {
      await limited.end();
    }
  } finally {
    await admin.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    await admin.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.4 : permissions table ticket + fonctions SECURITY DEFINER", { skip }, async () => {
  const name = await createDatabase("ticket_perms");
  await boot(name, { provision: false });
  const pool = new Pool({ connectionString: withDatabase(DATABASE_URL, name) });
  try {
    const { rows: funcs } = await pool.query(
      `SELECT p.proname, p.prosecdef,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
            'pedago_issue_demo_history_reset_ticket_inner',
            'pedago_demo_history_reset_ticket_valid',
            'pedago_reject_history_mutation'
          )
        ORDER BY p.proname`,
    );
    assert.equal(funcs.length, 3);
    const byName = Object.fromEntries(funcs.map((f) => [f.proname, f]));
    assert.equal(byName.pedago_issue_demo_history_reset_ticket_inner.prosecdef, true);
    assert.equal(byName.pedago_issue_demo_history_reset_ticket_inner.public_exec, false);
    assert.equal(byName.pedago_demo_history_reset_ticket_valid.prosecdef, true);
    // Pas d'EXECUTE PUBLIC : lockdown Data API ; appel via trigger DEFINER.
    assert.equal(byName.pedago_demo_history_reset_ticket_valid.public_exec, false);
    assert.equal(byName.pedago_reject_history_mutation.prosecdef, true);
    assert.equal(byName.pedago_reject_history_mutation.public_exec, false);

    const { rows: wrapper } = await pool.query(
      `SELECT p.prosecdef AS is_definer,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'pedago_issue_demo_history_reset_ticket'`,
    );
    assert.equal(wrapper[0].is_definer, false, "wrapper INVOKER");
    assert.equal(wrapper[0].public_exec, false);

    const { rows: tablePriv } = await pool.query(
      `SELECT
         has_table_privilege('public', 'pedago_demo_reset_ticket', 'SELECT') AS pub_select,
         has_table_privilege('public', 'pedago_demo_reset_ticket', 'INSERT') AS pub_insert,
         has_table_privilege('public', 'pedago_demo_reset_ticket', 'UPDATE') AS pub_update,
         has_table_privilege('public', 'pedago_demo_reset_ticket', 'DELETE') AS pub_delete`,
    );
    assert.equal(tablePriv[0].pub_select, false);
    assert.equal(tablePriv[0].pub_insert, false);
    assert.equal(tablePriv[0].pub_update, false);
    assert.equal(tablePriv[0].pub_delete, false);

    const { rows: cols } = await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'pedago_demo_reset_ticket'
        ORDER BY ordinal_position`,
    );
    assert.deepEqual(
      cols.map((c) => c.column_name),
      ["backend_pid", "tx_id", "system_identifier", "database_name", "database_oid", "issued_at"],
    );

    const { rows: approvalPriv } = await pool.query(
      `SELECT has_table_privilege('public', 'pedago_demo_reset_approval', 'INSERT') AS pub_insert,
              has_table_privilege('public', 'pedago_demo_reset_approval', 'UPDATE') AS pub_update`,
    );
    assert.equal(approvalPriv[0].pub_insert, false);
    assert.equal(approvalPriv[0].pub_update, false);
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.5 : sans approbation opérateur → ticket refusé", { skip }, async () => {
  const name = await createDatabase("no_approval");
  await boot(name, { provision: false });
  const pool = new Pool({ connectionString: withDatabase(DATABASE_URL, name) });
  try {
    await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);
    const { rows: appr } = await pool.query("SELECT count(*)::int AS n FROM pedago_demo_reset_approval");
    assert.equal(appr[0].n, 0, "boot n'écrit pas l'approbation");
    await withDedicatedTx(pool, async (client) => {
      await expectClientError(
        client,
        () => authorizePedagoHistoryTruncate(client, live),
        /NOT_APPROVED|approbation|DEMO_RESET_TICKET|DEMO_RESET_ROLE|permission denied|rôle/i,
      );
      await expectClientError(
        client,
        () => client.query("TRUNCATE pedago_progress_events CASCADE"),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
    });
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.5 : opérateur habilité refusé sur une autre base du même cluster", { skip }, async () => {
  const nameA = await createDatabase("cross_a");
  const nameB = await createDatabase("cross_b");
  await boot(nameA, { provision: false });
  await boot(nameB, { provision: false });
  const urlA = withDatabase(DATABASE_URL, nameA);
  const urlB = withDatabase(DATABASE_URL, nameB);
  const adminA = new Pool({ connectionString: urlA });
  const adminB = new Pool({ connectionString: urlB });
  const roleName = `cross_op_${Date.now().toString(36)}`;
  const password = "cross-op-secret";
  try {
    await seedNonEmptyHistory(adminA);
    await seedNonEmptyHistory(adminB);
    await adminA.query(
      `CREATE ROLE ${roleName} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
    );
    for (const [admin, dbName] of [
      [adminA, nameA],
      [adminB, nameB],
    ]) {
      await admin.query(`GRANT CONNECT ON DATABASE ${dbName} TO ${roleName}`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO ${roleName}`);
      await admin.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO ${roleName}`,
      );
    }

    // Provision UNIQUEMENT sur A (rôle cluster-wide + approbation locale A).
    await provisionGrantee(urlA, roleName);

    const { rows: sysA } = await adminA.query(
      `SELECT (SELECT system_identifier::text FROM pg_control_system()) AS sys,
              (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid`,
    );
    const { rows: sysB } = await adminB.query(
      `SELECT (SELECT system_identifier::text FROM pg_control_system()) AS sys,
              (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid`,
    );
    assert.equal(sysA[0].sys, sysB[0].sys, "même cluster");
    assert.notEqual(sysA[0].oid, sysB[0].oid, "bases distinctes");

    const liveA = await approvalForPool(adminA);
    const liveB = await approvalForPool(adminB);
    const opA = new Pool({ connectionString: roleLoginUrl(urlA, roleName, password), max: 1 });
    const opB = new Pool({ connectionString: roleLoginUrl(urlB, roleName, password), max: 1 });
    try {
      await withDedicatedTx(opA, async (client) => {
        await authorizePedagoHistoryTruncate(client, liveA);
        await client.query(
          "TRUNCATE pedago_validation_decisions, pedago_progress_events RESTART IDENTITY",
        );
      });

      // Même opérateur (membership OK) sur B : pas d'approbation locale → refus.
      const { rows: apprB } = await adminB.query(
        "SELECT count(*)::int AS n FROM pedago_demo_reset_approval",
      );
      assert.equal(apprB[0].n, 0);
      await withDedicatedTx(opB, async (client) => {
        await expectClientError(
          client,
          () => authorizePedagoHistoryTruncate(client, liveB),
          /NOT_APPROVED|approbation|DEMO_RESET_TICKET|IDENTITY/i,
        );
        await expectClientError(
          client,
          () => client.query("TRUNCATE pedago_progress_events CASCADE"),
          /PEDAGO_HISTORY_IMMUTABLE/,
        );
      });
    } finally {
      await opA.end();
      await opB.end();
    }
  } finally {
    await adminA.query(`REASSIGN OWNED BY ${roleName} TO CURRENT_USER`).catch(() => {});
    await adminA.query(`DROP OWNED BY ${roleName}`).catch(() => {});
    await adminB.query(`REASSIGN OWNED BY ${roleName} TO CURRENT_USER`).catch(() => {});
    await adminB.query(`DROP OWNED BY ${roleName}`).catch(() => {});
    await adminA.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    await adminA.end();
    await adminB.end();
  }
});

test("PEDAGO-DEMO-RESET-01 rév.5 : démarrages concurrents + ticket expiré non réactivé", { skip }, async () => {
  const name = await createDatabase("concurrent_boot");
  await boot(name);
  const url = withDatabase(DATABASE_URL, name);
  const pool = new Pool({ connectionString: url });
  try {
    await seedNonEmptyHistory(pool);
    const live = await approvalForPool(pool);
    const client = await pool.connect();
    let ticketBefore;
    try {
      await client.query("BEGIN");
      await authorizePedagoHistoryTruncate(client, live);
      ticketBefore = (
        await client.query(
          `SELECT backend_pid, tx_id::text AS tx_id FROM pedago_demo_reset_ticket LIMIT 1`,
        )
      ).rows[0];
      assert.ok(ticketBefore?.tx_id);
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    // Redémarrages concurrents du schéma (idempotents, sans DROP ticket).
    await Promise.all([
      pool.query(PEDAGOGICAL_PROGRESS_SCHEMA_SQL),
      pool.query(PEDAGOGICAL_PROGRESS_SCHEMA_SQL),
      pool.query(PEDAGOGICAL_PROGRESS_SCHEMA_SQL),
    ]);

    const { rows: ticketAfter } = await pool.query(
      `SELECT backend_pid, tx_id::text AS tx_id FROM pedago_demo_reset_ticket WHERE backend_pid = $1`,
      [ticketBefore.backend_pid],
    );
    assert.equal(ticketAfter.length, 1, "ligne ticket conservée (pas de DROP)");
    assert.equal(ticketAfter[0].tx_id, ticketBefore.tx_id, "tx_id expiré inchangé");

    const { rows: appr } = await pool.query(
      `SELECT system_identifier, database_name, database_oid::text AS database_oid
         FROM pedago_demo_reset_approval WHERE singleton IS TRUE`,
    );
    assert.equal(appr.length, 1, "approbation opérateur intacte après boot concurrent");
    assert.equal(appr[0].system_identifier, live.systemIdentifier);
    assert.equal(appr[0].database_name, live.database);
    assert.equal(appr[0].database_oid, live.databaseOid);

    await withDedicatedTx(pool, async (tx) => {
      await expectClientError(
        tx,
        () => tx.query("TRUNCATE pedago_progress_events CASCADE"),
        /PEDAGO_HISTORY_IMMUTABLE/,
      );
    });

    // Nouvelle autorisation dans une TX fraîche fonctionne toujours.
    await withDedicatedTx(pool, async (tx) => {
      await authorizePedagoHistoryTruncate(tx, live);
      await tx.query(
        "TRUNCATE pedago_validation_decisions, pedago_progress_events RESTART IDENTITY",
      );
      assert.equal(
        (await tx.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n,
        0,
      );
    });
  } finally {
    await pool.end();
  }
});

test("PEDAGO-DEMO-RESET-01 validation finale : runtime non-superuser ne peut ni modifier l'approbation ni fabriquer un ticket", { skip }, async () => {
  const name = await createDatabase("runtime_owner");
  const adminUrl = withDatabase(DATABASE_URL, name);
  const adminSetup = new Pool({ connectionString: adminUrl, max: 1 });
  const roleName = `rt_${Date.now().toString(36)}`;
  const password = "runtime-owner-secret";
  try {
    await adminSetup.query(
      `CREATE ROLE ${roleName} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
    );
    await adminSetup.query(`GRANT CONNECT, CREATE ON DATABASE ${name} TO ${roleName}`);
    await adminSetup.query(`GRANT ALL ON SCHEMA public TO ${roleName}`);
    await adminSetup.query(`ALTER SCHEMA public OWNER TO ${roleName}`);
  } finally {
    await adminSetup.end();
  }

  const runtimeUrl = roleLoginUrl(adminUrl, roleName, password);
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(runtimeUrl);
  try {
    await repo.init();
  } finally {
    await repo.pool.end().catch(() => {});
  }

  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  const runtime = new Pool({ connectionString: runtimeUrl, max: 1 });
  try {
    const { rows: ownersBefore } = await admin.query(
      `SELECT c.relname, pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN ('pedago_demo_reset_approval', 'pedago_demo_reset_ticket')
        ORDER BY 1`,
    );
    assert.equal(ownersBefore.length, 2);
    for (const row of ownersBefore) {
      assert.equal(row.owner, roleName, "avant provision : le runtime qui a booté est propriétaire");
    }

    await provisionResetRole({
      DATABASE_URL: adminUrl,
      SOMAFRIK_DEMO_RESET_PG_GRANTEE: roleName,
    });

    const { rows: ownersAfter } = await admin.query(
      `SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relacl::text AS acl
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname IN ('pedago_demo_reset_approval', 'pedago_demo_reset_ticket')
        ORDER BY 1`,
    );
    for (const row of ownersAfter) {
      assert.equal(row.owner, "somafrik_pedago_reset_owner");
      assert.notEqual(row.owner, roleName);
    }

    const { rows: attrs } = await runtime.query(
      `SELECT rolsuper, rolcreaterole,
              pg_has_role(current_user, 'somafrik_pedago_reset_owner', 'MEMBER') AS member_owner,
              pg_has_role(current_user, 'somafrik_pedago_demo_reset', 'MEMBER') AS member_reset,
              pg_has_role(current_user, 'somafrik_pedago_demo_reset', 'USAGE') AS inherit_reset,
              has_table_privilege(current_user, 'pedago_demo_reset_approval', 'UPDATE') AS appr_update,
              has_table_privilege(current_user, 'pedago_demo_reset_approval', 'INSERT') AS appr_insert,
              has_table_privilege(current_user, 'pedago_demo_reset_ticket', 'INSERT') AS tix_insert,
              has_function_privilege(current_user, 'pedago_issue_demo_history_reset_ticket_inner()', 'EXECUTE') AS inner_exec
         FROM pg_roles WHERE rolname = current_user`,
    );
    assert.equal(attrs[0].rolsuper, false);
    assert.equal(attrs[0].rolcreaterole, false);
    assert.equal(attrs[0].member_owner, false);
    assert.equal(attrs[0].member_reset, true);
    assert.equal(attrs[0].inherit_reset, false, "INHERIT FALSE");
    assert.equal(attrs[0].appr_update, false);
    assert.equal(attrs[0].appr_insert, false);
    assert.equal(attrs[0].tix_insert, false);
    assert.equal(attrs[0].inner_exec, false);

    const live = await approvalForPool(admin);
    await assert.rejects(
      runtime.query(
        `UPDATE pedago_demo_reset_approval SET database_name = 'forged' WHERE singleton IS TRUE`,
      ),
      /permission denied/i,
    );
    await assert.rejects(
      runtime.query(
        `INSERT INTO pedago_demo_reset_ticket
           (backend_pid, tx_id, system_identifier, database_name, database_oid)
         VALUES (pg_backend_pid(), pg_current_xact_id(), $1, $2, $3::oid)`,
        [live.systemIdentifier, live.database, live.databaseOid],
      ),
      /permission denied/i,
    );
    await assert.rejects(
      runtime.query(`SELECT public.pedago_issue_demo_history_reset_ticket_inner()`),
      /permission denied/i,
    );
    await assert.rejects(
      runtime.query("ALTER TABLE pedago_progress_events DISABLE TRIGGER trg_pedago_progress_events_no_truncate"),
      /must be owner|permission denied/i,
    );
    await assert.rejects(
      runtime.query("DROP TRIGGER trg_pedago_progress_events_no_truncate ON pedago_progress_events"),
      /must be owner|permission denied/i,
    );
    await assert.rejects(
      runtime.query(`
        CREATE OR REPLACE FUNCTION pedago_reject_history_mutation()
        RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END; $$
      `),
      /must be owner|permission denied/i,
    );
    await assert.rejects(
      runtime.query("DROP TABLE pedago_demo_reset_approval"),
      /must be owner|permission denied/i,
    );
    await assert.rejects(
      runtime.query("DROP TABLE pedago_demo_reset_ticket"),
      /must be owner|permission denied/i,
    );
    await assert.rejects(
      runtime.query("DROP FUNCTION public.pedago_reject_history_mutation() CASCADE"),
      /must be owner|permission denied/i,
    );
    await assert.rejects(
      runtime.query("DROP SCHEMA public CASCADE"),
      /must be owner|permission denied/i,
    );
    await assert.rejects(
      runtime.query(`
        CREATE OR REPLACE FUNCTION pedago_raise(p_code TEXT, p_message TEXT)
        RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN RETURN; END; $$
      `),
      /must be owner|permission denied/i,
    );
    await assert.rejects(
      runtime.query("DROP FUNCTION public.pedago_raise(text, text)"),
      /must be owner|permission denied/i,
    );
    for (const fn of [
      "pedago_assert_class_settings_scope",
      "pedago_assert_program_scope",
      "pedago_assert_chapter_shape",
      "pedago_assert_event_scope",
      "pedago_assert_decision_scope",
      "pedago_guard_parent_rebinding",
    ]) {
      await assert.rejects(
        runtime.query(`
          CREATE OR REPLACE FUNCTION ${fn}()
          RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END; $$
        `),
        /must be owner|permission denied/i,
      );
      await assert.rejects(
        runtime.query(`DROP FUNCTION public.${fn}() CASCADE`),
        /must be owner|permission denied/i,
      );
    }
    const { rows: auxOwners } = await admin.query(
      `SELECT p.proname, pg_get_userbyid(p.proowner) AS owner
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
            'pedago_raise',
            'pedago_assert_class_settings_scope',
            'pedago_assert_program_scope',
            'pedago_assert_chapter_shape',
            'pedago_assert_event_scope',
            'pedago_assert_decision_scope',
            'pedago_guard_parent_rebinding'
          )
        ORDER BY 1`,
    );
    assert.equal(auxOwners.length, 7);
    for (const row of auxOwners) {
      assert.equal(row.owner, "somafrik_pedago_reset_owner", row.proname);
    }
    const { rows: schemaOwner } = await admin.query(
      `SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'public'`,
    );
    assert.equal(schemaOwner[0].owner, "somafrik_pedago_reset_owner");

    await seedNonEmptyHistory(runtime);
    await withDedicatedTx(runtime, async (client) => {
      await authorizePedagoHistoryTruncate(client, live);
      await client.query(
        "TRUNCATE pedago_validation_decisions, pedago_progress_events RESTART IDENTITY",
      );
    });

    // Boot runtime ultérieur : schéma + lockdown + search_path sans être propriétaire.
    const repo2 = createPostgresRepository(runtimeUrl);
    try {
      await repo2.init();
    } finally {
      await repo2.pool.end().catch(() => {});
    }
    const { rows: ownersBoot } = await admin.query(
      `SELECT pg_get_userbyid(c.relowner) AS owner
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'pedago_demo_reset_approval'`,
    );
    assert.equal(ownersBoot[0].owner, "somafrik_pedago_reset_owner");
  } finally {
    await runtime.end();
    await admin.query(`REASSIGN OWNED BY ${roleName} TO CURRENT_USER`).catch(() => {});
    await admin.query(`DROP OWNED BY ${roleName}`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    await admin.end();
  }
});

async function assertServiceRoleResetIsolated(admin) {
  const { rows } = await admin.query(`
    SELECT
      has_table_privilege('service_role', 'pedago_demo_reset_approval', 'INSERT') AS appr_ins,
      has_table_privilege('service_role', 'pedago_demo_reset_approval', 'UPDATE') AS appr_upd,
      has_table_privilege('service_role', 'pedago_demo_reset_approval', 'DELETE') AS appr_del,
      has_table_privilege('service_role', 'pedago_demo_reset_approval', 'TRUNCATE') AS appr_trunc,
      has_table_privilege('service_role', 'pedago_demo_reset_ticket', 'INSERT') AS tix_ins,
      has_table_privilege('service_role', 'pedago_demo_reset_ticket', 'UPDATE') AS tix_upd,
      has_table_privilege('service_role', 'pedago_demo_reset_ticket', 'DELETE') AS tix_del,
      has_function_privilege('service_role', 'pedago_issue_demo_history_reset_ticket()', 'EXECUTE') AS wrap_exec,
      has_function_privilege('service_role', 'pedago_issue_demo_history_reset_ticket_inner()', 'EXECUTE') AS inner_exec,
      has_function_privilege('service_role', 'pedago_demo_history_reset_ticket_valid()', 'EXECUTE') AS valid_exec,
      has_table_privilege('service_role', 'users', 'SELECT') AS users_sel,
      has_table_privilege('service_role', 'pedago_progress_events', 'SELECT') AS events_sel
  `);
  const row = rows[0];
  assert.equal(row.appr_ins, false);
  assert.equal(row.appr_upd, false);
  assert.equal(row.appr_del, false);
  assert.equal(row.appr_trunc, false);
  assert.equal(row.tix_ins, false);
  assert.equal(row.tix_upd, false);
  assert.equal(row.tix_del, false);
  assert.equal(row.wrap_exec, false);
  assert.equal(row.inner_exec, false);
  assert.equal(row.valid_exec, false);
  assert.equal(row.users_sel, true);
  assert.equal(row.events_sel, true);
}

test("PEDAGO-DEMO-RESET-01 : service_role exclu des objets d'autorisation du reset", { skip }, async () => {
  const name = await createDatabase("service_role_reset");
  const adminUrl = withDatabase(DATABASE_URL, name);
  const adminSetup = new Pool({ connectionString: adminUrl, max: 1 });
  const roleName = `sr_${Date.now().toString(36)}`;
  const password = "runtime-service-role-secret";
  try {
    await adminSetup.query(`
      DO $roles$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          CREATE ROLE service_role NOLOGIN BYPASSRLS;
        END IF;
      END
      $roles$;
    `);
    await adminSetup.query(
      `CREATE ROLE ${roleName} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
    );
    await adminSetup.query(`GRANT CONNECT, CREATE ON DATABASE ${name} TO ${roleName}`);
    await adminSetup.query(`GRANT ALL ON SCHEMA public TO ${roleName}`);
    await adminSetup.query(`ALTER SCHEMA public OWNER TO ${roleName}`);
    await adminSetup.query(`GRANT CONNECT ON DATABASE ${name} TO service_role`);
  } finally {
    await adminSetup.end();
  }

  const runtimeUrl = roleLoginUrl(adminUrl, roleName, password);
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(runtimeUrl);
  try {
    await repo.init();
  } finally {
    await repo.pool.end().catch(() => {});
  }

  const admin = new Pool({ connectionString: adminUrl, max: 1 });
  const runtime = new Pool({ connectionString: runtimeUrl, max: 1 });
  try {
    // 1. Premier boot runtime.
    await assertServiceRoleResetIsolated(admin);

    await provisionResetRole({
      DATABASE_URL: adminUrl,
      SOMAFRIK_DEMO_RESET_PG_GRANTEE: roleName,
    });
    // 2. Provisionnement opérateur.
    await assertServiceRoleResetIsolated(admin);

    const { applySupabaseDataApiLockdown } = require("../db/supabaseDataApiLockdown");
    await applySupabaseDataApiLockdown(admin);
    // 3. Réapplication privilégiée du lockdown.
    await assertServiceRoleResetIsolated(admin);

    const { rows: acl } = await admin.query(`
      SELECT c.relname, c.relacl::text AS acl
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname IN ('pedago_demo_reset_approval', 'pedago_demo_reset_ticket')
    `);
    for (const row of acl) {
      assert.doesNotMatch(row.acl || "", /service_role=/);
      assert.doesNotMatch(row.acl || "", /(^|,)anon=|(^|,)authenticated=/);
    }
    const { rows: fnAcl } = await admin.query(`
      SELECT p.proname, p.proacl::text AS acl
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN (
           'pedago_issue_demo_history_reset_ticket',
           'pedago_issue_demo_history_reset_ticket_inner',
           'pedago_demo_history_reset_ticket_valid'
         )
    `);
    for (const row of fnAcl) {
      assert.doesNotMatch(row.acl || "", /service_role=/);
      assert.doesNotMatch(row.acl || "", /(^|[,{])=X\//, `${row.proname} ne doit pas rester exécutable par PUBLIC`);
    }
    const { rows: inherited } = await admin.query(`
      SELECT r.rolname
        FROM pg_auth_members m
        JOIN pg_roles r ON r.oid = m.roleid
        JOIN pg_roles s ON s.oid = m.member
       WHERE s.rolname = 'service_role'
    `);
    for (const row of inherited) {
      const { rows: priv } = await admin.query(
        `SELECT has_table_privilege($1, 'pedago_demo_reset_approval', 'UPDATE') AS appr,
                has_table_privilege($1, 'pedago_demo_reset_ticket', 'INSERT') AS tix,
                has_function_privilege($1, 'pedago_issue_demo_history_reset_ticket()', 'EXECUTE') AS wrap`,
        [row.rolname],
      );
      assert.equal(priv[0].appr, false, `droit hérité via ${row.rolname}`);
      assert.equal(priv[0].tix, false, `droit hérité via ${row.rolname}`);
      assert.equal(priv[0].wrap, false, `droit hérité via ${row.rolname}`);
    }
    const { rows: defaults } = await admin.query(`
      SELECT defaclobjtype, defaclacl::text AS acl
        FROM pg_default_acl d
        JOIN pg_namespace n ON n.oid = d.defaclnamespace
       WHERE n.nspname = 'public'
    `);
    for (const row of defaults) {
      assert.doesNotMatch(
        row.acl || "",
        /service_role=/,
        `default privileges public ne doivent pas rouvrir service_role (${row.defaclobjtype})`,
      );
    }

    const repo2 = createPostgresRepository(runtimeUrl);
    try {
      await repo2.init();
    } finally {
      await repo2.pool.end().catch(() => {});
    }
    // 4. Redémarrage runtime.
    await assertServiceRoleResetIsolated(admin);

    const service = await admin.connect();
    try {
      await service.query("SET ROLE service_role");
      await assert.rejects(
        service.query(
          `INSERT INTO pedago_demo_reset_approval
             (singleton, system_identifier, database_name, database_oid, approved_by)
           VALUES (TRUE, 'forged', 'forged', 1, 'service_role')`,
        ),
        /permission denied/i,
      );
      await assert.rejects(
        service.query(`UPDATE pedago_demo_reset_approval SET database_name = 'forged' WHERE singleton IS TRUE`),
        /permission denied/i,
      );
      await assert.rejects(
        service.query(`DELETE FROM pedago_demo_reset_approval`),
        /permission denied/i,
      );
      await assert.rejects(
        service.query(`TRUNCATE pedago_demo_reset_approval`),
        /permission denied/i,
      );
      await assert.rejects(
        service.query(
          `INSERT INTO pedago_demo_reset_ticket
             (backend_pid, tx_id, system_identifier, database_name, database_oid)
           VALUES (pg_backend_pid(), pg_current_xact_id(), 'x', 'x', 1)`,
        ),
        /permission denied/i,
      );
      await assert.rejects(
        service.query(`SELECT public.pedago_issue_demo_history_reset_ticket()`),
        /permission denied/i,
      );
      await assert.rejects(
        service.query(`SELECT public.pedago_issue_demo_history_reset_ticket_inner()`),
        /permission denied/i,
      );
      await assert.rejects(
        service.query(`SELECT public.pedago_demo_history_reset_ticket_valid()`),
        /permission denied/i,
      );
      await service.query("SELECT count(*) FROM users");
    } finally {
      await service.query("RESET ROLE").catch(() => {});
      service.release();
    }

    const live = await approvalForPool(admin);
    await assert.rejects(
      runtime.query(`UPDATE pedago_demo_reset_approval SET database_name = 'forged' WHERE singleton IS TRUE`),
      /permission denied/i,
    );
    await seedNonEmptyHistory(runtime);
    await withDedicatedTx(runtime, async (client) => {
      await authorizePedagoHistoryTruncate(client, live);
      await client.query(
        "TRUNCATE pedago_validation_decisions, pedago_progress_events RESTART IDENTITY",
      );
    });
  } finally {
    await runtime.end();
    await admin.query(`REASSIGN OWNED BY ${roleName} TO CURRENT_USER`).catch(() => {});
    await admin.query(`DROP OWNED BY ${roleName}`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    await admin.end();
  }
});
