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
 *   - identité du marqueur (copie, restauration, homonyme recréé) refusée dans tous les modes ;
 *   - bootstrap : identité approuvée avant DDL, virginité métier ;
 *   - reset Démo en UNE transaction : échec injecté à chaque étape, état complet comparé ;
 *   - intégrité des objets (PK, FK, CHECK, NOT NULL, schéma, propriétaire, RLS, règles,
 *     session_replication_role) ;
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
const { DISPOSABLE_TEST_CLUSTER_ENV } = require("./demoBootApproval");
const {
  DEMO_BOOTSTRAP_NOT_APPROVED,
  DEMO_DATABASE_IDENTITY_MISMATCH,
  DEMO_DATABASE_NOT_DEMO,
  DEMO_RESET_TARGET_REFUSED,
  DEMO_SEED_REPLICATION_ROLE_REFUSED,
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
  "SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID",
  "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET",
  "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER",
  "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID",
  "SOMAFRIK_PUBLIC_DEMO_SEED_ADAPTER",
  "PGOPTIONS",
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
 * Base démo équipée EN PLACE (identité du marqueur = identité de la base) : copie du schéma
 * canonique vierge puis seed du boot. Une copie d'une base démo n'est plus une base démo
 * (DEMO_DATABASE_IDENTITY_MISMATCH) : les cas qui exigent le statut « demo » partent d'ici.
 */
async function seededDatabase(suffix) {
  const name = await createDatabase(suffix, schemaTemplate);
  assert.equal(await runSeed(name), null);
  const marker = await one(
    name,
    `SELECT m.database_oid = (SELECT oid FROM pg_database WHERE datname = current_database()) AS same_oid
     FROM demo_seed_database m`,
  );
  assert.deepEqual(marker, { same_oid: true }, "marqueur posé en place");
  return name;
}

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
  const name = await seededDatabase("marker");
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
    // LOT C : intégrité complète des objets (aucune réparation automatique).
    "ALTER TABLE seed_account_provenance ENABLE ALWAYS TRIGGER trg_seed_account_provenance_write_guard",
    "ALTER TABLE demo_seed_schools DROP CONSTRAINT demo_seed_schools_school_id_fkey",
    `ALTER TABLE seed_account_provenance DROP CONSTRAINT seed_account_provenance_user_id_fkey,
       ADD FOREIGN KEY (user_id) REFERENCES users(id)`,
    `ALTER TABLE demo_seed_schools DROP CONSTRAINT demo_seed_schools_school_id_fkey,
       ADD FOREIGN KEY (school_id) REFERENCES schools(id) ON DELETE CASCADE NOT VALID`,
    "ALTER TABLE demo_seed_database DROP CONSTRAINT demo_seed_database_singleton_check",
    "ALTER TABLE demo_seed_database ADD CONSTRAINT p0_extra_check CHECK (source <> '')",
    "ALTER TABLE demo_seed_database DROP CONSTRAINT demo_seed_database_pkey",
    "ALTER TABLE seed_account_provenance ALTER COLUMN source DROP NOT NULL",
    "ALTER TABLE demo_seed_schools ENABLE ROW LEVEL SECURITY",
    "CREATE RULE p0_rule AS ON INSERT TO demo_seed_schools DO INSTEAD NOTHING",
    "CREATE SCHEMA p0shadow; ALTER TABLE demo_seed_schools SET SCHEMA p0shadow",
    "ALTER TABLE seed_account_provenance SET UNLOGGED",
    "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'p0_foreign_owner_it') THEN CREATE ROLE p0_foreign_owner_it; END IF; END $$; ALTER TABLE demo_seed_database OWNER TO p0_foreign_owner_it",
  ];
  for (const [index, ddl] of tamperings.entries()) {
    // La vérification des objets précède celle de l'identité : une copie altérée échoue sur la forme.
    const name = await createDatabase(`tamper_${index}`, seededTemplate);
    await pool(name).query(ddl);
    const before = await digest(name);
    const error = await runSeed(name);
    assert.equal(error?.code, DEMO_SEED_SCHEMA_INVALID, `${ddl} : ${error?.stack}`);
    assert.equal(await digest(name), before, "aucune écriture");
    await releasePool(name);
    if (/p0_foreign_owner_it/.test(ddl)) await adminQuery(`DROP DATABASE ${name} WITH (FORCE)`);
  }
  await adminQuery("DROP ROLE IF EXISTS p0_foreign_owner_it");
});

test("#1219 compte plateforme du seed : seuls SUPER_ADMIN / COUNTRY_ADMIN admis", { skip }, async () => {
  const name = await seededDatabase("platform_role");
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
  const name = await seededDatabase("u2_secrets");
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
    const name = await seededDatabase(`collision_${index}`);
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
  const name = await seededDatabase("collision_role");
  await pool(name).query("UPDATE users SET role = 'TEACHER', pin_hash = 'pin-fictif' WHERE user_code = 'USR-PREFET-0001'");
  const before = await digest(name);
  const error = await runSeed(name);
  assert.equal(error?.code, TENANT_SEED_USER_CODE_COLLISION);
  assert.equal(error.details.reason, "role_mismatch");
  assert.equal(await digest(name), before);

  // Compte du seed déplacé vers un autre établissement : jamais réattribué.
  const moved = await seededDatabase("collision_school");
  const other = await fictiveCountryAndSchool(moved);
  await pool(moved).query("UPDATE users SET school_id = $1 WHERE user_code = 'USR-PREFET-0001'", [other.id]);
  const movedBefore = await digest(moved);
  const movedError = await runSeed(moved);
  assert.equal(movedError?.code, TENANT_SEED_USER_CODE_COLLISION);
  assert.equal(movedError.details.reason, "school_mismatch");
  assert.equal(await digest(moved), movedBefore);
});

test("#1219 idempotence et concurrence : seed rejoué ou parallèle → aucune différence", { skip }, async () => {
  const name = await seededDatabase("idem");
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

async function databaseOid(name) {
  return (await one(name, "SELECT oid::text AS oid FROM pg_database WHERE datname = current_database()")).oid;
}

function endpointOf(name) {
  const url = new URL(withDatabase(DATABASE_URL, name));
  return `${url.hostname}:${url.port || "5432"}/${name}`;
}

/** Identité approuvée AVANT bootstrap (endpoint, cluster, oid) de la base `name`. */
async function bootstrapEnv(name, overrides = {}) {
  return cliEnv(name, {
    SOMAFRIK_DEMO_SEED_AUTHORIZED: "true",
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: endpointOf(name),
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: await systemIdentifier(name),
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: await databaseOid(name),
    ...overrides,
  });
}

function dropUndefined(env) {
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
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
    SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: await databaseOid(name),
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
  assert.match(fresh.output, /DEMO_RESET_NOT_ATOMIC|seed-platform-bulk --fresh refusé/);
  assert.deepEqual(await provenanceTables(name), NO_PROVENANCE_OBJECTS);
  await releasePool(name);
  // Base vierge, autorisée, mais identité non approuvée avant bootstrap : refus, aucun DDL.
  const unapproved = runCli("seed-platform-bulk.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.notEqual(unapproved.status, 0);
  assert.match(unapproved.output, new RegExp(DEMO_BOOTSTRAP_NOT_APPROVED));
  assert.deepEqual(await provenanceTables(name), NO_PROVENANCE_OBJECTS);
  await releasePool(name);
  const ok = runCli("seed-platform-bulk.js", [], await bootstrapEnv(name));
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
  // Base démo créée par le bulk (bootstrap vierge approuvé), puis un compte du bulk est remplacé par un compte hors seed.
  const ok = runCli("seed-platform-bulk.js", [], await bootstrapEnv(name));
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

  const demo = await seededDatabase("cli_migrate_demo");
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
// Canal reset Démo (arbitrage CTO 7582347981, mandat « Correction des derniers blocages P0 »)
// ---------------------------------------------------------------------------

/** Base démo équipée en place par le bootstrap vierge non destructif approuvé (CLI réel). */
async function bootstrappedDemoDatabase(suffix) {
  const name = await createDatabase(suffix, schemaTemplate);
  const identity = `system_identifier=${await systemIdentifier(name)} database=${name} database_oid=${await databaseOid(name)}`;
  await releasePool(name);
  const printed = runCli("demo-bootstrap-database.js", ["--print-identity"], cliEnv(name, {}));
  assert.equal(printed.status, 0, printed.output.slice(-800));
  assert.match(printed.output, new RegExp(`identité \\(lecture seule\\) ; ${identity}`));
  assert.deepEqual(await provenanceTables(name), NO_PROVENANCE_OBJECTS, "--print-identity : aucun DDL");
  await releasePool(name);
  const result = runCli("demo-bootstrap-database.js", [], await bootstrapEnv(name));
  assert.equal(result.status, 0, result.output.slice(-800));
  assert.match(result.output, new RegExp(`base vierge marquée ; ${identity}`));
  // PEDAGO-DEMO-RESET-01 : rôle, approbation opérateur et transfert d'ownership HORS boot,
  // après le marqueur (la base doit encore être vierge au bootstrap).
  const grantee = new URL(DATABASE_URL).username || "postgres";
  const provisioned = runCli("provision-pedago-demo-reset-role.js", [], cliEnv(name, {
    SOMAFRIK_DEMO_RESET_PG_GRANTEE: decodeURIComponent(grantee),
  }));
  assert.equal(provisioned.status, 0, provisioned.output.slice(-1200));
  return name;
}

/** Base démo bootstrapée puis remise à l'état Démo complet par un reset réel réussi. */
async function resetDemoDatabase(suffix) {
  const name = await bootstrappedDemoDatabase(suffix);
  await releasePool(name);
  const result = runCli("reset-demo-environment.js", [], await resetEnv(name));
  assert.equal(result.status, 0, result.output.slice(-2000));
  return name;
}

async function markerState(name) {
  return one(
    name,
    `SELECT (SELECT count(*)::int FROM demo_seed_database) AS markers,
            (SELECT count(*)::int FROM schools) AS schools, (SELECT count(*)::int FROM users) AS users`,
  );
}

/**
 * État complet : contenu de toutes les tables publiques (digest), marqueur de base, séquences
 * (last_value, is_called) et objets du schéma public (fonctions, triggers, contraintes).
 */
async function fullState(name) {
  const sequences = await sql(
    name,
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'S' ORDER BY c.relname`,
  );
  const seq = [];
  for (const { relname } of sequences) {
    const row = await one(name, `SELECT last_value::text AS v, is_called FROM public."${relname}"`);
    seq.push(`${relname}=${row.v}/${row.is_called}`);
  }
  const objects = await one(
    name,
    `SELECT md5(coalesce((SELECT string_agg(p.proname || ':' || md5(p.prosrc), ',' ORDER BY p.proname, p.oid)
                            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'), '')) AS functions,
            md5(coalesce((SELECT string_agg(c.relname || ':' || t.tgname || ':' || t.tgenabled::text, ',' ORDER BY c.relname, t.tgname)
                            FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
                           WHERE n.nspname = 'public' AND NOT t.tgisinternal), '')) AS triggers,
            md5(coalesce((SELECT string_agg(k.conname || ':' || pg_get_constraintdef(k.oid), ',' ORDER BY k.conname)
                            FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE n.nspname = 'public'), '')) AS constraints`,
  );
  const marker = (await provenanceTables(name)).database_marker
    ? await one(name, "SELECT md5(coalesce((SELECT string_agg(t::text, '|') FROM demo_seed_database t), '')) AS h")
    : { h: "absent" };
  return { tables: await digest(name), marker: marker.h, sequences: md5(seq.join(",")), ...objects };
}

function md5(text) {
  return require("node:crypto").createHash("md5").update(text).digest("hex");
}

/** Exécute fn avec des variables d'environnement temporaires (undefined = supprimée). */
async function withProcessEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const NO_BOOT_APPROVAL = {
  [DISPOSABLE_TEST_CLUSTER_ENV]: undefined,
  SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: undefined,
  SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: undefined,
  SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: undefined,
};

test("#1219 option 2 (CTO) : le démarrage ne qualifie jamais une base vierge sans approbation indépendante (cluster, nom, OID, endpoint vérifiés avant DDL)", { skip }, async () => {
  assert.match(
    String(process.env[DISPOSABLE_TEST_CLUSTER_ENV] ?? ""),
    /^[0-9]{6,20}$/,
    `${DISPOSABLE_TEST_CLUSTER_ENV} doit être fourni par l'outillage de test (runner de baseline ou étape CI)`,
  );
  const virgin = await createDatabase("boot_option2", schemaTemplate);
  const sysid = await systemIdentifier(virgin);
  const oid = await databaseOid(virgin);
  const virginBefore = await fullState(virgin);
  await releasePool(virgin);

  const operatorOk = {
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: endpointOf(virgin),
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: sysid,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: oid,
  };
  // Refus silencieux (le démarrage continue, aucun DDL) ou levé (approbation opérateur incohérente).
  const refusals = [
    ["aucune approbation", {}, null],
    ["cluster de test inconnu", { [DISPOSABLE_TEST_CLUSTER_ENV]: "1000000000000000001" }, null],
    ["identifiant de cluster invalide", { [DISPOSABLE_TEST_CLUSTER_ENV]: "abc" }, null],
    ["cluster approuvé hors NODE_ENV=test", { [DISPOSABLE_TEST_CLUSTER_ENV]: sysid, NODE_ENV: "development" }, null],
    ["cluster approuvé en production", { [DISPOSABLE_TEST_CLUSTER_ENV]: sysid, NODE_ENV: "production" }, null],
    ["cluster approuvé avec APP_ENV=demo", { [DISPOSABLE_TEST_CLUSTER_ENV]: sysid, APP_ENV: "demo" }, null],
    ["cluster approuvé sur service Render", { [DISPOSABLE_TEST_CLUSTER_ENV]: sysid, RENDER: "true" }, null],
    ["opérateur : autre OID", { ...operatorOk, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: "1" }, null],
    ["opérateur : autre cluster", { ...operatorOk, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: "1000000000000000001" }, null],
    ["opérateur : approbation partielle", { SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: endpointOf(virgin) }, DEMO_BOOTSTRAP_NOT_APPROVED],
    ["opérateur : autre endpoint", { ...operatorOk, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: "127.0.0.1:1/autre" }, DEMO_BOOTSTRAP_NOT_APPROVED],
  ];
  for (const [label, env, code] of refusals) {
    const error = await withProcessEnv({ ...NO_BOOT_APPROVAL, NODE_ENV: "test", APP_ENV: undefined, RENDER: undefined, ...env }, () =>
      runSeed(virgin),
    );
    if (code) assert.equal(error?.code, code, `${label} : ${error?.message}`);
    else assert.equal(error, null, `${label} : ${error?.message}`);
    assert.deepEqual(await provenanceTables(virgin), NO_PROVENANCE_OBJECTS, `${label} : aucun DDL`);
    assert.deepEqual(await fullState(virgin), virginBefore, `${label} : état complet inchangé`);
    await releasePool(virgin);
  }
  // Démarrage réel (init) autorisé mais sans approbation : base vierge jamais qualifiée.
  assert.equal(
    await withProcessEnv(NO_BOOT_APPROVAL, () => boot(virgin, AUTHORIZED)),
    null,
  );
  assert.deepEqual(await provenanceTables(virgin), NO_PROVENANCE_OBJECTS, "init sans approbation : aucun DDL de provenance");
  assert.equal((await one(virgin, "SELECT count(*)::int AS n FROM users")).n, 0, "init sans approbation : aucun compte");
  await releasePool(virgin);

  // Approbation opérateur exacte (endpoint, cluster, OID) : bootstrap, marqueur = identité.
  const operator = await createDatabase("boot_option2_operator", schemaTemplate);
  const operatorEnv = {
    ...NO_BOOT_APPROVAL,
    NODE_ENV: "test",
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: endpointOf(operator),
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: await systemIdentifier(operator),
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: await databaseOid(operator),
  };
  await releasePool(operator);
  assert.equal(await withProcessEnv(operatorEnv, () => runSeed(operator)), null);
  const operatorMarker = await one(
    operator,
    "SELECT system_identifier, database_name, database_oid::text AS database_oid, source FROM demo_seed_database",
  );
  assert.deepEqual(operatorMarker, {
    system_identifier: await systemIdentifier(operator),
    database_name: operator,
    database_oid: await databaseOid(operator),
    source: "bootstrap:boot",
  });
  await releasePool(operator);

  // Helper commun des bases jetables : cluster approuvé hors bande, NODE_ENV=test, loopback.
  const disposable = await createDatabase("boot_option2_cluster", schemaTemplate);
  await releasePool(disposable);
  assert.equal(
    await withProcessEnv({ ...NO_BOOT_APPROVAL, NODE_ENV: "test", [DISPOSABLE_TEST_CLUSTER_ENV]: sysid }, () => runSeed(disposable)),
    null,
  );
  const marker = await one(disposable, "SELECT system_identifier, database_name, database_oid::text AS database_oid FROM demo_seed_database");
  assert.deepEqual(marker, { system_identifier: sysid, database_name: disposable, database_oid: await databaseOid(disposable) });
  assert.ok((await one(disposable, "SELECT count(*)::int AS n FROM users")).n > 0, "jeu démo écrit");
  await releasePool(disposable);

  // Base vierge copiée APRÈS approbation vers un autre nom : nouvel OID, jamais l'ancienne approbation.
  const copied = await createDatabase("boot_option2_copy", schemaTemplate);
  await releasePool(copied);
  assert.equal(await withProcessEnv({ ...operatorEnv, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: endpointOf(copied) }, () => runSeed(copied)), null);
  assert.deepEqual(await provenanceTables(copied), NO_PROVENANCE_OBJECTS, "approbation d'une autre base (OID) : aucun DDL");
  await releasePool(copied);
});

test("#1219 bootstrap Démo : identité approuvée exigée avant DDL, base vierge seulement (résidus métier refusés), idempotent", { skip }, async () => {
  // Identité non approuvée (absente, partielle, autre cluster, autre oid, autre endpoint) : refus, aucun DDL.
  const pending = await createDatabase("boot_marker_pending", schemaTemplate);
  const pendingBefore = await digest(pending);
  const pendingEndpoint = endpointOf(pending);
  await releasePool(pending);
  const unapproved = [
    [{ SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: undefined, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: undefined, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: undefined }, /APPROVED_TARGET/],
    [{ SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: undefined }, /APPROVED_DATABASE_OID/],
    [{ SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: pendingEndpoint.replace(/:\d+\//, ":1/") }, /endpoint approuvé/],
    [{ SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: "1000000000000000001" }, new RegExp(DEMO_BOOTSTRAP_NOT_APPROVED)],
    [{ SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: "1" }, new RegExp(DEMO_BOOTSTRAP_NOT_APPROVED)],
  ];
  for (const [overrides, pattern] of unapproved) {
    const result = runCli("demo-bootstrap-database.js", [], dropUndefined(await bootstrapEnv(pending, overrides)));
    assert.notEqual(result.status, 0, JSON.stringify(overrides));
    assert.match(result.output, pattern, result.output.slice(-600));
    await releasePool(pending);
  }
  assert.equal(await digest(pending), pendingBefore);
  assert.deepEqual(await provenanceTables(pending), NO_PROVENANCE_OBJECTS, "aucun DDL avant identité approuvée");

  const name = await bootstrappedDemoDatabase("boot_marker");
  assert.deepEqual(await markerState(name), { markers: 1, schools: 0, users: 0 });
  const before = await digest(name);
  await releasePool(name);
  const again = runCli("demo-bootstrap-database.js", [], await bootstrapEnv(name));
  assert.equal(again.status, 0, again.output);
  assert.match(again.output, /marqueur déjà présent/);
  assert.equal(await digest(name), before);

  // Bases non vierges : établissement réel, ou SEUL résidu métier (pays, journal) sans
  // établissement ni compte. Refus même avec une identité approuvée exacte.
  const residues = [
    ["boot_marker_real", async (db) => fictiveCountryAndSchool(db)],
    ["boot_marker_country", async (db) => pool(db).query("INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('Pays fictif','ZZ','+000','XXX')")],
    ["boot_marker_backoffice", async (db) => pool(db).query("INSERT INTO backoffice_state (state_key, state_payload, updated_at) VALUES ('default', '{}'::jsonb, NOW())")],
  ];
  for (const [suffix, insert] of residues) {
    const real = await createDatabase(suffix, schemaTemplate);
    await insert(real);
    const realBefore = await digest(real);
    await releasePool(real);
    for (const env of [await bootstrapEnv(real), cliEnv(real, {}), await bootstrapEnv(real, { NODE_ENV: "production" })]) {
      const refused = runCli("demo-bootstrap-database.js", [], env);
      assert.notEqual(refused.status, 0, `${suffix} ${env.NODE_ENV}`);
      assert.match(refused.output, /DEMO_DATABASE_NOT_DEMO|DEMO_SEED_NOT_AUTHORIZED/, refused.output.slice(-600));
      await releasePool(real);
    }
    // Boot du serveur (seed autorisé) : aucune écriture de seed ni DDL non plus.
    assert.equal(await runSeed(real), null);
    assert.equal(await digest(real), realBefore, `${suffix} : aucune écriture`);
    assert.deepEqual(await provenanceTables(real), NO_PROVENANCE_OBJECTS, `${suffix} : aucun DDL`);
  }
});

test("#1219 identité du marqueur : copie, restauration, homonyme recréé → refus dans tous les modes avant écriture et avant GUC", { skip }, async (t) => {
  const source = await seededDatabase("ident_source");
  await releasePool(source);

  /** Toutes les voies (boot, modes de portée, CLI réels) refusent sans rien écrire. */
  async function assertRefusedEverywhere(name, label) {
    const before = await fullState(name);
    // Boot : seed ignoré, aucune écriture.
    assert.equal(await runSeed(name), null, `${label} : boot`);
    for (const mode of ["seed", "existing", "reset"]) {
      const client = await pool(name).connect();
      try {
        await client.query("BEGIN");
        const approval = {
          systemIdentifier: await systemIdentifier(name),
          database: name,
          databaseOid: await databaseOid(name),
        };
        await assert.rejects(openDemoSeedScope(client, { mode, approval }), (error) => error.code === DEMO_DATABASE_IDENTITY_MISMATCH, `${label} / ${mode}`);
        const guc = await client.query("SELECT coalesce(current_setting('somafrik.seed_writer', true), '') AS v");
        assert.equal(guc.rows[0].v, "", `${label} / ${mode} : GUC jamais posée`);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    }
    await releasePool(name);
    const clis = [
      ["demo-bootstrap-database.js", [], await bootstrapEnv(name)],
      ["seed-platform-bulk.js", ["--force"], await bootstrapEnv(name)],
      ["seed-demo-public.js", ["--force"], await bootstrapEnv(name)],
      ["migrate-test-data.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" })],
      ["fix-student-pins.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" })],
      ["fix-student-pins.js", [], await resetEnv(name)],
      ["repair-demo-role-memberships.js", [], await resetEnv(name)],
      ["seed-platform-bulk.js", ["--fresh"], await resetEnv(name)],
      ["reset-demo-environment.js", [], await resetEnv(name)],
    ];
    for (const [script, args, env] of clis) {
      const result = runCli(script, args, env);
      assert.notEqual(result.status, 0, `${label} / ${script} ${args.join(" ")} doit être refusé`);
      const expected = script === "seed-platform-bulk.js" && args.includes("--fresh")
        ? /DEMO_RESET_NOT_ATOMIC|seed-platform-bulk --fresh refusé/
        : new RegExp(DEMO_DATABASE_IDENTITY_MISMATCH);
      assert.match(result.output, expected, `${label} / ${script} : ${result.output.slice(-600)}`);
      await releasePool(name);
    }
    assert.deepEqual(await fullState(name), before, `${label} : état complet inchangé`);
  }

  await t.test("copie CREATE DATABASE … TEMPLATE", async () => {
    const copy = await createDatabase("ident_copy", source);
    await assertRefusedEverywhere(copy, "copie");
  });

  await t.test("restauration pg_dump → nouvelle base", async (sub) => {
    const dump = spawnSync("pg_dump", ["--no-owner", "--dbname", withDatabase(DATABASE_URL, source)], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 512,
    });
    if (dump.status !== 0) {
      sub.skip(`pg_dump indisponible ou incompatible : ${String(dump.stderr || dump.error).slice(0, 200)}`);
      return;
    }
    const restored = await createDatabase("ident_restored");
    // pg_dump client plus récent que le serveur (runner CI : pg_dump 17 → PostgreSQL 16) : seule la
    // ligne de session « SET transaction_timeout » (paramètre ≥ 17) est retirée ; le contenu restauré
    // est inchangé.
    const script = dump.stdout.replace(/^SET transaction_timeout = .*;$/m, "");
    const load = spawnSync("psql", ["-q", "-v", "ON_ERROR_STOP=1", "--dbname", withDatabase(DATABASE_URL, restored)], {
      input: script,
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 64,
    });
    assert.equal(load.status, 0, String(load.stderr).slice(-800));
    await assertRefusedEverywhere(restored, "restauration");
  });

  await t.test("base homonyme recréée (même nom, nouvel oid) puis restaurée", async () => {
    const homonym = await seededDatabase("ident_homonym");
    const oldOid = await databaseOid(homonym);
    await releasePool(homonym);
    const keep = await createDatabase("ident_homonym_keep", homonym);
    await adminQuery(`DROP DATABASE ${homonym} WITH (FORCE)`);
    await adminQuery(`CREATE DATABASE ${homonym} TEMPLATE ${keep}`);
    assert.notEqual(await databaseOid(homonym), oldOid, "oid différent");
    assert.equal((await one(homonym, "SELECT database_name FROM demo_seed_database")).database_name, homonym, "même nom");
    await releasePool(homonym);
    await assertRefusedEverywhere(homonym, "homonyme recréé");
    // Approbation portant l'ANCIEN oid (celui du marqueur) : refusée aussi (oid courant ≠).
    const stale = runCli("reset-demo-environment.js", [], await resetEnv(homonym, { SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: oldOid }));
    assert.notEqual(stale.status, 0);
    assert.match(stale.output, new RegExp(`${DEMO_DATABASE_IDENTITY_MISMATCH}|${DEMO_RESET_TARGET_REFUSED}`));
    await releasePool(homonym);
  });
});

test("#1219 session_replication_role ≠ origin → refus avant toute écriture (boot, portée, CLI)", { skip }, async () => {
  const name = await seededDatabase("replica_role");
  const before = await fullState(name);
  const client = await pool(name).connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    await assert.rejects(openDemoSeedScope(client, { mode: "existing" }), (error) => error.code === DEMO_SEED_REPLICATION_ROLE_REFUSED);
    const guc = await client.query("SELECT coalesce(current_setting('somafrik.seed_writer', true), '') AS v");
    assert.equal(guc.rows[0].v, "");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  await releasePool(name);
  for (const [script, env] of [
    ["reset-demo-environment.js", await resetEnv(name, { PGOPTIONS: "-c session_replication_role=replica" })],
    ["seed-platform-bulk.js", await bootstrapEnv(name, { PGOPTIONS: "-c session_replication_role=replica" })],
  ]) {
    const args = script === "seed-platform-bulk.js" ? ["--force"] : [];
    const result = runCli(script, args, env);
    assert.notEqual(result.status, 0, script);
    assert.match(result.output, new RegExp(DEMO_SEED_REPLICATION_ROLE_REFUSED), result.output.slice(-600));
    await releasePool(name);
  }
  assert.deepEqual(await fullState(name), before);
});

test("#1219 qualification public : un objet homonyme d'un autre schéma en tête du search_path est ignoré", { skip }, async () => {
  const name = await seededDatabase("shadow_schema");
  await pool(name).query(`CREATE SCHEMA p0shadow;
    CREATE TABLE p0shadow.demo_seed_database (system_identifier text, database_name text, database_oid oid);
    INSERT INTO p0shadow.demo_seed_database VALUES ('1', 'autre_base', 1);`);
  const client = await pool(name).connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path = p0shadow, public");
    const scope = await openDemoSeedScope(client, { mode: "existing" });
    assert.equal(scope.status, "demo", "marqueur lu dans public, pas dans p0shadow");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("#1219 reset Démo refusé AVANT toute purge : faux marqueur d'URL, mauvais endpoint, base non démo, copie, production, cluster ou oid non approuvé", { skip }, async () => {
  const demo = await bootstrappedDemoDatabase("reset_refusal");
  // R7: une base déjà verrouillée ne peut plus être alimentée par le seed
  // public sans ticket. Prouver le refus et le rollback AVANT de créer le
  // dataset témoin par le véritable reset atomique autorisé.
  const emptyBefore = await fullState(demo);
  await releasePool(demo);
  const seeded = runCli("seed-demo-public.js", [], cliEnv(demo, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.notEqual(seeded.status, 0, "seed hors ticket refusé après provisionnement");
  assert.match(seeded.output, /SEED_PROVENANCE_WRITE_FORBIDDEN/, seeded.output.slice(-800));
  await releasePool(demo);
  assert.deepEqual(await fullState(demo), emptyBefore, "seed sans ticket : aucun changement");
  await releasePool(demo);
  const reset = runCli("reset-demo-environment.js", [], await resetEnv(demo));
  assert.equal(reset.status, 0, reset.output.slice(-2000));
  const state = await markerState(demo);
  assert.ok(state.schools > 0 && state.users > 0, "dataset témoin non vide après reset autorisé");
  const demoBefore = await fullState(demo);

  // Base réelle (non vierge, non marquée) sur le même cluster, dont l'URL contient le marqueur.
  const real = await createDatabase("reset_refusal_real", schemaTemplate);
  const realSchool = await fictiveCountryAndSchool(real);
  await fictiveUser(real, { schoolId: realSchool.id, code: "USR-P0-RESET-REAL" });
  const realBefore = await fullState(real);
  // Copie d'une base démo (marqueur d'une autre base).
  const copy = await createDatabase("reset_refusal_copy", seededTemplate);
  const copyBefore = await fullState(copy);
  // Base vierge jamais bootstrapée.
  const virgin = await createDatabase("reset_refusal_virgin", schemaTemplate);
  const virginBefore = await fullState(virgin);
  for (const name of [demo, real, copy, virgin]) await releasePool(name);

  const cases = [
    ["sans autorisation distincte du reset", demo, { SOMAFRIK_DEMO_RESET_AUTHORIZED: undefined }, /SOMAFRIK_DEMO_RESET_AUTHORIZED=true requis/],
    ["confirmation seule (canal historique)", demo, { SOMAFRIK_DEMO_RESET_AUTHORIZED: undefined, SOMAFRIK_DEMO_RESET_APPROVED_TARGET: undefined, SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: undefined, SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: undefined }, /Reset Démo refusé/],
    ["production réelle", demo, { NODE_ENV: "production" }, /NODE_ENV=production/],
    ["mauvais endpoint (approbation d'une autre base)", demo, { SOMAFRIK_DEMO_RESET_APPROVED_TARGET: endpointOf(real) }, /endpoint approuvé/],
    ["mauvais port", demo, { SOMAFRIK_DEMO_RESET_APPROVED_TARGET: endpointOf(demo).replace(/:\d+\//, ":1/") }, /endpoint approuvé/],
    ["cluster non approuvé", demo, { SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER: "1000000000000000001" }, new RegExp(DEMO_RESET_TARGET_REFUSED)],
    ["oid absent de l'approbation", demo, { SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: undefined }, /APPROVED_DATABASE_OID/],
    ["oid non approuvé", demo, { SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID: "1" }, new RegExp(DEMO_RESET_TARGET_REFUSED)],
    ["faux marqueur d'URL : base réelle approuvée, marqueur absent", real, {}, new RegExp(DEMO_RESET_TARGET_REFUSED)],
    ["copie d'une base démo (identité du marqueur différente)", copy, {}, new RegExp(DEMO_DATABASE_IDENTITY_MISMATCH)],
    ["base vierge jamais bootstrapée (le reset ne bootstrape jamais)", virgin, {}, new RegExp(DEMO_RESET_TARGET_REFUSED)],
  ];
  for (const [label, name, overrides, pattern] of cases) {
    for (const [script, args] of [["reset-demo-environment.js", []], ["seed-platform-bulk.js", ["--fresh"]]]) {
      const result = runCli(script, args, dropUndefined(await resetEnv(name, overrides)));
      assert.notEqual(result.status, 0, `${label} / ${script} doit être refusé`);
      const expected = script === "seed-platform-bulk.js"
        ? /DEMO_RESET_NOT_ATOMIC|seed-platform-bulk --fresh refusé/
        : pattern;
      assert.match(result.output, expected, `${label} / ${script} : ${result.output.slice(-600)}`);
      await releasePool(name);
    }
    // La purge isolée du dataset public n'existe plus : toujours refusée (transaction unique).
    const isolated = runCli("seed-demo-public.js", ["--fresh"], dropUndefined(await resetEnv(name, overrides)));
    assert.notEqual(isolated.status, 0);
    assert.match(isolated.output, /DEMO_RESET_NOT_ATOMIC/, isolated.output.slice(-600));
    await releasePool(name);
  }
  assert.deepEqual(await fullState(demo), demoBefore, "base démo intacte");
  assert.deepEqual(await fullState(real), realBefore, "base réelle intacte");
  assert.deepEqual(await fullState(copy), copyBefore, "copie intacte");
  assert.deepEqual(await fullState(virgin), virginBefore, "base vierge intacte");
  assert.deepEqual(await provenanceTables(real), NO_PROVENANCE_OBJECTS, "aucun DDL sur la base réelle");
});

test("#1219 LOT B reset en UNE transaction : échec à chaque étape (purge … validation finale) → état complet inchangé", { skip }, async () => {
  const { RESET_STEPS, runDemoResetTransaction } = require("../scripts/reset-demo-environment");
  assert.deepEqual(RESET_STEPS, ["scope", "purge", "seed", "subscription", "planning", "showcase", "hardening", "validation"]);
  const name = await resetDemoDatabase("reset_atomic");
  const approval = { systemIdentifier: await systemIdentifier(name), database: name, databaseOid: await databaseOid(name) };
  const before = await fullState(name);
  assert.ok((await markerState(name)).users > 0, "état Démo complet avant les échecs");
  await releasePool(name);
  const silent = () => {};
  for (const failAt of RESET_STEPS) {
    const seen = [];
    await assert.rejects(
      runDemoResetTransaction({
        databaseUrl: withDatabase(DATABASE_URL, name),
        approval,
        internalSeedPin: "CI_DEMO_RESET_TEST_VALUE_1234567890",
        log: silent,
        hooks: {
          afterStep: async (step, client) => {
            seen.push(step);
            if (step === "purge") {
              // Preuve que la purge a eu lieu dans la transaction avant l'échec.
              assert.equal((await client.query("SELECT count(*)::int AS n FROM users")).rows[0].n, 0);
            }
            if (step === failAt) throw new Error(`P0_TEST_INJECTED_FAILURE:${step}`);
          },
        },
      }),
      new RegExp(`P0_TEST_INJECTED_FAILURE:${failAt}`),
    );
    assert.deepEqual(seen, RESET_STEPS.slice(0, RESET_STEPS.indexOf(failAt) + 1), `${failAt} : étapes parcourues`);
    assert.deepEqual(await fullState(name), before, `${failAt} : état complet inchangé après ROLLBACK`);
    await releasePool(name);
  }

  // Échecs réels injectés par trigger PostgreSQL (fonction de test, base jetable), CLI réel.
  await pool(name).query(`CREATE FUNCTION p0_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'P0_TEST_INJECTED_FAILURE:%', TG_TABLE_NAME; END $$`);
  const triggers = [
    ["classes", "BEFORE INSERT", "après purge, pendant le seed"],
    ["subscriptions", "BEFORE UPDATE", "abonnement"],
    ["course_schedule_weekly_slots", "BEFORE INSERT", "planning"],
    ["payment_allocations", "BEFORE INSERT", "données de démonstration"],
    ["users", "BEFORE UPDATE", "durcissement des identifiants"],
  ];
  const withTestFunction = await fullState(name);
  for (const [table, timing, label] of triggers) {
    await pool(name).query(`CREATE TRIGGER p0_test_fail ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION p0_test_fail()`);
    const armed = await fullState(name);
    await releasePool(name);
    const result = runCli("reset-demo-environment.js", [], await resetEnv(name));
    assert.notEqual(result.status, 0, label);
    assert.match(result.output, new RegExp(`P0_TEST_INJECTED_FAILURE:${table}`), `${label} : ${result.output.slice(-600)}`);
    assert.deepEqual(await fullState(name), armed, `${label} : état complet inchangé`);
    await pool(name).query(`DROP TRIGGER p0_test_fail ON ${table}`);
    assert.deepEqual(await fullState(name), withTestFunction);
  }
  await pool(name).query("DROP FUNCTION p0_test_fail()");
  assert.deepEqual(await fullState(name), before);
  assert.equal((await markerState(name)).markers, 1);
});

test("#1219 concurrence : un reset attend le verrou consultatif d'une transaction de seed en cours, sans rien écrire", { skip }, async () => {
  const name = await resetDemoDatabase("reset_lock");
  const before = await fullState(name);
  const holder = await pool(name).connect();
  let child;
  try {
    await holder.query("BEGIN");
    assert.equal((await openDemoSeedScope(holder, { mode: "existing" })).status, "demo");
    const env = await resetEnv(name);
    const done = new Promise((resolve) => {
      child = spawn(process.execPath, [path.join(BACKEND, "scripts", "reset-demo-environment.js")], { cwd: path.join(BACKEND, ".."), env });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("close", (status) => resolve({ status, output }));
    });
    // Le reset est bloqué sur le verrou consultatif (attente visible dans pg_locks).
    let waiting = 0;
    for (let attempt = 0; attempt < 120 && !waiting; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      waiting = (
        await one(
          name,
          `SELECT count(*)::int AS n FROM pg_locks l
           WHERE l.locktype = 'advisory' AND NOT l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        )
      ).n;
    }
    assert.ok(waiting >= 1, "le reset attend le verrou consultatif du seed");
    assert.deepEqual(await fullState(name), before, "aucune écriture pendant l'attente");
    await holder.query("ROLLBACK");
    const result = await done;
    assert.equal(result.status, 0, result.output.slice(-1500));
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    holder.release();
    if (child && child.exitCode === null) child.kill();
  }
  assert.equal((await markerState(name)).markers, 1);
});

test("#1219 flux Démo CI jetable : schéma → identité lue → bootstrap approuvé → demo:reset approuvé (rejouable)", { skip }, async () => {
  const name = await bootstrappedDemoDatabase("reset_flow");
  await releasePool(name);
  const result = runCli("reset-demo-environment.js", [], await resetEnv(name));
  assert.equal(result.status, 0, result.output.slice(-2000));
  assert.match(result.output, /Base Démo approuvée vérifiée : .* \(statut demo\)/);
  assert.match(result.output, /Dataset public Démo vérifié/);
  assert.match(result.output, /Reset Démo validé et committé en une transaction/);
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
