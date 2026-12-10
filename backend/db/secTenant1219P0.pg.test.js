"use strict";

/**
 * SECURITY-TENANT-01 / #1219 (P0) — preuves PostgreSQL réelles, bases jetables locales.
 *
 * Couvre le seed du boot (PostgresRepository#init → runDemoSeedTransaction : U1–U6 et
 * ensureSeededUserRoles) et les points d'entrée CLI réels (seed-platform-bulk U7–U9,
 * migrate-test-data U10–U11, fix-student-pins U12) :
 *   - politique : seed refusé par défaut, autorisation explicite, interdit en production ou
 *     avec SOMAFRIK_SKIP_DEMO_SEED=true même autorisé ; une base vierge ne suffit pas ;
 *   - T0 / T1 / T2 (#1220) rejoués : aucune écriture hors établissement démo ;
 *   - collisions de user_code (établissement, plateforme school_id NULL, provenance absente,
 *     rôle différent) : refus, aucun compte existant modifié (établissement, rôle, PIN, mot de
 *     passe, e-mail, téléphone, statut) ; user_roles limité aux comptes du seed ;
 *   - marqueur démo protégé en écriture hors transaction de seed ;
 *   - atomicité (empreinte de toutes les tables), idempotence, concurrence sous verrou ;
 *   - CLI réels lancés en sous-processus.
 * Données 100 % fictives. Garde : DATABASE_URL doit viser une instance locale.
 */

const test = require("node:test");
const { before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");
const { Pool } = require("pg");
const { createPostgresRepository } = require("./repositoryFactory");
const {
  DEMO_DATABASE_NOT_DEMO,
  DEMO_RESET_TARGET_REFUSED,
  DEMO_SEED_SCHEMA_INVALID,
  TENANT_SEED_PLATFORM_ROLE_REFUSED,
  TENANT_SEED_SCHOOL_NOT_DEMO,
  TENANT_SEED_USER_CODE_COLLISION,
  openDemoSeedScope,
  upsertSeedUser,
} = require("./demoSeedProvenance");
const { shouldWriteDemoSeedToPostgres, assertDemoSeedCliAllowed } = require("../lib/demoSeedPolicy");
const seedData = require("../data");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent (exécuter via npm run test:backend-baseline:pg)";
const DB_PREFIX = "somafrik_tenant_p0_it";
const BACKEND = path.join(__dirname, "..");
const SEED_ENV_KEYS = ["NODE_ENV", "SOMAFRIK_SKIP_DEMO_SEED", "SOMAFRIK_DEMO_SEED_AUTHORIZED"];
const RESET_ENV_KEYS = [
  "APP_ENV",
  "SOMAFRIK_DEMO_RESET_CONFIRM",
  "SOMAFRIK_DEMO_DATABASE_URL_MARKER",
  "SOMAFRIK_DEMO_RESET_AUTHORIZED",
  "SOMAFRIK_DEMO_RESET_APPROVED_TARGET",
  "SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER",
  "DEMO_INTERNAL_SEED_PIN",
];

const created = [];
const pools = new Map();

function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

function pool(name) {
  if (!pools.has(name)) pools.set(name, new Pool({ connectionString: withDatabase(DATABASE_URL, name), max: 4 }));
  return pools.get(name);
}

async function sql(name, text, params) {
  return (await pool(name).query(text, params)).rows;
}

async function one(name, text, params) {
  return (await sql(name, text, params))[0];
}

async function adminQuery(text) {
  const admin = new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres"), max: 1 });
  try {
    return await admin.query(text);
  } finally {
    await admin.end();
  }
}

function dbName(suffix) {
  const name = `${DB_PREFIX}_${suffix}`;
  assert.match(name, /^somafrik_tenant_p0_it_[a-z0-9_]+$/);
  return name;
}

async function createDatabase(suffix, template = null) {
  const name = dbName(suffix);
  if (pools.has(name)) {
    await pools.get(name).end().catch(() => {});
    pools.delete(name);
  }
  await adminQuery(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await adminQuery(`CREATE DATABASE ${name}${template ? ` TEMPLATE ${template}` : ""}`);
  if (!created.includes(name)) created.push(name);
  return name;
}

/** Démarrage réel de l'API (init) avec un environnement de seed donné. Renvoie l'erreur ou null. */
async function boot(name, env) {
  const saved = Object.fromEntries(SEED_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of SEED_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  const repo = createPostgresRepository(withDatabase(DATABASE_URL, name));
  try {
    await repo.init();
    return null;
  } catch (error) {
    return error;
  } finally {
    await repo.pool.end().catch(() => {});
    for (const key of SEED_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

/** Seed démo seul (même code que le boot), sans rejouer le boot canonique. */
async function runSeed(name) {
  const repo = createPostgresRepository(withDatabase(DATABASE_URL, name));
  try {
    await repo.runDemoSeedTransaction();
    return null;
  } catch (error) {
    return error;
  } finally {
    await repo.pool.end().catch(() => {});
  }
}

const AUTHORIZED = { NODE_ENV: "test", SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" };

/**
 * Empreinte de toutes les tables du schéma public (contenu complet). Les deux tables de
 * provenance sont incluses par leur contenu seulement (leur création paresseuse, vide, dans une
 * transaction de seed autorisée n'est pas une écriture de données).
 */
async function digest(name) {
  const tables = await sql(
    name,
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public'
       AND tablename NOT IN ('demo_seed_schools', 'seed_account_provenance')
     ORDER BY tablename`,
  );
  const tracked = await provenanceTables(name);
  const markers = tracked.schools
    ? (await one(name, "SELECT (SELECT count(*) FROM demo_seed_schools) + (SELECT count(*) FROM seed_account_provenance) AS n")).n
    : "0";
  const parts = [];
  for (const { tablename } of tables) {
    const row = await one(
      name,
      `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM public.${tablename} t`,
    );
    parts.push(`${tablename}:${row.h}`);
  }
  if (tracked.schools) {
    parts.push(`markers:${(await one(name, "SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM (SELECT school_id::text AS t FROM demo_seed_schools UNION ALL SELECT user_id::text FROM seed_account_provenance) z")).h}`);
  }
  parts.push(`marker_rows:${markers}`);
  return parts.join(",");
}

async function provenanceTables(name) {
  return one(
    name,
    `SELECT to_regclass('public.demo_seed_schools') IS NOT NULL AS schools,
            to_regclass('public.seed_account_provenance') IS NOT NULL AS accounts,
            to_regclass('public.demo_seed_database') IS NOT NULL AS database_marker,
            EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'somafrik_seed_provenance_write_guard') AS guard`,
  );
}

const NO_PROVENANCE_OBJECTS = { schools: false, accounts: false, database_marker: false, guard: false };

async function fictiveCountryAndSchool(name, { schoolCode = "SCH-P0FICTIFB0001", login = "ZZ-FX-26-911" } = {}) {
  const country = await one(
    name,
    `INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('Pays fictif','ZZ','+000','XXX')
     ON CONFLICT (iso_code) DO UPDATE SET iso_code = EXCLUDED.iso_code RETURNING id`,
  );
  return one(
    name,
    `INSERT INTO schools (country_id, school_code, login_code, short_code, name, status)
     VALUES ($1, $2, $3, 'FXP', 'École fictive non démo', 'active') RETURNING id, school_code`,
    [country.id, schoolCode, login],
  );
}

async function fictiveUser(name, { schoolId, code, role = "TEACHER" }) {
  return one(
    name,
    `INSERT INTO users (school_id, user_code, first_name, last_name, email, phone, password_hash, pin_hash, role, status)
     VALUES ($1, $2::text, 'UtilFictif', $2::text, lower($2::text) || '-fictif@example.invalid', '+000-' || $2::text, 'hash-fictif', 'pin-fictif', $3, 'active')
     RETURNING id`,
    [schoolId, code, role],
  );
}

/** Le compte fictif n'a pas bougé (établissement, rôle, secrets, e-mail, téléphone, statut). */
async function assertUserIntact(name, code, { schoolId, role }) {
  const row = await one(
    name,
    `SELECT school_id, role, pin_hash, password_hash, email, phone, status,
            (SELECT count(*)::int FROM user_roles r WHERE r.user_id = u.id) AS roles
     FROM users u WHERE user_code = $1`,
    [code],
  );
  assert.ok(row, `${code} doit exister`);
  assert.equal(row.school_id ?? null, schoolId ?? null, `${code} : établissement préservé`);
  assert.equal(row.role, role, `${code} : rôle préservé`);
  assert.equal(row.pin_hash, "pin-fictif", `${code} : PIN préservé`);
  assert.equal(row.password_hash, "hash-fictif", `${code} : mot de passe préservé`);
  assert.equal(row.email, `${code.toLowerCase()}-fictif@example.invalid`, `${code} : e-mail préservé`);
  assert.equal(row.phone, `+000-${code}`, `${code} : téléphone préservé`);
  assert.equal(row.status, "active", `${code} : statut préservé`);
}

/**
 * Contre-témoin : le boot canonique écrit ses propres données hors seed (catalogue des rôles,
 * backfill user_roles, référentiels). On compare donc la base démarrée avec `env` à une copie
 * identique démarrée avec SOMAFRIK_SKIP_DEMO_SEED=true : toute différence est due au seed.
 */
async function bootVersusControl(name, env) {
  await releasePool(name);
  const control = await createDatabase(`${name.slice(DB_PREFIX.length + 1)}_ctl`, name);
  assert.equal(await boot(control, { NODE_ENV: "test", SOMAFRIK_SKIP_DEMO_SEED: "true" }), null, "boot témoin");
  const error = await boot(name, env);
  return { error, seeded: await seedFootprint(name), control: await seedFootprint(control) };
}

/**
 * Projection déterministe de tout ce que le seed peut écrire (sans id ni horodatage générés
 * par le boot canonique) : comptes et leurs secrets / coordonnées, rôles, établissements,
 * pays, abonnements, données scolaires par établissement, marqueurs.
 */
async function seedFootprint(name) {
  const tables = await provenanceTables(name);
  const markers = tables.schools
    ? (await one(name, "SELECT (SELECT count(*) FROM demo_seed_schools) + (SELECT count(*) FROM seed_account_provenance) AS n")).n
    : "0";
  const row = await one(
    name,
    `SELECT
       (SELECT md5(coalesce(string_agg(concat_ws('|', u.user_code, s.school_code, u.role, u.email, u.phone, u.pin_hash,
                 u.password_hash, u.status, u.first_name, u.last_name), ',' ORDER BY u.user_code), ''))
          FROM users u LEFT JOIN schools s ON s.id = u.school_id) AS users,
       (SELECT md5(coalesce(string_agg(concat_ws('|', u.user_code, s.school_code, r.role_key, r.status), ','
                 ORDER BY u.user_code, r.role_key, s.school_code), ''))
          FROM user_roles r JOIN users u ON u.id = r.user_id LEFT JOIN schools s ON s.id = r.school_id) AS user_roles,
       (SELECT md5(coalesce(string_agg(concat_ws('|', s.school_code, s.name, s.status, c.iso_code), ',' ORDER BY s.school_code), ''))
          FROM schools s LEFT JOIN countries c ON c.id = s.country_id) AS schools,
       (SELECT md5(coalesce(string_agg(concat_ws('|', iso_code, name, phone_code, currency, is_active), ',' ORDER BY iso_code), ''))
          FROM countries) AS countries,
       (SELECT count(*) FROM subscriptions) AS subscriptions,
       (SELECT count(*) FROM classes) + (SELECT count(*) FROM students) + (SELECT count(*) FROM teachers)
         + (SELECT count(*) FROM enrollments) + (SELECT count(*) FROM exams) + (SELECT count(*) FROM grades) AS school_rows`,
  );
  return { ...row, markers: String(markers) };
}

let schemaTemplate = null;
let seededTemplate = null;

before(async () => {
  if (skip) return;
  const host = new URL(DATABASE_URL).hostname;
  assert.ok(["localhost", "127.0.0.1", "::1", "[::1]"].includes(host), `DATABASE_URL doit viser localhost (reçu ${host})`);
  // Schéma canonique seul (seed refusé : aucune autorisation).
  schemaTemplate = await createDatabase("tpl_schema");
  assert.equal(await boot(schemaTemplate, { NODE_ENV: "test" }), null);
  for (const p of pools.values()) await p.end().catch(() => {});
  pools.clear();
  // Base démo de référence : seed autorisé sur base vierge.
  seededTemplate = await createDatabase("tpl_seeded");
  assert.equal(await boot(seededTemplate, AUTHORIZED), null);
  for (const p of pools.values()) await p.end().catch(() => {});
  pools.clear();
});

after(async () => {
  for (const p of pools.values()) await p.end().catch(() => {});
  for (const name of created) {
    assert.match(name, /^somafrik_tenant_p0_it_[a-z0-9_]+$/);
    await adminQuery(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => {});
  }
});

test("#1219 politique : seed PostgreSQL refusé par défaut, autorisation explicite, jamais en production ni avec SKIP", () => {
  assert.equal(shouldWriteDemoSeedToPostgres({}), false, "aucune variable : refus");
  assert.equal(shouldWriteDemoSeedToPostgres({ NODE_ENV: "development" }), false);
  assert.equal(shouldWriteDemoSeedToPostgres({ NODE_ENV: "test", SOMAFRIK_SKIP_DEMO_SEED: "false" }), false);
  assert.equal(shouldWriteDemoSeedToPostgres({ SOMAFRIK_DEMO_SEED_AUTHORIZED: "1" }), false, "valeur exacte true exigée");
  assert.equal(shouldWriteDemoSeedToPostgres({ SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }), true);
  assert.equal(
    shouldWriteDemoSeedToPostgres({ NODE_ENV: "production", SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }),
    false,
    "production : refus même autorisé",
  );
  assert.equal(
    shouldWriteDemoSeedToPostgres({ SOMAFRIK_SKIP_DEMO_SEED: "true", SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }),
    false,
    "SKIP=true : refus même autorisé",
  );
  assert.throws(() => assertDemoSeedCliAllowed({}), { code: "DEMO_SEED_NOT_AUTHORIZED" });
  assert.throws(
    () => assertDemoSeedCliAllowed({ NODE_ENV: "production", SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }),
    { code: "DEMO_SEED_NOT_AUTHORIZED" },
  );
  // Le canal reset Démo exige ses propres gardes, sans repli sur le canal général :
  // APP_ENV + confirmation + sous-chaîne d'URL ne suffisent plus (arbitrage CTO 7582347981).
  const legacyReset = {
    APP_ENV: "demo",
    SOMAFRIK_SKIP_DEMO_SEED: "true",
    SOMAFRIK_DEMO_RESET_CONFIRM: "RESET_DEMO_DATA",
    DATABASE_URL: "postgresql://localhost:5432/somafrik_demo",
    SOMAFRIK_DEMO_DATABASE_URL_MARKER: "somafrik_demo",
    SOMAFRIK_DEMO_SEED_AUTHORIZED: "true",
  };
  assert.throws(() => assertDemoSeedCliAllowed(legacyReset, { demoReset: true }), {
    code: "DEMO_RESET_NOT_AUTHORIZED",
  });
});

test("#1219 T0 : base vierge + aucune autorisation / SKIP / production → aucune écriture de seed", { skip }, async () => {
  const cases = [
    {},
    { NODE_ENV: "test" },
    { SOMAFRIK_SKIP_DEMO_SEED: "true" },
    { NODE_ENV: "production", SOMAFRIK_SKIP_DEMO_SEED: "true" },
    { SOMAFRIK_SKIP_DEMO_SEED: "true", SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" },
  ];
  for (const [index, env] of cases.entries()) {
    const name = await createDatabase(`t0_${index}`, schemaTemplate);
    const school = await fictiveCountryAndSchool(name);
    await fictiveUser(name, { schoolId: school.id, code: "USR-2026-000002" });
    const result = await bootVersusControl(name, env);
    assert.equal(result.error, null, `boot ${JSON.stringify(env)}`);
    assert.deepEqual(result.seeded, result.control, `aucune écriture de seed pour ${JSON.stringify(env)}`);
    assert.deepEqual(await provenanceTables(name), NO_PROVENANCE_OBJECTS, "aucun DDL sur base non qualifiée");
    await assertUserIntact(name, "USR-2026-000002", { schoolId: school.id, role: "TEACHER" });
  }
  // Base vierge, sans autorisation : toujours aucun seed (la virginité n'autorise rien).
  const virgin = await createDatabase("t0_virgin", schemaTemplate);
  assert.equal(await boot(virgin, { NODE_ENV: "development" }), null);
  assert.equal((await one(virgin, "SELECT count(*)::int AS n FROM users")).n, 0);
  assert.equal((await one(virgin, "SELECT count(*)::int AS n FROM schools")).n, 0);
});

test("#1219 T1 : comptes étrangers aux user_code du seed, seed autorisé → aucun compte modifié ni promu", { skip }, async () => {
  const name = await createDatabase("t1", schemaTemplate);
  const school = await fictiveCountryAndSchool(name);
  for (const code of ["USR-2026-000001", "USR-2026-000002", "USR-2026-000004", "USR-FICTIF-TEMOIN"]) {
    await fictiveUser(name, { schoolId: school.id, code });
  }
  const result = await bootVersusControl(name, AUTHORIZED);
  assert.equal(result.error, null);
  assert.deepEqual(result.seeded, result.control, "base non vierge non marquée : aucune écriture de seed");
  assert.deepEqual(await provenanceTables(name), NO_PROVENANCE_OBJECTS, "aucun DDL sur base non qualifiée");
  for (const code of ["USR-2026-000001", "USR-2026-000002", "USR-2026-000004", "USR-FICTIF-TEMOIN"]) {
    await assertUserIntact(name, code, { schoolId: school.id, role: "TEACHER" });
  }
  const promoted = await one(
    name,
    `SELECT count(*)::int AS n FROM user_roles WHERE role_key IN ('SUPER_ADMIN', 'SCHOOL_ADMIN', 'COUNTRY_ADMIN')`,
  );
  assert.equal(promoted.n, 0, "aucun rôle privilégié attribué");
});

test("#1219 T2 : établissement existant au school_code de la démo (CD-2026-0001) → jamais marqué, aucun compte injecté", { skip }, async () => {
  const name = await createDatabase("t2", schemaTemplate);
  const school = await fictiveCountryAndSchool(name, { schoolCode: seedData.school.code, login: "ZZ-FX-26-912" });
  const result = await bootVersusControl(name, AUTHORIZED);
  assert.equal(result.error, null);
  assert.deepEqual(result.seeded, result.control, "aucune écriture de seed, aucun pays ajouté");
  assert.equal((await one(name, "SELECT count(*)::int AS n FROM users WHERE school_id = $1", [school.id])).n, 0);
  assert.equal((await one(name, "SELECT count(*)::int AS n FROM user_roles")).n, 0);
  assert.equal((await one(name, "SELECT count(*)::int AS n FROM users WHERE school_id IS NULL")).n, 0, "aucun compte plateforme");
  assert.deepEqual(await provenanceTables(name), NO_PROVENANCE_OBJECTS, "jamais marqué, aucun DDL");
});

test("#1219 base démo de référence : tous les comptes et établissements portent la provenance du seed", { skip }, async () => {
  const name = seededTemplate;
  const counts = await one(
    name,
    `SELECT (SELECT count(*) FROM users)::int AS users,
            (SELECT count(*) FROM seed_account_provenance)::int AS provenance,
            (SELECT count(*) FROM schools)::int AS schools,
            (SELECT count(*) FROM demo_seed_schools)::int AS demo_schools,
            (SELECT count(*) FROM users u WHERE u.school_id IS NULL AND u.role NOT IN ('SUPER_ADMIN', 'COUNTRY_ADMIN'))::int AS null_school_staff,
            (SELECT count(*) FROM user_roles r
              WHERE NOT EXISTS (SELECT 1 FROM seed_account_provenance p WHERE p.user_id = r.user_id))::int AS roles_without_provenance`,
  );
  assert.ok(counts.users > 0 && counts.schools > 0);
  assert.equal(counts.provenance, counts.users);
  assert.equal(counts.demo_schools, counts.schools);
  assert.equal(counts.null_school_staff, 0, "aucun compte établissement avec school_id NULL");
  assert.equal(counts.roles_without_provenance, 0);
  const marker = await one(
    name,
    `SELECT m.database_name = current_database() AS same_db,
            m.database_oid = (SELECT oid FROM pg_database WHERE datname = current_database()) AS same_oid,
            m.system_identifier = (SELECT system_identifier::text FROM pg_control_system()) AS same_cluster,
            m.source
     FROM demo_seed_database m`,
  );
  assert.deepEqual(marker, { same_db: true, same_oid: true, same_cluster: true, source: "bootstrap:boot" });
  await pool(name).end();
  pools.delete(name);
});

test("#1219 marqueur et provenance : écriture refusée hors transaction de seed, suppression permise", { skip }, async () => {
  const name = await createDatabase("marker", seededTemplate);
  const foreign = await fictiveCountryAndSchool(name);
  const user = await fictiveUser(name, { schoolId: foreign.id, code: "USR-P0-MARKER" });
  await assert.rejects(
    pool(name).query("INSERT INTO demo_seed_schools (school_id, source) VALUES ($1, 'api')", [foreign.id]),
    (error) => error.code === "42501" && /SEED_PROVENANCE_WRITE_FORBIDDEN/.test(error.message),
  );
  await assert.rejects(
    pool(name).query("INSERT INTO seed_account_provenance (user_id, source) VALUES ($1, 'api')", [user.id]),
    (error) => error.code === "42501",
  );
  await assert.rejects(
    pool(name).query("UPDATE demo_seed_schools SET school_id = $1", [foreign.id]),
    (error) => error.code === "42501",
  );
  await assert.rejects(
    pool(name).query("UPDATE demo_seed_database SET database_name = current_database(), database_oid = 1"),
    (error) => error.code === "42501",
    "marqueur de base protégé",
  );
  // La GUC seule (sans le verrou consultatif du seed) ne suffit pas.
  const client = await pool(name).connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('somafrik.seed_writer', 'on', true)");
    await assert.rejects(
      client.query("INSERT INTO demo_seed_schools (school_id, source) VALUES ($1, 'api')", [foreign.id]),
      (error) => error.code === "42501",
    );
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
  const removed = await pool(name).query(
    "DELETE FROM seed_account_provenance WHERE user_id = (SELECT id FROM users WHERE user_code = 'USR-PREFET-0001')",
  );
  assert.equal(removed.rowCount, 1);
});

test("#1219 objets de provenance altérés → seed refusé, aucune réparation ni écriture", { skip }, async () => {
  const tamperings = [
    `CREATE OR REPLACE FUNCTION somafrik_seed_provenance_write_guard() RETURNS trigger LANGUAGE plpgsql
       SET search_path = pg_catalog, public AS $fn$ BEGIN RETURN NEW; END $fn$`,
    "ALTER TABLE demo_seed_schools DISABLE TRIGGER trg_demo_seed_schools_write_guard",
    "DROP TRIGGER trg_seed_account_provenance_write_guard ON seed_account_provenance",
    "ALTER TABLE demo_seed_database ADD COLUMN extra text",
  ];
  for (const [index, ddl] of tamperings.entries()) {
    const name = await createDatabase(`tamper_${index}`, seededTemplate);
    await pool(name).query(ddl);
    const before = await digest(name);
    const error = await runSeed(name);
    assert.equal(error?.code, DEMO_SEED_SCHEMA_INVALID, `${ddl} : ${error?.stack}`);
    assert.equal(await digest(name), before, "aucune écriture");
    await releasePool(name);
  }
});

test("#1219 compte plateforme du seed : seuls SUPER_ADMIN / COUNTRY_ADMIN admis", { skip }, async () => {
  const name = await createDatabase("platform_role", seededTemplate);
  const before = await digest(name);
  for (const role of ["SCHOOL_ADMIN", "TEACHER", "PROVISEUR"]) {
    const client = await pool(name).connect();
    try {
      await client.query("BEGIN");
      assert.equal((await openDemoSeedScope(client)).status, "demo");
      await assert.rejects(
        upsertSeedUser(
          client,
          { school_id: null, user_code: `USR-P0-PLATFORM-${role}`, first_name: "F", last_name: "F", role, status: "active" },
          { source: "test", platform: true },
        ),
        (error) => error.code === TENANT_SEED_PLATFORM_ROLE_REFUSED,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  assert.equal(await digest(name), before);
});

test("#1219 U2 : un compte du seed préexistant aux secrets absents n'est jamais complété hors reset", { skip }, async () => {
  const name = await createDatabase("u2_secrets", seededTemplate);
  const target = await one(
    name,
    `SELECT u.id FROM users u JOIN schools s ON s.id = u.school_id AND s.school_code = $1
     JOIN seed_account_provenance p ON p.user_id = u.id
     WHERE u.role = 'TEACHER' ORDER BY u.user_code LIMIT 1`,
    [seedData.school.code],
  );
  await pool(name).query("UPDATE users SET password_hash = NULL, pin_hash = NULL WHERE id = $1", [target.id]);
  const before = await digest(name);
  assert.equal(await runSeed(name), null);
  const after = await one(name, "SELECT password_hash, pin_hash FROM users WHERE id = $1", [target.id]);
  assert.deepEqual(after, { password_hash: null, pin_hash: null }, "secrets non réécrits");
  assert.equal(await digest(name), before, "seed rejoué : aucune écriture");
});

/**
 * Simule un compte « repris hors seed » : la provenance est retirée (DELETE permis) et le compte
 * reçoit l'établissement, le rôle et des secrets / coordonnées fictifs qu'aucun seed ne doit toucher.
 */
async function takeOverAccount(name, code, { schoolId, role }) {
  await pool(name).query(
    "DELETE FROM seed_account_provenance WHERE user_id = (SELECT id FROM users WHERE user_code = $1)",
    [code],
  );
  await pool(name).query(
    `UPDATE users SET school_id = $2, role = $3, pin_hash = 'pin-fictif', password_hash = 'hash-fictif',
            email = lower($1::text) || '-fictif@example.invalid', phone = '+000-' || $1::text, status = 'active'
     WHERE user_code = $1::text`,
    [code, schoolId, role],
  );
}

test("#1219 collisions sur base démo : établissement étranger, plateforme NULL, provenance absente, rôle différent → refus atomique", { skip }, async () => {
  const scenarios = [
    {
      label: "user_code du seed repris dans un établissement non démo",
      code: "USR-PREFET-0001",
      target: async (name, foreign) => ({ schoolId: foreign.id, role: "TEACHER" }),
    },
    {
      label: "compte plateforme (school_id NULL) sans provenance",
      code: "USR-2026-000002",
      target: async () => ({ schoolId: null, role: "COUNTRY_ADMIN" }),
    },
    {
      label: "même établissement démo et même rôle, mais sans provenance",
      code: "USR-PROVISEUR-0001",
      target: async (name) => ({
        schoolId: (await one(name, "SELECT id FROM schools WHERE school_code = $1", [seedData.school.code])).id,
        role: "PROVISEUR",
      }),
    },
  ];
  for (const [index, scenario] of scenarios.entries()) {
    const name = await createDatabase(`collision_${index}`, seededTemplate);
    const foreign = await fictiveCountryAndSchool(name);
    const target = await scenario.target(name, foreign);
    await takeOverAccount(name, scenario.code, target);
    // Témoin d'atomicité : un élève démo sans compte, que ensureStudentUsers créerait avant
    // ensureV2Roles dans la même transaction.
    const witness = await one(
      name,
      `INSERT INTO students (school_id, first_name, last_name)
       SELECT id, 'ÉlèveFictif', 'Témoin' FROM schools WHERE school_code = $1 RETURNING student_code`,
      [seedData.school.code],
    );
    const before = await digest(name);
    const error = await runSeed(name);
    assert.ok(error, `${scenario.label} : le seed doit échouer`);
    assert.equal(error.code, TENANT_SEED_USER_CODE_COLLISION, `${scenario.label} : ${error.stack}`);
    assert.equal(error.details.reason, "not_seed_account");
    assert.equal(await digest(name), before, `${scenario.label} : aucune écriture (transaction annulée)`);
    await assertUserIntact(name, scenario.code, target);
    assert.equal(
      (await one(name, "SELECT count(*)::int AS n FROM users WHERE user_code = $1", [witness.student_code])).n,
      0,
      "écriture antérieure de la même transaction annulée",
    );
  }

  // Compte du seed (provenance présente) dont le rôle a changé : jamais re-promu.
  const name = await createDatabase("collision_role", seededTemplate);
  await pool(name).query("UPDATE users SET role = 'TEACHER', pin_hash = 'pin-fictif' WHERE user_code = 'USR-PREFET-0001'");
  const before = await digest(name);
  const error = await runSeed(name);
  assert.equal(error?.code, TENANT_SEED_USER_CODE_COLLISION);
  assert.equal(error.details.reason, "role_mismatch");
  assert.equal(await digest(name), before);

  // Compte du seed déplacé vers un autre établissement : jamais réattribué.
  const moved = await createDatabase("collision_school", seededTemplate);
  const other = await fictiveCountryAndSchool(moved);
  await pool(moved).query("UPDATE users SET school_id = $1 WHERE user_code = 'USR-PREFET-0001'", [other.id]);
  const movedBefore = await digest(moved);
  const movedError = await runSeed(moved);
  assert.equal(movedError?.code, TENANT_SEED_USER_CODE_COLLISION);
  assert.equal(movedError.details.reason, "school_mismatch");
  assert.equal(await digest(moved), movedBefore);
});

test("#1219 idempotence et concurrence : seed rejoué ou parallèle → aucune différence", { skip }, async () => {
  const name = await createDatabase("idem", seededTemplate);
  const before = await digest(name);
  assert.equal(await runSeed(name), null);
  assert.equal(await runSeed(name), null);
  assert.equal(await digest(name), before, "seed rejoué : aucune modification");

  const parallel = await createDatabase("parallel", schemaTemplate);
  const results = await Promise.all([runSeed(parallel), runSeed(parallel), runSeed(parallel)]);
  assert.deepEqual(results, [null, null, null], "verrou consultatif : aucune course");
  const counts = await one(
    parallel,
    `SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM schools)::int AS schools,
            (SELECT count(*) FROM seed_account_provenance)::int AS provenance`,
  );
  const reference = await one(
    seededTemplate,
    `SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM schools)::int AS schools,
            (SELECT count(*) FROM seed_account_provenance)::int AS provenance`,
  );
  assert.deepEqual(counts, reference);
  await pool(seededTemplate).end();
  pools.delete(seededTemplate);
});

// ---------------------------------------------------------------------------
// Points d'entrée CLI réels
// ---------------------------------------------------------------------------

function cliEnv(name, extra) {
  const env = { ...process.env, DATABASE_URL: withDatabase(DATABASE_URL, name) };
  for (const key of [...SEED_ENV_KEYS, ...RESET_ENV_KEYS]) {
    delete env[key];
  }
  return { ...env, ...extra };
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

async function releasePool(name) {
  if (pools.has(name)) {
    await pools.get(name).end().catch(() => {});
    pools.delete(name);
  }
}

async function systemIdentifier(name) {
  return (await one(name, "SELECT system_identifier::text AS id FROM pg_control_system()")).id;
}

/** Environnement complet du canal reset Démo pour la base `name` (endpoint et cluster approuvés). */
async function resetEnv(name, overrides = {}) {
  const url = new URL(withDatabase(DATABASE_URL, name));
  return cliEnv(name, {
    APP_ENV: "demo",
    SOMAFRIK_SKIP_DEMO_SEED: "true",
    SOMAFRIK_DEMO_RESET_CONFIRM: "RESET_DEMO_DATA",
    SOMAFRIK_DEMO_DATABASE_URL_MARKER: DB_PREFIX,
    SOMAFRIK_DEMO_RESET_AUTHORIZED: "true",
    SOMAFRIK_DEMO_RESET_APPROVED_TARGET: `${url.hostname}:${url.port || "5432"}/${name}`,
    SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: await systemIdentifier(name),
    DEMO_INTERNAL_SEED_PIN: "CI_DEMO_RESET_TEST_VALUE_1234567890",
    ...overrides,
  });
}

test("#1219 CLI : sans autorisation, en production ou avec SKIP → refus avant toute écriture", { skip }, async () => {
  const name = await createDatabase("cli_refusal", schemaTemplate);
  const before = await digest(name);
  await releasePool(name);
  const refusals = [
    ["seed-platform-bulk.js", ["--fresh"], {}],
    ["seed-platform-bulk.js", ["--fresh"], { NODE_ENV: "production", SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }],
    ["seed-platform-bulk.js", ["--fresh"], { SOMAFRIK_SKIP_DEMO_SEED: "true", SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }],
    ["migrate-test-data.js", [], { NODE_ENV: "test" }],
    ["fix-student-pins.js", [], { NODE_ENV: "development" }],
    ["fix-student-pins.js", ["--dry-run"], {}],
  ];
  for (const [script, args, extra] of refusals) {
    const result = runCli(script, args, cliEnv(name, extra));
    assert.notEqual(result.status, 0, `${script} ${JSON.stringify(extra)} doit être refusé`);
    assert.match(result.output, /DEMO_SEED_NOT_AUTHORIZED|refusé/, result.output.slice(-400));
  }
  assert.equal(await digest(name), before);
});

test("#1219 CLI seed-platform-bulk : bootstrap vierge autorisé marque base et établissements ; --force refusé si un établissement non démo existe", { skip }, async () => {
  const name = await createDatabase("cli_bulk", schemaTemplate);
  await releasePool(name);
  // --fresh (purge) n'existe plus hors canal reset, même autorisé.
  const fresh = runCli("seed-platform-bulk.js", ["--fresh"], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.notEqual(fresh.status, 0);
  assert.match(fresh.output, /DEMO_RESET_NOT_AUTHORIZED|Reset Démo refusé/);
  assert.deepEqual(await provenanceTables(name), NO_PROVENANCE_OBJECTS);
  await releasePool(name);
  const ok = runCli("seed-platform-bulk.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.equal(ok.status, 0, ok.output.slice(-1500));
  const counts = await one(
    name,
    `SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM seed_account_provenance)::int AS provenance,
            (SELECT count(*) FROM schools)::int AS schools, (SELECT count(*) FROM demo_seed_schools)::int AS demo_schools`,
  );
  assert.ok(counts.users > 0);
  assert.equal(counts.provenance, counts.users);
  assert.equal(counts.demo_schools, counts.schools);

  // Rejeu --force sur base 100 % démo : idempotent pour les comptes (aucun compte modifié).
  const usersBefore = await one(name, "SELECT md5(string_agg(to_jsonb(u)::text, '|' ORDER BY u.id)) AS h FROM users u");
  await releasePool(name);
  const again = runCli("seed-platform-bulk.js", ["--force"], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  const usersAfter = await one(name, "SELECT md5(string_agg(to_jsonb(u)::text, '|' ORDER BY u.id)) AS h FROM users u");
  if (again.status === 0) {
    assert.equal(usersAfter.h, usersBefore.h, "comptes du seed jamais réécrits");
  } else {
    // Une autre garde H2 (codes déjà présents) peut refuser le rejeu : rien ne doit avoir changé.
    assert.equal(usersAfter.h, usersBefore.h);
  }

  // Établissement non démo présent : --force refusé, aucune écriture.
  const foreign = await fictiveCountryAndSchool(name);
  await fictiveUser(name, { schoolId: foreign.id, code: "USR-P0-BULK-FOREIGN" });
  const before = await digest(name);
  await releasePool(name);
  const refused = runCli("seed-platform-bulk.js", ["--force"], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.notEqual(refused.status, 0);
  assert.match(refused.output, new RegExp(TENANT_SEED_SCHOOL_NOT_DEMO));
  assert.equal(await digest(name), before);
});

test("#1219 CLI seed-platform-bulk : user_code du seed déjà pris hors seed → refus, transaction annulée", { skip }, async () => {
  const name = await createDatabase("cli_bulk_collision", schemaTemplate);
  await releasePool(name);
  // Base démo créée par le bulk (bootstrap vierge), puis un compte du bulk est remplacé par un compte hors seed.
  const ok = runCli("seed-platform-bulk.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.equal(ok.status, 0, ok.output.slice(-1500));
  const victim = await one(
    name,
    `SELECT u.user_code, u.school_id FROM users u WHERE u.role = 'SCHOOL_ADMIN' ORDER BY u.user_code LIMIT 1`,
  );
  await takeOverAccount(name, victim.user_code, { schoolId: victim.school_id, role: "TEACHER" });
  const before = await digest(name);
  await releasePool(name);
  const result = runCli("seed-platform-bulk.js", ["--force"], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /TENANT_SEED_(USER_CODE|CODE)_COLLISION/);
  assert.equal(await digest(name), before);
  await assertUserIntact(name, victim.user_code, { schoolId: victim.school_id, role: "TEACHER" });
});

test("#1219 CLI fix-student-pins : non démo jamais touché ; PIN du seed réaligné seulement dans le canal reset", { skip }, async () => {
  // Base démo équipée en place (identité du marqueur = identité de la base) : seed sur base vierge.
  const name = await createDatabase("cli_pins", schemaTemplate);
  assert.equal(await runSeed(name), null);
  const foreign = await fictiveCountryAndSchool(name);
  // Élève réel sans compte et élève réel avec PIN personnalisé, établissement non démo.
  const lone = await one(
    name,
    "INSERT INTO students (school_id, first_name, last_name) VALUES ($1,'ÉlèveFictif','SansCompte') RETURNING student_code",
    [foreign.id],
  );
  const custom = await one(
    name,
    "INSERT INTO students (school_id, first_name, last_name) VALUES ($1,'ÉlèveFictif','PinPerso') RETURNING id, student_code",
    [foreign.id],
  );
  await pool(name).query(
    `INSERT INTO users (school_id, user_code, first_name, last_name, email, phone, password_hash, pin_hash, role, status)
     VALUES ($1, $2, 'ÉlèveFictif', 'PinPerso', '', '', NULL, 'pin-perso', 'STUDENT', 'active')`,
    [foreign.id, custom.student_code],
  );
  // Compte élève du seed au PIN incohérent (établissement démo) : seul cas réaligné.
  const seeded = await one(
    name,
    `SELECT u.id, u.user_code FROM users u JOIN seed_account_provenance p ON p.user_id = u.id
     WHERE u.role = 'STUDENT' ORDER BY u.user_code LIMIT 1`,
  );
  await pool(name).query("UPDATE users SET pin_hash = 'pin-casse' WHERE id = $1", [seeded.id]);
  const foreignBefore = await one(
    name,
    "SELECT md5(string_agg(to_jsonb(u)::text, '|' ORDER BY u.id)) AS h FROM users u WHERE school_id = $1",
    [foreign.id],
  );
  await releasePool(name);
  // Canal général : diagnostic + création des comptes manquants seulement, aucun PIN réécrit.
  const general = runCli("fix-student-pins.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.equal(general.status, 0, general.output.slice(-1500));
  assert.match(general.output, /non réalignés hors canal reset Démo/);
  assert.equal((await one(name, "SELECT pin_hash FROM users WHERE id = $1", [seeded.id])).pin_hash, "pin-casse");
  await releasePool(name);
  const result = runCli("fix-student-pins.js", [], await resetEnv(name));
  assert.equal(result.status, 0, result.output.slice(-1500));
  const foreignAfter = await one(
    name,
    "SELECT md5(string_agg(to_jsonb(u)::text, '|' ORDER BY u.id)) AS h FROM users u WHERE school_id = $1",
    [foreign.id],
  );
  assert.equal(foreignAfter.h, foreignBefore.h, "comptes de l'établissement non démo intacts");
  assert.equal((await one(name, "SELECT count(*)::int AS n FROM users WHERE user_code = $1", [lone.student_code])).n, 0);
  const repaired = await one(name, "SELECT pin_hash FROM users WHERE id = $1", [seeded.id]);
  assert.notEqual(repaired.pin_hash, "pin-casse", "compte du seed réaligné");
});

test("#1219 CLI migrate-test-data : base non démo refusée (aucun DDL) ; base démo : établissement non démo jamais alimenté", { skip }, async () => {
  const name = await createDatabase("cli_migrate", schemaTemplate);
  await fictiveCountryAndSchool(name);
  const before = await digest(name);
  await releasePool(name);
  const refused = runCli("migrate-test-data.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.notEqual(refused.status, 0);
  assert.match(refused.output, new RegExp(DEMO_DATABASE_NOT_DEMO));
  assert.equal(await digest(name), before);
  assert.deepEqual(await provenanceTables(name), NO_PROVENANCE_OBJECTS);

  const demo = await createDatabase("cli_migrate_demo", seededTemplate);
  const foreign = await fictiveCountryAndSchool(demo);
  await releasePool(demo);
  const result = runCli("migrate-test-data.js", [], cliEnv(demo, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  // Échec préexistant de migrate-test-data, identique sur develop et tracé par la suite H2
  // (trigger 20260823 : STUDENT_CANONICAL_IDENTIFIER_REQUIRED) ; hors périmètre #1219.
  if (result.status !== 0) assert.match(result.output, /STUDENT_CANONICAL_IDENTIFIER_REQUIRED/, result.output.slice(-1500));
  assert.equal((await one(demo, "SELECT count(*)::int AS n FROM classes WHERE school_id = $1", [foreign.id])).n, 0);
  assert.equal((await one(demo, "SELECT count(*)::int AS n FROM students WHERE school_id = $1", [foreign.id])).n, 0);
});

test("#1219 boot concurrent : deux démarrages autorisés simultanés sur base vierge → un seul jeu démo", { skip }, async () => {
  const name = await createDatabase("boot_parallel", schemaTemplate);
  await releasePool(name);
  const script = `require("./db/repositoryFactory");const {createPostgresRepository}=require("./db/repositoryFactory");
    (async()=>{const r=createPostgresRepository(process.env.DATABASE_URL);await r.init();await r.pool.end();})()
    .catch(e=>{console.error(e.code||"",e.message);process.exit(1)})`;
  const env = cliEnv(name, AUTHORIZED);
  const runs = await Promise.all(
    [0, 1].map(
      () =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ["-e", script], { cwd: BACKEND, env });
          let output = "";
          child.stdout.on("data", (chunk) => (output += chunk));
          child.stderr.on("data", (chunk) => (output += chunk));
          child.on("close", (status) => resolve({ status, output }));
        }),
    ),
  );
  // Le boot canonique concurrent peut échouer pour des raisons hors seed (DDL) ; le seed, lui,
  // ne doit jamais produire de doublon ni de compte sans provenance.
  assert.ok(runs.some((run) => run.status === 0), runs.map((run) => run.output.slice(-400)).join("\n"));
  const counts = await one(
    name,
    `SELECT (SELECT count(*) FROM schools)::int AS schools, (SELECT count(*) FROM demo_seed_schools)::int AS demo,
            (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM seed_account_provenance)::int AS provenance`,
  );
  assert.equal(counts.demo, counts.schools);
  assert.equal(counts.provenance, counts.users);
  assert.equal(counts.schools, seedData.platformSchools.length);
});

// ---------------------------------------------------------------------------
// Canal reset Démo (arbitrage CTO 7582347981)
// ---------------------------------------------------------------------------

/** Base démo équipée en place par le bootstrap vierge non destructif (CLI réel). */
async function bootstrappedDemoDatabase(suffix) {
  const name = await createDatabase(suffix, schemaTemplate);
  await releasePool(name);
  const result = runCli("demo-bootstrap-database.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.equal(result.status, 0, result.output.slice(-800));
  assert.match(result.output, new RegExp(`system_identifier=${await systemIdentifier(name)} database=${name}`));
  return name;
}

async function markerState(name) {
  return one(
    name,
    `SELECT (SELECT count(*)::int FROM demo_seed_database) AS markers,
            (SELECT count(*)::int FROM schools) AS schools, (SELECT count(*)::int FROM users) AS users`,
  );
}

test("#1219 bootstrap Démo : base vierge seulement, non destructif, idempotent ; base non vierge refusée sans DDL", { skip }, async () => {
  const name = await bootstrappedDemoDatabase("boot_marker");
  assert.deepEqual(await markerState(name), { markers: 1, schools: 0, users: 0 });
  const before = await digest(name);
  await releasePool(name);
  const again = runCli("demo-bootstrap-database.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.equal(again.status, 0, again.output);
  assert.match(again.output, /marqueur déjà présent/);
  assert.equal(await digest(name), before);

  const real = await createDatabase("boot_marker_real", schemaTemplate);
  await fictiveCountryAndSchool(real);
  const realBefore = await digest(real);
  await releasePool(real);
  for (const env of [{ SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }, {}, { NODE_ENV: "production", SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }]) {
    const refused = runCli("demo-bootstrap-database.js", [], cliEnv(real, env));
    assert.notEqual(refused.status, 0, JSON.stringify(env));
    assert.match(refused.output, /DEMO_DATABASE_NOT_DEMO|DEMO_SEED_NOT_AUTHORIZED/);
  }
  assert.equal(await digest(real), realBefore);
  assert.deepEqual(await provenanceTables(real), NO_PROVENANCE_OBJECTS);
});

test("#1219 reset Démo refusé AVANT toute purge : faux marqueur d'URL, mauvais endpoint, base non démo, copie, production, cluster non approuvé", { skip }, async () => {
  const demo = await bootstrappedDemoDatabase("reset_refusal");
  await releasePool(demo);
  const seeded = runCli("seed-demo-public.js", [], cliEnv(demo, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.equal(seeded.status, 0, seeded.output.slice(-800));
  const demoBefore = await digest(demo);

  // Base réelle (non vierge, non marquée) sur le même cluster, dont l'URL contient le marqueur.
  const real = await createDatabase("reset_refusal_real", schemaTemplate);
  const realSchool = await fictiveCountryAndSchool(real);
  await fictiveUser(real, { schoolId: realSchool.id, code: "USR-P0-RESET-REAL" });
  const realBefore = await digest(real);
  // Copie d'une base démo (marqueur d'une autre base).
  const copy = await createDatabase("reset_refusal_copy", seededTemplate);
  const copyBefore = await digest(copy);
  // Base vierge jamais bootstrapée.
  const virgin = await createDatabase("reset_refusal_virgin", schemaTemplate);
  const virginBefore = await digest(virgin);
  for (const name of [demo, real, copy, virgin]) await releasePool(name);

  const demoUrl = new URL(withDatabase(DATABASE_URL, demo));
  const cases = [
    ["sans autorisation distincte du reset", demo, { SOMAFRIK_DEMO_RESET_AUTHORIZED: undefined }, /SOMAFRIK_DEMO_RESET_AUTHORIZED=true requis/],
    ["confirmation seule (canal historique)", demo, { SOMAFRIK_DEMO_RESET_AUTHORIZED: undefined, SOMAFRIK_DEMO_RESET_APPROVED_TARGET: undefined, SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: undefined }, /Reset Démo refusé/],
    ["production réelle", demo, { NODE_ENV: "production" }, /NODE_ENV=production/],
    ["mauvais endpoint (approbation d'une autre base)", demo, { SOMAFRIK_DEMO_RESET_APPROVED_TARGET: `${demoUrl.hostname}:${demoUrl.port || "5432"}/${real}` }, /endpoint approuvé/],
    ["mauvais port", demo, { SOMAFRIK_DEMO_RESET_APPROVED_TARGET: `${demoUrl.hostname}:1/${demo}` }, /endpoint approuvé/],
    ["cluster non approuvé", demo, { SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: "1000000000000000001" }, new RegExp(DEMO_RESET_TARGET_REFUSED)],
    ["faux marqueur d'URL : base réelle approuvée, marqueur absent", real, {}, new RegExp(DEMO_RESET_TARGET_REFUSED)],
    ["copie d'une base démo (identité du marqueur différente)", copy, {}, new RegExp(DEMO_RESET_TARGET_REFUSED)],
    ["base vierge jamais bootstrapée (le reset ne bootstrape jamais)", virgin, {}, new RegExp(DEMO_RESET_TARGET_REFUSED)],
  ];
  for (const [label, name, overrides, pattern] of cases) {
    for (const script of ["seed-demo-public.js", "reset-demo-environment.js"]) {
      const env = await resetEnv(name, overrides);
      for (const [key, value] of Object.entries(overrides)) if (value === undefined) delete env[key];
      const args = script === "seed-demo-public.js" ? ["--fresh"] : [];
      const result = runCli(script, args, env);
      assert.notEqual(result.status, 0, `${label} / ${script} doit être refusé`);
      assert.match(result.output, pattern, `${label} / ${script} : ${result.output.slice(-600)}`);
      await releasePool(name);
    }
  }
  assert.equal(await digest(demo), demoBefore, "base démo intacte");
  assert.equal(await digest(real), realBefore, "base réelle intacte");
  assert.equal(await digest(copy), copyBefore, "copie intacte");
  assert.equal(await digest(virgin), virginBefore, "base vierge intacte");
  assert.deepEqual(await provenanceTables(real), NO_PROVENANCE_OBJECTS, "aucun DDL sur la base réelle");
});

test("#1219 reset Démo transactionnel : échec après purge → rien n'est purgé", { skip }, async () => {
  const name = await bootstrappedDemoDatabase("reset_tx");
  await releasePool(name);
  assert.equal(runCli("seed-demo-public.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" })).status, 0);
  // Panne injectée APRÈS la purge, pendant la réinsertion (fonction de test, base jetable).
  await pool(name).query(`CREATE FUNCTION p0_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'P0_TEST_INJECTED_FAILURE'; END $$`);
  await pool(name).query("CREATE TRIGGER p0_test_fail BEFORE INSERT ON classes FOR EACH ROW EXECUTE FUNCTION p0_test_fail()");
  const before = await digest(name);
  await releasePool(name);
  const result = runCli("seed-demo-public.js", ["--fresh"], await resetEnv(name));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /P0_TEST_INJECTED_FAILURE/);
  assert.match(result.output, /Suppression des données existantes/, "la purge avait commencé");
  assert.equal(await digest(name), before, "purge annulée avec la transaction");
  assert.equal((await markerState(name)).markers, 1);
});

test("#1219 flux Démo CI jetable : schéma → bootstrap vierge → demo:reset approuvé", { skip }, async () => {
  const name = await bootstrappedDemoDatabase("reset_flow");
  await releasePool(name);
  const result = runCli("reset-demo-environment.js", [], await resetEnv(name));
  assert.equal(result.status, 0, result.output.slice(-2000));
  assert.match(result.output, /Base Démo approuvée vérifiée : .* \(statut demo\)/);
  assert.match(result.output, /Dataset public Démo vérifié/);
  const counts = await one(
    name,
    `SELECT (SELECT count(*)::int FROM users) AS users,
            (SELECT count(*)::int FROM users u WHERE NOT EXISTS (SELECT 1 FROM seed_account_provenance p WHERE p.user_id = u.id)) AS without_provenance,
            (SELECT count(*)::int FROM schools s WHERE NOT EXISTS (SELECT 1 FROM demo_seed_schools d WHERE d.school_id = s.id)) AS unmarked_schools,
            (SELECT count(*)::int FROM demo_seed_database) AS markers`,
  );
  assert.ok(counts.users > 0);
  assert.deepEqual({ ...counts, users: 0 }, { users: 0, without_provenance: 0, unmarked_schools: 0, markers: 1 });
  // Rejouable : le marqueur survit à la purge.
  await releasePool(name);
  const again = runCli("reset-demo-environment.js", [], await resetEnv(name));
  assert.equal(again.status, 0, again.output.slice(-1200));
});
