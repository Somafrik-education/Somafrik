"use strict";

/**
 * RBAC-PROFILS-01 / S2 — portée multirôle par permission et par rôle porteur (D5).
 * HTTP réel, comptes réels, sessions Web et Mobile réelles, PostgreSQL jetable.
 *
 * D5 : l'union des permissions des rôles actifs est conservée, mais la portée de chaque
 * opération est déterminée exclusivement par les rôles actifs qui détiennent effectivement
 * la permission nécessaire à cette opération, dans l'établissement courant. Un rôle
 * n'élargit jamais la portée d'une permission qu'il ne détient pas ; aucune décision ne
 * dépend du libellé, du rôle primaire, de l'ordre des rôles, du rôle choisi sur Mobile,
 * des données du client ni des permissions ou affectations figées dans le JWT.
 *
 * Groupes E1..E6 du mandat (+ rejeu PR0 M-1..M-4, V-3/V-4, P-*). Mêmes protections de base
 * jetable que les bancs S1 / S1-BIS ; aucun SKIP.
 * RBAC_PROFILS_S2_REPRO=1 : relevé de tous les écarts sans arrêt (preuve RED sur la base).
 * RBAC_PROFILS_S2_SNAPSHOT=<fichier> : instantané E6 (profils mono-rôle) pour comparaison base / HEAD.
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const crypto = require("node:crypto");
const { Client, Pool } = require("pg");
const { createPostgresRepository } = require("../db/repositoryFactory");
const { hashSecret } = require("../services/credentialService");
const { assertDisposableLocalDatabaseUrl, isLoopbackOrPrivateAddress } = require("./disposableTestDatabaseGuard");

const ROOT = path.resolve(__dirname, "../..");
const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const CLUSTER_ID_ENV = "SOMAFRIK_TEST_DISPOSABLE_CLUSTER_SYSTEM_IDENTIFIER";
const FIXTURE_PREFIX = "somafrik_rbac_profils_scope_";
const MARKER_PREFIX = "rbac-profils-01:multirole-scope:";
const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const JWT_SECRET = crypto.randomBytes(32).toString("hex");
const SECRET = `Rbac-S2-${crypto.randomBytes(6).toString("hex")}!`;
const PIN = String(100000 + crypto.randomInt(800000));
const REPRO = process.env.RBAC_PROFILS_S2_REPRO === "1";
const SNAPSHOT_OUT = String(process.env.RBAC_PROFILS_S2_SNAPSHOT ?? "").trim();

// ───────────────────────────── garde base jetable ─────────────────────────────

class BenchRefused extends Error {
  constructor(code, reason) {
    super(`Banc RBAC-PROFILS-01 S2 refusé [${code}] : ${reason}`);
    this.code = code;
  }
}

function withDatabaseName(databaseUrl, databaseName) {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function offlinePreconditions() {
  if (!DATABASE_URL) throw new BenchRefused("DATABASE_URL_REQUIRED", "DATABASE_URL (cluster jetable, base `postgres`) absent");
  const clusterId = String(process.env[CLUSTER_ID_ENV] ?? "").trim();
  if (!/^\d{6,20}$/.test(clusterId)) throw new BenchRefused("CLUSTER_ID_REQUIRED", `${CLUSTER_ID_ENV} absent ou invalide`);
  assertDisposableLocalDatabaseUrl(DATABASE_URL);
  const parsed = new URL(DATABASE_URL);
  if (!STRICT_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) throw new BenchRefused("HOST_NOT_LOOPBACK", "hôte non loopback strict");
  if (parsed.pathname !== "/postgres") throw new BenchRefused("MAINTENANCE_DB_REQUIRED", "DATABASE_URL doit viser la base `postgres`");
  return clusterId;
}

async function assertClusterIdentity(client, clusterId) {
  await client.query("BEGIN READ ONLY");
  let row;
  try {
    row = (
      await client.query(
        `SELECT host(inet_server_addr()) AS addr, pg_is_in_recovery() AS replica,
                (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier`,
      )
    ).rows[0];
  } finally {
    await client.query("ROLLBACK");
  }
  if (row.addr != null && !isLoopbackOrPrivateAddress(String(row.addr))) throw new BenchRefused("SERVER_NOT_LOCAL", "serveur non local");
  if (row.replica) throw new BenchRefused("SERVER_IS_REPLICA", "serveur en réplication");
  if (String(row.system_identifier) !== clusterId) throw new BenchRefused("CLUSTER_ID_MISMATCH", "system_identifier différent du cluster déclaré");
}

async function withMaintenance(fn) {
  const client = new Client({ connectionString: withDatabaseName(DATABASE_URL, "postgres") });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function createFixture() {
  const clusterId = offlinePreconditions();
  const nonce = crypto.randomBytes(6).toString("hex");
  const name = `${FIXTURE_PREFIX}${nonce}`;
  await withMaintenance(async (client) => {
    await assertClusterIdentity(client, clusterId);
    const existing = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount) throw new BenchRefused("FIXTURE_EXISTS", "la fixture existe déjà");
    await client.query(`CREATE DATABASE ${name}`);
    await client.query(`COMMENT ON DATABASE ${name} IS '${MARKER_PREFIX}${nonce}'`);
  });
  return { name, nonce, url: withDatabaseName(DATABASE_URL, name) };
}

async function dropFixture(fixture) {
  const clusterId = offlinePreconditions();
  if (!fixture?.name?.startsWith(FIXTURE_PREFIX) || !fixture.name.endsWith(`_${fixture.nonce}`)) {
    throw new BenchRefused("NAME_OUT_OF_CONVENTION", "nom hors convention fixture");
  }
  await withMaintenance(async (client) => {
    await assertClusterIdentity(client, clusterId);
    const marker = await client.query(
      "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = $1",
      [fixture.name],
    );
    if (!marker.rowCount) return;
    if (marker.rows[0].marker !== `${MARKER_PREFIX}${fixture.nonce}`) {
      throw new BenchRefused("FIXTURE_MARKER_MISMATCH", "marqueur différent : base conservée");
    }
    await client.query(`DROP DATABASE ${fixture.name}`);
  });
}

// ───────────────────────────── outils HTTP / assertions ─────────────────────────────

let BASE = "";
async function http(pathname, { method = "GET", token, body } = {}) {
  const response = await fetch(`${BASE}/api${pathname}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(child, stderrRef) {
  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (child.exitCode != null) throw new Error(`Backend arrêté : ${child.exitCode}\n${stderrRef.value.slice(-4000)}`);
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Backend health timeout\n${stderrRef.value.slice(-4000)}`);
}

async function stopChild(child) {
  if (!child || child.exitCode != null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 5000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const defects = [];
const passed = [];
function check(condition, label) {
  if (!condition && REPRO) {
    defects.push(label);
    return false;
  }
  assert.ok(condition, label);
  return true;
}
function expectStatus(response, expected, label, code) {
  const statuses = Array.isArray(expected) ? expected : [expected];
  const codeOk = code === undefined || response.data?.code === code;
  return check(
    statuses.includes(response.status) && codeOk,
    `${label} : attendu ${statuses.join("|")}${code ? ` ${code}` : ""}, reçu ${response.status} ${response.data?.code ?? ""}`,
  );
}
const ok = (label) => passed.push(label);

// ───────────────────────────── fixtures ─────────────────────────────

/** Source des documents déposés (studentAdministrativeDocuments : SOURCE). */
const STUDENT_DOC_SOURCE = "administrative_upload";

async function seed(pool) {
  const country = async (name, iso, phone, currency) =>
    (
      await pool.query(
        `INSERT INTO countries (name, iso_code, phone_code, currency, is_active) VALUES ($1,$2,$3,$4,TRUE)
         ON CONFLICT (iso_code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
        [name, iso, phone, currency],
      )
    ).rows[0].id;
  const cd = await country("RDC", "CD", "+243", "CDF");
  const bi = await country("Burundi", "BI", "+257", "BIF");
  const school = async (countryId, code, shortCode, name) =>
    (
      await pool.query(
        `INSERT INTO schools (country_id, school_code, short_code, name, status) VALUES ($1,$2,$3,$4,'active')
         RETURNING id, school_code, login_code, country_id`,
        [countryId, code, shortCode, name],
      )
    ).rows[0];
  const S = {
    A: await school(cd, "CD-2026-0991", "SSA", "Institut Portée A"),
    B: await school(cd, "CD-2026-0992", "SSB", "Institut Portée B"),
    C: await school(bi, "BI-2026-0993", "SSC", "Institut Portée C"),
  };
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const passwordHash = hashSecret(SECRET);
  const pinHash = hashSecret(PIN);
  const U = {};
  let phoneSeq = 0;
  const user = async (code, schoolKey, roleKeys, { phone, countryCode } = {}) => {
    const schoolId = schoolKey ? S[schoolKey].id : null;
    const cc = countryCode ?? (schoolKey === "C" ? "BI" : "CD");
    phoneSeq += 1;
    const id = (
      await one(
        `INSERT INTO users (school_id, user_code, first_name, last_name, role, status, email, phone,
                            password_hash, pin_hash, must_change_password, profile_payload)
         VALUES ($1,$2::text,'Fictif',$2::text,$3,'active',$4,$5,$6,$7,FALSE,$8::jsonb) RETURNING id`,
        [
          schoolId,
          code,
          roleKeys[0] ?? null,
          `${code.toLowerCase()}@exemple.invalid`,
          phone ?? `+24382000${String(1000 + phoneSeq)}`,
          passwordHash,
          pinHash,
          JSON.stringify({ countryCode: cc, countryScope: cc }),
        ],
      )
    ).id;
    for (const key of roleKeys) {
      await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [
        id,
        ["SUPER_ADMIN", "COUNTRY_ADMIN"].includes(key) ? null : schoolId,
        key,
      ]);
    }
    U[code] = id;
    return id;
  };

  // Plateforme.
  await user("S2-SUPER", null, ["SUPER_ADMIN"]);
  await user("S2-PAYS-CD", null, ["COUNTRY_ADMIN"], { countryCode: "CD" });
  // E6 : profils mono-rôle (établissement A).
  await user("S2-ADMIN-A", "A", ["SCHOOL_ADMIN"]);
  await user("S2-ADMIN-B", "B", ["SCHOOL_ADMIN"]);
  await user("S2-DIR-A", "A", ["PRINCIPAL"]);
  await user("S2-PROV-A", "A", ["PROVISEUR"]);
  await user("S2-PREFET-A", "A", ["PREFET_ETUDES"]);
  await user("S2-SEC-A", "A", ["SECRETARY"]);
  await user("S2-ACC-A", "A", ["ACCOUNTANT"]);
  await user("S2-SURV-A", "A", ["SUPERVISOR"]);
  // Enseignants seuls.
  await user("S2-T-NOCLASS", "A", ["TEACHER"]);
  await user("S2-T-A1", "A", ["TEACHER"]);
  await user("S2-T-A2", "A", ["TEACHER"]);
  await user("S2-T-B1", "B", ["TEACHER"]);
  // E1 : Enseignant + Comptable (deux ordres de rôles, donc deux rôles primaires).
  await user("S2-TA-NOCLASS", "A", ["TEACHER", "ACCOUNTANT"]);
  await user("S2-AT-NOCLASS", "A", ["ACCOUNTANT", "TEACHER"]);
  await user("S2-TA-A1", "A", ["TEACHER", "ACCOUNTANT"]);
  await user("S2-AT-A1", "A", ["ACCOUNTANT", "TEACHER"]);
  // E2 : Enseignant + Préfet (deux ordres).
  await user("S2-TP-NOCLASS", "A", ["TEACHER", "PREFET_ETUDES"]);
  await user("S2-TP-A1", "A", ["TEACHER", "PREFET_ETUDES"]);
  await user("S2-PT-A1", "A", ["PREFET_ETUDES", "TEACHER"]);
  // E3 : autres combinaisons (toutes affectées à A1).
  await user("S2-TPROV-A1", "A", ["TEACHER", "PROVISEUR"]);
  await user("S2-TDIR-A1", "A", ["TEACHER", "PRINCIPAL"]);
  await user("S2-TSEC-A1", "A", ["SECRETARY", "TEACHER"]);
  await user("S2-TADM-A1", "A", ["SCHOOL_ADMIN", "TEACHER"]);
  await user("S2-TSURV-A1", "A", ["SUPERVISOR", "TEACHER"]);
  // E3 : Enseignant + rôle personnalisé (attribué après création du rôle par l'API RBAC).
  await user("S2-TC-READ", "A", ["TEACHER"]);
  await user("S2-TC-NONE", "A", ["TEACHER"]);
  // E4 : comptes dédiés aux révocations et aux écritures concurrentes.
  await user("S2-TP-REV", "A", ["TEACHER", "PREFET_ETUDES"]);
  await user("S2-T-MOVE", "A", ["TEACHER"]);
  await user("S2-PT-W", "A", ["PREFET_ETUDES", "TEACHER"]);
  await user("S2-PT-OV", "A", ["PREFET_ETUDES", "TEACHER"]);
  await user("S2-T-W", "A", ["TEACHER"]);
  // E8 (revue CTO S2-FIX-02) : Préfet + rôle personnalisé détenteur de Documents:READ sans portée résolue.
  await user("S2-PY-DOC", "A", ["PREFET_ETUDES"]);

  // Données scolaires.
  const year = async (k) =>
    (await one(
      `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
       VALUES ($1,'2026-2027','2026-09-01','2027-08-31',TRUE,'open') RETURNING id`,
      [S[k].id],
    )).id;
  const Y = { A: await year("A"), B: await year("B") };
  const T = {
    A: (await one(`INSERT INTO terms (academic_year_id, name, status) VALUES ($1,'Trimestre 1','open') RETURNING id`, [Y.A])).id,
    B: (await one(`INSERT INTO terms (academic_year_id, name, status) VALUES ($1,'Trimestre 1','open') RETURNING id`, [Y.B])).id,
  };
  const klass = async (k, code, name) =>
    (await one(
      `INSERT INTO classes (school_id, academic_year_id, class_code, name, status) VALUES ($1,$2,$3,$4,'active') RETURNING id, class_code`,
      [S[k].id, Y[k], code, name],
    ));
  const C = { A1: await klass("A", "S2A-6A", "6e A"), A2: await klass("A", "S2A-6B", "6e B"), B1: await klass("B", "S2B-6A", "6e A") };
  const subject = async (k, code) =>
    (await one(
      `INSERT INTO subjects (school_id, subject_code, name, coefficient, status) VALUES ($1,$2,'Mathématiques',1,'active') RETURNING id`,
      [S[k].id, code],
    )).id;
  const SUBJ = { A: await subject("A", "S2-MATH-A"), B: await subject("B", "S2-MATH-B") };
  const ST = {};
  const student = async (k, klassKey, code) => {
    const row = await one(
      `INSERT INTO students (school_id, student_code, first_name, last_name, status) VALUES ($1,$2::text,'Eleve',$2::text,'active')
       RETURNING id, student_code`,
      [S[k].id, code],
    );
    await pool.query(
      `INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES ($1,$2,$3,$4,'active')`,
      [S[k].id, row.id, C[klassKey].id, Y[k]],
    );
    ST[code] = { id: row.id, code: row.student_code };
    return row;
  };
  await student("A", "A1", "S2-EL-A1-1");
  await student("A", "A1", "S2-EL-A1-2");
  await student("A", "A2", "S2-EL-A2-1");
  await student("A", "A2", "S2-EL-A2-2");
  await student("B", "B1", "S2-EL-B1-1");

  // Comptes famille : élève (son propre dossier) et parent (lié à A2-1).
  const studentUser = await user(ST["S2-EL-A1-1"].code, "A", ["STUDENT"]);
  await pool.query(`UPDATE students SET user_id = $2 WHERE id = $1`, [ST["S2-EL-A1-1"].id, studentUser]);
  const parentPhone = "+243990009921";
  const parentUser = await user("S2-PARENT-A", "A", ["PARENT"], { phone: parentPhone });
  const contact = await one(
    `INSERT INTO contacts (school_id, country_id, first_name, last_name, contact_type, phone, status, user_id)
     VALUES ($1,$2,'Parent','S2','parent',$3,'active',$4) RETURNING id`,
    [S.A.id, cd, parentPhone, parentUser],
  );
  await pool.query(
    `INSERT INTO contact_relations (school_id, country_id, relation_type, contact_id, student_id, status)
     VALUES ($1,$2,'parent_student',$3,$4,'active')`,
    [S.A.id, cd, contact.id, ST["S2-EL-A2-1"].id],
  );

  // Fiches enseignants et affectations actives (teacher_assignments, source canonique).
  const TEACH = {};
  for (const [code, k] of [
    ["S2-T-NOCLASS", "A"], ["S2-T-A1", "A"], ["S2-T-A2", "A"], ["S2-T-B1", "B"],
    ["S2-TA-NOCLASS", "A"], ["S2-AT-NOCLASS", "A"], ["S2-TA-A1", "A"], ["S2-AT-A1", "A"],
    ["S2-TP-NOCLASS", "A"], ["S2-TP-A1", "A"], ["S2-PT-A1", "A"],
    ["S2-TPROV-A1", "A"], ["S2-TDIR-A1", "A"], ["S2-TSEC-A1", "A"], ["S2-TADM-A1", "A"], ["S2-TSURV-A1", "A"],
    ["S2-TC-READ", "A"], ["S2-TC-NONE", "A"],
    ["S2-TP-REV", "A"], ["S2-T-MOVE", "A"], ["S2-PT-W", "A"], ["S2-PT-OV", "A"], ["S2-T-W", "A"],
  ]) {
    TEACH[code] = await one(
      `INSERT INTO teachers (school_id, user_id, teacher_code, status) VALUES ($1,$2,$3,'active') RETURNING id, teacher_code`,
      [S[k].id, U[code], `ENS-${code}`],
    );
  }
  // Une matière par enseignant affecté en A1 : un seul enseignant actif par couple classe + matière
  // (contrainte canonique school_courses), et une évaluation par enseignant pour la saisie.
  const TSUBJ = {};
  const assign = (code, klassKey, subjectId, k = "A") =>
    pool.query(
      `INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, status)
       VALUES ($1,$2,$3,$4,$5,'active')`,
      [S[k].id, TEACH[code].id, C[klassKey].id, subjectId, Y[k]],
    );
  let subjectSeq = 0;
  for (const code of ["S2-T-A1", "S2-TA-A1", "S2-AT-A1", "S2-TP-A1", "S2-PT-A1", "S2-TPROV-A1", "S2-TDIR-A1",
    "S2-TSEC-A1", "S2-TADM-A1", "S2-TSURV-A1", "S2-TP-REV", "S2-T-MOVE", "S2-PT-W", "S2-T-W", "S2-TC-READ", "S2-TC-NONE"]) {
    subjectSeq += 1;
    TSUBJ[code] = await subject("A", `S2-SUBJ-${String(subjectSeq).padStart(2, "0")}`);
    await assign(code, "A1", TSUBJ[code]);
  }
  await assign("S2-T-A2", "A2", SUBJ.A);
  await assign("S2-T-B1", "B1", SUBJ.B, "B");

  // Évaluations ouvertes à la saisie et notes / présences existantes.
  const evaluation = async (k, klassKey, key, subjectId = SUBJ[k]) =>
    (await one(
      `INSERT INTO evaluations (school_id, class_id, subject_id, term_id, title, evaluation_type, evaluation_date,
                                max_score, coefficient, status, active, legacy_json_id)
       VALUES ($1,$2,$3,$4,$5,'devoir','2026-10-15',20,1,'open',TRUE,$5) RETURNING id`,
      [S[k].id, C[klassKey].id, subjectId, T[k], key],
    )).id;
  const EV = { A2: await evaluation("A", "A2", "S2-EV-A2"), B1: await evaluation("B", "B1", "S2-EV-B1") };
  const EVT = {};
  for (const [code, subjectId] of Object.entries(TSUBJ)) EVT[code] = await evaluation("A", "A1", `S2-EV-${code}`, subjectId);
  EV.A1 = EVT["S2-T-A1"];
  const grade = (k, klassKey, studentCode, teacherCode, evalKey, score) =>
    pool.query(
      `INSERT INTO grades (school_id, student_id, class_id, subject_id, teacher_id, term_id, evaluation_id,
                           grade_type, score, max_score, coefficient, grade_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'devoir',$8,20,1,'graded')`,
      [S[k].id, ST[studentCode].id, C[klassKey].id, TSUBJ[teacherCode] ?? SUBJ[k], TEACH[teacherCode].id, T[k], EV[evalKey], score],
    );
  await grade("A", "A1", "S2-EL-A1-1", "S2-T-A1", "A1", 11);
  await grade("A", "A2", "S2-EL-A2-1", "S2-T-A2", "A2", 12);
  await grade("A", "A2", "S2-EL-A2-2", "S2-T-A2", "A2", 13);
  await grade("B", "B1", "S2-EL-B1-1", "S2-T-B1", "B1", 14);
  for (const [k, klassKey, code] of [["A", "A1", "S2-EL-A1-1"], ["A", "A2", "S2-EL-A2-1"], ["B", "B1", "S2-EL-B1-1"]]) {
    await pool.query(
      `INSERT INTO attendance (school_id, student_id, class_id, attendance_date, status) VALUES ($1,$2,$3,'2026-10-14','present')`,
      [S[k].id, ST[code].id, C[klassKey].id],
    );
  }
  // Arbitrages CTO D5 n°1 / n°2 : documents déposés (à vérifier / archiver) et module Cartes activé.
  const DOC = {};
  for (const tag of ["verify", "archive", "verify2"]) {
    DOC[tag] = (await one(
      `INSERT INTO student_documents (school_id, student_id, document_code, document_type, title, status, metadata)
       VALUES ($1,$2,$3,'certificat','Certificat fictif','submitted', jsonb_build_object('source', $4::text)) RETURNING id`,
      [S.A.id, ST["S2-EL-A1-1"].id, `S2-DOC-${tag}`, STUDENT_DOC_SOURCE],
    )).id;
  }
  await pool.query(
    `INSERT INTO school_settings (school_id, student_card_enabled) VALUES ($1, TRUE)
     ON CONFLICT (school_id) DO UPDATE SET student_card_enabled = TRUE`,
    [S.A.id],
  );
  await pool.query("UPDATE school_settings SET student_card_holder_kind = 'eleve' WHERE school_id = $1", [S.A.id]);
  return { S, U, C, ST, EV, EVT, TEACH, SUBJ, TSUBJ, Y, DOC, user };
}

const listOf = (data) => (Array.isArray(data) ? data : data?.items ?? data?.data ?? data?.rows ?? []);
const studentCodesOf = (response) =>
  response.status === 200 ? listOf(response.data).map((row) => row.studentCode ?? row.matricule).filter(Boolean).sort() : null;
const sameSet = (left, right) => JSON.stringify([...(left ?? [])].sort()) === JSON.stringify([...(right ?? [])].sort());

async function gradeState(pool) {
  const { rows } = await pool.query(
    `SELECT md5(string_agg(evaluation_id::text || ':' || student_id::text || ':' || coalesce(score::text,'') || ':' || version::text,
                          ',' ORDER BY evaluation_id, student_id)) AS h, count(*)::int AS n FROM grades`,
  );
  return `${rows[0].n}:${rows[0].h}`;
}

/** Attend qu'une requête HTTP soit bloquée sur un verrou détenu par le banc. */
async function waitForLockWait(pool, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0].n > 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

// ───────────────────────────── scénarios ─────────────────────────────

async function main() {
  const fixture = await createFixture();
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(fixture.url);
  const pool = new Pool({ connectionString: fixture.url, max: 8 });
  let child = null;
  const snapshot = {};
  try {
    await repo.init();
    const F = await seed(pool);
    const { S, U, C, ST, EV, EVT, TEACH, DOC } = F;
    const codes = (...keys) => keys.map((key) => ST[key].code).sort();
    const A1 = codes("S2-EL-A1-1", "S2-EL-A1-2");
    const A2 = codes("S2-EL-A2-1", "S2-EL-A2-2");
    const ALL_A = [...A1, ...A2].sort();
    const B1 = ST["S2-EL-B1-1"].code;

    const port = await freePort();
    BASE = `http://127.0.0.1:${port}`;
    const childEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(PG[A-Z_]*|DATABASE_URL_.+|.+_DATABASE_URL|SUPABASE.*|RENDER.*|PREPROD.*|PROD_.*)$/i.test(key)) continue;
      childEnv[key] = value;
    }
    child = spawn(process.execPath, ["backend/server.js"], {
      cwd: ROOT,
      env: {
        ...childEnv,
        NODE_ENV: "test",
        PORT: String(port),
        DATABASE_URL: fixture.url,
        JWT_SECRET,
        SOMAFRIK_DB_REQUIRED: "true",
        SOMAFRIK_SKIP_DEMO_SEED: "true",
        SOMAFRIK_API_ONLY: "true",
        SOMAFRIK_DISABLE_LOGIN_LOCKOUT: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderrRef = { value: "" };
    child.stderr.on("data", (chunk) => {
      stderrRef.value += String(chunk);
    });
    child.stdout.on("data", () => {});
    await waitForHealth(child, stderrRef);

    const loginCode = (k) => S[k].login_code;
    const webLogin = (identifier, schoolKey) =>
      http("/backoffice/login", {
        method: "POST",
        body: { identifier, password: SECRET, ...(schoolKey ? { schoolCode: loginCode(schoolKey) } : {}) },
      });
    const mobileLogin = (role, identifier, schoolKey, secret = PIN) =>
      http("/login", { method: "POST", body: { role, identifier, pin: secret, password: secret, schoolCode: loginCode(schoolKey) } });
    /** Session réelle obligatoire : une connexion refusée n'est jamais une preuve de refus d'accès. */
    const web = async (identifier, schoolKey = "A") => {
      const r = await webLogin(identifier, schoolKey);
      assert.equal(r.status, 200, `connexion Web ${identifier} : ${r.status} ${JSON.stringify(r.data)}`);
      return r.data;
    };
    const mobile = async (role, identifier, schoolKey = "A", secret = PIN) => {
      const r = await mobileLogin(role, identifier, schoolKey, secret);
      assert.equal(r.status, 200, `connexion Mobile ${role} ${identifier} : ${r.status} ${JSON.stringify(r.data)}`);
      return r.data;
    };
    const effective = async (tok) => {
      const r = await http("/auth/effective-permissions", { token: tok });
      assert.equal(r.status, 200, `permissions effectives : ${r.status}`);
      return new Set(r.data?.permissions ?? []);
    };
    const students = (tok) => http("/students", { token: tok });
    const studentByCode = (tok, code) => http(`/students/${encodeURIComponent(code)}`, { token: tok });
    const classStudents = (tok, klass) => http(`/classes/${encodeURIComponent(C[klass].class_code)}/students`, { token: tok });
    const classesOf = async (tok) => {
      const r = await http("/classes", { token: tok });
      return r.status === 200 ? listOf(r.data).map((row) => row.classCode ?? row.class_code).filter(Boolean).sort() : null;
    };
    const note = (tok, body) => http("/notes", { method: "POST", token: tok, body });

    /** Liste élèves attendue exactement (refus = aucune donnée). */
    const expectStudents = (response, expected, label) => {
      if (expected === null) {
        return check(
          response.status === 403 || (response.status === 200 && listOf(response.data).length === 0),
          `${label} : aucun élève attendu, reçu ${response.status} ${JSON.stringify(studentCodesOf(response))}`,
        );
      }
      return check(
        response.status === 200 && sameSet(studentCodesOf(response), expected),
        `${label} : attendu ${JSON.stringify(expected)}, reçu ${response.status} ${JSON.stringify(studentCodesOf(response))}`,
      );
    };
    /** Écriture refusée : statut d'erreur et aucune note écrite ni modifiée. */
    const expectNoWrite = async (label, call, statuses = [403, 404]) => {
      const before = await gradeState(pool);
      const response = await call();
      expectStatus(response, statuses, label);
      check((await gradeState(pool)) === before, `${label} : aucune note écrite ni modifiée`);
      return response;
    };

    // ── Permissions natives mesurées (bases des attendus E3 / E6, jamais supposées) ──
    const SINGLE = {};
    for (const [label, code] of [
      ["Admin School", "S2-ADMIN-A"], ["Directeur", "S2-DIR-A"], ["Proviseur", "S2-PROV-A"], ["Préfet", "S2-PREFET-A"],
      ["Secrétaire", "S2-SEC-A"], ["Comptable", "S2-ACC-A"], ["Enseignant", "S2-T-A1"],
    ]) {
      const session = await web(code);
      SINGLE[label] = { code, token: session.accessToken, permissions: await effective(session.accessToken) };
    }
    const reads = (label) => SINGLE[label].permissions.has("Élèves:READ");
    check(reads("Enseignant"), "pré-requis : l'Enseignant détient Élèves:READ");
    check(!reads("Comptable"), "pré-requis : le Comptable ne détient pas Élèves:READ");
    check(reads("Préfet"), "pré-requis : le Préfet détient Élèves:READ");
    // Surveillant : profil non admis (Web et Mobile) ; on constate le refus d'admission sans l'ouvrir.
    const survWeb = await webLogin("S2-SURV-A", "A");
    expectStatus(survWeb, 403, "pré-requis : Surveillant seul non admis sur le Web (chemin HTTP non exécutable)");
    snapshot["admission Surveillant Web"] = survWeb.status;
    ok("permissions natives mesurées");

    // ═════════════ E6 — profils mono-rôle, mesurés avant toute écriture (instantané comparé base / HEAD) ═════════════
    for (const [label, info] of Object.entries(SINGLE)) {
      const tok = (await web(info.code)).accessToken;
      const list = await students(tok);
      const entry = {
        studentsStatus: list.status,
        students: studentCodesOf(list),
        classes: await classesOf(tok),
        classA2Students: (await classStudents(tok, "A2")).status,
        studentA2: (await studentByCode(tok, ST["S2-EL-A2-1"].code)).status,
        notes: await http("/notes", { token: tok }).then((r) => `${r.status}:${listOf(r.data).length}`),
        presences: await http("/presences", { token: tok }).then((r) => `${r.status}:${listOf(r.data).length}`),
        evaluations: await http("/evaluations", { token: tok }).then((r) => `${r.status}:${listOf(r.data).length}`),
        permissions: [...info.permissions].sort(),
      };
      snapshot[`E6 ${label}`] = entry;
      if (reads(label) && label !== "Enseignant") {
        expectStudents(list, ALL_A, `E6 ${label} (porteur de Élèves:READ) : établissement entier`);
      }
    }
    expectStudents(await students((await web("S2-T-A1")).accessToken), A1, "E6 Enseignant : classes affectées uniquement");
    ok("E6 profils mono-rôle");

    // ═════════════ E1 — Enseignant + Comptable ═════════════
    expectStatus(await students(SINGLE.Enseignant.token), 200, "E1-0 contrôle positif : Enseignant A1 lit sa classe");
    expectStudents(await students(SINGLE.Enseignant.token), A1, "E1-0 Enseignant A1 : élèves de A1 uniquement");
    const tNo = await web("S2-T-NOCLASS");
    expectStatus(await students(tNo.accessToken), 403, "E1-1 / M-1 Enseignant seul sans classe : liste élèves");
    expectStatus(await students(SINGLE.Comptable.token), 403, "E1-2 / M-2 Comptable seul : liste élèves");
    for (const code of ["S2-TA-NOCLASS", "S2-AT-NOCLASS"]) {
      const w = await web(code);
      expectStudents(await students(w.accessToken), null, `E1-3 / M-3 ${code} (Enseignant + Comptable, sans classe) Web`);
      for (const role of ["teacher", "accountant"]) {
        const m = await mobile(role, code);
        expectStudents(await students(m.accessToken), null, `E1-3 / M-4 ${code} session Mobile « ${role} »`);
      }
      check(sameSet(await classesOf(w.accessToken), []), `E1-3 ${code} : aucune classe listée`);
    }
    for (const code of ["S2-TA-A1", "S2-AT-A1"]) {
      const w = await web(code);
      expectStudents(await students(w.accessToken), A1, `E1-4 ${code} Web : A1 uniquement`);
      for (const role of ["teacher", "accountant"]) {
        const m = await mobile(role, code);
        expectStudents(await students(m.accessToken), A1, `E1-4 ${code} session Mobile « ${role} » : A1 uniquement`);
      }
      const tok = w.accessToken;
      expectStatus(await classStudents(tok, "A1"), 200, `E1-5 ${code} : élèves de la classe A1`);
      expectStatus(await classStudents(tok, "A2"), 403, `E1-5 ${code} : élèves de la classe A2`);
      expectStatus(await studentByCode(tok, ST["S2-EL-A1-2"].code), 200, `E1-5 ${code} : fiche d'un élève de A1`);
      expectStatus(await studentByCode(tok, ST["S2-EL-A2-1"].code), 404, `E1-6 ${code} : fiche directe d'un élève de A2`);
      expectStatus(await studentByCode(tok, B1), 404, `E1-6 ${code} : fiche directe d'un élève de l'école B`);
      check(sameSet(await classesOf(tok), [C.A1.class_code]), `E1-5 ${code} : classes listées = A1 uniquement`);
      const enr = await http(`/students/${encodeURIComponent(ST["S2-EL-A2-1"].code)}/enrollments`, { token: tok });
      expectStatus(enr, [403, 404], `E1-6 ${code} : inscriptions d'un élève de A2`);
      const notes = await http("/notes", { token: tok });
      const noteStudents = new Set(listOf(notes.data).map((row) => String(row.studentId ?? "")));
      check(
        notes.status === 200 && ![ST["S2-EL-A2-1"], ST["S2-EL-A2-2"], { id: "x", code: B1 }].some((s) =>
          noteStudents.has(String(s.id)) || noteStudents.has(String(s.code))),
        `E1-7 ${code} : notes lues limitées à A1 (reçu ${notes.status}, ${noteStudents.size} élève(s))`,
      );
      const presences = await http("/presences", { token: tok });
      const presenceStudents = new Set(listOf(presences.data).map((row) => String(row.studentId ?? "")));
      check(
        presences.status === 403 || ![ST["S2-EL-A2-1"].id, ST["S2-EL-A2-1"].code].some((id) => presenceStudents.has(String(id))),
        `E1-7 ${code} : présences limitées à A1 (reçu ${presences.status}, ${presenceStudents.size})`,
      );
      const evaluations = await http("/evaluations", { token: tok });
      const evaluationIds = new Set(listOf(evaluations.data).map((row) => String(row.id ?? row.pgId ?? "")));
      check(evaluations.status === 200 && !evaluationIds.has(String(EV.A2)), `E1-7 ${code} : évaluations limitées à A1`);
      const v2 = await http("/v2/notes?limit=50", { token: tok });
      const v2Students = new Set(listOf(v2.data?.page ?? v2.data).map((row) => String(row.studentId ?? row.student_id ?? "")));
      check(v2.status !== 200 || !v2Students.has(String(ST["S2-EL-A2-1"].id)), `E1-7 ${code} : notes paginées v2 limitées à A1`);
      const sync = await http("/mobile-sync/l1/students?limit=100", { token: tok });
      const syncCodes = listOf(sync.data).map((row) => row.studentCode ?? row.matricule ?? row.student_code).filter(Boolean);
      check(
        sync.status !== 200 || syncCodes.every((c) => A1.includes(c)),
        `E1-8 ${code} : synchronisation Mobile L1 limitée à A1 (reçu ${sync.status} ${JSON.stringify(syncCodes)})`,
      );
      const kpi = await http("/dashboard/school-kpis?period=annual", { token: tok });
      const kpiStudents = kpi.data?.cards?.students ?? null;
      check(
        kpi.status === 200 && (kpiStudents == null || Number(kpiStudents) <= A1.length),
        `E1-9 ${code} : indicateur élèves limité à A1 (reçu ${kpi.status} ${JSON.stringify(kpiStudents)})`,
      );
      await expectNoWrite(`E1-10 ${code} : modification de la fiche d'un élève de A2`, () =>
        http(`/students/${encodeURIComponent(ST["S2-EL-A2-1"].code)}`, { method: "PATCH", token: tok, body: { lastName: "Pirate" } }));
      const after = (await pool.query(`SELECT last_name FROM students WHERE id = $1`, [ST["S2-EL-A2-1"].id])).rows[0].last_name;
      check(after !== "Pirate", `E1-10 ${code} : fiche de A2 inchangée`);
    }
    // Écriture de notes : Comptable sans Notes, Enseignant porteur limité à ses classes.
    {
      const at = await web("S2-AT-A1");
      await expectNoWrite("E1-11 S2-AT-A1 : saisie d'une note en A2 (hors classe affectée)", () =>
        note(at.accessToken, { evaluationId: EV.A2, studentId: ST["S2-EL-A2-2"].code, value: 3, teacherCode: TEACH["S2-T-A2"].teacher_code }));
      await expectNoWrite("E1-11 S2-AT-A1 : modification d'une note existante en A2", () =>
        note(at.accessToken, { evaluationId: EV.A2, studentId: ST["S2-EL-A2-1"].code, value: 2, teacherCode: TEACH["S2-T-A2"].teacher_code }));
      await expectNoWrite("E1-12 S2-AT-A1 : saisie d'une note dans l'école B", () =>
        note(at.accessToken, { evaluationId: EV.B1, studentId: B1, value: 4 }));
      const own = await note(at.accessToken, { evaluationId: EVT["S2-AT-A1"], studentId: ST["S2-EL-A1-2"].code, value: 15 });
      expectStatus(own, [200, 201], "E1-13 contrôle positif S2-AT-A1 : note dans sa classe A1");
    }
    ok("E1 Enseignant + Comptable");

    // ═════════════ E2 — Enseignant + Préfet ═════════════
    for (const code of ["S2-TP-NOCLASS", "S2-TP-A1", "S2-PT-A1"]) {
      const w = await web(code);
      expectStudents(await students(w.accessToken), ALL_A, `E2-1 / V-3 ${code} Web : lecture établissement légitime (Préfet porteur)`);
      for (const role of ["teacher", "prefet"]) {
        const m = await mobile(role, code);
        expectStudents(await students(m.accessToken), ALL_A, `E2-2 / V-4 ${code} session Mobile « ${role} » : lecture identique`);
      }
      expectStatus(await studentByCode(w.accessToken, ST["S2-EL-A2-1"].code), 200, `E2-1 ${code} : fiche d'un élève de A2 (Préfet)`);
      expectStatus(await studentByCode(w.accessToken, B1), 404, `E2-5 ${code} : fiche d'un élève de l'école B`);
    }
    const prefetWrites = ["Notes:CREATE", "Notes:UPDATE"].filter((p) => SINGLE["Préfet"].permissions.has(p));
    snapshot.prefetNativeNotesWrite = prefetWrites;
    for (const code of ["S2-TP-A1", "S2-PT-A1"]) {
      const w = await web(code);
      const own = await note(w.accessToken, { evaluationId: EVT[code], studentId: ST["S2-EL-A1-2"].code, value: 16 });
      expectStatus(own, [200, 201], `E2-3 ${code} : note dans sa classe affectée A1 (Enseignant porteur)`);
      if (!prefetWrites.length) {
        await expectNoWrite(`E2-4 ${code} : note hors classe affectée (A2), Préfet sans droit d'écriture des notes`, () =>
          note(w.accessToken, { evaluationId: EV.A2, studentId: ST["S2-EL-A2-2"].code, value: 5, teacherCode: TEACH["S2-T-A2"].teacher_code }));
        await expectNoWrite(`E2-4 ${code} : modification d'une note existante hors classe (A2)`, () =>
          note(w.accessToken, { evaluationId: EV.A2, studentId: ST["S2-EL-A2-1"].code, value: 6, teacherCode: TEACH["S2-T-A2"].teacher_code }));
      } else {
        // Le Préfet détient nativement l'écriture des notes (portée établissement) : l'écriture hors
        // classes affectées est accordée par CE rôle porteur, avec un auteur explicite (contrat admin/direction).
        expectStatus(
          await note(w.accessToken, { evaluationId: EV.A2, studentId: ST["S2-EL-A2-2"].code, value: 8, teacherCode: TEACH["S2-T-A2"].teacher_code }),
          [200, 201], `E2-4 ${code} : note hors classe affectée (A2) accordée par le Préfet porteur de Notes:CREATE/UPDATE`);
        await expectNoWrite(`E2-4 ${code} : note hors classe sans auteur explicite (l'acteur n'enseigne pas ce cours)`, () =>
          note(w.accessToken, { evaluationId: EV.A2, studentId: ST["S2-EL-A2-2"].code, value: 9 }), [409]);
      }
      await expectNoWrite(`E2-5 ${code} : note dans l'école B`, () =>
        note(w.accessToken, { evaluationId: EV.B1, studentId: B1, value: 7, teacherCode: TEACH["S2-T-B1"].teacher_code }));
    }
    ok("E2 Enseignant + Préfet");

    // ═════════════ E3 — autres combinaisons (toutes affectées à A1) ═════════════
    for (const [code, other] of [
      ["S2-TPROV-A1", "Proviseur"], ["S2-TDIR-A1", "Directeur"], ["S2-TSEC-A1", "Secrétaire"],
      ["S2-TADM-A1", "Admin School"], ["S2-TSURV-A1", "Surveillant"],
    ]) {
      const login = await webLogin(code, "A");
      const mobileTeacher = await mobileLogin("teacher", code, "A");
      snapshot[`E3 ${code} admission`] = { web: login.status, mobileTeacher: mobileTeacher.status };
      const sessions = [["Web", login], ["Mobile teacher", mobileTeacher]].filter(([, r]) => r.status === 200);
      if (!sessions.length) {
        // Combinaison non admissible : refus d'admission constaté (jamais une erreur technique), non exécutable en HTTP.
        expectStatus(login, 403, `E3 ${code} : refus d'admission Web (combinaison non admissible)`);
        continue;
      }
      // Surveillant seul non admis en HTTP : sa permission est lue dans la matrice RBAC active (global).
      const carrierReads = other === "Surveillant"
        ? (await pool.query(
          `SELECT bool_or(can_read) AS r FROM role_module_permissions
            WHERE role_key = 'SUPERVISOR' AND module_key = 'students' AND scope_type = 'global' AND status = 'active'`,
        )).rows[0].r === true
        : reads(other);
      snapshot[`E3 ${code} porteur Élèves:READ`] = carrierReads;
      for (const [kind, r] of sessions) {
        const tok = r.data.accessToken;
        const own = await effective(tok);
        const expected = carrierReads ? ALL_A : A1;
        const list = await students(tok);
        snapshot[`E3 ${code} ${kind}`] = { students: studentCodesOf(list), status: list.status, permissions: own.size };
        expectStudents(list, expected,
          `E3 ${code} ${kind} (Enseignant + ${other}${carrierReads ? ", porteur de Élèves:READ" : ", non porteur"})`);
        expectStatus(await studentByCode(tok, B1), 404, `E3 ${code} ${kind} : élève de l'école B`);
      }
    }
    {
      // Rôle personnalisé d'établissement (arbitrage CTO S2) : portée établissement s'il
      // PORTE la permission (catalogue relu en base, scope « school ») ; non porteur ⇒
      // aucune portée, l'Enseignant reste borné à ses classes.
      const sup = (await web("S2-SUPER", null)).accessToken;
      for (const [code, roleName, permissions, carrier] of [
        ["S2-TC-READ", "Conseiller S2 lecture", ["Élèves:READ"], true],
        ["S2-TC-NONE", "Conseiller S2 annonces", ["Annonces:READ"], false],
      ]) {
        const created = await http("/backoffice/rbac/roles", { method: "POST", token: sup, body: { roleName, permissions } });
        expectStatus(created, [200, 201], `E3 ${code} : création du rôle personnalisé « ${roleName} »`);
        const roleKey = created.data?.roleKey;
        check(Boolean(roleKey), `E3 ${code} : clé du rôle personnalisé`);
        if (!roleKey) continue;
        const catalogScope = await pool.query(
          `SELECT scope FROM establishment_roles WHERE status = 'active' AND (role_code = $1 OR role_name = $2)`,
          [roleKey, roleName],
        );
        check(catalogScope.rows.length === 1 && catalogScope.rows[0].scope === "school",
          `E3 ${code} : entrée de catalogue unique de portée « school » (reçu ${JSON.stringify(catalogScope.rows)})`);
        if (carrier) {
          // Le moteur canonique lit les droits fonctionnels dans role_module_permissions :
          // droit attribué au rôle personnalisé par l'API RBAC (établissement A), comme en production.
          expectStatus(await http("/backoffice/rbac/permissions", {
            method: "PATCH",
            token: sup,
            body: { roleKey, scopeType: "school", schoolId: S.A.id, grants: [{ moduleKey: "students", canRead: true }] },
          }), 200, `E3 ${code} : droit Élèves:READ du rôle personnalisé (API RBAC, établissement A)`);
        }
        await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [U[code], S.A.id, roleKey]);
        const login = await webLogin(code, "A");
        const mobileTeacher = await mobileLogin("teacher", code, "A");
        snapshot[`E3 ${code} admission`] = { web: login.status, mobileTeacher: mobileTeacher.status, roleKey };
        const sessions = [["Web", login], ["Mobile teacher", mobileTeacher]].filter(([, r]) => r.status === 200);
        check(sessions.length > 0 || login.status === 403, `E3 ${code} : session ouverte ou refus d'admission explicite (reçu ${login.status})`);
        for (const [kind, r] of sessions) {
          expectStudents(await students(r.data.accessToken), carrier ? ALL_A : A1,
            `E3 ${code} ${kind} (Enseignant + personnalisé ${permissions.join(",")}) : ${carrier ? "établissement (personnalisé porteur)" : "classes affectées uniquement"}`);
          expectStatus(await studentByCode(r.data.accessToken, ST["S2-EL-A2-1"].code), carrier ? 200 : 404, `E3 ${code} ${kind} : élève de A2`);
          expectStatus(await studentByCode(r.data.accessToken, B1), 404, `E3 ${code} ${kind} : élève de l'école B`);
        }
      }
    }
    ok("E3 combinaisons");


    // ═════════════ E7 — arbitrages CTO D5 n°1 (documents), n°2 (cartes), n°3 (planning) ═════════════
    {
      const docStatus = async (id) => (await pool.query("SELECT status FROM student_documents WHERE id = $1", [id])).rows[0].status;
      const docCall = (tok, studentCode, docId, action) =>
        http(`/students/${encodeURIComponent(studentCode)}/documents/${docId}/${action}`, { method: "POST", token: tok, body: {} });
      const a1 = ST["S2-EL-A1-1"].code;
      const tA1 = SINGLE.Enseignant.token;
      const at = (await web("S2-AT-A1")).accessToken;
      const tp = (await web("S2-TP-A1")).accessToken;
      // n°1 : une permission de lecture n'ouvre plus d'écriture documentaire.
      for (const [label, tok] of [["Enseignant A1 (Élèves:READ seul)", tA1], ["S2-AT-A1 (Enseignant + Comptable)", at]]) {
        for (const [action, doc] of [["verify", DOC.verify], ["archive", DOC.archive]]) {
          const before = await docStatus(doc);
          expectStatus(await docCall(tok, a1, doc, action), 403, `E7-1 ${label} : ${action} d'un document de sa classe`);
          check((await docStatus(doc)) === before, `E7-1 ${label} : ${action} sans écriture (statut ${before})`);
        }
        expectStatus(await http(`/students/${encodeURIComponent(a1)}/documents`, { method: "POST", token: tok, body: {} }), 403,
          `E7-1 ${label} : dépôt d'un document`);
      }
      const secVerify = await docCall(SINGLE["Secrétaire"].token, a1, DOC.verify, "verify");
      expectStatus(secVerify, 200, "E7-1 contrôle positif : Secrétaire (Élèves:UPDATE) vérifie le document");
      check((await docStatus(DOC.verify)) === "verified", "E7-1 contrôle positif : document vérifié");
      expectStatus(await docCall(tp, a1, DOC.archive, "archive"), 200, "E7-1 S2-TP-A1 : archive accordée par le Préfet porteur d'Élèves:UPDATE");
      check((await docStatus(DOC.archive)) === "archived", "E7-1 S2-TP-A1 : document archivé");
      // n°2 : cartes d'un élève et précontrôle de lot bornés aux rôles porteurs d'Élèves:READ.
      const cards = (tok, code) => http(`/students/${encodeURIComponent(code)}/cards`, { token: tok });
      const preflight = (tok, klass) => http(`/classes/${encodeURIComponent(C[klass].class_code)}/student-cards/preflight`, { token: tok });
      for (const [label, tok] of [["Enseignant A1", tA1], ["S2-AT-A1", at]]) {
        expectStatus(await cards(tok, a1), 200, `E7-2 ${label} : cartes d'un élève de sa classe (contrôle positif)`);
        expectStatus(await cards(tok, ST["S2-EL-A2-1"].code), 404, `E7-2 ${label} : cartes d'un élève de A2`);
        expectStatus(await cards(tok, ST["S2-EL-A2-1"].id), 404, `E7-2 ${label} : cartes d'un élève de A2 par identifiant direct`);
        expectStatus(await preflight(tok, "A1"), 200, `E7-2 ${label} : précontrôle de lot de sa classe (contrôle positif)`);
        expectStatus(await preflight(tok, "A2"), 403, `E7-2 ${label} : précontrôle de lot de la classe A2`);
      }
      expectStatus(await cards(SINGLE["Préfet"].token, ST["S2-EL-A2-1"].code), 200, "E7-2 Préfet : cartes d'un élève de A2 (établissement)");
      expectStatus(await preflight(tp, "A2"), 200, "E7-2 S2-TP-A1 : précontrôle A2 accordé par le Préfet porteur");
      expectStatus(await cards(tA1, B1), 404, "E7-2 Enseignant A1 : cartes d'un élève de l'école B");
      // n°3 : planning — restriction enseignant décidée par le rôle porteur de Planning de cours:READ.
      const courseOptions = async (tok) => {
        const r = await http("/course-schedules?projection=course-options", { token: tok });
        return { status: r.status, teachers: r.status === 200 ? [...new Set(listOf(r.data).map((row) => row.teacherId))].sort() : null };
      };
      const all = await courseOptions(SINGLE["Admin School"].token);
      check(all.status === 200 && all.teachers.length > 3, `E7-3 contrôle positif : Admin School voit les cours de l'établissement (${JSON.stringify(all)})`);
      snapshot["E7-3 Admin School course-options"] = all;
      const own = (code) => [TEACH[code].teacher_code];
      for (const [label, tok, expected] of [
        ["Enseignant A1", tA1, own("S2-T-A1")],
        ["S2-AT-A1 (primaire Comptable)", at, own("S2-AT-A1")],
        ["S2-TA-A1 (primaire Enseignant)", (await web("S2-TA-A1")).accessToken, own("S2-TA-A1")],
        ["S2-TA-NOCLASS", (await web("S2-TA-NOCLASS")).accessToken, []],
        ["S2-TP-A1 (Préfet porteur)", tp, all.teachers],
        ["S2-PT-A1 (Préfet porteur, autre ordre)", (await web("S2-PT-A1")).accessToken, all.teachers],
      ]) {
        const got = await courseOptions(tok);
        check(got.status === 200 && sameSet(got.teachers, expected),
          `E7-3 ${label} : cours visibles attendus ${JSON.stringify(expected)}, reçu ${got.status} ${JSON.stringify(got.teachers)}`);
      }
      const mobileAt = await mobile("accountant", "S2-AT-A1");
      const mobileGot = await courseOptions(mobileAt.accessToken);
      check(mobileGot.status === 200 && sameSet(mobileGot.teachers, own("S2-AT-A1")),
        `E7-3 S2-AT-A1 session Mobile « accountant » : ses cours uniquement (reçu ${JSON.stringify(mobileGot)})`);
      expectStatus(await http("/course-schedules?projection=course-options", { token: SINGLE.Comptable.token }), 403,
        "E7-3 Comptable seul : planning refusé (aucun porteur)");
    }
    ok("E7 arbitrages CTO documents, cartes, planning");

    // ═════════════ E4 — surcharges, révocations, concurrence ═════════════
    const SUP = (await web("S2-SUPER", null)).accessToken;
    /** Surcharge réelle par l'API RBAC, avec le jeton de concurrence optimiste du périmètre (MAX(updated_at)). */
    const override = async (roleKey, scope, grants) => {
      const countryId = scope.scopeType === "global" ? null : scope.scopeType === "country" ? S.A.country_id : S.A.country_id;
      const schoolId = scope.scopeType === "school" ? scope.schoolId : null;
      const { rows } = await pool.query(
        `SELECT MAX(updated_at) AS u FROM role_module_permissions WHERE status = 'active' AND upper(role_key) = upper($1)
            AND scope_type = $2 AND country_id IS NOT DISTINCT FROM $3::uuid AND school_id IS NOT DISTINCT FROM $4::uuid`,
        [roleKey, scope.scopeType, countryId, schoolId],
      );
      const expectedUpdatedAt = rows[0].u ? new Date(rows[0].u).toISOString() : undefined;
      return http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey, ...scope, grants, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) },
      });
    };
    const prefetReads = async () => (await effective((await web("S2-PREFET-A")).accessToken)).has("Élèves:READ");
    {
      const tp = (await web("S2-TP-A1")).accessToken;
      const tpNo = (await web("S2-TP-NOCLASS")).accessToken;
      // Établissement A : Préfet sans lecture élèves.
      expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id }, [{ moduleKey: "students", canRead: false }]),
        200, "E4-1 surcharge établissement A : Préfet sans Élèves:READ");
      check(!(await prefetReads()), "E4-1 pré-requis : le Préfet seul n'a plus Élèves:READ dans A");
      expectStudents(await students(tp), A1, "E4-1 S2-TP-A1 : seule la portée Enseignant reste (A1)");
      expectStudents(await students(tpNo), null, "E4-1 S2-TP-NOCLASS : aucun élève (rôle porteur sans classe)");
      // Pays CD : Préfet relit ; l'établissement (prioritaire) garde le retrait.
      expectStatus(await override("PREFET_ETUDES", { scopeType: "country", countryCode: "CD" }, [{ moduleKey: "students", canRead: true }]),
        200, "E4-2 surcharge pays CD : Préfet relit les élèves");
      expectStudents(await students(tp), A1, "E4-2 S2-TP-A1 : priorité établissement > pays (toujours A1)");
      // Établissement A rétabli : lecture établissement.
      expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id }, [{ moduleKey: "students", canRead: true }]),
        200, "E4-3 surcharge établissement A : lecture rétablie");
      expectStudents(await students(tp), ALL_A, "E4-3 S2-TP-A1 : lecture établissement rétablie");
      // Global : retrait ; pays et établissement (prioritaires) gardent la lecture.
      expectStatus(await override("PREFET_ETUDES", { scopeType: "global" }, [{ moduleKey: "students", canRead: false }]),
        200, "E4-4 surcharge globale : Préfet sans lecture élèves");
      expectStudents(await students(tp), ALL_A, "E4-4 S2-TP-A1 : priorité établissement > global");
      expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id }, [{ moduleKey: "students", canRead: false }]),
        200, "E4-5 surcharge établissement A : retrait");
      expectStudents(await students(tp), A1, "E4-5 S2-TP-A1 : retour à la portée Enseignant (A1)");
      expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id }, [{ moduleKey: "students", canRead: true }]),
        200, "E4-5 surcharge établissement A : lecture rétablie (nettoyage)");
      expectStudents(await students(tp), ALL_A, "E4-5 S2-TP-A1 : lecture établissement après nettoyage");
      // Documents : la portée d'Élèves:READ du Préfet n'élargit pas Documents:READ, porté par le seul Enseignant.
      const docs = (code) => http(`/students/${encodeURIComponent(ST[code].code)}/documents`, { token: tp });
      expectStatus(await docs("S2-EL-A2-1"), 200, "E4-14 contrôle positif : S2-TP-A1 lit les pièces d'un élève de A2 (Préfet porteur de Documents:READ)");
      expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id },
        [{ moduleKey: "students", canRead: true }, { moduleKey: "documents", canRead: false }]),
      200, "E4-14 surcharge établissement A : Préfet sans Documents:READ");
      expectStatus(await docs("S2-EL-A2-1"), 403, "E4-14 S2-TP-A1 : pièces d'un élève de A2 (seul l'Enseignant porte Documents:READ)", "OPERATION_SCOPE_DENY");
      expectStatus(await docs("S2-EL-A1-1"), 200, "E4-14 S2-TP-A1 : pièces d'un élève de sa classe A1 (Enseignant porteur)");
      expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id },
        [{ moduleKey: "students", canRead: true }, { moduleKey: "documents", canCreate: true, canRead: true, canUpdate: true, canDelete: true }]),
      200, "E4-14 surcharge établissement A : Documents rétablis (nettoyage)");
      expectStatus(await docs("S2-EL-A2-1"), 200, "E4-14 S2-TP-A1 : pièces de A2 après nettoyage");
    }
    {
      // Révocation de rôle pendant une session existante (Web et Mobile), puis refresh réel.
      const w = await web("S2-TP-REV");
      const m = await mobile("teacher", "S2-TP-REV");
      expectStudents(await students(w.accessToken), ALL_A, "E4-6 S2-TP-REV avant révocation : établissement (Préfet porteur)");
      await pool.query(
        `UPDATE user_roles SET status = 'revoked', revoked_at = NOW() WHERE user_id = $1 AND role_key = 'PREFET_ETUDES' AND status = 'active'`,
        [U["S2-TP-REV"]],
      );
      expectStudents(await students(w.accessToken), A1, "E4-6 S2-TP-REV jeton Web existant après révocation du Préfet : A1");
      expectStudents(await students(m.accessToken), A1, "E4-6 S2-TP-REV jeton Mobile existant après révocation du Préfet : A1");
      for (const [kind, session] of [["Web", w], ["Mobile", m]]) {
        if (!session.refreshToken) continue;
        const r = await http("/auth/refresh", { method: "POST", body: { refreshToken: session.refreshToken } });
        if (r.status === 200 && r.data?.accessToken) {
          expectStudents(await students(r.data.accessToken), A1, `E4-7 S2-TP-REV refresh ${kind} réel : A1`);
        } else {
          check([401, 403].includes(r.status), `E4-7 S2-TP-REV refresh ${kind} : ${r.status}`);
        }
      }
      // Affectation retirée puis changée (A1 → A2), jeton inchangé.
      const tm = await web("S2-T-MOVE");
      expectStudents(await students(tm.accessToken), A1, "E4-8 S2-T-MOVE avant changement : A1");
      await pool.query(`UPDATE teacher_assignments SET status = 'inactive' WHERE teacher_id = $1`, [TEACH["S2-T-MOVE"].id]);
      expectStatus(await students(tm.accessToken), 403, "E4-8 S2-T-MOVE affectation retirée, même jeton : aucune classe");
      check(sameSet(await classesOf(tm.accessToken), []), "E4-8 S2-T-MOVE affectation retirée : aucune classe listée");
      await pool.query(
        `INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, status)
         VALUES ($1,$2,$3,$4,$5,'active')`,
        [S.A.id, TEACH["S2-T-MOVE"].id, C.A2.id, F.TSUBJ["S2-T-MOVE"], F.Y.A],
      );
      expectStudents(await students(tm.accessToken), A2, "E4-9 S2-T-MOVE affectation changée A1 → A2, même jeton : A2");
      expectStatus(await studentByCode(tm.accessToken, ST["S2-EL-A1-1"].code), 404, "E4-9 S2-T-MOVE : ancien élève (A1) refusé");
      const mm = await mobile("teacher", "S2-T-MOVE");
      expectStudents(await students(mm.accessToken), A2, "E4-9 S2-T-MOVE nouvelle session Mobile : A2");
    }
    // Concurrence : l'écriture est bloquée APRÈS la lecture des droits (verrou de la note) pendant
    // qu'une transaction concurrente retire le droit ; à la reprise, aucune note ne doit être écrite.
    const concurrentGrade = async (label, { actor, gradeStudent, evaluationId, body, revoke }) => {
      const tok = (await web(actor)).accessToken;
      const client = await pool.connect();
      let response;
      const before = await gradeState(pool);
      try {
        await client.query("BEGIN");
        await revoke(client);
        await client.query(
          `SELECT id FROM grades WHERE evaluation_id = $1 AND student_id = $2 FOR UPDATE`,
          [evaluationId, ST[gradeStudent].id],
        );
        const pending = note(tok, body);
        const blocked = await waitForLockWait(pool);
        check(blocked, `${label} : l'écriture attend la transaction concurrente`);
        await client.query("COMMIT");
        response = await pending;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }
      expectStatus(response, [403, 404, 409], label);
      check((await gradeState(pool)) === before, `${label} : aucune note écrite après le retrait du droit`);
    };
    expectStatus(await note((await web("S2-PT-W")).accessToken, { evaluationId: EVT["S2-PT-W"], studentId: ST["S2-EL-A1-2"].code, value: 9 }),
      [200, 201], "E4-10 contrôle positif : S2-PT-W saisit dans sa classe avant le retrait concurrent");
    expectStatus(await note((await web("S2-T-W")).accessToken, { evaluationId: EVT["S2-T-W"], studentId: ST["S2-EL-A1-2"].code, value: 9 }),
      [200, 201], "E4-11 contrôle positif : S2-T-W saisit dans sa classe avant le retrait concurrent");
    await concurrentGrade("E4-10 retrait concurrent du rôle Enseignant pendant une saisie (Préfet + Enseignant, A1)", {
      actor: "S2-PT-W",
      gradeStudent: "S2-EL-A1-1",
      evaluationId: EVT["S2-PT-W"],
      body: { evaluationId: EVT["S2-PT-W"], studentId: ST["S2-EL-A1-1"].code, value: 1 },
      revoke: async (client) => {
        await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [U["S2-PT-W"]]);
        await client.query(
          `UPDATE user_roles SET status = 'revoked', revoked_at = NOW() WHERE user_id = $1 AND role_key = 'TEACHER' AND status = 'active'`,
          [U["S2-PT-W"]],
        );
      },
    });
    await concurrentGrade("E4-11 retrait concurrent de l'affectation pendant une saisie (Enseignant, A1)", {
      actor: "S2-T-W",
      gradeStudent: "S2-EL-A1-1",
      evaluationId: EVT["S2-T-W"],
      body: { evaluationId: EVT["S2-T-W"], studentId: ST["S2-EL-A1-1"].code, value: 2 },
      revoke: (client) => client.query(`UPDATE teacher_assignments SET status = 'inactive' WHERE teacher_id = $1`, [TEACH["S2-T-W"].id]),
    });
    {
      // Droit d'écriture des notes accordé au Préfet dans A (surcharge réelle), puis retiré pendant la saisie.
      expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id },
        [{ moduleKey: "students", canRead: true }, { moduleKey: "grades", canCreate: true, canRead: true, canUpdate: true }]),
      200, "E4-12 surcharge établissement A : Préfet avec saisie des notes");
      const tok = (await web("S2-PT-OV")).accessToken;
      const allowed = await note(tok, { evaluationId: EV.A2, studentId: ST["S2-EL-A2-2"].code, value: 17, teacherCode: TEACH["S2-T-A2"].teacher_code });
      expectStatus(allowed, [200, 201], "E4-12 contrôle positif : Préfet porteur de la saisie écrit hors classes affectées (A2)");
      const { functionalRbacScopeLockKey } = require("./functionalRbacManagement");
      const lockKey = functionalRbacScopeLockKey({ roleKey: "PREFET_ETUDES", scopeType: "school", countryId: S.A.country_id, schoolId: S.A.id });
      await concurrentGrade("E4-13 retrait concurrent de Notes:UPDATE du Préfet pendant une modification hors classe (A2)", {
        actor: "S2-PT-OV",
        gradeStudent: "S2-EL-A2-1",
        evaluationId: EV.A2,
        body: { evaluationId: EV.A2, studentId: ST["S2-EL-A2-1"].code, value: 3, teacherCode: TEACH["S2-T-A2"].teacher_code },
        revoke: async (client) => {
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 88224601))", [lockKey]);
          await client.query(
            `UPDATE role_module_permissions SET can_create = FALSE, can_update = FALSE, updated_at = NOW()
              WHERE role_key = 'PREFET_ETUDES' AND scope_type = 'school' AND school_id = $1 AND module_key = 'grades' AND status = 'active'`,
            [S.A.id],
          );
        },
      });
    }
    ok("E4 surcharges, révocations, concurrence");

    // ═════════════ E5 — famille, plateforme, isolement ═════════════
    {
      const parent = await mobile("parent_student", "+243990009921", "A", SECRET);
      expectStudents(await students(parent.accessToken), [ST["S2-EL-A2-1"].code], "E5-1 / P-PARENT-5 Parent : enfant lié uniquement");
      expectStatus(await studentByCode(parent.accessToken, ST["S2-EL-A2-1"].code), 200, "E5-1 / P-PARENT-6b Parent : enfant lié");
      expectStatus(await studentByCode(parent.accessToken, ST["S2-EL-A2-2"].code), 404, "E5-1 / P-PARENT-6c Parent : autre élève de la classe");
      expectStatus(await studentByCode(parent.accessToken, B1), 404, "E5-1 / P-PARENT-6 Parent : élève de l'école B");
      if (parent.refreshToken) {
        const r = await http("/auth/refresh", { method: "POST", body: { refreshToken: parent.refreshToken } });
        expectStatus(r, 200, "E5-1 / P-PARENT-3 Parent : refresh Mobile réel");
        if (r.data?.accessToken) {
          expectStudents(await students(r.data.accessToken), [ST["S2-EL-A2-1"].code], "E5-1 / P-PARENT-5 Parent après refresh");
        }
      }
      const pupil = await mobile("student", ST["S2-EL-A1-1"].code, "A", SECRET);
      expectStudents(await students(pupil.accessToken), [ST["S2-EL-A1-1"].code], "E5-2 / P-ELEVE-5 Élève : son propre dossier");
      expectStatus(await studentByCode(pupil.accessToken, ST["S2-EL-A1-2"].code), 404, "E5-2 / P-ELEVE-6c Élève : camarade de classe");
      expectStatus(await studentByCode(pupil.accessToken, B1), 404, "E5-2 / P-ELEVE-6 Élève : élève de l'école B");
      expectStatus(await mobileLogin("teacher", "+243990009921", "A", SECRET), [401, 403], "E5-1 / P-PARENT-11 Parent : session « teacher » non détenue");
      expectStatus(await students(SUP), 403, "E5-3 Superadmin : aucune donnée élève", "PLATFORM_PERSONAL_DATA_DENIED");
      const pays = (await web("S2-PAYS-CD", null)).accessToken;
      expectStatus(await students(pays), 403, "E5-4 Admin Pays : annuaire élèves refusé (contrat existant)");
      const adminB = (await web("S2-ADMIN-B", "B")).accessToken;
      expectStudents(await students(adminB), [B1], "E5-5 Admin School B : uniquement l'école B");
      expectStatus(await studentByCode(adminB, ST["S2-EL-A1-1"].code), 404, "E5-5 Admin School B : élève de A");
      const tB = (await web("S2-T-B1", "B")).accessToken;
      expectStudents(await students(tB), [B1], "E5-5 Enseignant B : sa classe de l'école B");
    }
    ok("E5 famille, plateforme, isolement");

    // ═════════════ E8 — revue CTO indépendante (S2-FIX-01, S2-FIX-02, S2-FIX-03) ═════════════
    {
      const gradeRow = async (id) =>
        (await pool.query(
          "SELECT school_id::text, student_id::text, evaluation_id::text, score::float AS score, version FROM grades WHERE id = $1",
          [id],
        )).rows[0] ?? null;
      const gradeIdOf = async (studentKey, evaluationId) =>
        (await pool.query("SELECT id::text FROM grades WHERE student_id = $1 AND evaluation_id = $2", [ST[studentKey].id, evaluationId]))
          .rows[0]?.id ?? null;

      // S2-FIX-01 : Enseignant (Notes:CREATE, A1) + Admin School (Notes:UPDATE, établissement, sans CREATE).
      check(SINGLE["Admin School"].permissions.has("Notes:UPDATE") && !SINGLE["Admin School"].permissions.has("Notes:CREATE"),
        "E8-1 pré-requis : Admin School détient Notes:UPDATE sans Notes:CREATE");
      check(SINGLE.Enseignant.permissions.has("Notes:CREATE"), "E8-1 pré-requis : l'Enseignant détient Notes:CREATE");
      const tadm = (await web("S2-TADM-A1")).accessToken;
      const a2Grade = await gradeIdOf("S2-EL-A2-1", EV.A2);
      const updated = await note(tadm, {
        evaluationId: EV.A2, studentId: ST["S2-EL-A2-1"].code, value: 17, teacherCode: TEACH["S2-T-A2"].teacher_code,
      });
      expectStatus(updated, [200, 201], "E8-1 S2-TADM-A1 : modification d'une note de A2 (Admin School porteur de Notes:UPDATE, établissement)");
      check((await gradeRow(a2Grade))?.score === 17, "E8-1 S2-TADM-A1 : note de A2 effectivement modifiée");
      const evA2Fresh = (await pool.query(
        `INSERT INTO evaluations (school_id, class_id, subject_id, term_id, title, evaluation_type, evaluation_date,
                                  max_score, coefficient, status, active, legacy_json_id)
         SELECT school_id, class_id, subject_id, term_id, 'S2-EV-A2-E8', evaluation_type, evaluation_date,
                max_score, coefficient, status, active, 'S2-EV-A2-E8' FROM evaluations WHERE id = $1 RETURNING id`,
        [EV.A2],
      )).rows[0].id;
      await expectNoWrite("E8-2 S2-TADM-A1 : première saisie en A2 (Notes:CREATE détenu par le seul Enseignant, A1)", () =>
        note(tadm, { evaluationId: evA2Fresh, studentId: ST["S2-EL-A2-1"].code, value: 8, teacherCode: TEACH["S2-T-A2"].teacher_code }));
      expectStatus(await note(tadm, { evaluationId: EVT["S2-TADM-A1"], studentId: ST["S2-EL-A1-2"].code, value: 13 }), [200, 201],
        "E8-3 contrôle positif : S2-TADM-A1 première saisie dans sa classe A1 (Enseignant porteur de Notes:CREATE)");
      // Permutation inverse : le Préfet porte CREATE à l'établissement, tandis que
      // UPDATE ne vient que de l'Enseignant affecté à A1.
      const scopeA = { scopeType: "school", schoolId: S.A.id };
      expectStatus(await override("PREFET_ETUDES", scopeA, [
        { moduleKey: "grades", canRead: true, canCreate: true, canUpdate: false, canDelete: false },
      ]), 200, "E8-3b Préfet : CREATE établissement, sans UPDATE");
      try {
        const prefetLive = await effective((await web("S2-PREFET-A")).accessToken);
        check(prefetLive.has("Notes:CREATE") && !prefetLive.has("Notes:UPDATE"), "E8-3b pré-requis : CREATE établissement, pas UPDATE");
        const tpAsymmetric = (await web("S2-TP-A1")).accessToken;
        expectStatus(await note(tpAsymmetric, {
          evaluationId: evA2Fresh, studentId: ST["S2-EL-A2-1"].code, value: 16, teacherCode: TEACH["S2-T-A2"].teacher_code,
        }), [200, 201], "E8-3b CREATE établissement hors classe affectée (A2)");
        const createdA2 = await gradeIdOf("S2-EL-A2-1", evA2Fresh);
        check((await gradeRow(createdA2))?.score === 16, "E8-3b note de A2 effectivement créée");
        await expectNoWrite("E8-3c UPDATE hors classe affectée (A2) : seul Enseignant porteur", () =>
          note(tpAsymmetric, { evaluationId: evA2Fresh, studentId: ST["S2-EL-A2-1"].code, value: 7, teacherCode: TEACH["S2-T-A2"].teacher_code }));
        const ownGrade = await gradeIdOf("S2-EL-A1-2", EVT["S2-TP-A1"]);
        check(Boolean(ownGrade), "E8-3d pré-requis : note existante dans la classe A1 (E2-3)");
        expectStatus(await note(tpAsymmetric, {
          evaluationId: EVT["S2-TP-A1"], studentId: ST["S2-EL-A1-2"].code, value: 18,
        }), [200, 201], "E8-3d UPDATE dans sa classe affectée (A1)");
        check((await gradeRow(ownGrade))?.score === 18, "E8-3d note de A1 effectivement modifiée");
        await expectNoWrite("E8-3e établissement étranger, aucune écriture", () =>
          note(tpAsymmetric, { evaluationId: EV.B1, studentId: ST["S2-EL-B1-1"].code, value: 7, teacherCode: TEACH["S2-T-B1"].teacher_code }));
      } finally {
        expectStatus(await override("PREFET_ETUDES", scopeA, [
          { moduleKey: "grades", canRead: true, canCreate: true, canUpdate: true, canDelete: true },
        ]), 200, "E8-3f Préfet : droits notes restaurés");
      }
      ok("E8 S2-FIX-01 action réelle CREATE / UPDATE (deux permutations)");

      // S2-FIX-03 : identifiant de note fourni par le client, jamais une autorité.
      const tA1 = SINGLE.Enseignant.token;
      const sameSchoolOther = await gradeIdOf("S2-EL-A2-1", EV.A2);
      const otherBefore = await gradeRow(sameSchoolOther);
      await expectNoWrite("E8-4 S2-T-A1 : saisie en A1 désignant par son identifiant la note d'un élève de A2", () =>
        note(tA1, { id: sameSchoolOther, evaluationId: EV.A1, studentId: ST["S2-EL-A1-2"].code, value: 3 }), [409]);
      check(JSON.stringify(await gradeRow(sameSchoolOther)) === JSON.stringify(otherBefore), "E8-4 note de A2 intacte");
      const foreign = await gradeIdOf("S2-EL-B1-1", EV.B1);
      const foreignBefore = await gradeRow(foreign);
      const created = await note(tA1, { id: foreign, evaluationId: EV.A1, studentId: ST["S2-EL-A1-2"].code, value: 4 });
      check(JSON.stringify(await gradeRow(foreign)) === JSON.stringify(foreignBefore),
        `E8-5 S2-T-A1 : note de l'école B désignée par son identifiant intacte (reçu ${created.status})`);
      expectStatus(created, [200, 201], "E8-5 S2-T-A1 : identifiant hors établissement ignoré, saisie de sa propre note A1");
      check(String(created.data?.id ?? "") !== foreign, "E8-5 la note écrite n'est pas celle de l'école B");
      ok("E8 S2-FIX-03 identifiant de note borné à la cible");

      // S2-FIX-02 : Documents:READ porté par un rôle personnalisé sans portée résolue (catalogue « country »),
      // Préfet sans Documents:READ : aucun porteur valide ⇒ refus explicite.
      const roleName = "Archiviste S2";
      const createdRole = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName, permissions: ["Documents:READ"] } });
      expectStatus(createdRole, [200, 201], "E8-6 création du rôle personnalisé « Archiviste S2 »");
      const roleKey = createdRole.data?.roleKey;
      check(Boolean(roleKey), "E8-6 clé du rôle personnalisé");
      if (roleKey) {
        expectStatus(await http("/backoffice/rbac/permissions", {
          method: "PATCH",
          token: SUP,
          body: { roleKey, scopeType: "school", schoolId: S.A.id, grants: [{ moduleKey: "documents", canRead: true }] },
        }), 200, "E8-6 droit Documents:READ du rôle personnalisé (API RBAC, établissement A)");
        const moved = await pool.query(
          "UPDATE establishment_roles SET scope = 'country' WHERE status = 'active' AND (role_code = $1 OR role_name = $2)",
          [roleKey, roleName],
        );
        check(moved.rowCount === 1, "E8-6 catalogue : entrée unique passée en portée « country » (aucune portée établissement)");
        await pool.query("INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')", [U["S2-PY-DOC"], S.A.id, roleKey]);
        const py = (await web("S2-PY-DOC")).accessToken;
        const docsA2 = () => http(`/students/${encodeURIComponent(ST["S2-EL-A2-1"].code)}/documents`, { token: py });
        expectStatus(await docsA2(), 200, "E8-6 contrôle positif : S2-PY-DOC lit les pièces de A2 (Préfet porteur de Documents:READ)");
        expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id },
          [{ moduleKey: "students", canRead: true }, { moduleKey: "documents", canRead: false }]),
        200, "E8-7 surcharge établissement A : Préfet sans Documents:READ");
        check((await effective(py)).has("Documents:READ"), "E8-7 pré-requis : Documents:READ reste dans l'union (rôle personnalisé)");
        expectStudents(await students(py), ALL_A, "E8-7 S2-PY-DOC : lecture élèves établissement (Préfet porteur de Élèves:READ)");
        expectStatus(await docsA2(), 403,
          "E8-7 S2-PY-DOC : pièces de A2 (seul détenteur de Documents:READ : rôle personnalisé sans portée résolue)", "OPERATION_SCOPE_DENY");
        expectStatus(await override("PREFET_ETUDES", { scopeType: "school", schoolId: S.A.id },
          [{ moduleKey: "students", canRead: true }, { moduleKey: "documents", canCreate: true, canRead: true, canUpdate: true, canDelete: true }]),
        200, "E8-7 surcharge établissement A : Documents rétablis (nettoyage)");
        expectStatus(await docsA2(), 200, "E8-7 S2-PY-DOC : pièces de A2 après nettoyage (Préfet porteur)");
      }
      ok("E8 S2-FIX-02 pièces : refus sans porteur valide");
    }

  } finally {
    await stopChild(child);
    await pool.end().catch(() => {});
    await repo.close?.().catch?.(() => {});
    if (SNAPSHOT_OUT) require("node:fs").writeFileSync(SNAPSHOT_OUT, `${JSON.stringify(snapshot, null, 2)}\n`);
    await dropFixture(fixture).catch((error) => console.error(String(error?.message ?? error)));
  }
}

const { test } = require("node:test");
test("RBAC-PROFILS-01 S2 — portée multirôle par permission et par rôle porteur (HTTP réel, PostgreSQL jetable)", { timeout: 600000 }, async () => {
  await main();
  if (REPRO) {
    console.log(`RBAC-PROFILS-01 S2 REPRO : ${defects.length} écart(s)`);
    for (const label of defects) console.log(`  ✗ ${label}`);
    console.log(`  ✓ ${passed.length} groupe(s) sans écart bloquant`);
  }
});
