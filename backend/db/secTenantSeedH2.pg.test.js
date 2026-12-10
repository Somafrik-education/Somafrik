"use strict";

/**
 * SECURITY-TENANT-01 / H2 (#1213) — les seeds ne renomment ni ne réutilisent plus une classe,
 * un enseignant ou un élève d'un AUTRE établissement (PostgreSQL réel, bases jetables, AUCUN mock).
 *
 * Les trois sites réels sont exécutés tels quels :
 *   - PostgresRepository#seedAcademicData (seed démo) ;
 *   - backend/scripts/seed-platform-bulk.js insertSchoolBundle ;
 *   - backend/scripts/migrate-test-data.js migrateSchool.
 *
 * Pour chaque collision de code (class_code, teacher_code, student_code unique globalement) :
 *   - erreur explicite TENANT_SEED_CODE_COLLISION ;
 *   - la ligne de l'autre établissement est strictement inchangée (octet pour octet) ;
 *   - la transaction du seed est annulée : aucune ligne créée pour l'établissement courant
 *     (atomicité), aucune inscription ni affectation ne référence la ligne étrangère.
 * Témoin : sans collision, le seed démo réussit ; un code déjà présent dans le MÊME établissement est
 * mis à jour et sa ligne réutilisée (comportement inchangé).
 *
 * Bases créées : somafrik_tenant_h2_it_* (supprimées à la fin ; seules celles créées ici).
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { currentDatabaseIdentity, openDemoSeedScope } = require("./demoSeedProvenance");
const { createPostgresRepository } = require("./repositoryFactory");
const { TENANT_SEED_CODE_COLLISION } = require("./tenantSeedGuard");
const seedData = require("../data");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent (exécuter via npm run test:backend-baseline:pg)";
const DB_PREFIX = "somafrik_tenant_h2_it";

const created = [];
const pools = new Map();

function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

function pool(name) {
  if (!pools.has(name)) pools.set(name, new Pool({ connectionString: withDatabase(DATABASE_URL, name), max: 3 }));
  return pools.get(name);
}

async function one(name, sql, params) {
  return (await pool(name).query(sql, params)).rows[0];
}

async function createDatabase(suffix) {
  const name = `${DB_PREFIX}_${suffix}`;
  assert.match(name, /^somafrik_tenant_h2_it_[a-z0-9_]+$/);
  const admin = new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres"), max: 1 });
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    // Jamais de suppression préalable : une base homonyme est un résidu à examiner, pas à écraser.
    assert.equal(existing.rowCount, 0, `base ${name} déjà présente : résidu d'une exécution précédente`);
    await admin.query(`CREATE DATABASE ${name}`);
    created.push(name);
  } finally {
    await admin.end();
  }
  return name;
}

/** Démarrage réel (schema.sql + ensure*), sans seed démo automatique. */
async function bootedDatabase(suffix) {
  const name = await createDatabase(suffix);
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(withDatabase(DATABASE_URL, name));
  try {
    await repo.init();
  } finally {
    await repo.pool.end().catch(() => {});
  }
  // #1219 : base de test vierge marquée comme base démo par le bootstrap non destructif,
  // avant toute fixture (une base non vierge sans marqueur n'est jamais qualifiée). L'identité
  // de la base jetable créée ci-dessus est l'identité approuvée du bootstrap.
  const client = await pool(name).connect();
  try {
    await client.query("BEGIN");
    const identity = await currentDatabaseIdentity(client);
    const approval = {
      systemIdentifier: identity.systemIdentifier,
      database: identity.databaseName,
      databaseOid: identity.databaseOid,
    };
    const scope = await openDemoSeedScope(client, { mode: "seed", approval, source: "test:h2" });
    assert.equal(scope.status, "bootstrapped");
    await client.query("COMMIT");
  } finally {
    client.release();
  }
  return name;
}

const SCHOOL_CODES = { A: "CD-2026-0931", B: "CD-2026-0932" };

async function insertSchool(name, short) {
  const p = pool(name);
  const countryId = (await one(name,
    `INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('RDC','CD','+243','CDF')
     ON CONFLICT (iso_code) DO UPDATE SET name = EXCLUDED.name RETURNING id`)).id;
  await p.query("ALTER TABLE schools DISABLE TRIGGER USER");
  try {
    return await one(name,
      `INSERT INTO schools (country_id, school_code, login_code, short_code, name, status)
       VALUES ($1,$2,$3,$4,$5,'active') RETURNING *`,
      [countryId, SCHOOL_CODES[short], `CD-H2${short}-26-001`, `H2${short}`, `École H2 ${short}`]);
  } finally {
    await p.query("ALTER TABLE schools ENABLE TRIGGER USER");
  }
}

/** Établissement B « étranger » possédant une ligne au code donné. Renvoie l'instantané de la ligne. */
async function foreignRow(name, schoolB, table, code) {
  const yearId = (await one(name,
    `INSERT INTO academic_years (school_id, name) VALUES ($1,'2024-2025')
     ON CONFLICT (school_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [schoolB.id])).id;
  if (table === "classes") {
    await one(name, "INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES ($1,$2,$3,'Classe B intacte') RETURNING id",
      [schoolB.id, yearId, code]);
  } else if (table === "teachers") {
    await one(name, "INSERT INTO teachers (school_id, teacher_code, speciality) VALUES ($1,$2,'Spécialité B intacte') RETURNING id",
      [schoolB.id, code]);
  } else {
    await one(name, "INSERT INTO students (school_id, student_code, first_name, last_name) VALUES ($1,$2,'PrénomB','NomB') RETURNING id",
      [schoolB.id, code]);
  }
  return snapshot(name, table, code);
}

const CODE_COLUMN = { classes: "class_code", teachers: "teacher_code", students: "student_code" };

async function snapshot(name, table, code) {
  return one(name, `SELECT to_jsonb(t) AS row FROM ${table} t WHERE ${CODE_COLUMN[table]} = $1`, [code]);
}

/** Exécute fn(client) dans une transaction comme les seeds ; renvoie l'erreur levée (ou null). */
async function inSeedTransaction(name, fn) {
  const client = await pool(name).connect();
  try {
    await client.query("BEGIN");
    try {
      // #1219 : les seeds n'écrivent que dans un établissement de démonstration. A joue
      // l'établissement créé par le seed (marqué dans la transaction) ; B reste non démo.
      await openDemoSeedScope(client);
      await client.query(
        `INSERT INTO demo_seed_schools (school_id, source)
         SELECT id, 'test:h2' FROM schools WHERE school_code = $1
         ON CONFLICT (school_id) DO NOTHING`,
        [SCHOOL_CODES.A],
      );
      await fn(client);
      await client.query("COMMIT");
      return null;
    } catch (error) {
      await client.query("ROLLBACK");
      return error;
    }
  } finally {
    client.release();
  }
}

async function counts(name, schoolId) {
  return one(name,
    `SELECT (SELECT count(*) FROM classes WHERE school_id = $1)::int AS classes,
            (SELECT count(*) FROM teachers WHERE school_id = $1)::int AS teachers,
            (SELECT count(*) FROM students WHERE school_id = $1)::int AS students,
            (SELECT count(*) FROM enrollments WHERE school_id = $1)::int AS enrollments,
            (SELECT count(*) FROM teacher_assignments WHERE school_id = $1)::int AS teacher_assignments,
            (SELECT count(*) FROM academic_years WHERE school_id = $1)::int AS academic_years`, [schoolId]);
}

/** Aucune ligne enfant ne référence une ligne parente d'un autre établissement (toute la base). */
async function crossTenantChildren(name) {
  return (await one(name,
    `SELECT ((SELECT count(*) FROM enrollments e JOIN classes c ON c.id = e.class_id WHERE c.school_id <> e.school_id)
          + (SELECT count(*) FROM enrollments e JOIN students s ON s.id = e.student_id WHERE s.school_id <> e.school_id)
          + (SELECT count(*) FROM teacher_assignments ta JOIN classes c ON c.id = ta.class_id WHERE c.school_id <> ta.school_id)
          + (SELECT count(*) FROM teacher_assignments ta JOIN teachers t ON t.id = ta.teacher_id WHERE t.school_id <> ta.school_id)
          )::int AS n`)).n;
}

function repoFor(name) {
  return createPostgresRepository(withDatabase(DATABASE_URL, name));
}

/** Appelle le vrai seed démo pour l'établissement A. */
async function runDemoSeed(name, schoolA) {
  const repo = repoFor(name);
  try {
    return await inSeedTransaction(name, (client) =>
      repo.seedAcademicData(client, { schoolIds: new Map([[seedData.school.code, schoolA.id]]), userIds: new Map() }));
  } finally {
    await repo.pool.end().catch(() => {});
  }
}

function assertCollision(error, table) {
  assert.ok(error, "le seed doit échouer");
  assert.equal(error.code, TENANT_SEED_CODE_COLLISION, String(error && error.stack));
  assert.equal(error.table, table);
}

before(() => {
  if (skip) return;
  const host = new URL(DATABASE_URL).hostname;
  // Garde : bases jetables uniquement sur une instance locale de test.
  assert.ok(["localhost", "127.0.0.1", "::1", "[::1]"].includes(host), `DATABASE_URL doit viser localhost (reçu ${host})`);
});

after(async () => {
  for (const p of pools.values()) await p.end().catch(() => {});
  if (!created.length) return;
  const admin = new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres"), max: 1 });
  try {
    for (const name of created) {
      assert.match(name, /^somafrik_tenant_h2_it_[a-z0-9_]+$/);
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
});

for (const table of ["classes", "teachers", "students"]) {
  test(`H2 seed démo : collision ${table} inter-établissements refusée, ligne étrangère intacte, transaction annulée`, { skip }, async () => {
    const name = await bootedDatabase(`demo_${table}`);
    const schoolA = await insertSchool(name, "A");
    const schoolB = await insertSchool(name, "B");
    const code = { classes: seedData.classes[0].publicId, teachers: seedData.teachers[0].publicId, students: seedData.students[0].matricule }[table];
    const before = await foreignRow(name, schoolB, table, code);
    const beforeB = await counts(name, schoolB.id);

    const error = await runDemoSeed(name, schoolA);

    assertCollision(error, table);
    assert.deepEqual(await snapshot(name, table, code), before, "ligne de l'autre établissement inchangée");
    assert.deepEqual(await counts(name, schoolB.id), beforeB, "établissement B inchangé");
    assert.deepEqual(await counts(name, schoolA.id),
      { classes: 0, teachers: 0, students: 0, enrollments: 0, teacher_assignments: 0, academic_years: 0 },
      "atomicité : rien n'est créé pour A");
    assert.equal(await crossTenantChildren(name), 0);
  });
}

test("H2 seed démo témoin : sans collision, succès ; code déjà présent dans le MÊME établissement mis à jour et réutilisé", { skip }, async () => {
  const name = await bootedDatabase("demo_control");
  const schoolA = await insertSchool(name, "A");
  await insertSchool(name, "B");
  // Classe préexistante de A portant le code du seed : le chemin de mise à jour même établissement est conservé.
  const yearA = (await one(name, "INSERT INTO academic_years (school_id, name) VALUES ($1,'2024-2025') RETURNING id", [schoolA.id])).id;
  const existing = (await one(name,
    "INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES ($1,$2,$3,'Ancien nom A') RETURNING id",
    [schoolA.id, yearA, seedData.classes[0].publicId])).id;

  assert.equal(await runDemoSeed(name, schoolA), null);

  const c = await counts(name, schoolA.id);
  assert.ok(c.classes > 0 && c.teachers > 0 && c.students > 0 && c.enrollments > 0 && c.teacher_assignments > 0, JSON.stringify(c));
  const row = await one(name, "SELECT id, school_id, name FROM classes WHERE class_code = $1", [seedData.classes[0].publicId]);
  assert.equal(row.id, existing, "même ligne réutilisée");
  assert.equal(row.school_id, schoolA.id);
  assert.equal(row.name, seedData.classes[0].name, "mise à jour même établissement conservée");
  assert.equal(await crossTenantChildren(name), 0);
});

// seed-platform-bulk : students n'est pas upserté par code (INSERT sans ON CONFLICT, code généré par
// PostgreSQL) ; seules les entités classes et teachers y présentent le mécanisme H2.
for (const table of ["classes", "teachers"]) {
  test(`H2 seed-platform-bulk : collision ${table} refusée, aucune modification de B, rien créé pour A`, { skip }, async () => {
    const { insertSchoolBundle } = require("../scripts/seed-platform-bulk");
    const { buildBulkPlatformSeed } = require("../lib/bulkPlatformSeed");
    const bundle = buildBulkPlatformSeed().schoolBundles[0];
    const name = await bootedDatabase(`bulk_${table}`);
    const schoolA = await insertSchool(name, "A");
    const schoolB = await insertSchool(name, "B");
    const code = { classes: bundle.classes[0].publicId, teachers: bundle.teachers[0].publicId }[table];
    const before = await foreignRow(name, schoolB, table, code);
    const beforeB = await counts(name, schoolB.id);

    const error = await inSeedTransaction(name, (client) => insertSchoolBundle(client, bundle, schoolA.id));

    assertCollision(error, table);
    assert.deepEqual(await snapshot(name, table, code), before, "ligne de l'autre établissement inchangée");
    assert.deepEqual(await counts(name, schoolB.id), beforeB);
    assert.deepEqual(await counts(name, schoolA.id),
      { classes: 0, teachers: 0, students: 0, enrollments: 0, teacher_assignments: 0, academic_years: 0 });
    assert.equal(await crossTenantChildren(name), 0);
  });
}

// migrate-test-data : students.student_code n'est pas exercé ici : le trigger d'identifiant canonique
// (20260823) réécrit le code des élèves insérés par ce script, si bien qu'aucune collision de student_code
// n'y est atteignable ; la garde reste en place et la collision élève est couverte par le seed démo.
// Ce script échoue par ailleurs, AVANT et APRÈS ce correctif, sur le compte élève
// (STUDENT_CANONICAL_IDENTIFIER_REQUIRED) : échec préexistant hors périmètre H2, distingué ci-dessous.
for (const table of ["classes", "teachers"]) {
  test(`H2 migrate-test-data : collision ${table} refusée sans modification ni réutilisation`, { skip }, async () => {
    const { migrateSchool } = require("../scripts/migrate-test-data");
    const name = await bootedDatabase(`migrate_${table}`);
    const schoolA = await insertSchool(name, "A");
    const schoolB = await insertSchool(name, "B");
    const scoped = (value) => `${schoolA.school_code}-${value}`.replace(/[^A-Za-z0-9-]/g, "-").replace(/-+/g, "-").slice(0, 64);
    const code = { classes: scoped(seedData.classes[0].publicId), teachers: scoped(seedData.teachers[0].publicId) }[table];
    const before = await foreignRow(name, schoolB, table, code);
    const beforeB = await counts(name, schoolB.id);

    const error = await inSeedTransaction(name, (client) => migrateSchool(client, schoolA));

    assertCollision(error, table);
    assert.deepEqual(await snapshot(name, table, code), before);
    assert.deepEqual(await counts(name, schoolB.id), beforeB);
    assert.deepEqual(await counts(name, schoolA.id),
      { classes: 0, teachers: 0, students: 0, enrollments: 0, teacher_assignments: 0, academic_years: 0 });
    assert.equal(await crossTenantChildren(name), 0);
  });
}

test("H2 migrate-test-data témoin : sans collision, l'échec préexistant reste STUDENT_CANONICAL_IDENTIFIER_REQUIRED (pas H2)", { skip }, async () => {
  const { migrateSchool } = require("../scripts/migrate-test-data");
  const name = await bootedDatabase("migrate_preexisting");
  const schoolA = await insertSchool(name, "A");
  await insertSchool(name, "B");
  const error = await inSeedTransaction(name, (client) => migrateSchool(client, schoolA));
  // Distinction : l'échec n'est PAS une collision H2 ; il provient du trigger 20260823, comme sur develop.
  assert.ok(error, "échec préexistant attendu (hors périmètre H2)");
  assert.notEqual(error.code, TENANT_SEED_CODE_COLLISION);
  assert.match(String(error.message), /STUDENT_CANONICAL_IDENTIFIER_REQUIRED/);
  assert.deepEqual(await counts(name, schoolA.id),
    { classes: 0, teachers: 0, students: 0, enrollments: 0, teacher_assignments: 0, academic_years: 0 }, "transaction annulée");
});

test("H2 couverture statique : tout upsert sur code unique global des trois fichiers est borné à l'établissement", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = path.resolve(__dirname, "..");
  const TABLE = { class_code: "classes", teacher_code: "teachers", student_code: "students" };
  const found = [];
  for (const site of ["db/postgresRepository.js", "scripts/seed-platform-bulk.js", "scripts/migrate-test-data.js"]) {
    const src = fs.readFileSync(path.join(root, site), "utf8");
    // Corps du seed démo dans postgresRepository : seule zone où la garde explicite est exigée.
    const seedStart = site.startsWith("db/") ? src.indexOf("async seedAcademicData(") : 0;
    const seedEnd = site.startsWith("db/") ? src.indexOf("\n  async ", seedStart + 10) : src.length;
    for (const m of src.matchAll(/ON CONFLICT \((class_code|teacher_code|student_code)\) DO UPDATE SET/g)) {
      const stmt = src.slice(m.index, src.indexOf("RETURNING", m.index));
      const inSeed = m.index > seedStart && m.index < seedEnd;
      found.push(`${site}:${m[1]}:${inSeed ? "seed" : "runtime"}`);
      assert.ok(stmt.includes(`WHERE ${TABLE[m[1]]}.school_id = EXCLUDED.school_id`), `${site} : upsert ${m[1]} non borné à l'établissement`);
      if (inSeed) {
        assert.match(src.slice(m.index, m.index + 700), new RegExp(`requireSameTenantRow\\(r, \\{ table: "${TABLE[m[1]]}"`),
          `${site} : ${m[1]} sans garde explicite`);
      }
    }
  }
  assert.deepEqual(found.sort(), [
    "db/postgresRepository.js:class_code:seed",
    "db/postgresRepository.js:student_code:runtime", // materializeBackOfficeStudent : déjà borné sur develop
    "db/postgresRepository.js:student_code:seed",
    "db/postgresRepository.js:teacher_code:runtime", // materializeBackOfficeTeacher : déjà borné sur develop
    "db/postgresRepository.js:teacher_code:seed",
    "scripts/migrate-test-data.js:class_code:seed",
    "scripts/migrate-test-data.js:student_code:seed",
    "scripts/migrate-test-data.js:teacher_code:seed",
    "scripts/seed-platform-bulk.js:class_code:seed",
    "scripts/seed-platform-bulk.js:teacher_code:seed",
  ]);
});

test("H2 non-régression : seed-demo-public exécute toujours le writer bulk ; un simple require n'exécute rien", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  // Le writer n'exécute main() qu'en CLI ; l'adaptateur Démo publique (demo:reset) doit l'appeler explicitement.
  const bulk = require("../scripts/seed-platform-bulk");
  assert.equal(typeof bulk.runCli, "function");
  assert.equal(typeof bulk.insertSchoolBundle, "function");
  const adapter = fs.readFileSync(path.resolve(__dirname, "../scripts/seed-demo-public.js"), "utf8");
  assert.match(adapter, /require\("\.\/seed-platform-bulk"\)\.runCli\(\);/);
  // Aucun autre module ne dépend d'un effet de bord au require de ces deux scripts.
  const { execFileSync } = require("node:child_process");
  const refs = execFileSync("git", ["grep", "-n", "-E", "require\\([\"'][./]*(scripts/)?(seed-platform-bulk|migrate-test-data)[\"']\\)", "--", "backend", "scripts"],
    { cwd: path.resolve(__dirname, "../.."), encoding: "utf8" }).trim().split("\n").filter(Boolean)
    .filter((l) => !l.startsWith("backend/db/secTenantSeedH2.pg.test.js"));
  // #1219 / LOT B : le reset Démo (transaction unique) importe le writer et l'appelle
  // explicitement (writePlatformSeed) ; il ne dépend d'aucun effet de bord au require.
  assert.deepEqual(refs.map((l) => l.split(":")[0]), [
    "backend/scripts/reset-demo-environment.js",
    "backend/scripts/seed-demo-public.js",
  ]);
  assert.equal(typeof bulk.writePlatformSeed, "function");
  const reset = fs.readFileSync(path.resolve(__dirname, "../scripts/reset-demo-environment.js"), "utf8");
  assert.match(reset, /const \{ writePlatformSeed \} = require\("\.\/seed-platform-bulk"\);/);
  assert.match(reset, /await writePlatformSeed\(client, seed, \{/);
});
