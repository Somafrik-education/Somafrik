"use strict";

/**
 * SECURITY-TENANT-01 / LOT 1 — outillage de migration des FK composites d'intégrité tenant
 * (PostgreSQL réel, bases jetables, AUCUN mock).
 *
 * Les fichiers backend/db/migrations/20261208_tenant_integrity_* sont exécutés par `psql`,
 * exactement comme l'opérateur (ON_ERROR_STOP, --single-transaction selon l'en-tête de chaque
 * fichier). Ils ne sont JAMAIS appliqués au démarrage : ce test vérifie au contraire qu'un
 * démarrage réel (repository.init) n'en pose aucun et reste compatible après migration.
 *
 * Couvre : application, idempotence, readiness, rejet cross-tenant (23503 + nom de FK attendu),
 * MATCH SIMPLE (enrollments.class_id NULL), écart préexistant (STOP, aucune correction),
 * homonymes incompatibles, provenance du rollback, dépendances, lock_timeout (55P03, aucun objet
 * partiel), index INVALID laissé par CONCURRENTLY, verrous réellement pris (pg_locks), écritures
 * concurrentes pendant VALIDATE, rôle non propriétaire, base vide.
 *
 * Bases créées : somafrik_tenant_integrity_l1_it_* (supprimées à la fin ; seules celles créées ici).
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { Pool } = require("pg");
const { createPostgresRepository } = require("./repositoryFactory");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent (exécuter via npm run test:backend-baseline:pg)";
const DB_PREFIX = "somafrik_tenant_integrity_l1_it";
const NON_OWNER_ROLE = "somafrik_t01_l1_nonowner_it";
const MIGRATIONS = path.resolve(__dirname, "migrations");
const F = {
  preflight: "20261208_tenant_integrity.preflight.sql",
  verify: "20261208_tenant_integrity.verify.sql",
  keys: "20261208_tenant_integrity_01_parent_keys.sql",
  keysRollback: "20261208_tenant_integrity_01_parent_keys.rollback.sql",
  ta: "20261208_tenant_integrity_02_teacher_assignments.sql",
  taValidate: "20261208_tenant_integrity_02_teacher_assignments.validate.sql",
  taRollback: "20261208_tenant_integrity_02_teacher_assignments.rollback.sql",
  en: "20261208_tenant_integrity_03_enrollments.sql",
  enValidate: "20261208_tenant_integrity_03_enrollments.validate.sql",
  enRollback: "20261208_tenant_integrity_03_enrollments.rollback.sql",
};
// Fichiers transactionnels (en-tête : --single-transaction) ; les autres sont exécutés en autocommit.
const SINGLE_TRANSACTION = new Set([F.keysRollback, F.ta, F.taRollback, F.en, F.enRollback]);
const MARKER = "somafrik:security-tenant-01:l1-migration";
const PARENT_KEYS = ["uq_academic_years_school_id_id", "uq_classes_school_id_id", "uq_teachers_school_id_id"];
const TA_FKS = [
  "teacher_assignments_academic_year_tenant_fk",
  "teacher_assignments_class_tenant_fk",
  "teacher_assignments_subject_tenant_fk",
  "teacher_assignments_teacher_tenant_fk",
];
const EN_FKS = ["enrollments_academic_year_tenant_fk", "enrollments_class_tenant_fk", "enrollments_student_tenant_fk"];

const created = { databases: [], role: false };
const pools = new Map();

function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

function adminPool() {
  return new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres"), max: 1 });
}

function pool(name) {
  if (!pools.has(name)) pools.set(name, new Pool({ connectionString: withDatabase(DATABASE_URL, name), max: 6 }));
  return pools.get(name);
}

async function createDatabase(suffix) {
  const name = `${DB_PREFIX}_${suffix}`;
  assert.match(name, /^somafrik_tenant_integrity_l1_it_[a-z0-9_]+$/);
  const admin = adminPool();
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    // Jamais de suppression préalable : une base homonyme est un résidu à examiner, pas à écraser.
    assert.equal(existing.rowCount, 0, `base ${name} déjà présente : résidu d'une exécution précédente`);
    await admin.query(`CREATE DATABASE ${name}`);
    created.databases.push(name);
  } finally {
    await admin.end();
  }
  return name;
}

/** Démarrage réel (schema.sql + ensure*). Lève si le démarrage échoue. */
async function boot(name) {
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(withDatabase(DATABASE_URL, name));
  try {
    await repo.init();
  } finally {
    await repo.pool.end().catch(() => {});
  }
}

/** Exécute un fichier de migration avec psql, comme l'opérateur. */
function psql(name, file, { url } = {}) {
  const args = [url || withDatabase(DATABASE_URL, name), "-X", "-A", "-F", "|", "-v", "ON_ERROR_STOP=1"];
  if (SINGLE_TRANSACTION.has(file)) args.push("--single-transaction");
  args.push("-f", path.join(MIGRATIONS, file));
  return new Promise((resolve, reject) => {
    const child = spawn("psql", args, { env: { PATH: process.env.PATH, PGCONNECT_TIMEOUT: "10" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function psqlOk(name, file, opts) {
  const res = await psql(name, file, opts);
  assert.equal(res.code, 0, `${file} : code ${res.code}\n${res.stderr}`);
  return res;
}

async function psqlFails(name, file, pattern, opts) {
  const res = await psql(name, file, opts);
  assert.equal(res.code, 3, `${file} devait échouer (ON_ERROR_STOP) : code ${res.code}\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, pattern);
  return res;
}

async function readiness(name) {
  const { stdout } = await psqlOk(name, F.verify);
  const rows = stdout.split("\n").map((l) => l.split("|")).filter((c) => c.length === 5 && c[0] !== "kind");
  const objects = Object.fromEntries(rows.filter((c) => c[0] !== "READY").map((c) => [c[2], { state: c[3], ok: c[4] === "t" }]));
  const ready = Object.fromEntries(rows.filter((c) => c[0] === "READY").map((c) => [c[1], c[4] === "t"]));
  return { objects, ready };
}

/** Empreinte du catalogue concerné : index, contraintes, commentaires, validation. */
async function catalog(name) {
  const { rows } = await pool(name).query(`
    SELECT 'index' AS kind, c.relname AS name, t.relname AS tbl, pg_get_indexdef(c.oid) AS def,
           coalesce(obj_description(c.oid, 'pg_class'), '') AS note, i.indisvalid::text AS state
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
     WHERE t.relnamespace = 'public'::regnamespace
       AND t.relname IN ('classes','teachers','academic_years','subjects','students','teacher_assignments','enrollments')
    UNION ALL
    SELECT 'constraint', con.conname, t.relname, pg_get_constraintdef(con.oid),
           coalesce(obj_description(con.oid, 'pg_constraint'), ''), con.convalidated::text
      FROM pg_constraint con JOIN pg_class t ON t.oid = con.conrelid
     WHERE t.relnamespace = 'public'::regnamespace
       AND t.relname IN ('classes','teachers','academic_years','subjects','students','teacher_assignments','enrollments')
     ORDER BY 1, 2, 3`);
  return rows;
}

async function dataFingerprint(name) {
  const { rows } = await pool(name).query(`
    SELECT (SELECT md5(coalesce(string_agg(t::text, ',' ORDER BY id), '')) FROM teacher_assignments t) AS ta,
           (SELECT md5(coalesce(string_agg(e::text, ',' ORDER BY id), '')) FROM enrollments e) AS en,
           (SELECT md5(coalesce(string_agg(c::text, ',' ORDER BY id), '')) FROM classes c) AS classes`);
  return rows[0];
}

async function one(name, sql, params) {
  return (await pool(name).query(sql, params)).rows[0];
}

async function seedSchool(name, short) {
  const p = pool(name);
  const countryId = (await one(name,
    `INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('RDC','CD','+243','CDF')
     ON CONFLICT (iso_code) DO UPDATE SET name = EXCLUDED.name RETURNING id`)).id;
  await p.query("ALTER TABLE schools DISABLE TRIGGER USER");
  const schoolId = (await one(name,
    "INSERT INTO schools (country_id, school_code, login_code, short_code, name, status) VALUES ($1,$2,$3,$4,$5,'active') RETURNING id",
    [countryId, short === "LA" ? "CD-2026-0921" : "CD-2026-0922", `CD-${short}-26-001`, short, `École ${short}`])).id;
  await p.query("ALTER TABLE schools ENABLE TRIGGER USER");
  const yearId = (await one(name, "INSERT INTO academic_years (school_id, name) VALUES ($1,'2026-2027') RETURNING id", [schoolId])).id;
  const classId = (await one(name,
    "INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES ($1,$2,$3,'Classe') RETURNING id",
    [schoolId, yearId, `T1-${short}-C1`])).id;
  const subjectId = (await one(name,
    "INSERT INTO subjects (school_id, subject_code, name) VALUES ($1,$2,'Matière') RETURNING id", [schoolId, `T1-${short}-S1`])).id;
  const teacherId = (await one(name,
    "INSERT INTO teachers (school_id, teacher_code) VALUES ($1,$2) RETURNING id", [schoolId, `T1-${short}-T1`])).id;
  const studentId = (await one(name,
    "INSERT INTO students (school_id, student_code, first_name, last_name) VALUES ($1,$2,'Prénom','Nom') RETURNING id",
    [schoolId, `T1-${short}-E1`])).id;
  const student2Id = (await one(name,
    "INSERT INTO students (school_id, student_code, first_name, last_name) VALUES ($1,$2,'Prénom','Nom') RETURNING id",
    [schoolId, `T1-${short}-E2`])).id;
  return { schoolId, yearId, classId, subjectId, teacherId, studentId, student2Id };
}

/** Base démarrée + deux établissements A/B + une affectation et une inscription témoins en A. */
async function seededDatabase(suffix) {
  const name = await createDatabase(suffix);
  await boot(name);
  const a = await seedSchool(name, "LA");
  const b = await seedSchool(name, "LB");
  await insertTa(name, a, {});
  await insertEn(name, a, {});
  return { name, a, b };
}

function insertTa(name, a, override) {
  const v = { school: a.schoolId, teacher: a.teacherId, cls: a.classId, subject: a.subjectId, year: a.yearId, ...override };
  return pool(name).query(
    `INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [v.school, v.teacher, v.cls, v.subject, v.year, `role-${Math.random().toString(36).slice(2, 10)}`]
  );
}

function insertEn(name, a, override) {
  const v = { school: a.schoolId, student: a.studentId, cls: a.classId, year: a.yearId, ...override };
  return pool(name).query(
    "INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id) VALUES ($1,$2,$3,$4) RETURNING id",
    [v.school, v.student, v.cls, v.year]
  );
}

async function expectFk(promise, constraint) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, "23503", `${err.code} ${err.message}`);
    assert.equal(err.constraint, constraint);
    return true;
  });
}

async function applyAll(name) {
  await psqlOk(name, F.keys);
  await psqlOk(name, F.ta);
  await psqlOk(name, F.taValidate);
  await psqlOk(name, F.en);
  await psqlOk(name, F.enValidate);
}

async function lockModes(name, pid) {
  const { rows } = await pool(name).query(
    `SELECT c.relname, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE l.pid = $1 AND l.granted AND c.relname IN ('teacher_assignments','classes','teachers','academic_years','subjects')
      ORDER BY 1, 2`,
    [pid]
  );
  return rows.map((r) => `${r.relname}:${r.mode}`);
}

const main = {};

before(async () => {
  if (skip) return;
  execFileSync("psql", ["--version"], { stdio: "ignore" }); // psql obligatoire : chemin réel de l'opérateur.
  const admin = adminPool();
  try {
    const host = (await admin.query("SELECT inet_server_addr()::text AS a")).rows[0].a;
    assert.ok(host === null || /^(127\.|::1)/.test(host), `cluster de test non local : ${host}`);
  } finally {
    await admin.end();
  }
  Object.assign(main, await seededDatabase("main"));
  main.bootCatalog = await catalog(main.name);
  main.bootData = await dataFingerprint(main.name);
});

after(async () => {
  for (const p of pools.values()) await p.end().catch(() => {});
  if (skip) return;
  const admin = adminPool();
  try {
    for (const name of created.databases) {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
    if (created.role) await admin.query(`DROP ROLE IF EXISTS ${NON_OWNER_ROLE}`);
  } finally {
    await admin.end();
  }
});

test("01. démarrage réel : aucun objet SECURITY-TENANT-01 posé, readiness non prête, préflight GO, cross-tenant encore accepté", { skip }, async () => {
  const names = main.bootCatalog.map((r) => r.name);
  for (const reserved of [...PARENT_KEYS, ...TA_FKS, ...EN_FKS]) assert.ok(!names.includes(reserved), reserved);
  assert.ok(names.includes("uq_subjects_school_id_id"));
  assert.ok(names.includes("students_school_id_id_uidx"));
  const { ready, objects } = await readiness(main.name);
  assert.deepEqual(ready, { enrollments: false, teacher_assignments: false });
  assert.equal(objects.uq_classes_school_id_id.state, "absent");
  assert.equal(objects.teacher_assignments_class_tenant_fk.state, "absent");
  const pre = await psqlOk(main.name, F.preflight);
  assert.match(pre.stderr, /TENANT_INTEGRITY_PREFLIGHT_GO/);
  assert.doesNotMatch(pre.stdout, /\|t$/m, "aucun contrôle bloquant");
  // Baseline (develop) : une écriture cross-tenant est acceptée tant que rien n'est appliqué.
  const client = await pool(main.name).connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [main.a.schoolId, main.a.teacherId, main.b.classId, main.a.subjectId, main.a.yearId]
    );
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("02. clés parentes : création CONCURRENTLY, marquage, idempotence", { skip }, async () => {
  await psqlOk(main.name, F.keys);
  const after1 = await catalog(main.name);
  for (const idx of PARENT_KEYS) {
    const row = after1.find((r) => r.name === idx);
    assert.ok(row, idx);
    assert.equal(row.note, MARKER);
    assert.equal(row.state, "true");
    assert.match(row.def, /CREATE UNIQUE INDEX \S+ ON public\.\w+ USING btree \(school_id, id\)$/);
  }
  await psqlOk(main.name, F.keys);
  assert.deepEqual(await catalog(main.name), after1);
  const { objects, ready } = await readiness(main.name);
  for (const idx of PARENT_KEYS) assert.equal(objects[idx].state, "owned");
  assert.deepEqual(ready, { enrollments: false, teacher_assignments: false });
});

test("03. teacher_assignments : NOT VALID contrôle déjà les écritures, VALIDATE, readiness, rejet cross-tenant par FK nommée", { skip }, async () => {
  const { a, b, name } = main;
  await psqlOk(name, F.ta);
  for (const fk of TA_FKS) {
    const row = (await catalog(name)).find((r) => r.name === fk);
    assert.equal(row.state, "false", `${fk} NOT VALID`);
    assert.equal(row.note, MARKER);
  }
  // NOT VALID : les écritures nouvelles sont déjà contrôlées.
  await expectFk(insertTa(name, a, { cls: b.classId }), "teacher_assignments_class_tenant_fk");
  await psqlOk(name, F.taValidate);
  assert.equal((await readiness(name)).ready.teacher_assignments, true);
  await expectFk(insertTa(name, a, { cls: b.classId }), "teacher_assignments_class_tenant_fk");
  await expectFk(insertTa(name, a, { subject: b.subjectId }), "teacher_assignments_subject_tenant_fk");
  await expectFk(insertTa(name, a, { teacher: b.teacherId }), "teacher_assignments_teacher_tenant_fk");
  await expectFk(insertTa(name, a, { year: b.yearId }), "teacher_assignments_academic_year_tenant_fk");
  const id = (await pool(name).query("SELECT id FROM teacher_assignments WHERE school_id = $1 LIMIT 1", [a.schoolId])).rows[0].id;
  await expectFk(pool(name).query("UPDATE teacher_assignments SET class_id = $2 WHERE id = $1", [id, b.classId]),
    "teacher_assignments_class_tenant_fk");
  // Déplacer le parent vers un autre établissement est refusé (NO ACTION côté parent).
  await expectFk(pool(name).query("UPDATE classes SET school_id = $2 WHERE id = $1", [a.classId, b.schoolId]),
    "teacher_assignments_class_tenant_fk");
  // Témoin : même établissement accepté.
  assert.equal((await insertTa(name, a, {})).rowCount, 1);
});

test("04. enrollments : FK composites, MATCH SIMPLE (class_id NULL accepté), rejet cross-tenant", { skip }, async () => {
  const { a, b, name } = main;
  await psqlOk(name, F.en);
  await psqlOk(name, F.enValidate);
  const { ready } = await readiness(name);
  assert.deepEqual(ready, { enrollments: true, teacher_assignments: true });
  await expectFk(insertEn(name, a, { student: a.student2Id, cls: b.classId }), "enrollments_class_tenant_fk");
  await expectFk(insertEn(name, a, { student: b.studentId }), "enrollments_student_tenant_fk");
  await expectFk(insertEn(name, a, { student: a.student2Id, year: b.yearId, cls: null }), "enrollments_academic_year_tenant_fk");
  assert.equal((await insertEn(name, a, { student: a.student2Id, cls: null })).rowCount, 1, "class_id NULL accepté");
});

test("05. idempotence complète, puis démarrage réel compatible avec le schéma migré", { skip }, async () => {
  const before1 = await catalog(main.name);
  await applyAll(main.name);
  assert.deepEqual(await catalog(main.name), before1);
  await boot(main.name);
  assert.deepEqual(await catalog(main.name), before1, "le démarrage ne modifie ni ne duplique les objets migrés");
  assert.deepEqual((await readiness(main.name)).ready, { enrollments: true, teacher_assignments: true });
});

test("06. retour arrière : ordre imposé par les dépendances, provenance, retour exact au catalogue de démarrage", { skip }, async () => {
  const { name } = main;
  await psqlFails(name, F.keysRollback, /TENANT_INTEGRITY_ROLLBACK_DEPENDENT/);
  assert.ok((await catalog(name)).some((r) => r.name === "uq_classes_school_id_id"), "rien de supprimé");
  const dataBefore = await dataFingerprint(name);
  await psqlOk(name, F.enRollback);
  await psqlOk(name, F.taRollback);
  await psqlOk(name, F.keysRollback);
  assert.deepEqual(await catalog(name), main.bootCatalog);
  assert.deepEqual(await dataFingerprint(name), dataBefore, "aucune donnée modifiée par le rollback");
  // Rollbacks idempotents.
  await psqlOk(name, F.enRollback);
  await psqlOk(name, F.taRollback);
  await psqlOk(name, F.keysRollback);
  assert.deepEqual(await catalog(name), main.bootCatalog);
});

test("07. écart préexistant : préflight STOP, VALIDATE échoue en 23503, FK reste NOT VALID, aucune donnée corrigée", { skip }, async () => {
  const db = await seededDatabase("gap");
  const bad = (await insertTa(db.name, db.a, { cls: db.b.classId })).rows[0].id;
  const data = await dataFingerprint(db.name);
  const pre = await psqlFails(db.name, F.preflight, /TENANT_INTEGRITY_PREFLIGHT_STOP/);
  assert.match(pre.stdout, /^teacher_assignments\|class_id\|cross_tenant\|1\|t$/m);
  await psqlOk(db.name, F.keys);
  await psqlOk(db.name, F.ta);
  const res = await psqlFails(db.name, F.taValidate, /teacher_assignments_class_tenant_fk/);
  assert.match(res.stderr, /violates foreign key constraint|viole la contrainte/);
  const cat = await catalog(db.name);
  assert.equal(cat.find((r) => r.name === "teacher_assignments_class_tenant_fk").state, "false");
  assert.equal((await readiness(db.name)).ready.teacher_assignments, false);
  assert.deepEqual(await dataFingerprint(db.name), data, "aucune correction, suppression ni réattribution");
  assert.equal((await one(db.name, "SELECT class_id FROM teacher_assignments WHERE id = $1", [bad])).class_id, db.b.classId);
  // Les écritures nouvelles restent contrôlées malgré la FK NOT VALID.
  await expectFk(insertTa(db.name, db.a, { cls: db.b.classId }), "teacher_assignments_class_tenant_fk");
  await psqlOk(db.name, F.taRollback);
  await psqlOk(db.name, F.keysRollback);
});

test("08. homonymes incompatibles : refus sans effet partiel, rollback refusé, objet étranger intact", { skip }, async () => {
  const db = await seededDatabase("homonym");
  const p = pool(db.name);
  // a) index exact non marqué (création manuelle) : refusé, jamais réattribué.
  await p.query("CREATE UNIQUE INDEX uq_classes_school_id_id ON classes (school_id, id)");
  await psqlFails(db.name, F.keys, /TENANT_INTEGRITY_FOREIGN_OBJECT : uq_classes_school_id_id/);
  let cat = await catalog(db.name);
  assert.ok(!cat.some((r) => r.name === "uq_teachers_school_id_id" || r.name === "uq_academic_years_school_id_id"), "aucun effet partiel");
  await psqlFails(db.name, F.keysRollback, /TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT : uq_classes_school_id_id/);
  assert.ok((await catalog(db.name)).some((r) => r.name === "uq_classes_school_id_id" && r.note === ""));
  await p.query("DROP INDEX uq_classes_school_id_id");
  // b) même nom, autre définition : refusé.
  await p.query("CREATE UNIQUE INDEX uq_teachers_school_id_id ON teachers (id, school_id)");
  await psqlFails(db.name, F.keys, /TENANT_INTEGRITY_FOREIGN_OBJECT : uq_teachers_school_id_id/);
  await p.query("DROP INDEX uq_teachers_school_id_id");
  // c) nom de FK porté par une contrainte CHECK d'un autre chantier.
  await psqlOk(db.name, F.keys);
  await p.query("ALTER TABLE teacher_assignments ADD CONSTRAINT teacher_assignments_subject_tenant_fk CHECK (school_id IS NOT NULL)");
  await psqlFails(db.name, F.ta, /TENANT_INTEGRITY_FOREIGN_OBJECT : teacher_assignments_subject_tenant_fk/);
  cat = await catalog(db.name);
  assert.ok(!cat.some((r) => r.name === "teacher_assignments_class_tenant_fk"), "transaction annulée : aucune FK partielle");
  await psqlFails(db.name, F.taRollback, /TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT : teacher_assignments_subject_tenant_fk/);
  assert.ok((await catalog(db.name)).some((r) => r.name === "teacher_assignments_subject_tenant_fk" && /CHECK/.test(r.def)));
  await p.query("ALTER TABLE teacher_assignments DROP CONSTRAINT teacher_assignments_subject_tenant_fk");
  // d) FK exacte mais commentaire d'un autre chantier : refusée aussi.
  await p.query(`ALTER TABLE enrollments ADD CONSTRAINT enrollments_student_tenant_fk
                 FOREIGN KEY (school_id, student_id) REFERENCES students (school_id, id)`);
  await p.query("COMMENT ON CONSTRAINT enrollments_student_tenant_fk ON enrollments IS 'autre-chantier'");
  await psqlFails(db.name, F.en, /TENANT_INTEGRITY_FOREIGN_OBJECT : enrollments_student_tenant_fk/);
  await psqlFails(db.name, F.enRollback, /TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT : enrollments_student_tenant_fk/);
  // e) le préflight signale ces homonymes comme bloquants.
  const pre = await psqlFails(db.name, F.preflight, /TENANT_INTEGRITY_PREFLIGHT_STOP/);
  assert.match(pre.stdout, /^enrollments\|enrollments_student_tenant_fk\|state:valid:other\|\|t$/m);
  await p.query("ALTER TABLE enrollments DROP CONSTRAINT enrollments_student_tenant_fk");
  await psqlOk(db.name, F.keysRollback);
});

test("09. verrous et lock_timeout : échec propre 55P03 sans objet partiel ; index INVALID signalé puis retiré", { skip }, async () => {
  const db = await seededDatabase("locks");
  const holder = await pool(db.name).connect();
  try {
    // a) Transaction d'écriture ouverte sur teacher_assignments : ADD ... NOT VALID (ShareRowExclusiveLock)
    //    ne peut pas l'obtenir → 55P03 après lock_timeout, transaction annulée, aucune FK.
    await psqlOk(db.name, F.keys);
    await holder.query("BEGIN");
    await holder.query("UPDATE teacher_assignments SET updated_at = updated_at WHERE school_id = $1", [db.a.schoolId]);
    await psqlFails(db.name, F.ta, /lock timeout|délai d'attente/);
    await holder.query("ROLLBACK");
    assert.ok(!(await catalog(db.name)).some((r) => TA_FKS.includes(r.name)), "aucune FK partielle");
    await psqlOk(db.name, F.keysRollback);

    // b) Transaction d'écriture ouverte sur classes : CREATE INDEX CONCURRENTLY attend sa fin, échoue
    //    en 55P03 et laisse un index INVALID ; la relance le signale, le rollback le retire, la relance passe.
    await holder.query("BEGIN");
    await holder.query("UPDATE classes SET updated_at = updated_at WHERE id = $1", [db.a.classId]);
    await psqlFails(db.name, F.keys, /lock timeout|délai d'attente/);
    await holder.query("ROLLBACK");
    const leftover = (await catalog(db.name)).find((r) => r.name === "uq_classes_school_id_id");
    assert.ok(leftover && leftover.state === "false", "index INVALID laissé par CONCURRENTLY");
    await psqlFails(db.name, F.keys, /TENANT_INTEGRITY_INVALID_LEFTOVER : index uq_classes_school_id_id INVALID/);
    const pre = await psqlFails(db.name, F.preflight, /TENANT_INTEGRITY_PREFLIGHT_STOP/);
    assert.match(pre.stdout, /^parent_key\|uq_classes_school_id_id\|state:invalid_exact\|\|t$/m);
    await psqlOk(db.name, F.keysRollback);
    assert.ok(!(await catalog(db.name)).some((r) => r.name === "uq_classes_school_id_id"));
    await psqlOk(db.name, F.keys);
    assert.equal((await readiness(db.name)).objects.uq_classes_school_id_id.state, "owned");
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    holder.release();
  }
});

test("10. verrous réellement pris : NOT VALID bloque les écritures (lectures libres) ; VALIDATE laisse écrire", { skip }, async () => {
  const db = await seededDatabase("concurrency");
  await psqlOk(db.name, F.keys);
  const fs = require("node:fs");
  const migrator = await pool(db.name).connect();
  const writer = await pool(db.name).connect();
  try {
    const migratorPid = (await migrator.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await writer.query("SET lock_timeout = '300ms'");
    // a) Étape NOT VALID ouverte (non validée) : la synchronisation est la fin de l'instruction
    //    (verrou acquis et vérifié dans pg_locks), pas une attente temporelle.
    await migrator.query("BEGIN");
    await migrator.query(fs.readFileSync(path.join(MIGRATIONS, F.ta), "utf8"));
    const held = await lockModes(db.name, migratorPid);
    for (const rel of ["teacher_assignments", "classes", "teachers", "academic_years", "subjects"]) {
      assert.ok(held.includes(`${rel}:ShareRowExclusiveLock`), `${rel} : ${held.join(", ")}`);
    }
    assert.ok(!held.some((m) => /AccessExclusiveLock/.test(m)), held.join(", "));
    assert.ok((await writer.query("SELECT count(*)::int AS n FROM teacher_assignments")).rows[0].n >= 1, "lecture libre");
    await assert.rejects(
      writer.query(`INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id)
                    VALUES ($1,$2,$3,$4,$5)`, [db.a.schoolId, db.a.teacherId, db.a.classId, db.a.subjectId, db.a.yearId]),
      (err) => err.code === "55P03"
    );
    await assert.rejects(writer.query("UPDATE classes SET updated_at = updated_at WHERE id = $1", [db.a.classId]),
      (err) => err.code === "55P03");
    await migrator.query("COMMIT");

    // b) VALIDATE ouvert : ShareUpdateExclusiveLock sur l'enfant, RowShareLock sur le parent ;
    //    les écritures concurrentes passent.
    await migrator.query("BEGIN");
    await migrator.query("ALTER TABLE teacher_assignments VALIDATE CONSTRAINT teacher_assignments_class_tenant_fk");
    const heldValidate = await lockModes(db.name, migratorPid);
    assert.ok(heldValidate.includes("teacher_assignments:ShareUpdateExclusiveLock"), heldValidate.join(", "));
    assert.ok(heldValidate.includes("classes:RowShareLock"), heldValidate.join(", "));
    const ins = await writer.query(
      `INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role)
       VALUES ($1,$2,$3,$4,$5,'concurrent') RETURNING id`,
      [db.a.schoolId, db.a.teacherId, db.a.classId, db.a.subjectId, db.a.yearId]
    );
    assert.equal(ins.rowCount, 1, "écriture concurrente acceptée pendant VALIDATE");
    await writer.query("UPDATE classes SET updated_at = updated_at WHERE id = $1", [db.a.classId]);
    await migrator.query("COMMIT");
    await psqlOk(db.name, F.taValidate);
    assert.equal((await readiness(db.name)).ready.teacher_assignments, true);
  } finally {
    await migrator.query("ROLLBACK").catch(() => {});
    migrator.release();
    writer.release();
  }
  await psqlOk(db.name, F.taRollback);
  await psqlOk(db.name, F.keysRollback);
});

test("11. propriété : un rôle non propriétaire des tables est refusé sans effet partiel", { skip }, async () => {
  const db = await seededDatabase("owner");
  const admin = adminPool();
  const password = `t01_${Math.random().toString(36).slice(2)}`;
  try {
    const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [NON_OWNER_ROLE]);
    assert.equal(exists.rowCount, 0, `rôle ${NON_OWNER_ROLE} déjà présent : résidu à examiner`);
    await admin.query(`CREATE ROLE ${NON_OWNER_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
    created.role = true;
  } finally {
    await admin.end();
  }
  await pool(db.name).query(`GRANT USAGE ON SCHEMA public TO ${NON_OWNER_ROLE};
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${NON_OWNER_ROLE}`);
  const url = new URL(withDatabase(DATABASE_URL, db.name));
  url.username = NON_OWNER_ROLE;
  url.password = password;
  const before1 = await catalog(db.name);
  await psqlFails(db.name, F.keys, /must be owner|doit être le propriétaire/, { url: url.toString() });
  assert.deepEqual(await catalog(db.name), before1);
  await psqlOk(db.name, F.keys);
  await psqlFails(db.name, F.ta, /must be owner|doit être le propriétaire/, { url: url.toString() });
  await psqlFails(db.name, F.keysRollback, /must be owner|doit être le propriétaire/, { url: url.toString() });
  assert.ok((await catalog(db.name)).some((r) => r.name === "uq_classes_school_id_id"));
  // Le préflight reste exécutable par un rôle en lecture seule.
  const pre = await psqlOk(db.name, F.preflight, { url: url.toString() });
  assert.match(pre.stderr, /TENANT_INTEGRITY_PREFLIGHT_GO/);
  await pool(db.name).query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${NON_OWNER_ROLE};
    REVOKE USAGE ON SCHEMA public FROM ${NON_OWNER_ROLE}`);
  await psqlOk(db.name, F.keysRollback);
});

test("12. base vide : refus explicite, aucun objet créé ; readiness non prête", { skip }, async () => {
  const name = await createDatabase("empty");
  const count = async () => (await one(name, "SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace")).n;
  await psqlFails(name, F.keys, /TENANT_INTEGRITY_PREREQUISITES_MISSING/);
  await psqlFails(name, F.ta, /TENANT_INTEGRITY_PREREQUISITES_MISSING/);
  await psqlFails(name, F.en, /TENANT_INTEGRITY_PREREQUISITES_MISSING/);
  await psqlFails(name, F.taValidate, /TENANT_INTEGRITY_PREREQUISITES_MISSING|does not exist|n'existe pas/);
  await psqlFails(name, F.preflight, /TENANT_INTEGRITY_PREFLIGHT_STOP/);
  await psqlOk(name, F.taRollback);
  await psqlOk(name, F.keysRollback);
  assert.equal(await count(), 0);
  assert.deepEqual((await readiness(name)).ready, { enrollments: false, teacher_assignments: false });
});
