"use strict";

/**
 * PEDAGO-PROGRESSION-01 — concurrence réelle (deux connexions PostgreSQL) entre la création d'un
 * paramétrage de classe / d'un programme et le re-rattachement concurrent d'une entité parente
 * (classe → année, année → établissement, cours → matière / classe, matière → établissement).
 *
 * Invariant exigé : quel que soit l'ordre d'arrivée, aucune ligne du module ne reste rattachée à un
 * parent incohérent après COMMIT des deux transactions ; au moins l'une des deux est refusée.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createPostgresRepository } = require("../db/repositoryFactory");
const fixtures = require("./pedagogicalProgressPgFixtures");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent";
const IT_DATABASE = "somafrik_pedago_concurrency_it";

let repo = null;
let pool = null;
let fx = null;
let seq = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freshClass(schoolId = fx.schoolA, yearId = fx.yearA) {
  seq += 1;
  const row = await pool.query(
    "INSERT INTO classes (school_id, academic_year_id, class_code, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id",
    [schoolId, yearId, `PP-RACE-${seq}`, `Course ${seq}`],
  );
  return row.rows[0].id;
}

async function freshSubject(schoolId = fx.schoolA) {
  seq += 1;
  const row = await pool.query(
    "INSERT INTO subjects (school_id, subject_code, name) VALUES ($1, $2, $3) RETURNING id",
    [schoolId, `PP-RACE-SUB-${seq}`, `Matière ${seq}`],
  );
  return row.rows[0].id;
}

async function freshYear(schoolId = fx.schoolA) {
  seq += 1;
  const row = await pool.query(
    `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
     VALUES ($1, $2, '2030-09-01', '2031-07-31', FALSE, 'open') RETURNING id`,
    [schoolId, `2030-2031 r${seq}`],
  );
  return row.rows[0].id;
}

async function freshCourse(classId, subjectId) {
  seq += 1;
  const row = await pool.query(
    `INSERT INTO school_courses (school_id, class_id, subject_id, course_code, coefficient, status)
     VALUES ($1, $2, $3, $4, 1, 'active') RETURNING id`,
    [fx.schoolA, classId, subjectId, `PP-RACE-C-${seq}`],
  );
  return row.rows[0].id;
}

async function settle(promise) {
  try {
    await promise;
    return { ok: true };
  } catch (error) {
    return { ok: false, message: String(error.message) };
  }
}

/**
 * Deux transactions concurrentes. `first` s'exécute (sans COMMIT), puis `second` est lancée ;
 * on attend qu'elle bloque ou finisse, puis `first` valide, enfin `second` valide.
 */
async function race(first, second) {
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await a.query("SET lock_timeout = '15s'");
    await b.query("SET lock_timeout = '15s'");
    await a.query("BEGIN");
    await b.query("BEGIN");
    const firstResult = await settle(first(a));
    const secondPromise = settle(second(b));
    await sleep(400);
    const blocked = await pool.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
      [b.processID],
    );
    await a.query(firstResult.ok ? "COMMIT" : "ROLLBACK");
    const secondResult = await secondPromise;
    await b.query(secondResult.ok ? "COMMIT" : "ROLLBACK").catch(() => b.query("ROLLBACK"));
    return { first: firstResult, second: secondResult, secondWaited: blocked.rows[0].n > 0 };
  } finally {
    a.release();
    b.release();
  }
}

async function inconsistentRows() {
  const settings = await pool.query(`
    SELECT s.id FROM pedago_class_settings s
      JOIN classes c ON c.id = s.class_id
      JOIN academic_years ay ON ay.id = s.academic_year_id
     WHERE c.school_id <> s.school_id OR c.academic_year_id <> s.academic_year_id OR ay.school_id <> s.school_id`);
  const programs = await pool.query(`
    SELECT p.id FROM pedago_programs p
      JOIN school_courses sc ON sc.id = p.school_course_id
      JOIN classes c ON c.id = p.class_id
      JOIN subjects s ON s.id = p.subject_id
     WHERE sc.school_id <> p.school_id OR sc.class_id <> p.class_id OR sc.subject_id <> p.subject_id
        OR c.school_id <> p.school_id OR c.academic_year_id <> p.academic_year_id OR s.school_id <> p.school_id`);
  return { settings: settings.rows.length, programs: programs.rows.length };
}

const insertSettings = (classId, yearId, schoolId = fx.schoolA) => (client) => client.query(
  "INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)",
  [schoolId, classId, yearId],
);

const insertProgram = (courseId, classId, subjectId) => (client) => client.query(
  `INSERT INTO pedago_programs (school_id, school_course_id, class_id, subject_id, academic_year_id)
   VALUES ($1, $2, $3, $4, $5)`,
  [fx.schoolA, courseId, classId, subjectId, fx.yearA],
);

async function assertRaceSafe(label, outcome) {
  const bad = await inconsistentRows();
  assert.deepEqual(bad, { settings: 0, programs: 0 }, `${label} : lignes incohérentes ${JSON.stringify(outcome)}`);
  assert.ok(!(outcome.first.ok && outcome.second.ok), `${label} : les deux transactions ont validé ${JSON.stringify(outcome)}`);
  assert.equal(outcome.secondWaited, true, `${label} : la seconde transaction doit attendre le verrou`);
}

before(async () => {
  if (skip) return;
  const url = await fixtures.resetIsolatedDatabase(DATABASE_URL, IT_DATABASE);
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  repo = createPostgresRepository(url);
  await repo.init();
  pool = new Pool({ connectionString: url, max: 6 });
  fx = await fixtures.seedPedagogicalProgress(pool);
});

after(async () => {
  await pool?.end();
  await repo?.pool?.end?.();
});

test("paramétrage créé, puis classe déplacée vers une autre année (concurrents)", { skip }, async () => {
  const classId = await freshClass();
  const otherYear = await freshYear();
  const outcome = await race(
    insertSettings(classId, fx.yearA),
    (client) => client.query("UPDATE classes SET academic_year_id = $1 WHERE id = $2", [otherYear, classId]),
  );
  await assertRaceSafe("settings→classe", outcome);
  assert.match(outcome.second.message ?? "", /PEDAGO_PARENT_REBIND_FORBIDDEN/);
});

test("classe déplacée (non validée), puis paramétrage créé avec l'ancienne année", { skip }, async () => {
  const classId = await freshClass();
  const otherYear = await freshYear();
  const outcome = await race(
    (client) => client.query("UPDATE classes SET academic_year_id = $1 WHERE id = $2", [otherYear, classId]),
    insertSettings(classId, fx.yearA),
  );
  await assertRaceSafe("classe→settings", outcome);
  assert.match(outcome.second.message ?? "", /PEDAGO_TENANT_MISMATCH/);
});

test("paramétrage créé, puis année rattachée à un autre établissement", { skip }, async () => {
  const year = await freshYear();
  const classId = await freshClass(fx.schoolA, year);
  const outcome = await race(
    insertSettings(classId, year),
    (client) => client.query("UPDATE academic_years SET school_id = $1 WHERE id = $2", [fx.schoolB, year]),
  );
  await assertRaceSafe("settings→année", outcome);
});

test("programme créé, puis cours re-rattaché à une autre matière (concurrents)", { skip }, async () => {
  const classId = await freshClass();
  await pool.query("INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)", [fx.schoolA, classId, fx.yearA]);
  const subject = await freshSubject();
  const otherSubject = await freshSubject();
  const course = await freshCourse(classId, subject);
  const outcome = await race(
    insertProgram(course, classId, subject),
    (client) => client.query("UPDATE school_courses SET subject_id = $1 WHERE id = $2", [otherSubject, course]),
  );
  await assertRaceSafe("programme→cours", outcome);
  assert.match(outcome.second.message ?? "", /PEDAGO_PARENT_REBIND_FORBIDDEN/);
});

test("cours re-rattaché (non validé), puis programme créé avec l'ancienne matière", { skip }, async () => {
  const classId = await freshClass();
  await pool.query("INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)", [fx.schoolA, classId, fx.yearA]);
  const subject = await freshSubject();
  const otherSubject = await freshSubject();
  const course = await freshCourse(classId, subject);
  const outcome = await race(
    (client) => client.query("UPDATE school_courses SET subject_id = $1 WHERE id = $2", [otherSubject, course]),
    insertProgram(course, classId, subject),
  );
  await assertRaceSafe("cours→programme", outcome);
  assert.match(outcome.second.message ?? "", /PEDAGO_TENANT_MISMATCH/);
});

test("programme créé, puis matière rattachée à un autre établissement", { skip }, async () => {
  const classId = await freshClass();
  await pool.query("INSERT INTO pedago_class_settings (school_id, class_id, academic_year_id) VALUES ($1, $2, $3)", [fx.schoolA, classId, fx.yearA]);
  const subject = await freshSubject();
  const course = await freshCourse(classId, subject);
  const outcome = await race(
    insertProgram(course, classId, subject),
    (client) => client.query("UPDATE subjects SET school_id = $1 WHERE id = $2", [fx.schoolB, subject]),
  );
  await assertRaceSafe("programme→matière", outcome);
});
