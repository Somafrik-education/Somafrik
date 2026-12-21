"use strict";

/**
 * PEDAGO-PROGRESSION-01 — jeu de données PostgreSQL des tests (jamais chargé par l'application).
 * Base isolée dédiée (nom en *_it), schéma public recréé : aucune donnée réelle, aucune Démo.
 */

const { Pool } = require("pg");
const {
  assertConnectedToDisposableDatabase,
  assertDisposableLocalDatabaseUrl,
} = require("./disposableTestDatabaseGuard");

const LOGIN_A = "CD-PPA-26-001";
const LOGIN_B = "CD-PPB-26-002";

function uid(n) {
  return `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, "0")}`;
}

const USERS = Object.freeze({
  adminA: uid(1),
  proviseurA: uid(2),
  prefetA: uid(3),
  teacher1: uid(4),
  teacher2: uid(5),
  teacherSecretary: uid(6),
  teacherDirector: uid(7),
  parent1: uid(8),
  parent2: uid(9),
  parent3: uid(10),
  studentUser1: uid(11),
  superAdmin: uid(12),
  countryAdmin: uid(13),
  adminB: uid(14),
  teacherB: uid(15),
  parent5: uid(16),
});

function withDatabaseName(databaseUrl, databaseName) {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

/** Base isolée recréée (schéma public vidé). Nom contraint : ^[a-z0-9_]+_it$. */
/**
 * Réinitialisation destructive d'une base de banc (CREATE DATABASE, DROP SCHEMA).
 * Garde SEC-AUTH-03 réutilisée : nom dédié `*_it`, URL locale jetable et environnement non
 * protégé vérifiés AVANT toute connexion ; base courante et serveur local revérifiés sur la
 * connexion même qui exécute le DROP.
 */
async function resetIsolatedDatabase(databaseUrl, databaseName, { env = process.env } = {}) {
  if (!/^[a-z0-9_]+_it$/.test(String(databaseName ?? ""))) throw new Error(`Nom de base de test refusé : ${databaseName}`);
  assertDisposableLocalDatabaseUrl(databaseUrl, env);
  const admin = new Pool({ connectionString: withDatabaseName(databaseUrl, "postgres"), max: 1 });
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName]);
    if (!existing.rowCount) await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }
  const url = withDatabaseName(databaseUrl, databaseName);
  const reset = new Pool({ connectionString: url, max: 1 });
  try {
    await assertConnectedToDisposableDatabase(reset, databaseName);
    await reset.query("DROP SCHEMA public CASCADE");
    await reset.query("CREATE SCHEMA public");
  } finally {
    await reset.end();
  }
  return url;
}

async function setLoginCodeTriggers(pool, enabled) {
  const action = enabled ? "ENABLE" : "DISABLE";
  await pool.query(`
    DO $trg$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'zz_schools_login_code_insert') THEN
        EXECUTE 'ALTER TABLE schools ${action} TRIGGER zz_schools_login_code_insert';
      END IF;
      IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'zz_schools_login_code_update') THEN
        EXECUTE 'ALTER TABLE schools ${action} TRIGGER zz_schools_login_code_update';
      END IF;
    END
    $trg$;
  `);
}

async function setGrant(pool, roleKey, moduleKey, { create = false, read = false, update = false, remove = false } = {}) {
  await pool.query(
    `DELETE FROM role_module_permissions WHERE upper(role_key) = upper($1) AND module_key = $2 AND scope_type = 'global'`,
    [roleKey, moduleKey],
  );
  await pool.query(
    `INSERT INTO role_module_permissions (role_key, scope_type, module_key, can_create, can_read, can_update, can_delete, updated_by)
     VALUES ($1, 'global', $2, $3, $4, $5, $6, 'pedago-it')`,
    [roleKey, moduleKey, create, read, update, remove],
  );
}

const one = async (pool, sql, params) => (await pool.query(sql, params)).rows[0];

/**
 * Deux établissements. Établissement A :
 * - année courante 2026-2027 (classes 6A, 6B) et année passée 2025-2026 (classe 5A) ;
 * - cours 6A-MATH (enseignant 1 par school_courses.teacher_id), 6A-FR (enseignant 2, titulaire et affectation active cohérents),
 *   6B-MATH (enseignant-directeur, multirôle TEACHER + PROVISEUR), 5A-MATH (année passée) ;
 * - élèves : S1 (6A, compte élève), S2 (6B), S3 (6A), S4 (transféré de 6A avec dates), S5 (transféré sans preuve),
 *   S6 (année passée achevée en 5A) ;
 * - parent 1 → S1 et S2 ; parent 2 → S3 ; parent 3 → S4 ; parent 5 → S5.
 * Établissement B : une classe, un cours, un administrateur et un enseignant.
 */
async function seedPedagogicalProgress(pool) {
  await setLoginCodeTriggers(pool, false);
  const country = (await one(pool, "SELECT id FROM countries WHERE iso_code = 'CD' LIMIT 1"))
    ?? await one(pool, "INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('RDC', 'CD', '+243', 'CDF') RETURNING id");
  const schoolA = await one(
    pool,
    `INSERT INTO schools (country_id, school_code, login_code, short_code, name, status)
     VALUES ($1, 'PPA-0001', $2, 'PPA', 'Lycée Progression A', 'active') RETURNING id`,
    [country.id, LOGIN_A],
  );
  const schoolB = await one(
    pool,
    `INSERT INTO schools (country_id, school_code, login_code, short_code, name, status)
     VALUES ($1, 'PPB-0002', $2, 'PPB', 'Lycée Progression B', 'active') RETURNING id`,
    [country.id, LOGIN_B],
  );
  await setLoginCodeTriggers(pool, true);
  await pool.query("INSERT INTO school_settings (school_id) VALUES ($1), ($2) ON CONFLICT (school_id) DO NOTHING", [schoolA.id, schoolB.id]);

  const year = async (schoolId, name, start, end, current) => one(
    pool,
    `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
     VALUES ($1, $2, $3, $4, $5, 'open') RETURNING id`,
    [schoolId, name, start, end, current],
  );
  const yearA = await year(schoolA.id, "2026-2027", "2026-09-01", "2027-07-31", true);
  const yearAOld = await year(schoolA.id, "2025-2026", "2025-09-01", "2026-07-31", false);
  const yearB = await year(schoolB.id, "2026-2027", "2026-09-01", "2027-07-31", true);

  const klass = async (schoolId, yearId, code, name) => one(
    pool,
    `INSERT INTO classes (school_id, academic_year_id, class_code, name, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [schoolId, yearId, code, name],
  );
  const classA1 = await klass(schoolA.id, yearA.id, "PPA-6A", "6e A");
  const classA2 = await klass(schoolA.id, yearA.id, "PPA-6B", "6e B");
  const classAOld = await klass(schoolA.id, yearAOld.id, "PPA-5A-OLD", "5e A (2025-2026)");
  const classB1 = await klass(schoolB.id, yearB.id, "PPB-6A", "6e A B");

  const subject = async (schoolId, code, name) => one(
    pool,
    "INSERT INTO subjects (school_id, subject_code, name) VALUES ($1, $2, $3) RETURNING id",
    [schoolId, code, name],
  );
  const mathA = await subject(schoolA.id, "PPA-MATH", "Mathématiques");
  const frA = await subject(schoolA.id, "PPA-FR", "Français");
  const mathB = await subject(schoolB.id, "PPB-MATH", "Mathématiques B");

  await pool.query(
    `INSERT INTO users (id, school_id, user_code, first_name, last_name, email, role, status, must_change_password)
     VALUES
       ($1, $16, 'PP-ADM-A', 'Ada', 'Admin', 'adm-a@pp.test', 'Admin School', 'active', FALSE),
       ($2, $16, 'PP-PROV-A', 'Paul', 'Proviseur', 'prov-a@pp.test', 'Proviseur', 'active', FALSE),
       ($3, $16, 'PP-PREF-A', 'Pia', 'Prefet', 'pref-a@pp.test', 'Préfet des études', 'active', FALSE),
       ($4, $16, 'PP-T1', 'Theo', 'Un', 't1@pp.test', 'Enseignant', 'active', FALSE),
       ($5, $16, 'PP-T2', 'Tina', 'Deux', 't2@pp.test', 'Enseignant', 'active', FALSE),
       ($6, $16, 'PP-T3', 'Tom', 'Secretaire', 't3@pp.test', 'Enseignant', 'active', FALSE),
       ($7, $16, 'PP-T4', 'Tess', 'Directrice', 't4@pp.test', 'Enseignant', 'active', FALSE),
       ($8, $16, 'PP-PAR1', 'Pierre', 'Parent', 'par1@pp.test', 'Parent', 'active', FALSE),
       ($9, $16, 'PP-PAR2', 'Paula', 'Parent', 'par2@pp.test', 'Parent', 'active', FALSE),
       ($10, $16, 'PP-PAR3', 'Pascal', 'Parent', 'par3@pp.test', 'Parent', 'active', FALSE),
       ($11, NULL, 'PP-SUPER', 'Super', 'Admin', 'super@pp.test', 'Super Administrateur Somafrik', 'active', FALSE),
       ($12, NULL, 'PP-PAYS', 'Admin', 'Pays', 'pays@pp.test', 'Admin Pays', 'active', FALSE),
       ($13, $17, 'PP-ADM-B', 'Bea', 'Admin', 'adm-b@pp.test', 'Admin School', 'active', FALSE),
       ($14, $17, 'PP-TB', 'Teo', 'B', 'tb@pp.test', 'Enseignant', 'active', FALSE),
       ($15, $16, 'PP-PAR5', 'Prisca', 'Parent', 'par5@pp.test', 'Parent', 'active', FALSE)`,
    [
      USERS.adminA, USERS.proviseurA, USERS.prefetA, USERS.teacher1, USERS.teacher2, USERS.teacherSecretary,
      USERS.teacherDirector, USERS.parent1, USERS.parent2, USERS.parent3, USERS.superAdmin,
      USERS.countryAdmin, USERS.adminB, USERS.teacherB, USERS.parent5, schoolA.id, schoolB.id,
    ],
  );
  const roles = [
    [USERS.adminA, schoolA.id, "SCHOOL_ADMIN"],
    [USERS.proviseurA, schoolA.id, "PROVISEUR"],
    [USERS.prefetA, schoolA.id, "PREFET_ETUDES"],
    [USERS.teacher1, schoolA.id, "TEACHER"],
    [USERS.teacher2, schoolA.id, "TEACHER"],
    [USERS.teacherSecretary, schoolA.id, "TEACHER"],
    [USERS.teacherSecretary, schoolA.id, "SECRETARY"],
    [USERS.teacherDirector, schoolA.id, "TEACHER"],
    [USERS.teacherDirector, schoolA.id, "PROVISEUR"],
    [USERS.parent1, schoolA.id, "PARENT"],
    [USERS.parent2, schoolA.id, "PARENT"],
    [USERS.parent3, schoolA.id, "PARENT"],
    [USERS.parent5, schoolA.id, "PARENT"],
    [USERS.studentUser1, schoolA.id, "STUDENT"],
    [USERS.superAdmin, null, "SUPER_ADMIN"],
    [USERS.countryAdmin, null, "COUNTRY_ADMIN"],
    [USERS.adminB, schoolB.id, "SCHOOL_ADMIN"],
    [USERS.teacherB, schoolB.id, "TEACHER"],
  ];
  // Compte élève : créé après la fiche élève (matricule canonique exigé, STUDENT_CANONICAL_IDENTIFIER_REQUIRED).
  const deferredRoles = roles.filter(([userId]) => userId === USERS.studentUser1);
  for (const [userId, schoolId, roleKey] of roles.filter(([userId]) => userId !== USERS.studentUser1)) {
    await pool.query("INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1, $2, $3, 'active')", [userId, schoolId, roleKey]);
  }

  const teacher = async (schoolId, userId, code) => one(
    pool,
    "INSERT INTO teachers (school_id, user_id, teacher_code, status) VALUES ($1, $2, $3, 'active') RETURNING id",
    [schoolId, userId, code],
  );
  const t1 = await teacher(schoolA.id, USERS.teacher1, "PP-TCH-1");
  const t2 = await teacher(schoolA.id, USERS.teacher2, "PP-TCH-2");
  await teacher(schoolA.id, USERS.teacherSecretary, "PP-TCH-3");
  const t4 = await teacher(schoolA.id, USERS.teacherDirector, "PP-TCH-4");
  const tB = await teacher(schoolB.id, USERS.teacherB, "PP-TCH-B");

  const course = async (schoolId, classId, subjectId, teacherId, code) => one(
    pool,
    `INSERT INTO school_courses (school_id, class_id, subject_id, teacher_id, course_code, coefficient, status)
     VALUES ($1, $2, $3, $4, $5, 1, 'active') RETURNING id`,
    [schoolId, classId, subjectId, teacherId, code],
  );
  const courseMathA1 = await course(schoolA.id, classA1.id, mathA.id, t1.id, "PP-C-6A-MATH");
  const courseFrA1 = await course(schoolA.id, classA1.id, frA.id, t2.id, "PP-C-6A-FR");
  const courseMathA2 = await course(schoolA.id, classA2.id, mathA.id, t4.id, "PP-C-6B-MATH");
  const courseMathAOld = await course(schoolA.id, classAOld.id, mathA.id, t1.id, "PP-C-5A-MATH");
  const courseMathB1 = await course(schoolB.id, classB1.id, mathB.id, tB.id, "PP-C-B-MATH");
  await pool.query(
    `INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role, status)
     VALUES ($1, $2, $3, $4, $5, 'titular', 'active')`,
    [schoolA.id, t2.id, classA1.id, frA.id, yearA.id],
  );

  const student = async (code, first, userId = null) => one(
    pool,
    `INSERT INTO students (school_id, student_code, first_name, last_name, status, user_id)
     VALUES ($1, $2, $3, 'Eleve', 'active', $4) RETURNING id`,
    [schoolA.id, code, first, userId],
  );
  const s1 = await student("PP-S1", "Sami");
  const s1Code = (await one(pool, "SELECT student_code FROM students WHERE id = $1", [s1.id])).student_code;
  await pool.query(
    `INSERT INTO users (id, school_id, user_code, first_name, last_name, email, role, status, must_change_password)
     VALUES ($1, $2, $3, 'Sami', 'Eleve', 'stu1@pp.test', 'Élève / Étudiant', 'active', FALSE)`,
    [USERS.studentUser1, schoolA.id, s1Code],
  );
  await pool.query("UPDATE students SET user_id = $2 WHERE id = $1", [s1.id, USERS.studentUser1]);
  for (const [userId, schoolId, roleKey] of deferredRoles) {
    await pool.query("INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1, $2, $3, 'active')", [userId, schoolId, roleKey]);
  }
  const s2 = await student("PP-S2", "Sara");
  const s3 = await student("PP-S3", "Sofi");
  const s4 = await student("PP-S4", "Sven");
  const s5 = await student("PP-S5", "Saul");
  const s6 = await student("PP-S6", "Siri");

  const enroll = async (studentId, yearId, classId, status, extra = {}) => pool.query(
    `INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, enrollment_date, status,
                              class_effective_date, transferred_at, closed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [schoolA.id, studentId, classId, yearId, extra.enrollmentDate ?? null, status,
      extra.classEffectiveDate ?? null, extra.transferredAt ?? null, extra.closedAt ?? null],
  );
  await enroll(s1.id, yearA.id, classA1.id, "ENROLLED", { enrollmentDate: "2026-09-01" });
  await enroll(s2.id, yearA.id, classA2.id, "ENROLLED", { enrollmentDate: "2026-09-01" });
  await enroll(s3.id, yearA.id, classA1.id, "ENROLLED", { enrollmentDate: "2026-09-01" });
  await enroll(s4.id, yearA.id, classA1.id, "TRANSFERRED", {
    enrollmentDate: "2026-09-01", classEffectiveDate: "2026-09-01", transferredAt: "2026-10-15T10:00:00Z",
  });
  await enroll(s5.id, yearA.id, classA1.id, "TRANSFERRED", { enrollmentDate: null });
  await enroll(s6.id, yearAOld.id, classAOld.id, "COMPLETED", { enrollmentDate: "2025-09-01" });

  const contact = async (userId, first) => one(
    pool,
    `INSERT INTO contacts (school_id, country_id, first_name, last_name, contact_type, status, user_id)
     VALUES ($1, $2, $3, 'Parent', 'parent', 'active', $4) RETURNING id`,
    [schoolA.id, country.id, first, userId],
  );
  const relate = async (contactId, studentId) => pool.query(
    `INSERT INTO contact_relations (school_id, country_id, relation_type, contact_id, student_id, status)
     VALUES ($1, $2, 'parent', $3, $4, 'active')`,
    [schoolA.id, country.id, contactId, studentId],
  );
  const c1 = await contact(USERS.parent1, "Pierre");
  const c2 = await contact(USERS.parent2, "Paula");
  const c3 = await contact(USERS.parent3, "Pascal");
  const c5 = await contact(USERS.parent5, "Prisca");
  await relate(c1.id, s1.id);
  await relate(c1.id, s2.id);
  await relate(c2.id, s3.id);
  await relate(c3.id, s4.id);
  await relate(c5.id, s5.id);
  await relate(c1.id, s6.id);

  return {
    country: country.id,
    schoolA: schoolA.id,
    schoolB: schoolB.id,
    yearA: yearA.id,
    yearAOld: yearAOld.id,
    yearB: yearB.id,
    classA1: classA1.id,
    classA2: classA2.id,
    classAOld: classAOld.id,
    classB1: classB1.id,
    mathA: mathA.id,
    frA: frA.id,
    mathB: mathB.id,
    courseMathA1: courseMathA1.id,
    courseFrA1: courseFrA1.id,
    courseMathA2: courseMathA2.id,
    courseMathAOld: courseMathAOld.id,
    courseMathB1: courseMathB1.id,
    students: { s1: s1.id, s2: s2.id, s3: s3.id, s4: s4.id, s5: s5.id, s6: s6.id },
  };
}

/** Matrice des droits du banc : aucun droit par défaut ; chaque rôle reçoit exactement ce qui est listé. */
async function seedPedagogicalGrants(pool) {
  const P = "pedagogical_progress";
  const V = "pedagogical_progress_validation";
  const S = "school_settings";
  await setGrant(pool, "SCHOOL_ADMIN", P, { create: true, read: true, update: true, remove: true });
  await setGrant(pool, "SCHOOL_ADMIN", S, { read: true, update: true });
  await setGrant(pool, "PROVISEUR", P, { read: true });
  await setGrant(pool, "PROVISEUR", V, { create: true, read: true });
  await setGrant(pool, "PREFET_ETUDES", P, { read: true });
  await setGrant(pool, "TEACHER", P, { create: true, read: true, update: true, remove: true });
  await setGrant(pool, "SECRETARY", P, { read: true });
  await setGrant(pool, "PARENT", P, { read: true });
  await setGrant(pool, "STUDENT", P, { read: true });
}

module.exports = {
  LOGIN_A,
  LOGIN_B,
  USERS,
  withDatabaseName,
  resetIsolatedDatabase,
  setGrant,
  seedPedagogicalProgress,
  seedPedagogicalGrants,
};
