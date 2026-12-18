/**
 * Alimente PostgreSQL avec le jeu de données bulk (3 pays, 3 établissements, 300 élèves/école, etc.).
 *
 * Usage :
 *   node backend/scripts/seed-platform-bulk.js
 *   --fresh est refusé : la Démo publique se réinitialise uniquement par demo:reset.
 *
 * Prérequis : PostgreSQL accessible (DATABASE_URL ou POSTGRES_*).
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env") });
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env.local"), override: true });

const { Pool } = require("pg");
const { buildDatabaseUrl } = require("../db/connectionConfig");
const { buildEmptyBackOfficeState } = require("../lib/emptyBackOfficeState");
const { buildBulkPlatformSeed } = require("../lib/bulkPlatformSeed");
const { hashSecret } = require("../services/credentialService");
const { requireSameTenantRow } = require("../db/tenantSeedGuard");
const {
  TENANT_SEED_SCHOOL_NOT_DEMO,
  insertOrReuseDemoSchool,
  assertDemoScopeQualified,
  openDemoSeedScope,
  upsertSeedUser,
} = require("../db/demoSeedProvenance");
const { assertDemoSeedCliAllowed } = require("../lib/demoSeedPolicy");
const { resolveDemoBootstrapApproval } = require("../lib/demoResetSafety");
const { hashSeedUserSecrets, assertAcceptableSuperadminPassword } = require("../lib/superadminSeedSecret");

const ROLE_TO_DB = {
  "Super Administrateur Somafrik": "SUPER_ADMIN",
  "Admin Pays": "COUNTRY_ADMIN",
  "Admin School": "SCHOOL_ADMIN",
  Proviseur: "PROVISEUR",
  Directeur: "PRINCIPAL",
  "Préfet des études": "PREFET_ETUDES",
  Enseignant: "TEACHER",
  Secrétaire: "SECRETARY",
  Comptable: "ACCOUNTANT",
  Parent: "PARENT",
  "Élève / Étudiant": "STUDENT",
  Surveillant: "SUPERVISOR",
};

const TABLES = [
  "sessions",
  "audit_logs",
  "backoffice_state",
  "notifications",
  "announcements",
  "payments",
  "attendance",
  "promotion_decisions",
  "student_documents",
  "exam_results",
  "exams",
  "grades",
  "teacher_assignments",
  "enrollments",
  "students",
  "teachers",
  "subject_class_assignments",
  "subjects",
  "classes",
  "terms",
  "academic_years",
  "users",
  "subscriptions",
  "schools",
  "countries",
];

function resolveDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const base = buildDatabaseUrl();
  const hostPort = process.env.POSTGRES_HOST_PORT;
  if (hostPort && !process.env.POSTGRES_PORT) {
    return base.replace(/:(\d+)\/([^/]+)$/, `:${hostPort}/$2`);
  }
  return base;
}

function parseDate(value) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const match = String(value).match(/^(\d{2})-(\d{2})-(\d{4})/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : null;
}

function toAttendanceStatus(status, present) {
  const normalized = String(status ?? "").trim().toLowerCase();
  if (["present", "présent"].includes(normalized)) return "present";
  if (["late", "retard"].includes(normalized)) return "late";
  if (["excused", "justifié", "justifie"].includes(normalized)) return "excused";
  if (["absent", "absence"].includes(normalized)) return "absent";
  return present ? "present" : "absent";
}

function subjectCode(name) {
  return `SUB-${String(name)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .toUpperCase()}`;
}

async function one(client, sql, params) {
  const result = await client.query(sql, params);
  return result.rows[0];
}

/**
 * Purge métier du reset Démo, uniquement dans la transaction déjà ouverte de l'appelant.
 *
 * PEDAGO-DEMO-RESET-01 : identité live + rôle somafrik_pedago_demo_reset + approbation
 * opérateur + ticket lié à pg_current_xact_id, AVANT tout TRUNCATE.
 * SECURITY-TENANT-01 / #1219 : aucun BEGIN ni COMMIT ici. La purge et le seed
 * restent dans la même transaction ; un échec annule les deux.
 *
 * `{ client: externalClient }` est obligatoire. Un appel sans client est refusé
 * (DEMO_RESET_NOT_ATOMIC) : aucune purge fractionnée.
 */
async function wipeDatabase(pool, { client: externalClient = null, approval = null } = {}) {
  if (!externalClient) {
    const error = new Error(
      "DEMO_RESET_NOT_ATOMIC : la purge Démo exige la transaction unique de l'appelant. Aucune purge, aucune écriture.",
    );
    error.code = "DEMO_RESET_NOT_ATOMIC";
    throw error;
  }
  const { assertDemoResetSafety } = require("../lib/demoResetSafety");
  const { authorizePedagoHistoryTruncate } = require("../db/pedagoDemoHistoryReset");
  const resolvedApproval = approval || assertDemoResetSafety(process.env).approval;
  const client = externalClient;
  await authorizePedagoHistoryTruncate(client, resolvedApproval);
  // #1219 : TRUNCATE … CASCADE vide aussi les marqueurs d'établissement et de compte ;
  // le marqueur de propriété de la base (demo_seed_database) n'est pas dans TABLES.
  // Après provisionnement, le runtime n'a plus TRUNCATE sur la provenance : le rôle de reset
  // l'a reçu, et le ticket de cette transaction a déjà été émis.
  await client.query("SET LOCAL ROLE somafrik_pedago_demo_reset");
  try {
    // CONTINUE IDENTITY : RESTART IDENTITY exige d'être propriétaire des séquences,
    // qui restent au runtime. Le rôle de reset tronque sans les réattribuer.
    await client.query(`TRUNCATE TABLE ${TABLES.join(", ")} CONTINUE IDENTITY CASCADE`);
  } catch (error) {
    await client.query("RESET ROLE").catch(() => {});
    throw error;
  }
  await client.query("RESET ROLE");
  const payload = buildEmptyBackOfficeState();
  await client.query(
    `INSERT INTO backoffice_state (state_key, state_payload, updated_at)
     VALUES ('default', $1::jsonb, NOW())
     ON CONFLICT (state_key) DO UPDATE SET state_payload = EXCLUDED.state_payload, updated_at = NOW()`,
    [JSON.stringify(payload)],
  );
}

async function insertCountries(client, countries) {
  const ids = new Map();
  for (const country of countries) {
    // #1219 : un pays existant n'est jamais modifié.
    const row =
      (await one(
        client,
        `INSERT INTO countries (name, iso_code, phone_code, currency, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, TRUE, NOW(), NOW())
         ON CONFLICT (iso_code) DO NOTHING
         RETURNING id, iso_code`,
        [country.name, country.code, country.phonePrefix, country.currency],
      )) ?? (await one(client, "SELECT id, iso_code FROM countries WHERE iso_code = $1", [country.code]));
    ids.set(country.code, row.id);
    if (country.code === "CD") ids.set("RDC", row.id);
  }
  return ids;
}

function resolveSeedSchoolCountryIso(school = {}) {
  const explicit = String(school.countryCode ?? "").trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(explicit)) return explicit;

  const publicIdentity = String(school.loginCode ?? school.publicId ?? "").trim().toUpperCase();
  const publicMatch = /^([A-Z]{2})-/.exec(publicIdentity);
  if (publicMatch) return publicMatch[1];

  const internalCode = String(school.code ?? "").trim().toUpperCase();
  const bulkMatch = /^SCH-BULK-([A-Z]{2})-/.exec(internalCode);
  if (bulkMatch) return bulkMatch[1];
  const canonicalMatch = /^([A-Z]{2})-\d{4}-\d{4}$/.exec(internalCode);
  if (canonicalMatch) return canonicalMatch[1];

  throw new Error(`SEED_SCHOOL_COUNTRY_REQUIRED:${internalCode || "UNKNOWN"}`);
}

function resolveSeedSchoolShortCode(school = {}) {
  const loginCode = String(school.loginCode ?? "").trim().toUpperCase();
  const match = /^[A-Z]{2}-([A-Z0-9]{2,5})-\d{2}-\d{3}$/.exec(loginCode);
  return match?.[1] ?? null;
}

async function insertSchools(client, platformSchools, countryIds) {
  const ids = new Map();
  for (const school of platformSchools) {
    const iso = resolveSeedSchoolCountryIso(school);
    const countryId = countryIds.get(iso);
    if (!countryId) {
      throw new Error(`SEED_SCHOOL_COUNTRY_NOT_FOUND:${iso}:${school.code}`);
    }
    const shortCode = resolveSeedSchoolShortCode(school);
    // #1219 : établissement créé et marqué démo dans la transaction, ou déjà marqué démo ;
    // jamais d'adoption d'un établissement existant non démo.
    const created = await insertOrReuseDemoSchool(client, {
      source: "cli:seed-platform-bulk",
      schoolCode: school.code,
      insertSql: `INSERT INTO schools (country_id, school_code, short_code, name, logo_url, address, city, phone, email, school_type, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, '', $5, $6, $7, $8, $9, 'active', NOW(), NOW())
       ON CONFLICT (school_code) DO NOTHING
       RETURNING id`,
      params: [
        countryId,
        school.code,
        shortCode,
        school.name,
        school.address,
        school.city,
        school.phone,
        school.email,
        school.type,
      ],
    });
    const row = await one(client, "SELECT id, school_code, login_code FROM schools WHERE id = $1", [created.id]);
    ids.set(school.code, row.id);
    if (school.loginCode) ids.set(school.loginCode, row.id);
    if (row.login_code) ids.set(row.login_code, row.id);
  }
  return ids;
}

async function insertSubscriptions(client, subscriptions, schoolIds) {
  for (const subscription of subscriptions) {
    const schoolId = schoolIds.get(subscription.schoolCode);
    if (!schoolId) continue;
    await client.query(
      `INSERT INTO subscriptions (school_id, plan_name, price_per_student, billing_currency, billing_cycle, status, start_date, end_date)
       VALUES ($1, $2, $3, $4, 'monthly', 'active', $5, $6)
       ON CONFLICT DO NOTHING`,
      [
        schoolId,
        subscription.plan,
        subscription.monthlyPrice ?? 0,
        subscription.currency ?? "USD",
        parseDate(subscription.startDate),
        parseDate(subscription.endDate),
      ],
    );
  }
}

async function insertUsers(client, userAccounts, schoolIds) {
  for (const user of userAccounts) {
    const platform = user.schoolCode === "*";
    const schoolId = platform ? null : schoolIds.get(user.schoolCode) ?? null;
    // #1219 : jamais de compte établissement inséré avec school_id NULL.
    if (!platform && !schoolId) continue;
    const { passwordHash, pinHash } = hashSeedUserSecrets(user);
    await upsertSeedUser(
      client,
      {
        school_id: schoolId,
        user_code: user.publicId,
        first_name: user.firstName,
        last_name: user.lastName,
        email: user.email ?? "",
        phone: user.phone ?? "",
        password_hash: passwordHash,
        pin_hash: pinHash,
        role: ROLE_TO_DB[user.role] ?? "SCHOOL_ADMIN",
        status: "active",
      },
      { source: "cli:seed-platform-bulk", platform },
    );
  }
}

async function insertSchoolBundle(client, bundle, schoolId) {
  const { school, classes, courses, teachers, students, assignments, notes, presences, payments, announcements, exams, documents } =
    bundle;

  const academicYear = await one(
    client,
    `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
     VALUES ($1, '2025-2026', '2025-09-01', '2026-08-31', TRUE, 'open')
     ON CONFLICT (school_id, name) DO UPDATE SET is_current = TRUE
     RETURNING id`,
    [schoolId],
  );

  const term = await one(
    client,
    `INSERT INTO terms (academic_year_id, name, start_date, end_date, status)
     VALUES ($1, 'Trimestre 1', '2025-09-01', '2025-12-31', 'published')
     ON CONFLICT (academic_year_id, name) DO UPDATE SET status = 'published'
     RETURNING id`,
    [academicYear.id],
  );

  const classIds = new Map();
  for (const schoolClass of classes) {
    const row = await one(
      client,
      `INSERT INTO classes (school_id, academic_year_id, class_code, name, level, section, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'active')
       ON CONFLICT (class_code) DO UPDATE SET name = EXCLUDED.name
         WHERE classes.school_id = EXCLUDED.school_id
       RETURNING id`,
      [schoolId, academicYear.id, schoolClass.publicId, schoolClass.name, schoolClass.level, schoolClass.track],
    ).then((r) => requireSameTenantRow(r, { table: "classes", codeColumn: "class_code", code: schoolClass.publicId, schoolId }));
    classIds.set(schoolClass.id, row.id);
    classIds.set(schoolClass.name, row.id);
  }

  const subjectIds = new Map();
  for (const course of courses) {
    const code = `${school.code}-${subjectCode(course.name)}`.slice(0, 64);
    const row = await one(
      client,
      `INSERT INTO subjects (school_id, subject_code, name, coefficient, status)
       VALUES ($1, $2, $3, $4, 'active')
       ON CONFLICT (school_id, subject_code) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [schoolId, code, course.name, course.coefficient ?? 1],
    );
    subjectIds.set(course.name, row.id);
  }

  const teacherIds = new Map();
  const pinHash = hashSecret("1234");
  for (const teacher of teachers) {
    const user = await upsertSeedUser(
      client,
      {
        school_id: schoolId,
        user_code: `USR-${teacher.publicId}`.slice(0, 64),
        first_name: teacher.firstName,
        last_name: teacher.name.replace(teacher.firstName, "").trim() || teacher.name,
        email: teacher.email,
        phone: teacher.phone,
        password_hash: null,
        pin_hash: pinHash,
        role: "TEACHER",
        status: "active",
      },
      { source: "cli:seed-platform-bulk:teacher" },
    );
    const row = await one(
      client,
      `INSERT INTO teachers (school_id, user_id, teacher_code, speciality, hire_date, status)
       VALUES ($1, $2, $3, $4, '2025-09-01', 'active')
       ON CONFLICT (teacher_code) DO UPDATE SET speciality = EXCLUDED.speciality, user_id = EXCLUDED.user_id
         WHERE teachers.school_id = EXCLUDED.school_id
       RETURNING id`,
      [schoolId, user.id, teacher.publicId, teacher.mainSubject],
    ).then((r) => requireSameTenantRow(r, { table: "teachers", codeColumn: "teacher_code", code: teacher.publicId, schoolId }));
    teacherIds.set(teacher.id, row.id);
  }

  const studentIds = new Map();
  for (const student of students) {
    const row = await one(
      client,
      `INSERT INTO students (school_id, first_name, last_name, gender, birth_date, birth_place, photo_url, parent_phone, parent_email, status)
       VALUES ($1, $2, $3, $4, $5, '', '', $6, $7, 'active')
       RETURNING id, student_code`,
      [
        schoolId,
        student.firstName,
        student.name.replace(student.firstName, "").trim() || student.name,
        student.gender,
        parseDate(student.birthDate),
        student.parentPhone,
        student.parentEmail,
      ],
    );
    studentIds.set(student.id, row.id);
    studentIds.set(student.matricule, row.id);

    // Les coordonnées du parent restent portées par la fiche élève / le compte parent.
    // Le compte STUDENT se connecte par son identifiant canonique et ne doit pas
    // dupliquer l'identité email/téléphone d'un autre utilisateur de l'établissement.
    const studentUser = await upsertSeedUser(
      client,
      {
        school_id: schoolId,
        user_code: row.student_code,
        first_name: student.firstName,
        last_name: student.name.replace(student.firstName, "").trim() || student.name,
        email: "",
        phone: "",
        password_hash: null,
        pin_hash: pinHash,
        role: "STUDENT",
        status: "active",
      },
      { source: "cli:seed-platform-bulk:student" },
    );

    await client.query(
      `UPDATE students
       SET user_id = $2, updated_at = NOW()
       WHERE id = $1 AND (user_id IS NULL OR user_id = $2)`,
      [row.id, studentUser.id],
    );

    const classId = classIds.get(student.className);
    if (classId) {
      await client.query(
        `INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, enrollment_date, status)
         VALUES ($1, $2, $3, $4, '2025-09-01', 'active')
         ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id = EXCLUDED.class_id`,
        [schoolId, row.id, classId, academicYear.id],
      );
    }
  }

  for (const assignment of assignments) {
    const teacherId = teacherIds.get(assignment.teacherId);
    const classId = classIds.get(assignment.className);
    const subjectId = subjectIds.get(assignment.subject);
    if (!teacherId || !classId || !subjectId) continue;
    await client.query(
      `INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role, status)
       VALUES ($1, $2, $3, $4, $5, 'primary', 'active')
       ON CONFLICT DO NOTHING`,
      [schoolId, teacherId, classId, subjectId, academicYear.id],
    );
  }

  for (const note of notes) {
    const student = students.find((item) => item.id === note.studentId);
    const studentId = studentIds.get(note.studentId);
    const classId = student ? classIds.get(student.className) : null;
    const subjectId = subjectIds.get(note.subject);
    const teacherId = teacherIds.get(note.authorId) ?? [...teacherIds.values()][0];
    if (!studentId || !classId || !subjectId || !teacherId) continue;
    await client.query(
      `INSERT INTO grades (school_id, student_id, class_id, subject_id, teacher_id, term_id, grade_type, score, max_score, coefficient, comment)
       VALUES ($1, $2, $3, $4, $5, $6, 'devoir', $7, $8, $9, '')`,
      [schoolId, studentId, classId, subjectId, teacherId, term.id, note.value, note.scale ?? 20, note.coefficient ?? 1],
    );
  }

  for (const presence of presences) {
    const student = students.find((item) => item.id === presence.studentId);
    const studentId = studentIds.get(presence.studentId);
    const classId = student ? classIds.get(student.className) : null;
    if (!studentId || !classId) continue;
    await client.query(
      `INSERT INTO attendance (school_id, student_id, class_id, teacher_id, attendance_date, status, reason)
       VALUES ($1, $2, $3, NULL, $4, $5, '')`,
      [schoolId, studentId, classId, parseDate(presence.date), toAttendanceStatus(presence.status, presence.present)],
    );
  }

  for (const payment of payments) {
    const studentId = studentIds.get(payment.studentId);
    if (!studentId) continue;
    await client.query(
      `INSERT INTO payments (school_id, student_id, payment_code, amount, currency, payment_method, payment_status, payment_date, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Frais scolaires')`,
      [
        schoolId,
        studentId,
        payment.publicId,
        payment.amount,
        "CDF",
        payment.method === "Especes" ? "cash" : "mobile_money",
        payment.status === "PAYE" ? "paid" : "pending",
        parseDate(payment.date),
      ],
    );
  }

  const adminUser = await one(
    client,
    `SELECT id FROM users WHERE school_id = $1 AND role = 'SCHOOL_ADMIN' ORDER BY created_at LIMIT 1`,
    [schoolId],
  );

  for (const announcement of announcements) {
    await client.query(
      `INSERT INTO announcements (school_id, title, message, target_role, created_by, published_at, status)
       VALUES ($1, $2, $3, $4, $5, NOW(), 'published')`,
      [schoolId, announcement.title, announcement.message, announcement.audience, adminUser?.id ?? null],
    );
  }

  for (const [index, exam] of exams.entries()) {
    const classId = classIds.get(exam.className);
    const subjectId = subjectIds.get(exam.subject);
    if (!classId) continue;
    const examCode = `${school.code}-EXA-${String(index + 1).padStart(4, "0")}`.slice(0, 64);
    const examRow = await one(
      client,
      `INSERT INTO exams (school_id, class_id, subject_id, term_id, exam_code, name, exam_type, exam_date, status, created_by, published_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
       ON CONFLICT (exam_code) DO UPDATE SET name = EXCLUDED.name
         WHERE exams.school_id = EXCLUDED.school_id
       RETURNING id`,
      [
        schoolId,
        classId,
        subjectId ?? null,
        term.id,
        examCode,
        exam.name,
        exam.examType,
        parseDate(exam.date),
        index % 2 === 0 ? "completed" : "validated",
        adminUser?.id ?? null,
      ],
    ).then((r) => requireSameTenantRow(r, { table: "exams", codeColumn: "exam_code", code: examCode, schoolId }));

    const studentList = students.slice(0, Math.min(5, students.length));
    for (const [studentIndex, student] of studentList.entries()) {
      const studentId = studentIds.get(student.id);
      if (!studentId) continue;
      const score = 10 + ((studentIndex + index) % 9);
      await client.query(
        `INSERT INTO exam_results (school_id, exam_id, student_id, score, max_score, mention, observation, status, created_by)
         VALUES ($1, $2, $3, $4, 20, $5, $6, 'published', $7)
         ON CONFLICT (exam_id, student_id) DO UPDATE SET score = EXCLUDED.score`,
        [
          schoolId,
          examRow.id,
          studentId,
          score,
          score >= 10 ? "Admis" : "À surveiller",
          "Résultat seed bulk",
          adminUser?.id ?? null,
        ],
      );
    }
  }

  for (const [index, document] of documents.entries()) {
    const studentId = studentIds.get(document.studentId);
    if (!studentId) continue;
    const docCode = `${school.code}-DOC-${String(index + 1).padStart(4, "0")}`.slice(0, 64);
    await client.query(
      `INSERT INTO student_documents (school_id, student_id, document_code, document_type, title, format, version, storage_key, generated_by, metadata, status)
       VALUES ($1, $2, $3, $4, $5, 'PDF', 1, $6, $7, $8, $9)
       ON CONFLICT (document_code) DO NOTHING`,
      [
        schoolId,
        studentId,
        docCode,
        document.documentType.toUpperCase().replace(/\s+/g, "_"),
        document.title,
        `documents/${document.studentId}/${docCode}.pdf`,
        adminUser?.id ?? null,
        JSON.stringify({ source: "bulk-platform-seed" }),
        document.status === "Disponible" ? "available" : "pending",
      ],
    );
  }
}

function buildBackOfficePayload(seed) {
  return {
    schools: seed.platformSchools,
    users: seed.userAccounts,
    countries: seed.countries,
    subscriptions: seed.subscriptions,
    notifications: seed.platformNotifications,
    students: seed.students,
    teachers: seed.teachers,
    classes: seed.classes,
    courses: seed.courses,
    assignments: seed.assignments,
    payments: seed.payments,
    paymentStatuses: [],
    presences: seed.presences,
    notes: seed.notes,
    exams: seed.exams,
    bulletins: seed.bulletins,
    courseSchedules: seed.courseSchedules ?? [],
    documents: seed.documents,
    academicConfigs: seed.academicConfigs ?? {},
    announcements: seed.announcements,
    messages: seed.messages,
    contacts: seed.contacts ?? [],
    relations: seed.relations ?? [],
    auditLog: [],
    rolePermissions: seed.rolePermissions,
    deletedRows: {},
    updatedAt: new Date().toISOString(),
  };
}

async function bootstrapSuperAdminOnly(client) {
  const identifier = String(process.env.BOOTSTRAP_SUPERADMIN_ID ?? "superadmin").trim();
  const password = assertAcceptableSuperadminPassword(
    String(process.env.BOOTSTRAP_SUPERADMIN_PASSWORD ?? "").trim(),
  );
  const email = String(process.env.BOOTSTRAP_SUPERADMIN_EMAIL ?? "superadmin@somafrik.app").trim();
  const userCode = String(process.env.BOOTSTRAP_SUPERADMIN_CODE ?? "USR-2026-000002").trim();
  const secretHash = hashSecret(password);
  await upsertSeedUser(
    client,
    {
      school_id: null,
      user_code: userCode,
      first_name: "Super",
      last_name: "Admin",
      email,
      phone: "",
      password_hash: secretHash,
      pin_hash: secretHash,
      role: "SUPER_ADMIN",
      status: "active",
      must_change_password: true,
    },
    { source: "cli:seed-platform-bulk:bootstrap", platform: true },
  );
  return { identifier, password };
}

/**
 * #1219 / LOT B — écritures du seed (purge comprise si `fresh`) sur le client d'une transaction
 * DÉJÀ ouverte et dont la portée de seed est déjà ouverte (openDemoSeedScope). N'émet ni BEGIN
 * ni COMMIT : l'appelant (main ci-dessous ou le reset Démo, transaction unique) décide.
 */
async function writePlatformSeed(
  client,
  seed,
  { fresh = false, bootstrapOnly = false, log = console.log, afterPurge = async () => {}, approval = null } = {},
) {
  if (fresh) {
    log("Suppression des données existantes…");
    await wipeDatabase(client, { client, approval });
    await afterPurge();
  } else {
    // #1219 : --force n'opère que sur une base dont tous les établissements sont des
    // établissements de démonstration (backoffice_state est global).
    const foreign = await one(
      client,
      `SELECT COUNT(*)::int AS count FROM schools s
       WHERE NOT EXISTS (SELECT 1 FROM demo_seed_schools dss WHERE dss.school_id = s.id)`,
    );
    if (foreign.count > 0) {
      const error = new Error(
        `SECURITY-TENANT-01/#1219 : --force refusé, la base contient ${foreign.count} établissement(s) non démo. Aucune écriture.`,
      );
      error.code = TENANT_SEED_SCHOOL_NOT_DEMO;
      throw error;
    }
  }

  let bootstrapCredentials = null;
  if (bootstrapOnly && fresh) {
    bootstrapCredentials = await bootstrapSuperAdminOnly(client);
  }

  log("Insertion des pays et établissements…");
  const countryIds = await insertCountries(client, seed.countries);
  const schoolIds = await insertSchools(client, seed.platformSchools, countryIds);
  await insertSubscriptions(client, seed.subscriptions, schoolIds);
  await insertUsers(client, seed.userAccounts, schoolIds);

  log(`Alimentation académique de ${seed.schoolBundles.length} établissements…`);
  for (const [index, bundle] of seed.schoolBundles.entries()) {
    const schoolId = schoolIds.get(bundle.school.code);
    await insertSchoolBundle(client, bundle, schoolId);
    if ((index + 1) % 5 === 0 || index + 1 === seed.schoolBundles.length) {
      log(`  ${index + 1}/${seed.schoolBundles.length} établissements traités`);
    }
  }

  const payload = buildBackOfficePayload(seed);
  await client.query(
    `INSERT INTO backoffice_state (state_key, state_payload, updated_at)
     VALUES ('default', $1::jsonb, NOW())
     ON CONFLICT (state_key) DO UPDATE SET state_payload = EXCLUDED.state_payload, updated_at = NOW()`,
    [JSON.stringify(payload)],
  );
  return { bootstrapCredentials };
}

async function main() {
  const fresh = process.argv.includes("--fresh");
  const bootstrapOnly = process.argv.includes("--bootstrap") && !process.argv.includes("--no-seed");
  if (fresh) {
    // #1222 rév. 6 : aucun --fresh bulk. La Démo publique se réinitialise uniquement par demo:reset.
    // L'autorisation du reset public n'ouvre pas ce canal. Aucune connexion d'écriture.
    const error = new Error(
      "SECURITY-TENANT-01/#1219 DEMO_RESET_NOT_ATOMIC : seed-platform-bulk --fresh refusé. La base Démo publique se réinitialise uniquement par « npm --prefix backend run demo:reset ». Aucune purge, aucune écriture.",
    );
    error.code = "DEMO_RESET_NOT_ATOMIC";
    throw error;
  }
  // #1219 : la purge (--fresh) n'existe QUE dans le canal reset Démo (autorisation distincte,
  // endpoint, cluster et oid approuvés, marqueur persistant vérifié avant purge). Sans --fresh :
  // canal général non destructif (bootstrap d'une base vierge à l'identité approuvée, ou
  // complément d'une base démo dont le marqueur correspond à la base courante).
  const authorization = assertDemoSeedCliAllowed(process.env, { demoReset: fresh, script: "seed-platform-bulk" });
  const bootstrapApproval = fresh ? null : resolveDemoBootstrapApproval(process.env, { required: false });
  const seed = buildBulkPlatformSeed();
  const pool = new Pool({ connectionString: resolveDatabaseUrl() });

  try {
    await pool.query("SELECT 1");
    console.log("Connexion PostgreSQL OK");

    if (!fresh) {
      const existing = await pool.query("SELECT COUNT(*)::int AS count FROM countries");
      if (existing.rows[0].count > 0 && !process.argv.includes("--force")) {
        console.error(
          "La base contient déjà des pays. Relancez avec --fresh pour réinitialiser, ou --force pour ajouter/mettre à jour.",
        );
        process.exit(1);
      }
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // #1219 : verrou consultatif + vérification de la base, dans la même transaction que
      // toutes les écritures. En reset : marqueur de propriété démo, identité courante et
      // identité approuvée vérifiés AVANT la purge.
      const scope = fresh
        ? await openDemoSeedScope(client, { mode: "reset", approval: authorization.approval })
        : assertDemoScopeQualified(
            await openDemoSeedScope(client, {
              mode: "seed",
              approval: bootstrapApproval,
              source: "cli:seed-platform-bulk",
            }),
            "seed-platform-bulk",
          );
      console.log(`Base cible : statut ${scope.status}.`);

      const written = await writePlatformSeed(client, seed, {
        fresh,
        bootstrapOnly: bootstrapOnly && process.argv.includes("--bootstrap"),
        approval: fresh ? authorization.approval : null,
      });
      if (written.bootstrapCredentials) {
        console.log(
          `Super admin bootstrap : ${written.bootstrapCredentials.identifier} / ${written.bootstrapCredentials.password}`,
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    console.log("\nSeed bulk terminé avec succès.");
    console.log(`  Pays : ${seed.meta.countries}`);
    console.log(`  Établissements : ${seed.meta.schools}`);
    console.log(`  Classes / établissement : ${seed.meta.classesPerSchool}`);
    console.log(`  Élèves / établissement : ${seed.meta.studentsPerSchool} (${seed.meta.studentsPerClass} / classe)`);
    console.log(`  Enseignants / établissement : ${seed.meta.teachersPerSchool}`);
    console.log(`  Matières / établissement : ${seed.meta.subjectsPerSchool}`);
    console.log(`  Enregistrements démo / autre fonctionnalité : ${seed.meta.recordsPerFeature}`);
    console.log(`  Utilisateurs / rôle : ${seed.meta.usersPerRole}`);
    console.log(`  Comptes utilisateurs (hors élèves/enseignants PG) : ${seed.userAccounts.length}`);
    console.log("  Répartition par rôle :");
    for (const [role, count] of Object.entries(seed.meta.usersByRole).sort(([a], [b]) => a.localeCompare(b))) {
      console.log(`    - ${role} : ${count}`);
    }
    console.log("\nComptes de démonstration (mot de passe / PIN : 1234) :");
    console.log("  Super admin : superadmin");
    console.log("  Admins pays : admin-rdc | admin-cg | admin-bi");
    console.log("  Admin école démo : admin (CD-IN-26-001)");
    console.log("  Préfet démo : prefet (CD-IN-26-001)");
    console.log("  Secrétaire démo : secretaire (CD-IN-26-001)");
    console.log("  Enseignant démo : ENS-0001 (CD-IN-26-001)");
    console.log("  Élève démo : identifiant canonique généré par PostgreSQL (CD-IN-…)");
  } finally {
    await pool.end();
  }
}

// Exécution CLI : directe (`node seed-platform-bulk.js`) ou via l'adaptateur Démo publique
// (seed-demo-public.js appelle runCli() après avoir injecté son builder). Un simple require
// (tests H2) n'exécute rien.
function runCli() {
  return main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

if (require.main === module) {
  runCli();
}

module.exports = { insertSchoolBundle, runCli, writePlatformSeed, wipeDatabase };
