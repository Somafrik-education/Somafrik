"use strict";

/**
 * RBAC-PROFILS-01 / S3 — archivage et révocation des rôles.
 * HTTP réel, comptes réels, sessions réelles, PostgreSQL jetable, redémarrage réel du serveur.
 *
 *   S3-R1 : un rôle encore attribué (n'importe quel établissement) n'est pas archivé :
 *           409 ROLE_HAS_ACTIVE_ASSIGNMENTS ; révocation explicite d'abord ; aucune cascade.
 *   S3-R2 : un rôle archivé ne confère aucun droit, même à une session ouverte avant l'archivage.
 *   S3-R3 : octroi et archivage du même rôle sérialisés (aucun rôle archivé encore attribué) ;
 *           côté octroi par la garde de délégation S1 (catalogue relu sous FOR SHARE), côté
 *           archivage par la garde S3 (FOR UPDATE puis comptage).
 *   S3-R4 : aucun rôle archivé recréé ni réactivé au démarrage ; index des affectations présent.
 *   S3-FIX-01 : rôle inconnu ou ambigu : aucun droit. S3-FIX-02 : catalogue illisible :
 *     rôles protégés seuls. S3-FIX-03 : aucun redémarrage ne recrée une affectation archivée
 *     (rôle natif ou personnalisé, principal ou secondaire) ni révoquée.
 *   Rôles système protégés inchangés ; isolation entre établissements.
 *
 * Mêmes protections de base jetable que les bancs S1 / S1-BIS / S2 ; aucun SKIP.
 * RBAC_PROFILS_S3_REPRO=1 : relevé de tous les écarts sans arrêt (preuve RED sur la base).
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
const FIXTURE_PREFIX = "somafrik_rbac_profils_archive_";
const MARKER_PREFIX = "rbac-profils-01:role-archive:";
const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const JWT_SECRET = crypto.randomBytes(32).toString("hex");
const SECRET = `Rbac-S3-${crypto.randomBytes(6).toString("hex")}!`;
const PIN = String(100000 + crypto.randomInt(800000));
const REPRO = process.env.RBAC_PROFILS_S3_REPRO === "1";

// ───────────────────────────── garde base jetable ─────────────────────────────

class BenchRefused extends Error {
  constructor(code, reason) {
    super(`Banc RBAC-PROFILS-01 S3 refusé [${code}] : ${reason}`);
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
function expectStatus(response, expected, label, code) {  const statuses = Array.isArray(expected) ? expected : [expected];
  const codeOk = code === undefined || response.data?.code === code;
  return check(
    statuses.includes(response.status) && codeOk,
    `${label} : attendu ${statuses.join("|")}${code ? ` ${code}` : ""}, reçu ${response.status} ${response.data?.code ?? ""}`,
  );
}
const ok = (label) => passed.push(label);

// ───────────────────────────── fixtures ─────────────────────────────

const listOf = (data) => (Array.isArray(data) ? data : data?.items ?? data?.data ?? data?.rows ?? []);
const studentCodesOf = (response) =>
  response.status === 200 ? listOf(response.data).map((row) => row.studentCode ?? row.matricule).filter(Boolean).sort() : null;

async function seed(pool) {
  const cd = (
    await pool.query(
      `INSERT INTO countries (name, iso_code, phone_code, currency, is_active) VALUES ('RDC','CD','+243','CDF',TRUE)
       ON CONFLICT (iso_code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
    )
  ).rows[0].id;
  const school = async (code, shortCode, name) =>
    (
      await pool.query(
        `INSERT INTO schools (country_id, school_code, short_code, name, status) VALUES ($1,$2,$3,$4,'active')
         RETURNING id, school_code, login_code`,
        [cd, code, shortCode, name],
      )
    ).rows[0];
  const S = { A: await school("CD-2026-0981", "SAA", "Institut Archive A"), B: await school("CD-2026-0982", "SAB", "Institut Archive B") };
  const passwordHash = hashSecret(SECRET);
  const pinHash = hashSecret(PIN);
  const U = {};
  let phoneSeq = 0;
  const user = async (code, schoolKey, roleKeys) => {
    const schoolId = schoolKey ? S[schoolKey].id : null;
    phoneSeq += 1;
    const id = (
      await pool.query(
        `INSERT INTO users (school_id, user_code, first_name, last_name, role, status, email, phone,
                            password_hash, pin_hash, must_change_password, profile_payload)
         VALUES ($1,$2::text,'Fictif',$2::text,$3,'active',$4,$5,$6,$7,FALSE,$8::jsonb) RETURNING id`,
        [schoolId, code, roleKeys[0] ?? null, `${code.toLowerCase()}@exemple.invalid`, `+24383000${String(1000 + phoneSeq)}`,
          passwordHash, pinHash, JSON.stringify({ countryCode: "CD", countryScope: "CD" })],
      )
    ).rows[0].id;
    for (const key of roleKeys) {
      await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [
        id, key === "SUPER_ADMIN" ? null : schoolId, key,
      ]);
    }
    U[code] = id;
    return id;
  };
  await user("S3-SUPER", null, ["SUPER_ADMIN"]);
  await user("S3-ADMIN-A", "A", ["SCHOOL_ADMIN"]);
  await user("S3-ADMIN-B", "B", ["SCHOOL_ADMIN"]);
  await user("S3-T1", "A", ["TEACHER"]);
  // Comptables (sans Élèves:READ natif) : le rôle personnalisé est leur seule source de lecture.
  for (const code of ["S3-U1", "S3-U3", "S3-U5", "S3-U6", "S3-U7", "S3-U9"]) await user(code, "A", ["ACCOUNTANT"]);
  await user("S3-U2", "B", ["ACCOUNTANT"]);
  for (let i = 1; i <= 6; i += 1) await user(`S3-R${i}`, "A", ["ACCOUNTANT"]);
  // Compte sans autre rôle : le rôle personnalisé devient son rôle principal (users.role).
  await user("S3-U10", "A", []);
  // S3-FIX-01 : rôle inconnu du catalogue, rôle ambigu.
  for (const code of ["S3-F1", "S3-F2"]) await user(code, "A", ["ACCOUNTANT"]);

  const year = (await pool.query(
    `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
     VALUES ($1,'2026-2027','2026-09-01','2027-08-31',TRUE,'open') RETURNING id`, [S.A.id])).rows[0].id;
  const klass = (await pool.query(
    `INSERT INTO classes (school_id, academic_year_id, class_code, name, status) VALUES ($1,$2,'S3A-6A','6e A','active') RETURNING id`,
    [S.A.id, year])).rows[0].id;
  const ST = [];
  for (const code of ["S3-EL-1", "S3-EL-2"]) {
    const row = (await pool.query(
      `INSERT INTO students (school_id, student_code, first_name, last_name, status) VALUES ($1,$2::text,'Eleve',$2::text,'active')
       RETURNING id, student_code`, [S.A.id, code])).rows[0];
    await pool.query(
      `INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES ($1,$2,$3,$4,'active')`,
      [S.A.id, row.id, klass, year]);
    ST.push(row.student_code);
  }
  return { S, U, STUDENTS: ST.sort() };
}

/** Attend qu'une requête HTTP soit bloquée sur un verrou détenu par le banc. */
async function waitForLockWait(pool, timeoutMs = 6000) {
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
  try {
    await repo.init();
    const { S, U, STUDENTS } = await seed(pool);

    const port = await freePort();
    BASE = `http://127.0.0.1:${port}`;
    const childEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(PG[A-Z_]*|DATABASE_URL_.+|.+_DATABASE_URL|SUPABASE.*|RENDER.*|PREPROD.*|PROD_.*)$/i.test(key)) continue;
      childEnv[key] = value;
    }
    /** Démarrage réel : init complet du dépôt (schémas, amorçage, réconciliation des rôles système). */
    const startServer = async () => {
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
    };
    await startServer();

    const login = async (identifier, schoolKey) => {
      const r = await http("/backoffice/login", {
        method: "POST",
        body: { identifier, password: SECRET, ...(schoolKey ? { schoolCode: S[schoolKey].login_code } : {}) },
      });
      assert.equal(r.status, 200, `connexion Web ${identifier} : ${r.status} ${JSON.stringify(r.data)}`);
      return r.data.accessToken;
    };
    const SUP = await login("S3-SUPER", null);
    // Octrois et révocations par l'Admin School de l'établissement (le Super Admin n'administre
    // pas les comptes scolaires) ; archivage par le Super Admin (seule autorité du catalogue).
    const ADMIN_A = await login("S3-ADMIN-A", "A");
    const ADMIN_B = await login("S3-ADMIN-B", "B");

    const createRole = async (roleName) => {
      const created = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName, permissions: ["Élèves:READ"] } });
      assert.ok([200, 201].includes(created.status), `création du rôle « ${roleName} » : ${created.status} ${JSON.stringify(created.data)}`);
      const role = { id: created.data.id, roleKey: created.data.roleKey, roleName };
      for (const schoolKey of ["A", "B"]) {
        const patched = await http("/backoffice/rbac/permissions", {
          method: "PATCH",
          token: SUP,
          body: { roleKey: role.roleKey, scopeType: "school", schoolId: S[schoolKey].id, grants: [{ moduleKey: "students", canRead: true }] },
        });
        assert.equal(patched.status, 200, `droit Élèves:READ de « ${roleName} » (${schoolKey}) : ${patched.status}`);
      }
      return role;
    };
    const grant = (token, userId, role) => http(`/backoffice/users/${userId}/roles/grant`, { method: "POST", token, body: { role } });
    const revoke = (token, userId, role) => http(`/backoffice/users/${userId}/roles/revoke`, { method: "POST", token, body: { role } });
    const archiveRbac = (token, id) => http(`/backoffice/rbac/roles/${id}/archive`, { method: "POST", token, body: {} });
    const archiveCatalog = (token, id) => http(`/backoffice/establishment-roles/${id}/archive`, { method: "POST", token, body: {} });
    const roleStatus = async (id) => (await pool.query("SELECT status FROM establishment_roles WHERE id = $1", [id])).rows[0]?.status;
    const activeAssignments = async (role) =>
      (await pool.query(
        `SELECT count(*)::int AS n FROM user_roles
         WHERE status = 'active' AND revoked_at IS NULL
           AND somafrik_normalize_role_code(role_key) IN (somafrik_normalize_role_code($1), somafrik_normalize_role_code($2))`,
        [role.roleKey, role.roleName],
      )).rows[0].n;
    const userRolesDigest = async () =>
      JSON.stringify((await pool.query(
        "SELECT user_id, school_id, role_key, status, revoked_at FROM user_roles ORDER BY user_id, role_key, status, revoked_at NULLS FIRST",
      )).rows);
    const grantsCount = async (role) =>
      (await pool.query("SELECT count(*)::int AS n FROM role_module_permissions WHERE upper(role_key) = upper($1)", [role.roleKey])).rows[0].n;
    const catalogPermissionsCount = async (role) =>
      (await pool.query("SELECT count(*)::int AS n FROM establishment_role_permissions WHERE role_id = $1", [role.id])).rows[0].n;
    const auditCount = async (action, id) =>
      (await pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE action = $1 AND entity_id::text = $2", [action, String(id)])).rows[0].n;
    const reads = async (token) => {
      const r = await http("/students", { token });
      return r.status === 200 && JSON.stringify(studentCodesOf(r)) === JSON.stringify(STUDENTS);
    };
    const effectiveReads = async (token) => {
      const r = await http("/auth/effective-permissions", { token });
      return r.status === 200 && (r.data?.permissions ?? []).includes("Élèves:READ");
    };
    /**
     * Octroi refusé parce que le rôle est archivé : pré-contrôle existant (409 ROLE_ARCHIVED),
     * revérification S3 sous verrou (409 ROLE_INACTIVE) ou garde de délégation S1, qui relit le
     * catalogue sous verrou (403 PRIVILEGE_ESCALATION).
     */
    const isGrantRefusal = (response) =>
      (response.status === 409 && ["ROLE_INACTIVE", "ROLE_ARCHIVED"].includes(response.data?.code))
      || (response.status === 403 && response.data?.code === "PRIVILEGE_ESCALATION");
    const expectGrantRefused = (response, label) =>
      check(isGrantRefusal(response),
        `${label} : attendu 409 ROLE_INACTIVE | 409 ROLE_ARCHIVED | 403 PRIVILEGE_ESCALATION, reçu ${response.status} ${response.data?.code ?? ""}`);
    /** Invariant S3 : jamais un rôle archivé encore attribué. */
    const invariant = async (role, label) => {
      const status = await roleStatus(role.id);
      const n = await activeAssignments(role);
      return check(!(status === "archived" && n > 0), `${label} : rôle archivé encore attribué (statut ${status}, ${n} affectation(s) active(s))`);
    };

    // Pré-requis mesuré : un Comptable seul ne lit pas les élèves.
    check(!(await reads(await login("S3-U9", "A"))), "pré-requis : le Comptable seul ne lit pas les élèves");

    // ═════════════ A — garde d'archivage (S3-R1), isolation, rôles protégés ═════════════
    const R1 = await createRole("Agent S3 un");
    expectStatus(await grant(ADMIN_A, U["S3-U1"], R1.roleName), 200, "A-1 octroi de « Agent S3 un » à S3-U1 (établissement A)");
    const u1 = await login("S3-U1", "A");
    check(await reads(u1), "A-1 pré-requis : S3-U1 lit les élèves par son rôle personnalisé");
    {
      const before = await userRolesDigest();
      const grantsBefore = await grantsCount(R1);
      const refused = await archiveRbac(SUP, R1.id);
      expectStatus(refused, 409, "A-1 archivage d'un rôle attribué (route RBAC)", "ROLE_HAS_ACTIVE_ASSIGNMENTS");
      check(refused.data?.details?.activeAssignments === 1 && refused.data?.details?.schools === 1,
        `A-1 détail du refus : 1 affectation, 1 établissement (reçu ${JSON.stringify(refused.data?.details ?? null)})`);
      const body = JSON.stringify(refused.data ?? {});
      check(!body.includes(String(U["S3-U1"])) && !body.includes("S3-U1") && !body.includes(String(S.A.id)),
        "A-1 refus sans identifiant de compte ni d'établissement");
      expectStatus(await archiveCatalog(SUP, R1.id), 409, "A-2 archivage d'un rôle attribué (route catalogue)", "ROLE_HAS_ACTIVE_ASSIGNMENTS");
      check((await roleStatus(R1.id)) === "active", "A-1 rôle toujours actif après refus");
      check((await userRolesDigest()) === before, "A-1 aucune affectation modifiée par le refus");
      check((await grantsCount(R1)) === grantsBefore, "A-1 droits du rôle inchangés par le refus");
      check((await auditCount("ROLE_ARCHIVE", R1.id)) === 0, "A-1 aucun audit d'archivage après refus");
      check((await auditCount("ROLE_ARCHIVE_REFUSED", R1.id)) >= 1, "A-1 refus d'archivage audité");
      check(await reads(u1), "A-1 S3-U1 garde ses droits (rôle actif, toujours attribué)");
    }
    ok("A-1/A-2 garde d'archivage");

    {
      // A-3 isolation : une affectation dans un autre établissement bloque aussi l'archivage
      // (catalogue commun) ; l'Admin School de A n'archive ni ne révoque rien dans B.
      const R2 = await createRole("Agent S3 deux");
      expectStatus(await grant(ADMIN_B, U["S3-U2"], R2.roleName), 200, "A-3 octroi de « Agent S3 deux » à S3-U2 (établissement B)");
      const refused = await archiveRbac(SUP, R2.id);
      expectStatus(refused, 409, "A-3 archivage d'un rôle attribué seulement dans l'établissement B", "ROLE_HAS_ACTIVE_ASSIGNMENTS");
      const before = await userRolesDigest();
      expectStatus(await archiveRbac(ADMIN_A, R2.id), [403, 404], "A-3 Admin School A : archivage refusé");
      expectStatus(await revoke(ADMIN_A, U["S3-U2"], R2.roleName), [403, 404], "A-3 Admin School A : révocation dans B refusée");
      check((await userRolesDigest()) === before, "A-3 aucune affectation modifiée par l'Admin School A");
      check((await roleStatus(R2.id)) === "active", "A-3 rôle toujours actif");
      // Révocation explicite par l'autorité compétente, puis archivage.
      expectStatus(await revoke(ADMIN_B, U["S3-U2"], R2.roleName), 200, "A-3 révocation explicite dans B (Admin School B)");
      expectStatus(await archiveRbac(SUP, R2.id), 200, "A-3 archivage après révocation");
      await invariant(R2, "A-3");
    }
    ok("A-3 isolation");

    {
      // A-4 rôles système : protégés → 403 ; Enseignant (non protégé, attribué) → 409.
      const system = async (code) =>
        (await pool.query("SELECT id FROM establishment_roles WHERE upper(role_code) = $1 AND status = 'active'", [code])).rows[0]?.id;
      const schoolAdmin = await system("SCHOOL_ADMIN");
      check(Boolean(schoolAdmin), "A-4 pré-requis : entrée Admin School au catalogue");
      if (schoolAdmin) {
        expectStatus(await archiveRbac(SUP, schoolAdmin), 403, "A-4 archivage d'un rôle système protégé (Admin School)", "ROLE_PROTECTED");
        check((await roleStatus(schoolAdmin)) === "active", "A-4 Admin School toujours actif");
      }
      const teacher = await system("TEACHER");
      check(Boolean(teacher), "A-4 pré-requis : entrée Enseignant au catalogue");
      if (teacher) {
        expectStatus(await archiveRbac(SUP, teacher), 409, "A-4 archivage du rôle Enseignant encore attribué", "ROLE_HAS_ACTIVE_ASSIGNMENTS");
        if ((await roleStatus(teacher)) !== "active") {
          check(false, "A-4 Enseignant archivé alors qu'il est attribué");
          await pool.query("UPDATE establishment_roles SET status = 'active' WHERE id = $1", [teacher]); // banc REPRO : état rétabli
        }
      }
    }
    ok("A-4 rôles système");

    {
      // A-5 clés équivalentes : une affectation sous une autre graphie du même rôle compte.
      const R3 = await createRole("Agent S3 trois");
      expectStatus(await grant(ADMIN_A, U["S3-U5"], R3.roleName), 200, "A-5 octroi de « Agent S3 trois » à S3-U5");
      const code = (await pool.query("SELECT role_code FROM establishment_roles WHERE id = $1", [R3.id])).rows[0].role_code;
      await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [U["S3-U6"], S.A.id, code]);
      expectStatus(await revoke(ADMIN_A, U["S3-U5"], R3.roleName), 200, "A-5 révocation de l'affectation API");
      expectStatus(await archiveRbac(SUP, R3.id), 409, "A-5 archivage refusé : affectation restante sous une clé équivalente", "ROLE_HAS_ACTIVE_ASSIGNMENTS");
      await invariant(R3, "A-5");
    }
    ok("A-5 clés équivalentes");

    // ═════════════ B — révocation explicite, archivage, aucune cascade, session ouverte ═════════════
    {
      const before = { grants: await grantsCount(R1), catalog: await catalogPermissionsCount(R1) };
      expectStatus(await revoke(ADMIN_A, U["S3-U1"], R1.roleName), 200, "B-1 révocation explicite de « Agent S3 un »");
      check(!(await reads(u1)), "B-1 session ouverte de S3-U1 : droits retirés dès la révocation");
      expectStatus(await archiveRbac(SUP, R1.id), 200, "B-1 archivage après révocation");
      check((await roleStatus(R1.id)) === "archived", "B-1 rôle archivé");
      const rows = (await pool.query("SELECT role_key, status FROM user_roles WHERE user_id = $1 ORDER BY role_key", [U["S3-U1"]])).rows;
      check(rows.some((row) => row.role_key === R1.roleKey && row.status === "revoked"), `B-1 historique de révocation conservé (reçu ${JSON.stringify(rows)})`);
      check(rows.some((row) => row.role_key === "ACCOUNTANT" && row.status === "active"), "B-1 autres rôles du compte intacts");
      check((await grantsCount(R1)) === before.grants && (await catalogPermissionsCount(R1)) === before.catalog,
        "B-1 aucune cascade : droits du rôle conservés en l'état");
      check((await auditCount("ROLE_ARCHIVE", R1.id)) === 1, "B-1 archivage audité");
      expectGrantRefused(await grant(ADMIN_A, U["S3-U9"], R1.roleName), "B-1 octroi d'un rôle archivé");
      check((await activeAssignments(R1)) === 0, "B-1 aucune affectation créée");
    }
    ok("B-1 révocation puis archivage");

    let R4 = null;
    let u3 = null;
    {
      // B-2 rôle archivé encore attribué (données antérieures à S3) : aucun droit, y compris
      // pour la session ouverte avant l'archivage.
      R4 = await createRole("Agent S3 quatre");
      expectStatus(await grant(ADMIN_A, U["S3-U3"], R4.roleName), 200, "B-2 octroi de « Agent S3 quatre » à S3-U3");
      u3 = await login("S3-U3", "A");
      check(await reads(u3), "B-2 pré-requis : S3-U3 lit les élèves");
      expectStatus(await grant(ADMIN_A, U["S3-U10"], R4.roleName), 200, "B-2 octroi de « Agent S3 quatre » à S3-U10 (seul rôle du compte)");
      await pool.query("UPDATE establishment_roles SET status = 'archived' WHERE id = $1", [R4.id]);
      check(!(await reads(u3)), "B-2 session ouverte avant l'archivage : aucun droit du rôle archivé");
      check(!(await effectiveReads(u3)), "B-2 permissions effectives sans Élèves:READ");
      check(!(await reads(await login("S3-U3", "A"))), "B-2 nouvelle session : aucun droit du rôle archivé");
    }
    ok("B-2 rôle archivé sans droit");

    // ═════════════ C — concurrence octroi / archivage (S3-R3) ═════════════
    {
      // C-1 archivage en cours (verrou du catalogue détenu) : l'octroi attend puis est refusé.
      const R5 = await createRole("Agent S3 cinq");
      const client = await pool.connect();
      let waited = false;
      let granted;
      try {
        await client.query("BEGIN");
        await client.query("SELECT id FROM establishment_roles WHERE id = $1 FOR UPDATE", [R5.id]);
        const pending = grant(ADMIN_A, U["S3-U6"], R5.roleName);
        waited = await waitForLockWait(pool, 3000);
        await client.query("UPDATE establishment_roles SET status = 'archived', updated_at = NOW() WHERE id = $1", [R5.id]);
        await client.query("COMMIT");
        granted = await pending;
      } finally {
        client.release();
      }
      check(waited, "C-1 l'octroi attend le verrou de l'archivage");
      expectGrantRefused(granted, "C-1 octroi concurrent d'un rôle archivé entre-temps");
      await invariant(R5, "C-1");
    }
    {
      // C-2 octroi en cours (verrou partagé + affectation non validée) : l'archivage attend puis refuse.
      const R6 = await createRole("Agent S3 six");
      const client = await pool.connect();
      let waited = false;
      let archived;
      try {
        await client.query("BEGIN");
        await client.query("SELECT id FROM establishment_roles WHERE id = $1 FOR SHARE", [R6.id]);
        await client.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [U["S3-U7"], S.A.id, R6.roleKey]);
        const pending = archiveRbac(SUP, R6.id);
        waited = await waitForLockWait(pool, 3000);
        await client.query("COMMIT");
        archived = await pending;
      } finally {
        client.release();
      }
      check(waited, "C-2 l'archivage attend le verrou de l'octroi");
      expectStatus(archived, 409, "C-2 archivage concurrent d'un rôle attribué entre-temps", "ROLE_HAS_ACTIVE_ASSIGNMENTS");
      await invariant(R6, "C-2");
    }
    {
      // C-4 rôle natif (Surveillant, non attribué) : archivage en cours pendant un octroi. Le
      // pré-contrôle hors transaction voit encore le rôle actif ; le refus vient de la relecture
      // du catalogue sous verrou dans la transaction d'octroi.
      const supervisor = (await pool.query("SELECT id FROM establishment_roles WHERE upper(role_code) = 'SUPERVISOR' AND status = 'active'")).rows[0]?.id;
      check(Boolean(supervisor), "C-4 pré-requis : entrée Surveillant au catalogue");
      if (supervisor) {
        // Contrôle positif : rôle actif, l'Admin School A l'attribue et le retire.
        expectStatus(await grant(ADMIN_A, U["S3-U9"], "SUPERVISOR"), 200, "C-4 contrôle : octroi du Surveillant actif");
        expectStatus(await revoke(ADMIN_A, U["S3-U9"], "SUPERVISOR"), 200, "C-4 contrôle : révocation du Surveillant");
        const client = await pool.connect();
        let waited = false;
        let granted;
        try {
          await client.query("BEGIN");
          await client.query("SELECT id FROM establishment_roles WHERE id = $1 FOR UPDATE", [supervisor]);
          const pending = grant(ADMIN_A, U["S3-U9"], "SUPERVISOR");
          waited = await waitForLockWait(pool, 3000);
          await client.query("UPDATE establishment_roles SET status = 'archived', updated_at = NOW() WHERE id = $1", [supervisor]);
          await client.query("COMMIT");
          granted = await pending;
        } finally {
          client.release();
        }
        check(waited, "C-4 l'octroi du rôle natif attend le verrou de l'archivage");
        expectGrantRefused(granted, "C-4 octroi concurrent du rôle natif Surveillant archivé entre-temps");
        const n = (await pool.query(
          "SELECT count(*)::int AS n FROM user_roles WHERE role_key = 'SUPERVISOR' AND status = 'active' AND revoked_at IS NULL",
        )).rows[0].n;
        check(n === 0, `C-4 aucun Surveillant actif (rôle archivé) (reçu ${n})`);
      }
    }
    {
      // C-3 courses réelles octroi / archivage (HTTP parallèle) : une seule issue gagne.
      for (let i = 1; i <= 6; i += 1) {
        const role = await createRole(`Agent S3 course ${i}`);
        const [granted, archived] = await Promise.all([grant(ADMIN_A, U[`S3-R${i}`], role.roleName), archiveRbac(SUP, role.id)]);
        const grantRefused = isGrantRefusal(granted);
        const okOutcome = (granted.status === 200 && archived.status === 409 && archived.data?.code === "ROLE_HAS_ACTIVE_ASSIGNMENTS")
          || (archived.status === 200 && grantRefused);
        check(okOutcome, `C-3 course ${i} : issue exclusive (octroi ${granted.status} ${granted.data?.code ?? ""}, archivage ${archived.status} ${archived.data?.code ?? ""})`);
        await invariant(role, `C-3 course ${i}`);
      }
    }
    ok("C concurrence");

    // ═════════════ D — redémarrage (S3-R4) ═════════════
    {
      const proviseur = (await pool.query("SELECT id FROM establishment_roles WHERE upper(role_code) = 'PROVISEUR' AND status = 'active'")).rows[0]?.id;
      check(Boolean(proviseur), "D pré-requis : entrée Proviseur au catalogue");
      if (proviseur) {
        // Contrôle positif : rôle actif, le Super Admin du catalogue ne l'attribue pas lui-même ;
        // l'Admin School A l'attribue s'il le peut (sinon le refus d'après-archivage ne prouve rien).
        const control = await grant(ADMIN_A, U["S3-U9"], "PROVISEUR");
        check(control.status === 200, `D contrôle : octroi du Proviseur actif (reçu ${control.status} ${control.data?.code ?? ""})`);
        if (control.status === 200) expectStatus(await revoke(ADMIN_A, U["S3-U9"], "PROVISEUR"), 200, "D contrôle : révocation du Proviseur");
        expectStatus(await archiveRbac(SUP, proviseur), 200, "D rôle système non protégé et non attribué (Proviseur) : archivage");
        expectGrantRefused(await grant(ADMIN_A, U["S3-U9"], "PROVISEUR"), "D octroi du rôle natif archivé Proviseur");
        const n = (await pool.query(
          "SELECT count(*)::int AS n FROM user_roles WHERE role_key = 'PROVISEUR' AND status = 'active' AND revoked_at IS NULL",
        )).rows[0].n;
        check(n === 0, `D aucun Proviseur actif après l'archivage du rôle (reçu ${n})`);
      }
      const catalog = async () =>
        JSON.stringify((await pool.query("SELECT id, role_code, role_name, status FROM establishment_roles ORDER BY id")).rows);
      const archivedKeys = (await pool.query("SELECT role_code, role_name FROM establishment_roles WHERE status = 'archived'")).rows;
      // S3-FIX-03 — comptes historiques sans affectation (données antérieures à user_roles) :
      // users.role et profile_payload.secondaryRoles seuls, plus des affectations révoquées.
      const H = {};
      const historical = async (code, role, secondaryRoles = []) => {
        const id = (await pool.query(
          `INSERT INTO users (school_id, user_code, first_name, last_name, role, status, email, phone, password_hash,
                              must_change_password, profile_payload)
           VALUES ($1,$2::text,'Fictif',$2::text,$3,'active',$4,$5,'x',FALSE,$6::jsonb) RETURNING id`,
          [S.A.id, code, role, `${code.toLowerCase()}@exemple.invalid`, `+24383009${String(100 + Object.keys(H).length)}`,
            JSON.stringify({ countryCode: "CD", countryScope: "CD", secondaryRoles })],
        )).rows[0].id;
        H[code] = id;
        return id;
      };
      await historical("S3-H1", "Proviseur"); // natif archivé, libellé, rôle principal
      await historical("S3-H2", "PROVISEUR"); // natif archivé, clé, rôle principal
      await historical("S3-H3", "Comptable", ["Proviseur", "PROVISEUR", R4.roleName]); // secondaires archivés
      await historical("S3-H4", R4.roleName); // personnalisé archivé, rôle principal
      await historical("S3-H5", "Comptable", ["Secrétaire"]); // affectations révoquées
      for (const key of ["ACCOUNTANT", "SECRETARY"]) {
        await pool.query(
          `INSERT INTO user_roles (user_id, school_id, role_key, status, revoked_at) VALUES ($1,$2,$3,'revoked',NOW())`,
          [H["S3-H5"], S.A.id, key],
        );
      }
      await historical("S3-H6", "Secrétaire", ["Comptable"]); // contrôle positif : rôles actifs reconstruits
      const historicalIds = Object.values(H).map(String);
      const digestOutsideHistorical = async () =>
        JSON.stringify((await pool.query(
          `SELECT user_id, school_id, role_key, status, revoked_at FROM user_roles WHERE user_id::text <> ALL($1::text[])
           ORDER BY user_id, role_key, status, revoked_at NULLS FIRST`, [historicalIds],
        )).rows);
      const activeKeysOf = async (id) =>
        (await pool.query(
          "SELECT role_key FROM user_roles WHERE user_id = $1 AND status = 'active' AND revoked_at IS NULL ORDER BY role_key", [id],
        )).rows.map((row) => row.role_key);
      const before = { catalog: await catalog(), roles: await digestOutsideHistorical() };
      const primary = (await pool.query("SELECT role FROM users WHERE id = $1", [U["S3-U10"]])).rows[0]?.role;
      await stopChild(child);
      // Démarrage avec un état historique archivé (S3-U10 : rôle principal archivé, encore attribué).
      let restarted = true;
      try {
        await startServer();
      } catch (error) {
        restarted = false;
        check(false, `D redémarrage avec un rôle archivé encore attribué (rôle principal « ${primary} ») : ${String(error?.message ?? error).split("\n").find((line) => /[A-Z_]{8,}/.test(line)) ?? "échec"}`);
      }
      if (!restarted) return;
      check((await catalog()) === before.catalog, "D catalogue identique après redémarrage (aucun rôle recréé ni réactivé)");
      check((await digestOutsideHistorical()) === before.roles, "D affectations identiques après redémarrage (aucune réactivée)");
      {
        // S3-FIX-03 : aucun redémarrage ne recrée une affectation archivée ou révoquée.
        const expected = {
          "S3-H1": [],
          "S3-H2": [],
          "S3-H3": ["ACCOUNTANT"],
          "S3-H4": [],
          "S3-H5": [],
          "S3-H6": ["ACCOUNTANT", "SECRETARY"],
        };
        const why = {
          "S3-H1": "rôle principal natif archivé (libellé)",
          "S3-H2": "rôle principal natif archivé (clé)",
          "S3-H3": "rôles secondaires archivés (natif et personnalisé)",
          "S3-H4": "rôle principal personnalisé archivé",
          "S3-H5": "rôles principal et secondaire révoqués",
          "S3-H6": "contrôle positif : rôles actifs reconstruits",
        };
        for (const [code, keys] of Object.entries(expected)) {
          const got = await activeKeysOf(H[code]);
          check(JSON.stringify(got) === JSON.stringify(keys),
            `D-H ${code} ${why[code]} : affectations actives attendues ${JSON.stringify(keys)}, reçues ${JSON.stringify(got)}`);
        }
        const revokedKept = (await pool.query(
          "SELECT count(*)::int AS n FROM user_roles WHERE user_id = $1 AND status = 'revoked'", [H["S3-H5"]])).rows[0].n;
        check(revokedKept === 2, `D-H S3-H5 historique de révocation conservé (reçu ${revokedKept})`);
      }
      for (const row of archivedKeys) {
        const n = (await pool.query(
          `SELECT count(*)::int AS n FROM user_roles WHERE status = 'active' AND revoked_at IS NULL AND role_key <> 'TEACHER'
             AND somafrik_normalize_role_code(role_key) IN (somafrik_normalize_role_code($1), somafrik_normalize_role_code($2))
             AND NOT EXISTS (SELECT 1 FROM establishment_roles er WHERE er.status = 'active'
               AND somafrik_normalize_role_code(er.role_code) = somafrik_normalize_role_code(user_roles.role_key))`,
          [row.role_code, row.role_name],
        )).rows[0].n;
        if (row.role_code !== R4.roleKey && row.role_code.toLowerCase() !== String(R4.roleKey).toLowerCase()) {
          check(n === 0, `D après redémarrage : aucune affectation active du rôle archivé « ${row.role_name} » (reçu ${n})`);
        }
      }
      const index = (await pool.query(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_user_roles_active_normalized_key'",
      )).rows[0]?.indexdef ?? "";
      check(/somafrik_normalize_role_code\(role_key\)/.test(index) && /status = 'active'/.test(index) && /revoked_at IS NULL/.test(index),
        `D index partiel des affectations actives présent (reçu ${index || "absent"})`);
      check(!(await reads(u3)), "D session ouverte avant le redémarrage : toujours aucun droit du rôle archivé");
      {
        // S3-U10 : seul rôle archivé ; démarrage sans réaccord. Connexion refusée ou session sans droit.
        const r = await http("/backoffice/login", { method: "POST", body: { identifier: "S3-U10", password: SECRET, schoolCode: S.A.login_code } });
        check(r.status !== 200 || !(await reads(r.data.accessToken)),
          `D S3-U10 (rôle principal archivé) : aucun droit après redémarrage (connexion ${r.status})`);
      }
      check(!(await reads(await login("S3-U3", "A"))), "D nouvelle session après redémarrage : aucun droit du rôle archivé");
    }
    ok("D redémarrage");

    // ═════════════ E — état historique : révocation d'un rôle déjà archivé ═════════════
    {
      // Un rôle archivé encore attribué (archivé avant S3) doit pouvoir être retiré explicitement
      // (arbitrage CTO : dérogation S1 ciblée), par une autorité habilitée seulement.
      const before = await userRolesDigest();
      expectStatus(await revoke(ADMIN_B, U["S3-U3"], R4.roleName), [403, 404], "E Admin School B : révocation dans A refusée");
      const accountant = await login("S3-U9", "A");
      expectStatus(await revoke(accountant, U["S3-U3"], R4.roleName), 403, "E Comptable sans droit de révocation : refusé");
      expectStatus(await revoke(ADMIN_A, U["S3-U9"], R4.roleName), 404, "E rôle archivé non détenu par la cible", "ROLE_NOT_GRANTED");
      check((await userRolesDigest()) === before, "E aucune affectation modifiée par les refus");
      const revoked = await revoke(ADMIN_A, U["S3-U3"], R4.roleName);
      expectStatus(revoked, 200, "E révocation d'un rôle archivé encore attribué (S3-U3)");
      const n = await activeAssignments(R4);
      check(revoked.status !== 200 || n === 1, `E seule l'affectation de S3-U10 subsiste (reçu ${n})`);
    }
    ok("E révocation d'un état historique");

    // ═════════════ F — rôle inconnu, ambigu, catalogue illisible (S3-FIX-01 / S3-FIX-02) ═════════════
    {
      const grantColumns = (await pool.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'role_module_permissions' AND column_name NOT IN ('id', 'role_key')
         ORDER BY ordinal_position`,
      )).rows.map((row) => `"${row.column_name}"`);
      // Droits copiés d'un rôle reconnu : seule différence, la clé n'a pas d'entrée au catalogue.
      const copyGrants = async (fromKey, toKey) => {
        const cols = grantColumns.join(", ");
        await pool.query(
          `INSERT INTO role_module_permissions (role_key, ${cols}) SELECT $2, ${cols} FROM role_module_permissions WHERE role_key = $1`,
          [fromKey, toKey],
        );
      };
      // F-1 rôle inconnu : affectation active et droits Élèves:READ, aucune entrée au catalogue.
      const R7 = await createRole("Agent S3 sept");
      const ghostKey = "AGENT_S3_FANTOME";
      await copyGrants(R7.roleKey, ghostKey);
      await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`,
        [U["S3-F1"], S.A.id, ghostKey]);
      const f1 = await login("S3-F1", "A");
      check(!(await reads(f1)), "F-1 rôle inconnu du catalogue : aucun droit (lecture des élèves)");
      check(!(await effectiveReads(f1)), "F-1 rôle inconnu du catalogue : permissions effectives sans Élèves:READ");
      // Contrôle : les mêmes droits sous une clé reconnue sont bien conférés.
      expectStatus(await grant(ADMIN_A, U["S3-F1"], R7.roleName), 200, "F-1 contrôle : octroi du rôle reconnu");
      check(await reads(f1), "F-1 contrôle : rôle reconnu, mêmes droits : lecture accordée");
      expectStatus(await revoke(ADMIN_A, U["S3-F1"], R7.roleName), 200, "F-1 contrôle : révocation");

      // F-2 rôle ambigu : deux entrées actives désignent la même clé.
      const R8 = await createRole("Agent S3 huit");
      expectStatus(await grant(ADMIN_A, U["S3-F2"], R8.roleName), 200, "F-2 octroi de « Agent S3 huit »");
      const f2 = await login("S3-F2", "A");
      check(await reads(f2), "F-2 pré-requis : rôle reconnu, lecture accordée");
      const twin = (await pool.query(
        `INSERT INTO establishment_roles (role_code, role_name, scope, status, school_assignable)
         VALUES ('agent_s3_huit_doublon', 'Agent-S3 Huit', 'school', 'active', TRUE) RETURNING id`,
      )).rows[0].id;
      check(!(await reads(f2)), "F-2 rôle ambigu (deux entrées actives) : aucun droit, session ouverte comprise");
      check(!(await effectiveReads(f2)), "F-2 rôle ambigu : permissions effectives sans Élèves:READ");
      await pool.query("DELETE FROM establishment_roles WHERE id = $1", [twin]);
      check(await reads(f2), "F-2 contrôle : ambiguïté levée, droits rétablis");

      // F-3 catalogue illisible : aucun rôle archivable n'obtient de droit ; rôles protégés : contrat propre.
      const t1 = await login("S3-T1", "A");
      const permissionsOf = async (token) => {
        const r = await http("/auth/effective-permissions", { token });
        return { status: r.status, permissions: r.data?.permissions ?? [] };
      };
      const teacherBefore = await permissionsOf(t1);
      const adminBefore = await permissionsOf(ADMIN_A);
      check(teacherBefore.status === 200 && teacherBefore.permissions.length > 0, "F-3 pré-requis : l'Enseignant a des droits");
      check(adminBefore.permissions.includes("Élèves:READ"), "F-3 pré-requis : l'Admin School lit les élèves");
      await pool.query("ALTER TABLE establishment_roles RENAME TO establishment_roles_s3_illisible");
      try {
        const teacher = await permissionsOf(t1);
        check(teacher.permissions.length === 0, `F-3 catalogue illisible : Enseignant sans aucun droit (reçu ${teacher.status}, ${teacher.permissions.length} droit(s))`);
        check(!(await reads(f2)), "F-3 catalogue illisible : rôle personnalisé sans droit");
        const admin = await permissionsOf(ADMIN_A);
        check(admin.status === 200 && admin.permissions.includes("Élèves:READ"),
          `F-3 catalogue illisible : rôle système protégé (Admin School) conservé (reçu ${admin.status}, ${admin.permissions.length} droit(s))`);
        check(await reads(ADMIN_A), "F-3 catalogue illisible : l'Admin School lit les élèves");
      } finally {
        await pool.query("ALTER TABLE establishment_roles_s3_illisible RENAME TO establishment_roles");
      }
      const teacherAfter = await permissionsOf(t1);
      check(JSON.stringify([...teacherAfter.permissions].sort()) === JSON.stringify([...teacherBefore.permissions].sort()),
        "F-3 catalogue de nouveau lisible : droits de l'Enseignant rétablis à l'identique");
    }
    ok("F rôle inconnu, ambigu, catalogue illisible");
  } finally {
    await stopChild(child);
    await pool.end().catch(() => {});
    await repo.close?.().catch?.(() => {});
    await dropFixture(fixture).catch((error) => console.error(String(error?.message ?? error)));
  }
}

const { test } = require("node:test");
test("RBAC-PROFILS-01 S3 — archivage et révocation des rôles (HTTP réel, PostgreSQL jetable)", { timeout: 600000 }, async () => {
  await main();
  if (REPRO) {
    console.log(`RBAC-PROFILS-01 S3 REPRO : ${defects.length} écart(s)`);
    for (const label of defects) console.log(`  ✗ ${label}`);
    console.log(`  ✓ ${passed.length} groupe(s) sans écart bloquant`);
  }
});
