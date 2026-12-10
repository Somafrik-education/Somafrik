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
  TENANT_SEED_SCHOOL_NOT_DEMO,
  TENANT_SEED_USER_CODE_COLLISION,
} = require("./demoSeedProvenance");
const { shouldWriteDemoSeedToPostgres, assertDemoSeedCliAllowed } = require("../lib/demoSeedPolicy");
const seedData = require("../data");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent (exécuter via npm run test:backend-baseline:pg)";
const DB_PREFIX = "somafrik_tenant_p0_it";
const BACKEND = path.join(__dirname, "..");
const SEED_ENV_KEYS = ["NODE_ENV", "SOMAFRIK_SKIP_DEMO_SEED", "SOMAFRIK_DEMO_SEED_AUTHORIZED"];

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
            to_regclass('public.seed_account_provenance') IS NOT NULL AS accounts`,
  );
}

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
  // Le canal reset Démo exige ses propres gardes : APP_ENV=demo seul ne suffit pas.
  assert.throws(
    () => assertDemoSeedCliAllowed({ APP_ENV: "demo", SOMAFRIK_SKIP_DEMO_SEED: "true" }, { allowDemoReset: true }),
    { code: "DEMO_SEED_NOT_AUTHORIZED" },
  );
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
    assert.deepEqual(await provenanceTables(name), { schools: false, accounts: false });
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
  assert.deepEqual(result.seeded, result.control, "base sans établissement démo : aucune écriture de seed");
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
  const tables = await provenanceTables(name);
  if (tables.schools) {
    assert.equal((await one(name, "SELECT count(*)::int AS n FROM demo_seed_schools")).n, 0, "aucun établissement marqué");
    assert.equal((await one(name, "SELECT count(*)::int AS n FROM seed_account_provenance")).n, 0);
  }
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
  const removed = await pool(name).query(
    "DELETE FROM seed_account_provenance WHERE user_id = (SELECT id FROM users WHERE user_code = 'USR-PREFET-0001')",
  );
  assert.equal(removed.rowCount, 1);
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
  for (const key of [...SEED_ENV_KEYS, "APP_ENV", "SOMAFRIK_DEMO_RESET_CONFIRM", "SOMAFRIK_DEMO_DATABASE_URL_MARKER"]) {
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

test("#1219 CLI seed-platform-bulk : --fresh autorisé marque ses établissements ; --force refusé si un établissement non démo existe", { skip }, async () => {
  const name = await createDatabase("cli_bulk", schemaTemplate);
  await releasePool(name);
  const ok = runCli("seed-platform-bulk.js", ["--fresh"], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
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
  // Base démo créée par le bulk, puis un compte du bulk est remplacé par un compte hors seed.
  const ok = runCli("seed-platform-bulk.js", ["--fresh"], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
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

test("#1219 CLI fix-student-pins : élèves d'établissements non démo jamais touchés ; comptes du seed seuls réalignés", { skip }, async () => {
  const name = await createDatabase("cli_pins", seededTemplate);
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
  const result = runCli("fix-student-pins.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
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

test("#1219 CLI migrate-test-data : un établissement réel vide n'est jamais alimenté", { skip }, async () => {
  const name = await createDatabase("cli_migrate", schemaTemplate);
  await fictiveCountryAndSchool(name);
  const before = await digest(name);
  await releasePool(name);
  const result = runCli("migrate-test-data.js", [], cliEnv(name, { SOMAFRIK_DEMO_SEED_AUTHORIZED: "true" }));
  assert.equal(result.status, 0, result.output.slice(-1500));
  assert.match(result.output, /0 etablissement\(s\) alimentes/);
  assert.equal(await digest(name), before);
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
