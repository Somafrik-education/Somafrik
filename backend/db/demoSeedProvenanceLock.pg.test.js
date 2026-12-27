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
let createdByTest = false;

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

// Exercise the reachable NOLOGIN role, not only the session's inherited ACL.
// The transactions are always rolled back, including the positive ticket case.
async function attackIndirect(runtime, label) {
  const before = await provenanceSnapshot(runtime);
  const client = await runtime.connect();
  try {
    // Ordinary insertions stay unmarked; create real unmarked witnesses that
    // predate the update transaction. A duplicate marked row would hide the bug.
    const school = (await client.query(
      "SELECT school_id FROM demo_seed_schools LIMIT 1",
    )).rows[0];
    const code = "USR-PROV-R7-" + crypto.randomBytes(4).toString("hex");
    const user = (await client.query(
      `INSERT INTO public.users (school_id, user_code, first_name, last_name, email, phone, role, status)
       VALUES ($1, $2, 'R7', 'Témoin', $3, '', 'TEACHER', 'active') RETURNING id`,
      [school.school_id, code, code.toLowerCase() + "@example.invalid"],
    )).rows[0];
    // Use an existing country and the same normal school creation path used by the seed.
    const foreignSchool = (await client.query(
      `INSERT INTO public.schools (country_id, school_code, login_code, short_code, name, status)
       SELECT country_id, 'CD-2026-9891', 'CD-R7A-26-991', 'R7A', 'Témoin R7 non démo', 'active'
       FROM public.schools WHERE id = $1 RETURNING id`,
      [school.school_id],
    )).rows[0];
    try {
      const marker = await client.query(
        `SELECT EXISTS (SELECT 1 FROM public.seed_account_provenance WHERE user_id = $1) AS account,
                EXISTS (SELECT 1 FROM public.demo_seed_schools WHERE school_id = $2) AS school`,
        [user.id, foreignSchool.id],
      );
      assert.deepEqual(marker.rows[0], { account: false, school: false }, label);
      const attempts = [
        ["TRUNCATE public.seed_account_provenance", []],
        ["TRUNCATE public.demo_seed_schools", []],
        ["TRUNCATE public.sessions", []],
        ["SELECT public.somafrik_wipe_demo_dataset()", []],
        ["SELECT public.somafrik_record_seed_account_provenance($1::uuid, 'forged')", [user.id]],
        ["SELECT public.somafrik_record_demo_seed_school($1::uuid, 'forged')", [foreignSchool.id]],
      ];
      for (const [sql, params] of attempts) {
        await client.query("BEGIN");
        try {
          await client.query("SET LOCAL ROLE somafrik_pedago_demo_reset");
          await expectDenied(client, sql, params, label + " sans ticket");
        } finally {
          await client.query("ROLLBACK");
        }
      }
      // A valid ticket still does not turn an UPDATE into an INSERT.
      for (const [sql, params] of attempts.slice(-2)) {
        await client.query("BEGIN");
        try {
          await client.query("SET LOCAL ROLE somafrik_pedago_demo_reset");
          await client.query("SELECT public.pedago_issue_demo_history_reset_ticket()");
          await client.query("RESET ROLE");
          await client.query("UPDATE public.users SET first_name = first_name WHERE id = $1", [user.id]);
          await client.query("UPDATE public.schools SET name = name WHERE id = $1", [foreignSchool.id]);
          const marked = await client.query(
            `SELECT EXISTS (SELECT 1 FROM public.seed_account_provenance WHERE user_id = $1) AS account,
                    EXISTS (SELECT 1 FROM public.demo_seed_schools WHERE school_id = $2) AS school`,
            [user.id, foreignSchool.id],
          );
          assert.deepEqual(marked.rows[0], { account: false, school: false }, label + " : ticket + UPDATE");
          await client.query("SET LOCAL ROLE somafrik_pedago_demo_reset");
          await expectDenied(client, sql, params, label + " : ticket puis UPDATE");
        } finally {
          await client.query("ROLLBACK");
        }
      }
      // No direct ACL even with an issued ticket.
      await client.query("BEGIN");
      try {
        await client.query("SET LOCAL ROLE somafrik_pedago_demo_reset");
        await client.query("SELECT public.pedago_issue_demo_history_reset_ticket()");
        await expectDenied(client, "TRUNCATE public.seed_account_provenance", [], label);
      } finally {
        await client.query("ROLLBACK");
      }
    } finally {
      await client.query("DELETE FROM public.users WHERE id = $1", [user.id]);
      await client.query("DELETE FROM public.schools WHERE id = $1", [foreignSchool.id]);
    }
  } finally {
    client.release();
  }
  assert.deepEqual(await provenanceSnapshot(runtime), before, label + " : provenance inchangée");
}

after(async () => {
  if (!createdByTest) return;
  await adminQuery(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
});

test("#1222 rév. 7 : provenance et purge sous rôles directs et indirects NOSUPERUSER", { skip }, async () => {
  assert.ok(["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(DATABASE_URL).hostname),
    "cluster de test local uniquement");
  const approvedCluster = process.env.SOMAFRIK_TEST_DISPOSABLE_CLUSTER_SYSTEM_IDENTIFIER;
  assert.ok(approvedCluster, "approbation indépendante du cluster jetable requise");
  const liveCluster = await adminQuery("SELECT system_identifier::text FROM pg_catalog.pg_control_system()");
  assert.equal(liveCluster.rows[0].system_identifier, approvedCluster, "cluster jetable approuvé");
  const existingDb = await adminQuery("SELECT 1 FROM pg_database WHERE datname = $1", [DB_NAME]);
  assert.equal(existingDb.rowCount, 0, "base homonyme existante : aucune suppression");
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

  await adminQuery(`CREATE DATABASE ${DB_NAME}`);
  createdByTest = true;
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
    const roleAcl = await admin.query(`
      SELECT pg_has_role('somafrik', 'somafrik_pedago_demo_reset', 'SET') AS runtime_set,
             pg_has_role('service_role', 'somafrik_pedago_demo_reset', 'SET') AS service_set,
             has_function_privilege('service_role','public.somafrik_wipe_demo_dataset()', 'EXECUTE') AS service_wipe,
             has_function_privilege('service_role','public.somafrik_capture_seed_insert()', 'EXECUTE') AS service_capture,
             has_function_privilege('somafrik_pedago_demo_reset','public.somafrik_record_seed_account_provenance(uuid,text)', 'EXECUTE') AS reset_writer,
             has_function_privilege('somafrik_pedago_demo_reset','public.somafrik_wipe_demo_dataset()', 'EXECUTE') AS reset_wipe
    `);
    assert.deepEqual(roleAcl.rows[0], { runtime_set: true, service_set: false, service_wipe: false,
      service_capture: false, reset_writer: false, reset_wipe: true });
    const rawTruncate = await admin.query(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
        AND has_table_privilege('somafrik_pedago_demo_reset', c.oid, 'TRUNCATE')
    `);
    assert.deepEqual(rawTruncate.rows, [], "aucun TRUNCATE brut pour le rôle de reset");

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
      await attackIndirect(runtime, "rôle reset après provision et lockdown");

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
      await expectDenied(service, "SELECT public.somafrik_wipe_demo_dataset()", [], "service_role : wipe");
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
    const totals = (await admin.query(`SELECT (SELECT count(*)::int FROM public.users) AS users,
      (SELECT count(*)::int FROM public.schools) AS schools`)).rows[0];
    assert.equal(afterReset.accounts, totals.users, "tous les comptes réellement insérés portent la provenance");
    assert.equal(afterReset.schools, totals.schools, "toutes les écoles réellement insérées portent la provenance");

    // Exact table-state rollback in the actual NOSUPERUSER path, not merely
    // the privileged fixture path used elsewhere in the baseline.
    const { runDemoResetTransaction } = require("../scripts/reset-demo-environment");
    const fingerprint = async () => {
      const tables = (await admin.query(`
        SELECT format('%I.%I', n.nspname, c.relname) AS ident
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname
      `)).rows;
      const state = {};
      for (const { ident } of tables) {
        state[ident] = (await admin.query(`SELECT count(*)::int AS n,
          md5(coalesce(string_agg(to_jsonb(t)::text, '|' ORDER BY to_jsonb(t)::text), '')) AS digest
          FROM ${ident} t`)).rows[0];
      }
      return state;
    };
    const prior = await fingerprint();
    for (const at of ["purge", "seed", "validation"]) {
      await assert.rejects(runDemoResetTransaction({
        databaseUrl: runtimeUrl(),
        approval: { systemIdentifier: live.system_identifier, database: live.database_name, databaseOid: live.database_oid },
        internalSeedPin: "CI_DEMO_RESET_TEST_VALUE_1234567890",
        log: () => {},
        hooks: { afterStep: async (step) => { if (step === at) throw new Error("R7_ROLLBACK:" + at); } },
      }), new RegExp("R7_ROLLBACK:" + at));
      assert.deepEqual(await fingerprint(), prior, "rollback NOSUPERUSER : " + at);
    }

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
      await attackIndirect(runtimeAgain, "rôle reset après redémarrage");
    } finally {
      await runtimeAgain.end();
    }
  } finally {
    await admin.end();
  }
});

