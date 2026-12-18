"use strict";

/**
 * SECURITY-TENANT-01 / #1222 rév. 6 — contre-épreuves PostgreSQL 16 NOSUPERUSER.
 *
 * Après bootstrap, provisionnement, lockdown privilégié et redémarrage runtime :
 * somafrik et service_role ne fabriquent ni ne modifient une provenance,
 * ne désactivent pas les triggers et ne remplacent pas la fonction de garde.
 * Les lectures restent possibles. demo:reset reste le canal de purge.
 */

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { Pool } = require("pg");
const { createPostgresRepository } = require("./repositoryFactory");
const { applySupabaseDataApiLockdown } = require("./supabaseDataApiLockdown");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent";
const DB_NAME = "somafrik_provenance_lock_it";
const RUNTIME = "somafrik";
const BACKEND = path.join(__dirname, "..");
let runtimePassword = "";

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function databaseUrlUser() {
  return decodeURIComponent(new URL(DATABASE_URL).username || "");
}

function databaseUrlPassword() {
  const password = new URL(DATABASE_URL).password;
  return password ? decodeURIComponent(password) : "";
}

function withDatabase(url, name, user, password) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  if (user) parsed.username = user;
  if (password) parsed.password = password;
  return parsed.toString();
}

function adminUrl(name = "postgres") {
  return withDatabase(DATABASE_URL, name);
}

function runtimeUrl() {
  return withDatabase(DATABASE_URL, DB_NAME, RUNTIME, runtimePassword);
}

async function prepareRuntimeLogin() {
  if (databaseUrlUser() === RUNTIME) {
    runtimePassword = databaseUrlPassword();
    assert.ok(runtimePassword, "mot de passe du rôle runtime absent de DATABASE_URL");
    return;
  }

  runtimePassword = crypto.randomBytes(24).toString("hex");
  const admin = new Pool({ connectionString: adminUrl(), max: 1 });
  try {
    const me = await admin.query(`
      SELECT current_setting('is_superuser') AS super, rolcreaterole
        FROM pg_roles
       WHERE rolname = current_user
    `);
    const existing = await admin.query(`SELECT rolsuper FROM pg_roles WHERE rolname = $1`, [RUNTIME]);
    if (!existing.rowCount) {
      assert.ok(
        me.rows[0].super === "on" || me.rows[0].rolcreaterole,
        "rôle runtime somafrik absent et CREATE ROLE impossible",
      );
      await admin.query(
        `CREATE ROLE ${RUNTIME} LOGIN PASSWORD ${sqlLiteral(runtimePassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE`,
      );
    } else {
      assert.equal(existing.rows[0].rolsuper, false, "somafrik doit rester NOSUPERUSER");
      assert.equal(me.rows[0].super, "on", "ALTER ROLE somafrik exige un administrateur du cluster de test");
      await admin.query(`ALTER ROLE ${RUNTIME} LOGIN PASSWORD ${sqlLiteral(runtimePassword)}`);
    }
    await admin.query(`GRANT CONNECT ON DATABASE postgres TO ${RUNTIME}`);
  } finally {
    await admin.end();
  }
}

async function adminQuery(text, params) {
  const pool = new Pool({ connectionString: adminUrl(), max: 1 });
  try {
    return await pool.query(text, params);
  } finally {
    await pool.end();
  }
}

function runCli(script, args, env) {
  const result = spawnSync(process.execPath, [path.join(BACKEND, "scripts", script), ...args], {
    cwd: path.join(BACKEND, ".."),
    env,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 32,
  });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

async function identity(pool) {
  const { rows } = await pool.query(`
    SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,
           current_database() AS database_name,
           (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid
  `);
  return rows[0];
}

async function provenanceSnapshot(pool) {
  const { rows } = await pool.query(`
    SELECT (SELECT count(*)::int FROM demo_seed_database) AS markers,
           (SELECT count(*)::int FROM demo_seed_schools) AS schools,
           (SELECT count(*)::int FROM seed_account_provenance) AS accounts,
           (SELECT md5(coalesce(string_agg(system_identifier || database_name || database_oid::text || source, ',' ORDER BY singleton), ''))
              FROM demo_seed_database) AS marker_digest,
           (SELECT md5(coalesce(string_agg(school_id::text || source, ',' ORDER BY school_id), ''))
              FROM demo_seed_schools) AS school_digest,
           (SELECT md5(coalesce(string_agg(user_id::text || source, ',' ORDER BY user_id), ''))
              FROM seed_account_provenance) AS account_digest
  `);
  return rows[0];
}

async function expectDenied(queryable, sql, params, label) {
  await assert.rejects(
    () => queryable.query(sql, params),
    (error) => /permission denied|must be owner|SEED_PROVENANCE_WRITE_FORBIDDEN|42501/i.test(`${error.code} ${error.message}`),
    label,
  );
}

async function attackProvenance(pool, label) {
  const before = await provenanceSnapshot(pool);
  const school = (await pool.query("SELECT school_id FROM demo_seed_schools LIMIT 1")).rows[0];
  const account = (await pool.query("SELECT user_id FROM seed_account_provenance LIMIT 1")).rows[0];
  assert.ok(school && account, `${label} : provenance lisible`);

  await expectDenied(pool, "INSERT INTO demo_seed_schools (school_id, source) VALUES ($1, 'forged')", [school.school_id], `${label} insert school`);
  await expectDenied(pool, "UPDATE demo_seed_schools SET source = 'forged'", [], `${label} update school`);
  await expectDenied(pool, "DELETE FROM demo_seed_schools", [], `${label} delete school`);
  await expectDenied(pool, "TRUNCATE demo_seed_schools", [], `${label} truncate school`);
  await expectDenied(pool, "INSERT INTO seed_account_provenance (user_id, source) VALUES ($1, 'forged')", [account.user_id], `${label} insert account`);
  await expectDenied(pool, "UPDATE seed_account_provenance SET source = 'forged'", [], `${label} update account`);
  await expectDenied(pool, "DELETE FROM seed_account_provenance", [], `${label} delete account`);
  await expectDenied(pool, "UPDATE demo_seed_database SET source = 'forged'", [], `${label} update marker`);
  await expectDenied(pool, "DELETE FROM demo_seed_database", [], `${label} delete marker`);
  await expectDenied(pool, "TRUNCATE demo_seed_database", [], `${label} truncate marker`);
  await expectDenied(
    pool,
    "SELECT public.somafrik_record_demo_seed_school($1::uuid, 'forged')",
    [school.school_id],
    `${label} writer school`,
  );
  await expectDenied(
    pool,
    "SELECT public.somafrik_record_seed_account_provenance($1::uuid, 'forged')",
    [account.user_id],
    `${label} writer account`,
  );
  await expectDenied(pool, "SELECT public.somafrik_record_demo_seed_database('forged')", [], `${label} writer marker`);
  await expectDenied(pool, "ALTER TABLE demo_seed_schools DISABLE TRIGGER trg_demo_seed_schools_write_guard", [], `${label} disable trigger`);
  await expectDenied(pool, "DROP TRIGGER trg_demo_seed_schools_write_guard ON demo_seed_schools", [], `${label} drop trigger`);
  await expectDenied(
    pool,
    `CREATE OR REPLACE FUNCTION somafrik_seed_provenance_write_guard() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RETURN NEW; END $fn$`,
    [],
    `${label} replace guard`,
  );
  await expectDenied(pool, "ALTER TABLE demo_seed_schools OWNER TO CURRENT_USER", [], `${label} take ownership`);
  await expectDenied(pool, "ALTER FUNCTION somafrik_seed_provenance_write_guard() OWNER TO CURRENT_USER", [], `${label} take guard`);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('somafrik.seed_writer', 'on', true)");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('somafrik:security-tenant-01:demo-seed', 0))");
    await expectDenied(
      client,
      "INSERT INTO demo_seed_schools (school_id, source) VALUES ($1, 'forged')",
      [school.school_id],
      `${label} GUC and lock`,
    );
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }

  assert.deepEqual(await provenanceSnapshot(pool), before, `${label} : provenance inchangée`);
}

after(async () => {
  if (skip) return;
  await adminQuery(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`).catch(() => {});
});

test("#1222 rév. 6 : somafrik et service_role NOSUPERUSER ne fabriquent pas la provenance", { skip }, async () => {
  await prepareRuntimeLogin();
  const runtimeLogin = new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres", RUNTIME, runtimePassword), max: 1 });
  try {
    const who = await runtimeLogin.query(
      "SELECT current_user AS u, current_setting('is_superuser') AS super, rolcreaterole FROM pg_roles WHERE rolname = current_user",
    );
    assert.equal(who.rows[0].u, RUNTIME);
    assert.equal(who.rows[0].super, "off");
    assert.equal(who.rows[0].rolcreaterole, false);
  } finally {
    await runtimeLogin.end();
  }

  await adminQuery(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await adminQuery(`CREATE DATABASE ${DB_NAME}`);
  const setup = new Pool({ connectionString: adminUrl(DB_NAME), max: 1 });
  try {
    await setup.query(`
      DO $roles$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
          CREATE ROLE service_role NOLOGIN BYPASSRLS;
        END IF;
      END
      $roles$;
    `);
    await setup.query(`GRANT CONNECT, CREATE ON DATABASE ${DB_NAME} TO ${RUNTIME}`);
    await setup.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${RUNTIME}`);
    await setup.query(`GRANT CONNECT ON DATABASE ${DB_NAME} TO service_role`);
    await setup.query("GRANT USAGE ON SCHEMA public TO service_role");
  } finally {
    await setup.end();
  }

  const adminPrep = new Pool({ connectionString: adminUrl(DB_NAME), max: 1 });
  let live;
  try {
    live = await identity(adminPrep);
  } finally {
    await adminPrep.end();
  }
  const endpointHost = new URL(DATABASE_URL).hostname.replace(/^\[|\]$/g, "");
  const approvedTarget = `${endpointHost}:${new URL(DATABASE_URL).port || "5432"}/${DB_NAME}`;
  const savedSeedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    SOMAFRIK_DEMO_SEED_AUTHORIZED: process.env.SOMAFRIK_DEMO_SEED_AUTHORIZED,
    SOMAFRIK_SKIP_DEMO_SEED: process.env.SOMAFRIK_SKIP_DEMO_SEED,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: process.env.SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: process.env.SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: process.env.SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID,
  };
  Object.assign(process.env, {
    NODE_ENV: "test",
    SOMAFRIK_DEMO_SEED_AUTHORIZED: "true",
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: approvedTarget,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: live.system_identifier,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: live.database_oid,
  });
  delete process.env.SOMAFRIK_SKIP_DEMO_SEED;
  const boot = createPostgresRepository(runtimeUrl());
  try {
    await boot.init();
  } finally {
    await boot.pool.end().catch(() => {});
    for (const [key, value] of Object.entries(savedSeedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const admin = new Pool({ connectionString: adminUrl(DB_NAME), max: 2 });
  try {

    const provisioned = runCli("provision-pedago-demo-reset-role.js", [], {
      ...process.env,
      DATABASE_URL: adminUrl(DB_NAME),
      SOMAFRIK_DEMO_RESET_PG_GRANTEE: RUNTIME,
    });
    assert.equal(provisioned.status, 0, provisioned.output.slice(-1200));

    await applySupabaseDataApiLockdown(admin);

    const owners = await admin.query(`
      SELECT c.relname, pg_get_userbyid(c.relowner) AS owner
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname IN ('demo_seed_database', 'demo_seed_schools', 'seed_account_provenance')
    `);
    for (const row of owners.rows) {
      assert.equal(row.owner, "somafrik_pedago_reset_owner", row.relname);
    }

    const runtime = new Pool({ connectionString: runtimeUrl(), max: 2 });
    try {
      const session = await runtime.query("SELECT current_user AS u, current_setting('is_superuser') AS super");
      assert.equal(session.rows[0].u, RUNTIME);
      assert.equal(session.rows[0].super, "off");
      await attackProvenance(runtime, "somafrik après provision et lockdown");

      const privileges = await admin.query(`
        SELECT has_table_privilege('somafrik', 'demo_seed_schools', 'SELECT') AS runtime_select,
               has_table_privilege('somafrik', 'demo_seed_schools', 'INSERT') AS runtime_insert,
               has_table_privilege('somafrik', 'demo_seed_schools', 'UPDATE') AS runtime_update,
               has_table_privilege('somafrik', 'demo_seed_schools', 'DELETE') AS runtime_delete,
               has_table_privilege('somafrik', 'demo_seed_schools', 'TRUNCATE') AS runtime_truncate,
               has_function_privilege('somafrik', 'somafrik_record_demo_seed_school(uuid,text)', 'EXECUTE') AS runtime_exec,
               has_table_privilege('service_role', 'demo_seed_schools', 'SELECT') AS service_select,
               has_table_privilege('service_role', 'demo_seed_schools', 'INSERT') AS service_insert,
               has_table_privilege('service_role', 'demo_seed_schools', 'UPDATE') AS service_update,
               has_table_privilege('service_role', 'demo_seed_schools', 'DELETE') AS service_delete,
               has_table_privilege('service_role', 'demo_seed_schools', 'TRUNCATE') AS service_truncate,
               has_function_privilege('service_role', 'somafrik_record_demo_seed_school(uuid,text)', 'EXECUTE') AS service_exec
      `);
      assert.deepEqual(privileges.rows[0], {
        runtime_select: true,
        runtime_insert: false,
        runtime_update: false,
        runtime_delete: false,
        runtime_truncate: false,
        runtime_exec: false,
        service_select: true,
        service_insert: false,
        service_update: false,
        service_delete: false,
        service_truncate: false,
        service_exec: false,
      });
    } finally {
      await runtime.end();
    }

    const service = await admin.connect();
    try {
      await service.query("SET ROLE service_role");
      const asService = {
        query: (sql, params) => service.query(sql, params),
        connect: async () => service,
      };
      // Le client service_role partage la connexion SET ROLE : les attaques restent sous ce rôle.
      await attackProvenance(
        {
          query: (sql, params) => service.query(sql, params),
          connect: async () => ({
            query: (sql, params) => service.query(sql, params),
            release() {},
          }),
        },
        "service_role après provision et lockdown",
      );
      void asService;
      await service.query("SELECT count(*) FROM demo_seed_database");
    } finally {
      await service.query("RESET ROLE").catch(() => {});
      service.release();
    }

    const beforeFresh = await provenanceSnapshot(admin);
    const fresh = runCli("seed-platform-bulk.js", ["--fresh"], {
      ...process.env,
      DATABASE_URL: runtimeUrl(),
      APP_ENV: "demo",
      NODE_ENV: "test",
      SOMAFRIK_SKIP_DEMO_SEED: "true",
      SOMAFRIK_DEMO_RESET_CONFIRM: "RESET_DEMO_DATA",
      SOMAFRIK_DEMO_DATABASE_URL_MARKER: DB_NAME,
      SOMAFRIK_DEMO_RESET_AUTHORIZED: "true",
      SOMAFRIK_DEMO_RESET_APPROVED_TARGET: approvedTarget,
      SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: live.system_identifier,
      SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: live.database_oid,
    });
    assert.notEqual(fresh.status, 0);
    assert.match(fresh.output, /seed-platform-bulk --fresh refusé|DEMO_RESET_NOT_ATOMIC/);
    assert.deepEqual(await provenanceSnapshot(admin), beforeFresh, "--fresh refusé : provenance inchangée");

    const reset = runCli("reset-demo-environment.js", [], {
      ...process.env,
      DATABASE_URL: runtimeUrl(),
      APP_ENV: "demo",
      NODE_ENV: "test",
      SOMAFRIK_SKIP_DEMO_SEED: "true",
      SOMAFRIK_DEMO_RESET_CONFIRM: "RESET_DEMO_DATA",
      SOMAFRIK_DEMO_DATABASE_URL_MARKER: DB_NAME,
      SOMAFRIK_DEMO_RESET_AUTHORIZED: "true",
      SOMAFRIK_DEMO_RESET_APPROVED_TARGET: approvedTarget,
      SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: live.system_identifier,
      SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: live.database_oid,
      DEMO_INTERNAL_SEED_PIN: "CI_DEMO_RESET_TEST_VALUE_1234567890",
    });
    assert.equal(reset.status, 0, reset.output.slice(-2000));
    const afterReset = await provenanceSnapshot(admin);
    assert.equal(afterReset.markers, 1);
    assert.ok(afterReset.schools > 0);
    assert.ok(afterReset.accounts > 0);

    const restartEnv = {
      NODE_ENV: process.env.NODE_ENV,
      SOMAFRIK_DEMO_SEED_AUTHORIZED: process.env.SOMAFRIK_DEMO_SEED_AUTHORIZED,
      SOMAFRIK_SKIP_DEMO_SEED: process.env.SOMAFRIK_SKIP_DEMO_SEED,
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: process.env.SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET,
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: process.env.SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER,
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: process.env.SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID,
    };
    Object.assign(process.env, {
      NODE_ENV: "test",
      SOMAFRIK_DEMO_SEED_AUTHORIZED: "true",
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: approvedTarget,
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: live.system_identifier,
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: live.database_oid,
    });
    process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
    const restarted = createPostgresRepository(runtimeUrl());
    try {
      await restarted.init();
    } finally {
      await restarted.pool.end().catch(() => {});
      for (const [key, value] of Object.entries(restartEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    await applySupabaseDataApiLockdown(admin);

    const runtimeAgain = new Pool({ connectionString: runtimeUrl(), max: 2 });
    try {
      await attackProvenance(runtimeAgain, "somafrik après redémarrage runtime");
    } finally {
      await runtimeAgain.end();
    }
  } finally {
    await admin.end();
  }
});
