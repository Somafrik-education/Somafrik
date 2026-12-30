"use strict";

const assert = require("node:assert/strict");
const { PostgresRepository } = require("../db/postgresRepository");
const { createEstablishmentRolesPgStore } = require("../db/establishmentRolesPgStore");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const { USER_ROLES_SCHEMA_SQL } = require("../db/userRolesSchema");
const { prepareDelegationPgFixture } = require("./delegationPgTestFixture");
const { createClientsPgStore } = require("../db/clientsPgStore");
const { createTxAdapter } = require("../db/txAdapter");
const { USER_ROLE_ERROR } = require("./userRoleLifecycle");
const userRoleLifecycleService = require("./userRoleLifecycleService");
const { STUDENT_GENERAL_IDENTITY_SQL } = require("../db/studentGeneralIdentityPg");
const { studentIdentityInitials } = require("./studentCanonicalIdentifier");
const { ensureClientsCanonicalBootstrap } = require("../db/clientsCanonicalBootstrap");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const IT_DB = String(process.env.SOMAFRIK_USER_ROLES_IT_DATABASE ?? "somafrik_user_roles_it")
  .trim()
  .replace(/[^a-zA-Z0-9_]/g, "");

function withDatabaseName(databaseUrl, databaseName) {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

async function ensureDatabase(databaseUrl, databaseName) {
  const maintenance = withDatabaseName(databaseUrl, "postgres");
  const pool = new Pool({ connectionString: maintenance });
  try {
    const existing = await pool.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName]);
    if (!existing.rowCount) await pool.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await pool.end();
  }
  return withDatabaseName(databaseUrl, databaseName);
}

function createRepo(pool) {
  const repo = {
    query: (sql, params) => pool.query(sql, params),
    one: async (sql, params) => (await pool.query(sql, params)).rows[0] ?? null,
    all: async (sql, params) => (await pool.query(sql, params)).rows,
    withTransaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const tx = createTxAdapter(client);
        const result = await fn(tx);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
  // RBAC-PROFILS-01 / S3 (S3-FIX-02) : catalogue réel, comme le dépôt du serveur (sans
  // catalogue, le moteur ne confère aucun droit aux rôles archivables).
  // Portée transactionnelle du serveur : le moteur relit le catalogue dans la transaction.
  repo.createTxScope = (tx) => PostgresRepository.prototype.createTxScope.call(repo, tx);
  repo.getEstablishmentRolesStore = function getEstablishmentRolesStore() {
    return createEstablishmentRolesPgStore(this);
  };
  return repo;
}

async function main() {
  if (!DATABASE_URL) {
    console.log("userRoleLifecycle.pg.test.js SKIP (DATABASE_URL absent)");
    return;
  }

  const url = await ensureDatabase(DATABASE_URL, IT_DB);
  const pool = new Pool({ connectionString: url });
  try {
    await pool.query("DROP SCHEMA public CASCADE");
    await pool.query("CREATE SCHEMA public");
    const schema = fs.readFileSync(path.join(__dirname, "../db/schema.sql"), "utf8");
    await pool.query(schema);
    await ensureClientsCanonicalBootstrap(pool, { info() {}, error() {} });
    await pool.query(USER_ROLES_SCHEMA_SQL);
    // Le SQL est rejoué au boot : il doit être strictement idempotent.
    await pool.query(USER_ROLES_SCHEMA_SQL);
    await pool.query(STUDENT_GENERAL_IDENTITY_SQL);

    const country = await pool.query(
      `INSERT INTO countries (name, iso_code, phone_code, currency)
       VALUES ('RDC', 'CD', '+243', 'CDF') RETURNING id`,
    );
    await pool.query(
      `INSERT INTO schools (country_id, school_code, name, status)
       VALUES ($1, 'CD-2026-0001', 'Institut Kibwija', 'active')`,
      [country.rows[0].id],
    );
    const schoolRow = await pool.query(
      `SELECT id, short_code, login_code FROM schools WHERE school_code = 'CD-2026-0001'`,
    );
    assert.equal(schoolRow.rows[0].short_code, "IK", "code court établissement dérivé une seule fois");
    const schoolLogin = String(schoolRow.rows[0].login_code ?? "").trim().toUpperCase();
    assert.ok(schoolLogin, "login_code établissement requis pour le membership Users");

    const actor = await pool.query(
      `INSERT INTO users (school_id, user_code, first_name, last_name, email, role, status)
       VALUES ($1, 'USR-ACTOR-LC', 'Admin', 'Kibwija', 'admin.lifecycle.pg@test.local', 'Admin School', 'active')
       RETURNING id`,
      [schoolRow.rows[0].id],
    );

    // RBAC-PROFILS-01 / S1 : matrice canonique + rôle vivant de l'acteur (D4 relit user_roles).
    await prepareDelegationPgFixture(pool, [
      { userId: actor.rows[0].id, roleKey: "SCHOOL_ADMIN", schoolId: schoolRow.rows[0].id },
    ]);

    const repo = createRepo(pool);
    const store = createClientsPgStore(repo);
    const principal = {
      sub: actor.rows[0].id,
      role: "Admin School",
      schoolCode: "CD-2026-0001",
      identifier: "admin",
    };
    const auditMeta = { ipAddress: "127.0.0.1", userAgent: "pg-lifecycle" };

    const created = await store.createUser(
      { firstName: "Grâce", lastName: "Kabeya", email: "grace.kabeya@test.local" },
      principal,
      auditMeta,
    );
    assert.match(created.id, /^[0-9a-f-]{36}$/i);
    assert.equal(created.publicId, "CD-IK-GK-26-00002");
    assert.equal(created.identityCode, "CD-IK-GK-26-00002");
    assert.equal(created.identifier, "GK-26-00002", "login court permanent exposé par le compte");
    assert.match(created.userCode, /^USR-\d{4}-\d{5}$/, "alias user_code legacy conservé");
    assert.equal(created.assignmentStatus, "Sans affectation");

    const row = await pool.query(
      `SELECT id, user_code, role, identity_code, login_code, identity_initials, identity_year, profile_payload
       FROM users WHERE id = $1`,
      [created.id],
    );
    assert.equal(row.rows[0].id, created.id);
    assert.equal(row.rows[0].user_code, created.userCode, "user_code legacy conservé comme alias de compatibilité");
    assert.equal(row.rows[0].role, null);
    assert.equal(row.rows[0].identity_initials, "GK");
    assert.equal(Number(row.rows[0].identity_year), 2026);
    assert.equal(row.rows[0].login_code, "GK-26-00002");
    assert.equal(row.rows[0].identity_code, "CD-IK-GK-26-00002");
    assert.equal(row.rows[0].profile_payload.identifier, "GK-26-00002");
    assert.equal(row.rows[0].profile_payload.identityCode, "CD-IK-GK-26-00002");

    const documentedOhS = await pool.query(
      `SELECT somafrik_student_person_initials($1, $2) AS initials`,
      ["OKITO", "Hope Sabrina"],
    );
    assert.equal(documentedOhS.rows[0].initials, "OHS");
    const studentInitials = studentIdentityInitials("Kabeya", "Grâce");
    const pgInitials = await pool.query(
      `SELECT somafrik_student_person_initials($1, $2) AS initials`,
      ["Kabeya", "Grâce"],
    );
    assert.equal(pgInitials.rows[0].initials, studentInitials, "PG et helper JS dérivent les mêmes initiales");
    const yearShort = String(new Date().getFullYear() % 100).padStart(2, "0");
    const expectedStudentCode = `CD-IK-${studentInitials}-${yearShort}-00001`;

    const student = await pool.query(
      `INSERT INTO students (school_id, student_code, first_name, last_name, status)
       VALUES ($1, 'PENDING', 'Grâce', 'Kabeya', 'active')
       RETURNING id, student_code, identity_code, login_code, identity_initials, identity_year`,
      [schoolRow.rows[0].id],
    );
    assert.equal(student.rows[0].student_code, expectedStudentCode);
    assert.match(student.rows[0].student_code, /^CD-IK-[A-Z0-9]{1,5}-\d{2}-\d{5}$/);
    assert.equal(student.rows[0].student_code, student.rows[0].identity_code);
    assert.equal(student.rows[0].student_code, student.rows[0].login_code, "matricule = identifiant de connexion");
    assert.equal(student.rows[0].identity_initials, studentInitials);
    assert.equal(Number(student.rows[0].identity_year), new Date().getFullYear());
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO students (school_id, student_code, first_name, last_name, status)
           VALUES ($1, 'PENDING', ' ', '', 'active')`,
          [schoolRow.rows[0].id],
        ),
      /STUDENT_INITIALS_REQUIRED/,
    );
    const secondStudent = await pool.query(
      `INSERT INTO students (school_id, student_code, first_name, last_name, status)
       VALUES ($1, 'PENDING', 'Jean Pierre', 'KABILA', 'active')
       RETURNING student_code, identity_code, login_code, identity_initials`,
      [schoolRow.rows[0].id],
    );
    const secondInitials = studentIdentityInitials("KABILA", "Jean Pierre");
    assert.equal(
      secondStudent.rows[0].student_code,
      `CD-IK-${secondInitials}-${yearShort}-00002`,
      "séquence continue par établissement, toutes initiales confondues",
    );
    assert.equal(secondStudent.rows[0].student_code, secondStudent.rows[0].identity_code);
    assert.equal(secondStudent.rows[0].student_code, secondStudent.rows[0].login_code);
    assert.equal(secondStudent.rows[0].identity_initials, secondInitials);
    await pool.query(`UPDATE students SET last_name = 'Mukendi' WHERE id = $1`, [student.rows[0].id]);
    const stableStudent = await pool.query(
      `SELECT last_name, identity_code, login_code, student_code FROM students WHERE id = $1`,
      [student.rows[0].id],
    );
    assert.equal(stableStudent.rows[0].last_name, "Mukendi");
    assert.equal(stableStudent.rows[0].identity_code, student.rows[0].identity_code, "nom élève ne renumérote pas");
    assert.equal(stableStudent.rows[0].login_code, student.rows[0].student_code);
    await assert.rejects(
      () => pool.query(`UPDATE students SET identity_code = 'CD-IK-HACK-26-99999' WHERE id = $1`, [student.rows[0].id]),
      /STUDENT_PERMANENT_IDENTIFIER_IMMUTABLE/,
    );

    await store.grantUserRole(created.id, { role: "Secrétaire" }, principal, auditMeta);
    assert.equal((await pool.query(`SELECT role FROM users WHERE id = $1`, [created.id])).rows[0].role, "SECRETARY");
    await store.grantUserRole(created.id, { role: "Enseignant" }, principal, auditMeta);
    assert.equal((await pool.query(`SELECT role FROM users WHERE id = $1`, [created.id])).rows[0].role, "SECRETARY");
    const stableAfterRoles = await pool.query(`SELECT identity_code, login_code FROM users WHERE id = $1`, [created.id]);
    assert.equal(stableAfterRoles.rows[0].identity_code, "CD-IK-GK-26-00002", "GRANT ne renumérote pas l'identité");
    assert.equal(stableAfterRoles.rows[0].login_code, "GK-26-00002");

    const roles = await pool.query(
      `SELECT role_key FROM user_roles WHERE user_id = $1 AND status = 'active' ORDER BY role_key`,
      [created.id],
    );
    assert.deepEqual(roles.rows.map((item) => item.role_key), ["SECRETARY", "TEACHER"]);
    const teachers = await pool.query(`SELECT COUNT(*)::int AS count FROM teachers WHERE user_id = $1`, [created.id]);
    assert.equal(teachers.rows[0].count, 1);

    const [raceA, raceB] = await Promise.allSettled([
      store.grantUserRole(created.id, { role: "Comptable" }, principal, auditMeta),
      store.grantUserRole(created.id, { role: "Comptable" }, principal, auditMeta),
    ]);
    const ok = [raceA, raceB].filter((item) => item.status === "fulfilled");
    const ko = [raceA, raceB].filter((item) => item.status === "rejected");
    assert.equal(ok.length, 1);
    assert.equal(ko.length, 1);
    assert.equal(ko[0].reason.code, USER_ROLE_ERROR.ROLE_ALREADY_GRANTED);
    const accountant = await pool.query(
      `SELECT COUNT(*)::int AS count FROM user_roles WHERE user_id = $1 AND role_key = 'ACCOUNTANT' AND status = 'active'`,
      [created.id],
    );
    assert.equal(accountant.rows[0].count, 1);
    assert.equal(
      (await pool.query(`SELECT role FROM users WHERE id = $1`, [created.id])).rows[0].role,
      "ACCOUNTANT",
      "plusieurs rôles → users.role = priorité canonique (ACCOUNTANT > SECRETARY > TEACHER)",
    );

    await store.revokeUserRole(created.id, { role: "Comptable" }, principal, auditMeta);
    assert.equal((await pool.query(`SELECT role FROM users WHERE id = $1`, [created.id])).rows[0].role, "SECRETARY");
    await store.revokeUserRole(created.id, { role: "Secrétaire" }, principal, auditMeta);
    assert.equal((await pool.query(`SELECT role FROM users WHERE id = $1`, [created.id])).rows[0].role, "TEACHER");
    await store.revokeUserRole(created.id, { role: "Enseignant" }, principal, auditMeta);
    assert.equal((await pool.query(`SELECT role FROM users WHERE id = $1`, [created.id])).rows[0].role, null);
    const leftoverAfterLast = await pool.query(
      `SELECT COUNT(*)::int AS count FROM user_roles WHERE user_id = $1 AND status = 'active'`,
      [created.id],
    );
    assert.equal(leftoverAfterLast.rows[0].count, 0);
    const stableAfterRevokes = await pool.query(`SELECT identity_code, login_code FROM users WHERE id = $1`, [created.id]);
    assert.equal(stableAfterRevokes.rows[0].identity_code, "CD-IK-GK-26-00002", "REVOKE ne renumérote pas l'identité");
    const studentAfterRoles = await pool.query(
      `SELECT student_code, identity_code, login_code FROM students WHERE id = $1`,
      [student.rows[0].id],
    );
    assert.equal(studentAfterRoles.rows[0].student_code, expectedStudentCode, "GRANT/REVOKE ne renumérote pas l'élève");
    assert.equal(studentAfterRoles.rows[0].identity_code, expectedStudentCode);
    assert.equal(studentAfterRoles.rows[0].login_code, expectedStudentCode);

    await store.updateUser(created.id, { lastName: "Mukendi" }, principal, auditMeta);
    const stableAfterRename = await pool.query(
      `SELECT identity_code, login_code, last_name FROM users WHERE id = $1`,
      [created.id],
    );
    assert.equal(stableAfterRename.rows[0].last_name, "Mukendi");
    assert.equal(stableAfterRename.rows[0].identity_code, "CD-IK-GK-26-00002", "changement de nom sans renumérotation");
    assert.equal(stableAfterRename.rows[0].login_code, "GK-26-00002");

    await assert.rejects(
      () => pool.query(`UPDATE users SET identity_code = 'CD-IK-HACK-26-99999' WHERE id = $1`, [created.id]),
      /PERMANENT_IDENTITY_IMMUTABLE/,
    );
    await assert.rejects(
      () => pool.query(`UPDATE schools SET short_code = 'ZZ' WHERE school_code = 'CD-2026-0001'`),
      /SCHOOL_SHORT_CODE_IMMUTABLE/,
    );

    const [codeA, codeB] = await Promise.all([
      store.createUser({ firstName: "A", lastName: "Un", email: "a.un@test.local" }, principal, auditMeta),
      store.createUser({ firstName: "B", lastName: "Deux", email: "b.deux@test.local" }, principal, auditMeta),
    ]);
    assert.notEqual(codeA.publicId, codeB.publicId);
    assert.notEqual(codeA.identifier, codeB.identifier);

    const concurrent = await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        store.createUser(
          {
            firstName: "Grâce",
            lastName: "Kabeya",
            email: `concurrent.identity.${index}@test.local`,
          },
          principal,
          auditMeta,
        ),
      ),
    );
    assert.equal(new Set(concurrent.map((item) => item.identifier)).size, 100, "100 logins concurrents uniques");
    const concurrentRows = await pool.query(
      `SELECT identity_code, login_code FROM users WHERE email LIKE 'concurrent.identity.%@test.local'`,
    );
    assert.equal(concurrentRows.rowCount, 100);
    assert.equal(new Set(concurrentRows.rows.map((item) => item.identity_code)).size, 100);
    assert.equal(new Set(concurrentRows.rows.map((item) => item.login_code)).size, 100);

    const failStore = {
      ...store,
      withTransaction(fn) {
        return repo.withTransaction(async (tx) => {
          const bound = store.bind(tx);
          bound.recordClientsAudit = async () => {
            throw new Error("audit failed");
          };
          return fn(bound);
        });
      },
    };
    failStore.grantUserRole = (...args) => userRoleLifecycleService.grantRole(failStore, ...args);
    const isolated = await store.createUser(
      { firstName: "Audit", lastName: "Rollback", email: "audit.rollback@test.local" },
      principal,
      auditMeta,
    );
    await assert.rejects(
      () => failStore.grantUserRole(isolated.id, { role: "Secrétaire" }, principal, auditMeta),
      /audit failed/,
    );
    const leftover = await pool.query(
      `SELECT COUNT(*)::int AS count FROM user_roles WHERE user_id = $1 AND status = 'active'`,
      [isolated.id],
    );
    assert.equal(leftover.rows[0].count, 0, "rollback total si audit GRANT échoue");
    assert.equal(
      (await pool.query(`SELECT role FROM users WHERE id = $1`, [isolated.id])).rows[0].role,
      null,
      "users.role rollbacké avec user_roles si audit GRANT échoue",
    );

    await store.grantUserRole(isolated.id, { role: "Secrétaire" }, principal, auditMeta);
    assert.equal((await pool.query(`SELECT role FROM users WHERE id = $1`, [isolated.id])).rows[0].role, "SECRETARY");
    await assert.rejects(
      () => failStore.grantUserRole(isolated.id, { role: "Enseignant" }, principal, auditMeta),
      /audit failed/,
    );
    assert.equal(
      (await pool.query(`SELECT role FROM users WHERE id = $1`, [isolated.id])).rows[0].role,
      "SECRETARY",
      "users.role inchangé si GRANT suivant rollback",
    );
    assert.equal(
      (
        await pool.query(
          `SELECT COUNT(*)::int AS count FROM user_roles WHERE user_id = $1 AND role_key = 'TEACHER' AND status = 'active'`,
          [isolated.id],
        )
      ).rows[0].count,
      0,
    );

    const studentIdentity = student.rows[0].student_code;
    assert.match(studentIdentity, /^[A-Z]{2}-[A-Z0-9]{2,5}-[A-Z0-9]{1,5}-\d{2}-\d{5}$/);
    const studentLogin = await pool.query(
      `INSERT INTO users (school_id, user_code, first_name, last_name, email, role, status)
       VALUES ($1, $2, 'Marc', 'Rumba', 'marc.student.pg@test.local', 'STUDENT', 'active')
       RETURNING id, user_code, identity_code, login_code`,
      [schoolRow.rows[0].id, studentIdentity],
    );
    assert.equal(studentLogin.rows[0].user_code, studentIdentity);
    assert.equal(studentLogin.rows[0].identity_code, studentIdentity);

    await assert.rejects(
      () => store.grantUserRole(studentLogin.rows[0].id, { role: "Enseignant" }, principal, auditMeta),
      (error) =>
        error.statusCode === 409 &&
        error.code === USER_ROLE_ERROR.BUSINESS_PROFILE_CONFLICT,
    );
    assert.equal(
      (
        await pool.query(
          `SELECT COUNT(*)::int AS count FROM teachers WHERE user_id = $1`,
          [studentLogin.rows[0].id],
        )
      ).rows[0].count,
      0,
      "aucune ligne teacher après BUSINESS_PROFILE_CONFLICT",
    );
    assert.equal(
      (
        await pool.query(
          `SELECT COUNT(*)::int AS count FROM user_roles WHERE user_id = $1 AND role_key = 'TEACHER' AND status = 'active'`,
          [studentLogin.rows[0].id],
        )
      ).rows[0].count,
      0,
    );

    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO teachers (school_id, user_id, teacher_code, status)
           VALUES ($1, $2, 'ENS-DUAL-BLOCK', 'active')`,
          [schoolRow.rows[0].id, studentLogin.rows[0].id],
        ),
      /BUSINESS_PROFILE_CONFLICT/,
    );

    const teacherStaff = await store.createUser(
      { firstName: "Paul", lastName: "Moke", email: "paul.moke.teacher@test.local" },
      principal,
      auditMeta,
    );
    await store.grantUserRole(teacherStaff.id, { role: "Enseignant" }, principal, auditMeta);
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO user_roles (user_id, school_id, role_key, status)
           VALUES ($1, $2, 'STUDENT', 'active')`,
          [teacherStaff.id, schoolRow.rows[0].id],
        ),
      /BUSINESS_PROFILE_CONFLICT/,
    );
    await assert.rejects(
      () => store.grantUserRole(teacherStaff.id, { role: "STUDENT" }, principal, auditMeta),
      (error) => error.statusCode === 403 && error.code === USER_ROLE_ERROR.STUDENT_ROLE_FORBIDDEN,
    );

    const lockedUser = await store.createUser(
      { firstName: "Marc", lastName: "Lock", email: "marc.lock.pg@test.local" },
      principal,
      auditMeta,
    );
    const lockedStudent = await pool.query(
      `INSERT INTO students (school_id, student_code, first_name, last_name, status)
       VALUES ($1, 'PENDING', 'Marc', 'Lock', 'active')
       RETURNING id, student_code`,
      [schoolRow.rows[0].id],
    );
    await pool.query(`UPDATE students SET user_id = $1 WHERE id = $2`, [
      lockedUser.id,
      lockedStudent.rows[0].id,
    ]);
    await pool.query(
      `INSERT INTO user_roles (user_id, school_id, role_key, status)
       VALUES ($1, $2, 'STUDENT', 'active')`,
      [lockedUser.id, schoolRow.rows[0].id],
    );
    const lockedCodes = await pool.query(`SELECT user_code FROM users WHERE id = $1`, [lockedUser.id]);
    assert.notEqual(lockedCodes.rows[0].user_code, lockedStudent.rows[0].student_code);
    await assert.rejects(
      () => store.grantUserRole(lockedUser.id, { role: "Directeur" }, principal, auditMeta),
      (error) =>
        error.statusCode === 409 &&
        error.code === USER_ROLE_ERROR.STUDENT_ROLE_LOCKED &&
        String(error.message).includes("ne peuvent pas être modifiés"),
    );
    await assert.rejects(
      () => store.grantUserRole(lockedUser.id, { role: "Enseignant" }, principal, auditMeta),
      (error) => error.statusCode === 409 && error.code === USER_ROLE_ERROR.STUDENT_ROLE_LOCKED,
    );
    await assert.rejects(
      () => store.revokeUserRole(lockedUser.id, { role: "Élève / Étudiant" }, principal, auditMeta),
      (error) => error.statusCode === 409 && error.code === USER_ROLE_ERROR.STUDENT_ROLE_LOCKED,
    );
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO user_roles (user_id, school_id, role_key, status)
           VALUES ($1, $2, 'SECRETARY', 'active')`,
          [lockedUser.id, schoolRow.rows[0].id],
        ),
      /STUDENT_ROLE_LOCKED/,
    );
    await assert.rejects(
      () =>
        pool.query(`DELETE FROM user_roles WHERE user_id = $1 AND role_key = 'STUDENT'`, [lockedUser.id]),
      /STUDENT_ROLE_LOCKED/,
    );
    await assert.rejects(
      () => store.grantUserRole(lockedUser.id, { role: "Admin School" }, principal, auditMeta),
      (error) => error.statusCode === 409 && error.code === USER_ROLE_ERROR.STUDENT_ROLE_LOCKED,
    );
    const stillStudent = await pool.query(
      `SELECT role_key FROM user_roles WHERE user_id = $1 AND status = 'active' AND revoked_at IS NULL`,
      [lockedUser.id],
    );
    assert.deepEqual(
      stillStudent.rows.map((row) => row.role_key),
      ["STUDENT"],
    );
    const roleReceiver = await store.createUser(
      { firstName: "Lina", lastName: "Cible", email: "lina.cible.pg@test.local" },
      principal,
      auditMeta,
    );
    await store.grantUserRole(roleReceiver.id, { role: "Secrétaire" }, principal, auditMeta);
    await assert.rejects(
      () =>
        pool.query(
          `UPDATE user_roles SET user_id = $1 WHERE user_id = $2 AND role_key = 'STUDENT'`,
          [roleReceiver.id, lockedUser.id],
        ),
      /STUDENT_ROLE_LOCKED/,
      "UPDATE user_id hors du compte lié interdit",
    );
    await assert.rejects(
      () =>
        pool.query(
          `UPDATE user_roles SET user_id = $1 WHERE user_id = $2 AND role_key = 'SECRETARY'`,
          [lockedUser.id, roleReceiver.id],
        ),
      /STUDENT_ROLE_LOCKED/,
      "UPDATE user_id vers un compte lié interdit",
    );

    console.log("userRoleLifecycle.pg.test.js OK");
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
