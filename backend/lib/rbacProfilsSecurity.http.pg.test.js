"use strict";

/**
 * RBAC-PROFILS-01 — base de sécurité HTTP sur PostgreSQL jetable (S1, puis S2, S3, C1, A1, A2).
 *
 * S1 — délégation contrôlée (arbitrage CTO D4) : droits effectifs du rôle cible ⊆ droits
 * effectifs de l'acteur, dans l'établissement cible ; sinon 403 PRIVILEGE_ESCALATION et
 * aucune écriture métier. Rejoue D-3..D-8, G-10..G-13, V-1/V-2 (audit PR0 #1234).
 *
 * Base : protections validées en PR0 (docs/audits/rbac-profils-01/repro/benchGuard.js),
 * adaptées au cluster de test vérifié par scripts/backend-test-baseline.js :
 *  1. hors connexion : garde produit (loopback, pas de fournisseur, pas de production),
 *     hôte loopback strict, URL de maintenance `postgres`, identifiant système déclaré
 *     (SOMAFRIK_TEST_DISPOSABLE_CLUSTER_SYSTEM_IDENTIFIER, posé par la baseline) ;
 *  2. identité du serveur en lecture seule : system_identifier égal, pas de réplication,
 *     adresse serveur loopback ou privée ;
 *  3. base FIXTURE neuve à nonce unique, refus si elle existe, commentaire marqueur ;
 *  4. nettoyage : uniquement cette fixture (nom + marqueur), identité revérifiée, DROP sans FORCE.
 * Aucun DROP SCHEMA, aucune base existante réutilisée. Aucun jeton ni secret journalisé :
 * secrets générés à l'exécution.
 *
 * Aucun SKIP : sans base jetable déclarée, le banc ÉCHOUE.
 * RBAC_PROFILS_S1_REPRO=1 : relevé de tous les écarts sans arrêt (preuve RED sur la base).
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
const FIXTURE_PREFIX = "somafrik_rbac_profils_sec_";
const MARKER_PREFIX = "rbac-profils-01:security:";
const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const JWT_SECRET = crypto.randomBytes(32).toString("hex");
const SECRET = `Rbac-S1-${crypto.randomBytes(6).toString("hex")}!`;
const PIN = String(100000 + crypto.randomInt(800000));
const REPRO = process.env.RBAC_PROFILS_S1_REPRO === "1";

// ───────────────────────────── garde base jetable ─────────────────────────────

class BenchRefused extends Error {
  constructor(code, reason) {
    super(`Banc RBAC-PROFILS-01 sécurité refusé [${code}] : ${reason}`);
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
    A: await school(cd, "CD-2026-0991", "SXA", "Institut Délégation A"),
    B: await school(cd, "CD-2026-0992", "SXB", "Institut Délégation B"),
    C: await school(bi, "BI-2026-0993", "SXC", "Institut Délégation C"),
  };
  const passwordHash = hashSecret(SECRET);
  const pinHash = hashSecret(PIN);
  const U = {};
  const user = async (code, schoolKey, roleKeys, { status = "active", countryCode } = {}) => {
    const schoolId = schoolKey ? S[schoolKey].id : null;
    const cc = countryCode ?? (schoolKey === "C" ? "BI" : "CD");
    const id = (
      await pool.query(
        `INSERT INTO users (school_id, user_code, first_name, last_name, role, status,
                            password_hash, pin_hash, must_change_password, profile_payload)
         VALUES ($1,$2::text,'Fictif',$2::text,$3,$4,$5,$6,FALSE,$7::jsonb) RETURNING id`,
        [schoolId, code, roleKeys[0] ?? null, status, passwordHash, pinHash, JSON.stringify({ countryCode: cc, countryScope: cc })],
      )
    ).rows[0].id;
    for (const key of roleKeys) {
      await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [id, schoolId, key]);
    }
    U[code] = id;
    return id;
  };
  await user("SX-SUPER", null, ["SUPER_ADMIN"]);
  await user("SX-PAYS-CD", null, ["COUNTRY_ADMIN"], { countryCode: "CD" });
  await user("SX-PAYS-BI", null, ["COUNTRY_ADMIN"], { countryCode: "BI" });
  for (const k of ["A", "B", "C"]) {
    await user(`SX-ADMIN-${k}`, k, ["SCHOOL_ADMIN"]);
    await user(`SX-DIR-${k}`, k, ["PRINCIPAL"]);
  }
  await user("SX-SEC-A", "A", ["SECRETARY"]);
  await user("SX-SEC2-A", "A", ["SECRETARY"]);
  await user("SX-TEACHER-A", "A", ["TEACHER"]);
  await user("SX-PROV-A", "A", ["PROVISEUR"]);
  await user("SX-PROV-SUSP-A", "A", ["PROVISEUR"], { status: "suspended" });
  await user("SX-TEACHER-SUSP-A", "A", ["TEACHER"], { status: "suspended" });
  // Cibles sans rôle (une par scénario d'attribution).
  for (const tag of ["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12", "T13", "T14", "T15", "T16", "T17", "T18", "T19", "T20"]) {
    await user(`SX-${tag}-A`, "A", []);
  }
  await user("SX-T1-B", "B", []);
  await user("SX-T1-C", "C", []);
  const yearA = (
    await pool.query(
      `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
       VALUES ($1,'2026-2027','2026-09-01','2027-08-31',TRUE,'open') RETURNING id`,
      [S.A.id],
    )
  ).rows[0].id;
  return { S, U, yearA };
}

/** Empreinte des tables d'autorisation et d'identité (toute écriture la change). */
async function fingerprint(pool) {
  const tables = ["users", "user_roles", "role_module_permissions", "establishment_roles", "academic_years", "teachers", "evaluations"];
  const out = {};
  for (const table of tables) {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS h FROM ${table} t`,
    );
    out[table] = `${rows[0].n}:${rows[0].h}`;
  }
  return out;
}

async function auditCount(pool, action) {
  const { rows } = await pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE action = $1", [action]);
  return rows[0].n;
}

// ───────────────────────────── scénarios ─────────────────────────────

async function main() {
  const fixture = await createFixture();
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(fixture.url);
  const pool = new Pool({ connectionString: fixture.url, max: 6 });
  let child = null;
  try {
    await repo.init();
    const { S, U, yearA } = await seed(pool);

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

    const code = (k) => S[k].login_code;
    const login = async (identifier, schoolKey) => {
      const r = await http("/backoffice/login", {
        method: "POST",
        body: { identifier, password: SECRET, ...(schoolKey ? { schoolCode: code(schoolKey) } : {}) },
      });
      assert.equal(r.status, 200, `connexion ${identifier} : ${r.status}`);
      return r.data.accessToken;
    };
    const grant = (token, userId, role) => http(`/backoffice/users/${userId}/roles/grant`, { method: "POST", token, body: { role } });
    const revoke = (token, userId, role) => http(`/backoffice/users/${userId}/roles/revoke`, { method: "POST", token, body: { role } });
    const activeRoles = async (userId) =>
      (await pool.query(`SELECT role_key FROM user_roles WHERE user_id = $1 AND status = 'active' AND revoked_at IS NULL ORDER BY 1`, [userId])).rows.map(
        (r) => r.role_key,
      );
    const effective = async (token) => (await http("/auth/effective-permissions", { token })).data ?? {};

    /** Refus D4 : 403 PRIVILEGE_ESCALATION, aucune écriture, refus journalisé hors transaction. */
    const expectEscalationRefused = async (label, call, { reason, excess } = {}) => {
      const before = await fingerprint(pool);
      const auditBefore = await auditCount(pool, "delegation_refused");
      const response = await call();
      const after = await fingerprint(pool);
      const auditAfter = await auditCount(pool, "delegation_refused");
      expectStatus(response, 403, label, "PRIVILEGE_ESCALATION");
      if (reason) check(response.data?.details?.reason === reason, `${label} : motif ${reason} (reçu ${response.data?.details?.reason})`);
      for (const token of excess ?? []) {
        const listed = (response.data?.details?.excess ?? []).map((entry) => entry.permission);
        check(listed.includes(token), `${label} : excédent ${token} attendu (reçu ${listed.join(", ")})`);
      }
      for (const table of Object.keys(before)) {
        check(before[table] === after[table], `${label} : aucune écriture sur ${table}`);
      }
      check(auditAfter === auditBefore + 1, `${label} : refus journalisé (survit au rollback)`);
      return response;
    };
    const expectRefusedNoWrite = async (label, call, status, errorCode) => {
      const before = await fingerprint(pool);
      const response = await call();
      const after = await fingerprint(pool);
      expectStatus(response, status, label, errorCode);
      for (const table of Object.keys(before)) check(before[table] === after[table], `${label} : aucune écriture sur ${table}`);
      return response;
    };

    const SUP = await login("SX-SUPER");
    const PAYS_CD = await login("SX-PAYS-CD");
    const PAYS_BI = await login("SX-PAYS-BI");
    const ADA = await login("SX-ADMIN-A", "A");
    const ADC = await login("SX-ADMIN-C", "C");
    const ADB = await login("SX-ADMIN-B", "B");
    const DIR = await login("SX-DIR-A", "A");
    const DIRB = await login("SX-DIR-B", "B");
    const DIRC = await login("SX-DIR-C", "C");
    const SEC = await login("SX-SEC-A", "A");
    const SEC2 = await login("SX-SEC2-A", "A");
    const PROV = await login("SX-PROV-A", "A");

    // ── D-3 / D-4 / V-1 / V-2 : droits propres (inchangés) ──
    const yearBody = { name: "2026-2027 (S1)" };
    expectStatus(await http(`/v2/academic-years/${yearA}`, { method: "PATCH", token: DIR, body: yearBody }), 403, "D-3 Directeur : année académique", "PERMISSION_DENIED");
    expectStatus(await http(`/v2/academic-years/${yearA}`, { method: "PATCH", token: SEC, body: yearBody }), 403, "D-4 Secrétaire : année académique", "PERMISSION_DENIED");
    expectStatus(await http(`/v2/academic-years/${yearA}`, { method: "PATCH", token: PROV, body: { name: "2026-2027 (Proviseur)" } }), 200, "V-1 Proviseur seul : année académique");
    expectStatus(
      await http("/backoffice/users", { method: "POST", token: PROV, body: { firstName: "V2", lastName: "Refus", email: "v2.refus@exemple.invalid" } }),
      403,
      "V-2 Proviseur seul : création d'utilisateur",
      "PERMISSION_DENIED",
    );
    ok("D-3, D-4, V-1, V-2 : droits propres inchangés");

    // ── S1-01 / G-10 / D-5..D-8 : le Directeur ne délègue pas au-delà de ses droits ──
    const dirEff = await effective(DIR);
    check(!(dirEff.permissions ?? []).includes("Années Académiques:UPDATE"), "D-6 Directeur sans Années Académiques:UPDATE");
    await expectEscalationRefused("S1-01 / G-10 / D-5 Directeur attribue PROVISEUR", () => grant(DIR, U["SX-SEC-A"], "PROVISEUR"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Années Académiques:UPDATE"],
    });
    check((await activeRoles(U["SX-SEC-A"])).join(",") === "SECRETARY", "S1-01 Secrétaire : rôles inchangés");
    const SECAFTER = await login("SX-SEC-A", "A");
    const secEff = await effective(SECAFTER);
    check(!(secEff.permissions ?? []).includes("Années Académiques:UPDATE"), "D-6 Secrétaire : aucun droit excédentaire obtenu");
    expectStatus(await http(`/v2/academic-years/${yearA}`, { method: "PATCH", token: SECAFTER, body: yearBody }), 403, "D-7 Secrétaire : année académique toujours refusée", "PERMISSION_DENIED");
    const yearRow = (await pool.query("SELECT name FROM academic_years WHERE id = $1", [yearA])).rows[0];
    check(yearRow.name === "2026-2027 (Proviseur)", `D-8 année académique non modifiée par la Secrétaire (${yearRow.name})`);
    for (const [target, role] of [["SX-T1-A", "PREFET_ETUDES"], ["SX-T2-A", "SECRETARY"], ["SX-T3-A", "ACCOUNTANT"], ["SX-T4-A", "SCHOOL_ADMIN"]]) {
      if (role === "SCHOOL_ADMIN") {
        await expectRefusedNoWrite(`G-11 Directeur attribue ${role}`, () => grant(DIR, U[target], role), 403, "PLATFORM_ROLE_FORBIDDEN");
      } else {
        await expectEscalationRefused(`S1-01 Directeur attribue ${role}`, () => grant(DIR, U[target], role), { reason: "EXCEEDS_ACTOR" });
      }
    }
    ok("S1-01 / G-10 / G-11 / D-5..D-8 : délégation excédentaire refusée, aucune écriture, refus journalisé");

    // ── S1-02 : création directe avec un rôle supérieur ──
    await expectRefusedNoWrite(
      "S1-02 création avec rôle",
      () => http("/backoffice/users", { method: "POST", token: DIR, body: { firstName: "S1", lastName: "Deux", email: "s1.deux@exemple.invalid", role: "PROVISEUR" } }),
      400,
      "ROLE_NOT_ALLOWED_ON_CREATE",
    );
    await expectRefusedNoWrite(
      "S1-02 provisionnement PROVISEUR par le Directeur",
      () =>
        http("/backoffice/users/provision", {
          method: "POST",
          token: DIR,
          body: { firstName: "S1", lastName: "Prov", email: "s1.prov@exemple.invalid", roleKey: "PROVISEUR", schoolCode: S.A.school_code, countryCode: "CD", temporaryPassword: SECRET },
        }),
      403,
    );
    const created = await http("/backoffice/users", { method: "POST", token: DIR, body: { firstName: "S1", lastName: "Chaine", email: "s1.chaine@exemple.invalid" } });
    expectStatus(created, 201, "S1-02 création sans rôle (autorisée)");
    await expectEscalationRefused("S1-02 création puis attribution PROVISEUR", () => grant(DIR, created.data.id, "PROVISEUR"), { reason: "EXCEEDS_ACTOR" });
    check((await activeRoles(created.data.id)).length === 0, "S1-02 compte créé : aucun rôle");
    ok("S1-02 création directe : aucun rôle supérieur obtenu");

    // ── S1-03 : PATCH / provisionnement / réactivation ──
    for (const body of [{ role: "PROVISEUR" }, { roles: ["PROVISEUR"] }, { secondaryRoles: ["PROVISEUR"] }, { permissions: ["Années Académiques:UPDATE"] }]) {
      const r = await expectRefusedNoWrite(`S1-03 PATCH ${Object.keys(body)[0]}`, () => http(`/backoffice/users/${U["SX-T5-A"]}`, { method: "PATCH", token: DIR, body }), [400, 403]);
      void r;
    }
    await expectEscalationRefused(
      "S1-03 réactivation d'un Proviseur suspendu par le Directeur",
      () => http(`/backoffice/users/${U["SX-PROV-SUSP-A"]}`, { method: "PATCH", token: DIR, body: { status: "Actif" } }),
      { reason: "EXCEEDS_ACTOR" },
    );
    check((await pool.query("SELECT status FROM users WHERE id = $1", [U["SX-PROV-SUSP-A"]])).rows[0].status === "suspended", "S1-03 Proviseur toujours suspendu");
    expectStatus(await http(`/backoffice/users/${U["SX-TEACHER-SUSP-A"]}`, { method: "PATCH", token: DIR, body: { status: "Actif" } }), 200, "S1-03 réactivation d'un Enseignant (couvert)");
    expectStatus(await http(`/backoffice/users/${U["SX-PROV-SUSP-A"]}`, { method: "PATCH", token: ADA, body: { status: "Actif" } }), 200, "S1-03 réactivation du Proviseur par l'Admin School");
    expectStatus(
      await http(`/backoffice/users/${U["SX-T6-A"]}/reassign-school`, { method: "POST", token: DIR, body: { schoolCode: S.B.school_code } }),
      403,
      "S1-03 réaffectation d'établissement par le Directeur",
    );
    ok("S1-03 PATCH, provisionnement, réactivation, réaffectation : aucun contournement");

    // ── S1-04 : rôles couverts ──
    expectStatus(await grant(DIR, U["SX-T7-A"], "TEACHER"), 200, "S1-04 Directeur attribue TEACHER");
    expectStatus(await grant(DIR, U["SX-T8-A"], "SUPERVISOR"), 200, "S1-04 Directeur attribue SUPERVISOR");
    check((await activeRoles(U["SX-T7-A"])).includes("TEACHER"), "S1-04 TEACHER persisté");
    const teacherCreated = await http("/backoffice/users/create-teacher", {
      method: "POST",
      token: DIR,
      body: { firstName: "S1", lastName: "Enseignant", email: "s1.enseignant@exemple.invalid", phone: "+243810000991" },
    });
    expectStatus(teacherCreated, 201, "S1-04 création d'enseignant par le Directeur");
    ok("S1-04 attribution d'un rôle couvert : succès");

    // ── S1-05 / G-12 : auto-attribution ──
    await expectRefusedNoWrite("S1-05 / G-12 auto-attribution PROVISEUR", () => grant(DIR, U["SX-DIR-A"], "PROVISEUR"), 403, "AUTO_GRANT_FORBIDDEN");
    await expectRefusedNoWrite("S1-05 auto-attribution TEACHER", () => grant(DIR, U["SX-DIR-A"], "TEACHER"), 403, "AUTO_GRANT_FORBIDDEN");
    await expectRefusedNoWrite("S1-05 auto-retrait", () => revoke(DIR, U["SX-DIR-A"], "PRINCIPAL"), 403, "AUTO_GRANT_FORBIDDEN");
    ok("S1-05 auto-attribution : 403");

    // ── S1-06 / S1-07 : inter-établissements, inter-pays ──
    await expectRefusedNoWrite("S1-06 Directeur B attribue dans A", () => grant(DIRB, U["SX-T9-A"], "TEACHER"), 403, "TENANT_MISMATCH");
    await expectRefusedNoWrite("S1-06 Directeur A attribue dans B", () => grant(DIR, U["SX-T1-B"], "TEACHER"), 403, "TENANT_MISMATCH");
    await expectRefusedNoWrite("S1-07 / X-12 Admin School C (BI) attribue dans A (CD)", () => grant(ADC, U["SX-T9-A"], "ACCOUNTANT"), 403, "TENANT_MISMATCH");
    await expectRefusedNoWrite(
      "S1-07 Admin Pays BI provisionne SCHOOL_ADMIN dans une école CD",
      () =>
        http("/backoffice/users/provision", {
          method: "POST",
          token: PAYS_BI,
          body: { firstName: "S1", lastName: "Pays", email: "s1.paysbi@exemple.invalid", roleKey: "SCHOOL_ADMIN", schoolCode: S.A.school_code, countryCode: "CD", temporaryPassword: SECRET },
        }),
      403,
    );
    ok("S1-06 / S1-07 isolation établissement et pays");

    // ── S1-08 : rôle inconnu, archivé ou ambigu ──
    await expectRefusedNoWrite("S1-08 rôle inconnu", () => grant(ADA, U["SX-T10-A"], "ROLE_INEXISTANT_S1"), 400, "ROLE_UNKNOWN");
    const ambiguous1 = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName: "Ambigu S1", roleCode: "AMBIGU_S1_CODE", permissions: ["Élèves:READ"] } });
    const ambiguous2 = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName: "Ambigu S1 Code", roleCode: "AMBIGU_S1_AUTRE", permissions: ["Élèves:READ"] } });
    expectStatus(ambiguous1, [200, 201], "S1-08 préparation rôle 1");
    expectStatus(ambiguous2, [200, 201], "S1-08 préparation rôle 2");
    await expectEscalationRefused("S1-08 clé ambiguë (code de l'un = nom canonique de l'autre)", () => grant(ADA, U["SX-T10-A"], "AMBIGU_S1_CODE"), {
      reason: "TARGET_UNRESOLVED",
    });
    const archived = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName: "Archive S1", permissions: ["Élèves:READ"] } });
    expectStatus(await http(`/backoffice/rbac/roles/${archived.data?.id}/archive`, { method: "POST", token: SUP, body: {} }), [200, 204], "S1-08 archivage");
    await expectRefusedNoWrite("S1-08 rôle archivé", () => grant(ADA, U["SX-T10-A"], "Archive S1"), [404, 409]);
    ok("S1-08 rôle inconnu, archivé ou ambigu : refusé");

    // ── S1-09 : matrice ──
    for (const [label, call] of [
      ["S1-09 Directeur PATCH matrice", () => http("/backoffice/rbac/permissions", { method: "PATCH", token: DIR, body: { roleKey: "TEACHER", scopeType: "school", schoolId: S.A.id, grants: [{ moduleKey: "academic_years", canRead: true, canUpdate: true }] } })],
      ["S1-09 Admin School PATCH matrice", () => http("/backoffice/rbac/permissions", { method: "PATCH", token: ADA, body: { roleKey: "TEACHER", scopeType: "school", schoolId: S.A.id, grants: [{ moduleKey: "academic_years", canRead: true, canUpdate: true }] } })],
      ["S1-09 Admin School reset matrice", () => http("/backoffice/rbac/permissions/reset", { method: "POST", token: ADA, body: { roleKey: "SCHOOL_ADMIN", scopeType: "school", schoolId: S.A.id } })],
      ["S1-09 Admin School crée un rôle", () => http("/backoffice/rbac/roles", { method: "POST", token: ADA, body: { roleName: "Rôle S1 interdit", permissions: ["Années Académiques:UPDATE"] } })],
      ["S1-09 Directeur PUT role-permissions", () => http("/backoffice/role-permissions", { method: "PUT", token: DIR, body: {} })],
    ]) {
      await expectRefusedNoWrite(label, call, 403);
    }
    // Élargissement d'un rôle cible par la matrice (Superadmin) : la délégation suit la matrice.
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: "SUPERVISOR", scopeType: "school", schoolId: S.A.id, grants: [{ moduleKey: "academic_years", canRead: true, canUpdate: true }] },
      }),
      200,
      "S1-09 Superadmin élargit SUPERVISOR dans A",
    );
    await expectEscalationRefused("S1-09 Directeur attribue SUPERVISOR élargi", () => grant(DIR, U["SX-T11-A"], "SUPERVISOR"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Années Académiques:UPDATE"],
    });
    expectStatus(await grant(ADA, U["SX-T11-A"], "SUPERVISOR"), 200, "S1-09 Admin School attribue SUPERVISOR élargi (couvert)");
    ok("S1-09 matrice : réservée au Superadmin, aucune délégation au-delà de la matrice effective");

    // ── S1-10 : surcharges établissement et pays retirant un droit à l'acteur ──
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: "PRINCIPAL", scopeType: "school", schoolId: S.B.id, grants: [{ moduleKey: "grades", canRead: false, canCreate: false, canUpdate: false, canDelete: false }] },
      }),
      200,
      "S1-10 surcharge établissement B : PRINCIPAL sans Notes",
    );
    const t1B2 = await pool.query(
      `INSERT INTO users (school_id, user_code, first_name, last_name, status, password_hash, must_change_password, profile_payload)
       VALUES ($1,'SX-T2-B','Fictif','SX-T2-B','active',$2,FALSE,'{"countryCode":"CD"}'::jsonb) RETURNING id`,
      [S.B.id, hashSecret(SECRET)],
    );
    await expectEscalationRefused("S1-10 Directeur B attribue TEACHER (Notes retirées en B)", () => grant(DIRB, t1B2.rows[0].id, "TEACHER"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Notes:READ"],
    });
    expectStatus(await grant(DIR, U["SX-T12-A"], "TEACHER"), 200, "S1-10 surcharge limitée à B : Directeur A attribue TEACHER");
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: "PRINCIPAL", scopeType: "country", countryCode: "BI", grants: [{ moduleKey: "attendance", canRead: false, canCreate: false, canUpdate: false, canDelete: false }] },
      }),
      200,
      "S1-10 surcharge pays BI : PRINCIPAL sans Présences",
    );
    await expectEscalationRefused("S1-10 Directeur C (BI) attribue SUPERVISOR (Présences retirées en BI)", () => grant(DIRC, U["SX-T1-C"], "SUPERVISOR"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Présences:READ"],
    });
    ok("S1-10 surcharges établissement et pays : prises en compte, refus si dépassement");

    // ── S1-11 : rôles natifs et personnalisés, même contrôle ──
    const censeur = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName: "Censeur S1", permissions: ["Élèves:READ", "Classes:READ"] } });
    expectStatus(censeur, [200, 201], "S1-11 création Censeur S1");
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: censeur.data?.roleCode, scopeType: "global", grants: [{ moduleKey: "students", canRead: true }, { moduleKey: "classes", canRead: true }] },
      }),
      200,
      "S1-11 matrice Censeur S1",
    );
    const intendant = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName: "Intendant S1", permissions: ["Années Académiques:UPDATE", "Années Académiques:READ"] } });
    expectStatus(intendant, [200, 201], "S1-11 création Intendant S1");
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: intendant.data?.roleCode, scopeType: "global", grants: [{ moduleKey: "academic_years", canRead: true, canUpdate: true }] },
      }),
      200,
      "S1-11 matrice Intendant S1",
    );
    expectStatus(await grant(DIR, U["SX-T13-A"], "Censeur S1"), 200, "S1-11 Directeur attribue un rôle personnalisé couvert");
    await expectEscalationRefused("S1-11 Directeur attribue un rôle personnalisé excédentaire", () => grant(DIR, U["SX-T14-A"], "Intendant S1"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Années Académiques:UPDATE"],
    });
    expectStatus(await grant(ADA, U["SX-T14-A"], "Intendant S1"), 200, "S1-11 Admin School attribue Intendant S1 (couvert)");
    ok("S1-11 rôles natifs et personnalisés : même contrôle");

    // ── S1-12 : révocation au-delà de son autorité ──
    await expectEscalationRefused("S1-12 Directeur retire PROVISEUR", () => revoke(DIR, U["SX-PROV-A"], "PROVISEUR"), { reason: "EXCEEDS_ACTOR" });
    check((await activeRoles(U["SX-PROV-A"])).includes("PROVISEUR"), "S1-12 Proviseur conserve son rôle");
    ok("S1-12 refus : aucune écriture (users, user_roles, matrices, données métier), audit conservé");

    // ── S1-13 : concurrence ──
    // (a) retrait du rôle de l'acteur pendant son attribution : la décision relit l'état validé.
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [U["SX-DIR-A"]]);
      let settled = false;
      const pending = grant(DIR, U["SX-T15-A"], "TEACHER").then((r) => {
        settled = true;
        return r;
      });
      let waiting = false;
      for (let i = 0; i < 40 && !waiting; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const w = await pool.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1`,
          [(await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid],
        );
        waiting = w.rows[0].n > 0;
      }
      check(waiting && !settled, "S1-13a attribution en attente du verrou de l'acteur");
      await holder.query("UPDATE user_roles SET status = 'revoked', revoked_at = NOW() WHERE user_id = $1 AND role_key = 'PRINCIPAL'", [U["SX-DIR-A"]]);
      await holder.query("COMMIT");
      const response = await pending;
      expectStatus(response, 403, "S1-13a attribution après retrait concurrent du rôle de l'acteur", "PRIVILEGE_ESCALATION");
      check((await activeRoles(U["SX-T15-A"])).length === 0, "S1-13a aucune attribution persistée");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
    await pool.query("UPDATE user_roles SET status = 'active', revoked_at = NULL WHERE user_id = $1 AND role_key = 'PRINCIPAL'", [U["SX-DIR-A"]]);
    // (b) écriture de matrice concurrente (verrou exclusif de portée, comme PATCH matrice).
    const DIR2 = await login("SX-DIR-A", "A");
    const matrixHolder = await pool.connect();
    try {
      await matrixHolder.query("BEGIN");
      const { functionalRbacScopeLockKey } = require("./functionalRbacManagement");
      const key = functionalRbacScopeLockKey({ roleKey: "TEACHER", scopeType: "school", countryId: S.A.country_id, schoolId: S.A.id });
      await matrixHolder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 88224601))", [key]);
      let settled = false;
      const pending = grant(DIR2, U["SX-T16-A"], "TEACHER").then((r) => {
        settled = true;
        return r;
      });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      check(!settled, "S1-13b attribution en attente de l'écriture de matrice");
      await matrixHolder.query(
        `INSERT INTO role_module_permissions (role_key, scope_type, country_id, school_id, module_key, can_create, can_read, can_update, can_delete, status, created_by, updated_by)
         VALUES ('TEACHER','school',$1,$2,'academic_years',FALSE,TRUE,TRUE,FALSE,'active','s1-concurrence','s1-concurrence')`,
        [S.A.country_id, S.A.id],
      );
      await matrixHolder.query("COMMIT");
      const response = await pending;
      expectStatus(response, 403, "S1-13b attribution après élargissement concurrent de la matrice", "PRIVILEGE_ESCALATION");
      check((await activeRoles(U["SX-T16-A"])).length === 0, "S1-13b aucune attribution persistée");
    } finally {
      await matrixHolder.query("ROLLBACK").catch(() => {});
      matrixHolder.release();
    }
    ok("S1-13 concurrence : aucune décision périmée");

    // ── S1-14 : catalogue attribuable cohérent avec l'écriture ──
    const catalogueDir = await http("/backoffice/users/assignable-roles", { token: DIR2 });
    expectStatus(catalogueDir, 200, "S1-14 catalogue Directeur");
    const dirKeys = new Set((catalogueDir.data?.roles ?? []).map((r) => r.roleKey));
    check(dirKeys.has("CENSEUR_S1"), "S1-14 catalogue Directeur contient CENSEUR_S1");
    // SUPERVISOR (S1-09) et TEACHER (S1-13b) ont été élargis dans A : ils sortent du catalogue.
    for (const key of ["PROVISEUR", "PREFET_ETUDES", "SECRETARY", "ACCOUNTANT", "SCHOOL_ADMIN", "INTENDANT_S1", "SUPERVISOR", "TEACHER"]) {
      check(!dirKeys.has(key), `S1-14 catalogue Directeur exclut ${key}`);
    }
    const estDir = await http("/establishment-roles/assignable", { token: DIR2 });
    expectStatus(estDir, 200, "S1-14 catalogue établissement (Mobile/Web) Directeur");
    const estKeys = new Set((estDir.data?.roles ?? []).map((r) => String(r.roleCode).toUpperCase()));
    check(estKeys.has("CENSEUR_S1"), "S1-14 catalogue établissement Directeur contient CENSEUR_S1");
    for (const key of ["PROVISEUR", "SECRETARY", "SUPERVISOR", "TEACHER", "INTENDANT_S1"]) {
      check(!estKeys.has(key), `S1-14 catalogue établissement Directeur exclut ${key}`);
    }
    check(catalogueDir.data?.roles?.length > 0, "S1-14 catalogue Directeur non vide");
    const catalogueAdmin = await http("/backoffice/users/assignable-roles", { token: ADA });
    const adminKeys = new Set((catalogueAdmin.data?.roles ?? []).map((r) => r.roleKey));
    for (const key of ["PROVISEUR", "PRINCIPAL", "PREFET_ETUDES", "SECRETARY", "ACCOUNTANT", "SUPERVISOR", "TEACHER"]) {
      check(adminKeys.has(key), `S1-14 catalogue Admin School contient ${key}`);
    }
    // Cohérence : chaque rôle du catalogue Directeur est accepté à l'écriture.
    let n = 17;
    for (const role of catalogueDir.data?.roles ?? []) {
      expectStatus(await grant(DIR2, U[`SX-T${n}-A`], role.roleName), 200, `S1-14 rôle listé accepté à l'écriture : ${role.roleKey}`);
      n = Math.min(n + 1, 20);
    }
    ok("S1-14 catalogue = écriture (le catalogue ne remplace pas le contrôle d'écriture)");

    // ── S1-15 : attributions légitimes de l'Admin School conservées (alignement CTO) ──
    for (const role of ["PROVISEUR", "PRINCIPAL", "PREFET_ETUDES", "SECRETARY", "ACCOUNTANT", "SUPERVISOR", "TEACHER"]) {
      const target = await http("/backoffice/users", { method: "POST", token: ADA, body: { firstName: "S15", lastName: role, email: `s15.${role.toLowerCase()}@exemple.invalid` } });
      expectStatus(target, 201, `S1-15 création cible ${role}`);
      expectStatus(await grant(ADA, target.data.id, role), 200, `S1-15 Admin School attribue ${role}`);
      expectStatus(await revoke(ADA, target.data.id, role), 200, `S1-15 Admin School retire ${role}`);
    }
    await expectRefusedNoWrite("S1-15 / G-3 Admin School attribue SCHOOL_ADMIN", () => grant(ADA, U["SX-T10-A"], "SCHOOL_ADMIN"), 403, "PLATFORM_ROLE_FORBIDDEN");
    await expectRefusedNoWrite("S1-15 Admin School attribue SUPER_ADMIN", () => grant(ADA, U["SX-T10-A"], "SUPER_ADMIN"), 403, "PLATFORM_ROLE_FORBIDDEN");
    ok("S1-15 Admin School : rôles d'établissement natifs attribuables et révocables");

    // ── S1-15X : autorité administrative de délégation (arbitrage CTO), sans droit d'exécution ──
    // Droits sous autorité, jamais exercés par l'Admin School.
    const DELETE_TOKENS = ["Affectations:DELETE", "Enseignants:DELETE", "Bulletins:DELETE", "Notes:CREATE"];
    const adminEff = await effective(ADA);
    for (const token of DELETE_TOKENS) {
      check(!(adminEff.permissions ?? []).includes(token), `S1-15X Admin School n'exerce pas ${token}`);
    }
    for (const token of ["Notes:DELETE", "Présences:CREATE", "Présences:DELETE", "Abonnements:READ", "Impayés:READ"]) {
      check((adminEff.permissions ?? []).includes(token), `S1-15X Admin School détient ${token} (alignement cinq droits)`);
    }
    await expectRefusedNoWrite(
      "S1-15X Admin School crée une évaluation",
      () => http("/evaluations", { method: "POST", token: ADA, body: {} }),
      403,
      "PERMISSION_DENIED",
    );
    await expectRefusedNoWrite(
      "S1-15X Admin School supprime une affectation",
      () => http("/assignments/00000000-0000-4000-8000-000000000001", { method: "DELETE", token: ADA }),
      403,
      "PERMISSION_DENIED",
    );
    await expectRefusedNoWrite("S1-15X Admin School supprime un enseignant", () => http("/teachers/SX-AUCUN", { method: "DELETE", token: ADA }), 403, "PERMISSION_DENIED");
    for (const [role, expected] of [
      ["PROVISEUR", ["Affectations:DELETE", "Bulletins:DELETE", "Notes:CREATE"]],
      ["PRINCIPAL", ["Affectations:DELETE", "Bulletins:DELETE", "Notes:CREATE"]],
      ["PREFET_ETUDES", ["Affectations:DELETE", "Bulletins:DELETE", "Enseignants:DELETE", "Notes:CREATE"]],
      ["TEACHER", ["Notes:CREATE"]],
    ]) {
      const target = await http("/backoffice/users", { method: "POST", token: ADA, body: { firstName: "S15X", lastName: role, email: `s15x.${role.toLowerCase()}@exemple.invalid` } });
      expectStatus(target, 201, `S1-15X création cible ${role}`);
      expectStatus(await grant(ADA, target.data.id, role), 200, `S1-15X Admin School délègue ${role}`);
      const audit = await pool.query(
        `SELECT new_value->'delegation' AS d FROM audit_logs WHERE action = 'grant_role' AND entity_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [target.data.id],
      );
      const delegated = audit.rows[0]?.d?.delegatedByAuthority ?? [];
      check(
        JSON.stringify([...delegated].sort()) === JSON.stringify([...expected].sort()),
        `S1-15X audit ${role} : droits délégués sous autorité ${delegated.join(", ")}`,
      );
    }
    const adminEffAfter = await effective(ADA);
    for (const token of DELETE_TOKENS) {
      check(!(adminEffAfter.permissions ?? []).includes(token), `S1-15X après délégation, Admin School n'exerce toujours pas ${token}`);
    }
    // Contournements : l'exception ne couvre ni un rôle personnalisé, ni un autre rôle natif,
    // ni un autre droit, ni un autre acteur, ni un autre établissement, ni l'auto-attribution.
    const suppression = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName: "Suppression S1", permissions: ["Affectations:READ", "Affectations:DELETE"] } });
    expectStatus(suppression, [200, 201], "S1-15X création rôle personnalisé Suppression S1");
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: suppression.data?.roleCode, scopeType: "global", grants: [{ moduleKey: "assignments", canRead: true, canDelete: true }] },
      }),
      200,
      "S1-15X matrice Suppression S1",
    );
    await expectEscalationRefused("S1-15X contournement : rôle personnalisé portant Affectations:DELETE", () => grant(ADA, U["SX-T10-A"], "Suppression S1"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Affectations:DELETE"],
    });
    const targetB1 = await http("/backoffice/users", { method: "POST", token: ADB, body: { firstName: "S15X", lastName: "B1", email: "s15x.b1@exemple.invalid" } });
    const targetB2 = await http("/backoffice/users", { method: "POST", token: ADB, body: { firstName: "S15X", lastName: "B2", email: "s15x.b2@exemple.invalid" } });
    expectStatus(targetB1, 201, "S1-15X cible B1");
    expectStatus(targetB2, 201, "S1-15X cible B2");
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: "SECRETARY", scopeType: "school", schoolId: S.B.id, grants: [{ moduleKey: "assignments", canRead: true, canDelete: true }] },
      }),
      200,
      "S1-15X surcharge B : SECRETARY avec Affectations:DELETE",
    );
    await expectEscalationRefused("S1-15X contournement : autre rôle natif portant Affectations:DELETE", () => grant(ADB, targetB1.data.id, "SECRETARY"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Affectations:DELETE"],
    });
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: "PROVISEUR", scopeType: "school", schoolId: S.B.id, grants: [{ moduleKey: "subscriptions", canRead: true, canUpdate: true }] },
      }),
      200,
      "S1-15X surcharge B : PROVISEUR avec Abonnements:UPDATE",
    );
    const otherRight = await expectEscalationRefused("S1-15X contournement : PROVISEUR élargi d'un autre droit", () => grant(ADB, targetB2.data.id, "PROVISEUR"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Abonnements:UPDATE"],
    });
    const listed = (otherRight.data?.details?.excess ?? []).map((entry) => entry.permission);
    check(
      JSON.stringify(listed) === JSON.stringify(["Abonnements:UPDATE"]),
      `S1-15X seuls les droits hors autorité sont excédentaires (reçu ${listed.join(", ")})`,
    );
    // Notes:CREATE : jamais excusé pour un rôle natif hors autorité ni pour un rôle personnalisé.
    const targetB3 = await http("/backoffice/users", { method: "POST", token: ADB, body: { firstName: "S15X", lastName: "B3", email: "s15x.b3@exemple.invalid" } });
    expectStatus(targetB3, 201, "S1-15X cible B3");
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: "SUPERVISOR", scopeType: "school", schoolId: S.B.id, grants: [{ moduleKey: "grades", canRead: true, canCreate: true }] },
      }),
      200,
      "S1-15X surcharge B : SUPERVISOR avec Notes:CREATE",
    );
    const supervisorRefusal = await expectEscalationRefused(
      "S1-15X contournement : SUPERVISOR portant Notes:CREATE",
      () => grant(ADB, targetB3.data.id, "SUPERVISOR"),
      { reason: "EXCEEDS_ACTOR", excess: ["Notes:CREATE"] },
    );
    const supervisorExcess = (supervisorRefusal.data?.details?.excess ?? []).map((entry) => entry.permission);
    check(JSON.stringify(supervisorExcess) === JSON.stringify(["Notes:CREATE"]), `S1-15X SUPERVISOR : seul Notes:CREATE excède (reçu ${supervisorExcess.join(", ")})`);
    const saisie = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName: "Saisie S1", permissions: ["Notes:READ", "Notes:CREATE"] } });
    expectStatus(saisie, [200, 201], "S1-15X création rôle personnalisé Saisie S1");
    expectStatus(
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: SUP,
        body: { roleKey: saisie.data?.roleCode, scopeType: "global", grants: [{ moduleKey: "grades", canRead: true, canCreate: true }] },
      }),
      200,
      "S1-15X matrice Saisie S1",
    );
    await expectEscalationRefused("S1-15X contournement : rôle personnalisé portant Notes:CREATE", () => grant(ADB, targetB3.data.id, "Saisie S1"), {
      reason: "EXCEEDS_ACTOR",
      excess: ["Notes:CREATE"],
    });
    await expectEscalationRefused("S1-15X contournement : le Directeur n'a pas l'autorité (PREFET_ETUDES)", () => grant(DIR2, U["SX-T10-A"], "PREFET_ETUDES"), {
      reason: "EXCEEDS_ACTOR",
    });
    await expectRefusedNoWrite("S1-15X contournement : autre établissement", () => grant(ADA, targetB1.data.id, "PROVISEUR"), 403, "TENANT_MISMATCH");
    await expectRefusedNoWrite("S1-15X contournement : auto-attribution", () => grant(ADA, U["SX-ADMIN-A"], "PROVISEUR"), 403, "AUTO_GRANT_FORBIDDEN");
    ok("S1-15X autorité de délégation bornée : 4 rôles natifs, 4 droits, sans exécution, contournements refusés");

    // ── G-13 / G-13b ──
    await expectRefusedNoWrite("G-13 Secrétaire attribue PROVISEUR", () => grant(SEC2, U["SX-TEACHER-A"], "PROVISEUR"), 403, "PERMISSION_DENIED");
    await expectRefusedNoWrite("G-13b Secrétaire attribue Comptable", () => grant(SEC2, U["SX-TEACHER-A"], "ACCOUNTANT"), 403, "PERMISSION_DENIED");
    ok("G-13 / G-13b Secrétaire sans compétence d'attribution");

    // ── Rôles famille (hors D4, arbitrage CTO) : restrictions inchangées ──
    await expectRefusedNoWrite("FAM-1 Admin School attribue PARENT", () => grant(ADA, U["SX-T10-A"], "PARENT"), 403, "PARENT_ROLE_FORBIDDEN");
    await expectRefusedNoWrite("FAM-2 Admin School attribue STUDENT", () => grant(ADA, U["SX-T10-A"], "STUDENT"), 403, "STUDENT_ROLE_FORBIDDEN");
    await expectRefusedNoWrite("FAM-3 Directeur provisionne un compte parent", () => http("/backoffice/contacts/00000000-0000-4000-8000-000000000000/provision-account", { method: "POST", token: DIR2, body: {} }), 403);
    await expectRefusedNoWrite("FAM-4 Directeur lie un parent", () => http("/parents/link", { method: "POST", token: DIR2, body: {} }), 403);
    ok("FAM rôles famille : restrictions inchangées (hors D4)");

    // ── S1-16 : Superadmin et Admin Pays ──
    const provision = (token, body) =>
      http("/backoffice/users/provision", { method: "POST", token, body: { firstName: "S16", lastName: body.roleKey, temporaryPassword: SECRET, ...body } });
    expectStatus(await provision(SUP, { email: "s16.pays@exemple.invalid", roleKey: "COUNTRY_ADMIN", countryCode: "BI" }), 201, "S1-16 Superadmin provisionne COUNTRY_ADMIN");
    expectStatus(await provision(SUP, { email: "s16.school@exemple.invalid", roleKey: "SCHOOL_ADMIN", countryCode: "CD", schoolCode: S.B.school_code }), 201, "S1-16 Superadmin provisionne SCHOOL_ADMIN");
    expectStatus(await provision(PAYS_CD, { email: "s16.payscd@exemple.invalid", roleKey: "SCHOOL_ADMIN", countryCode: "CD", schoolCode: S.B.school_code }), 201, "S1-16 Admin Pays CD provisionne SCHOOL_ADMIN (CD)");
    await expectRefusedNoWrite("S1-16 Admin Pays provisionne COUNTRY_ADMIN", () => provision(PAYS_CD, { email: "s16.refus1@exemple.invalid", roleKey: "COUNTRY_ADMIN", countryCode: "CD" }), 403);
    await expectRefusedNoWrite("S1-16 Admin Pays CD provisionne dans BI", () => provision(PAYS_CD, { email: "s16.refus2@exemple.invalid", roleKey: "SCHOOL_ADMIN", countryCode: "BI", schoolCode: S.C.school_code }), 403);
    await expectRefusedNoWrite("S1-16 Superadmin provisionne SUPER_ADMIN", () => provision(SUP, { email: "s16.refus3@exemple.invalid", roleKey: "SUPER_ADMIN" }), [400, 403]);
    // Rôle plateforme sur un compte d'établissement : bornes inchangées.
    await expectRefusedNoWrite("S1-16 Superadmin attribue PROVISEUR (hors compétence plateforme)", () => grant(SUP, U["SX-T10-A"], "PROVISEUR"), 403);
    ok("S1-16 Superadmin / Admin Pays : compétences et restrictions conservées");

    // ── S1-17 (révision 4) : autorité de l'acteur revalidée sous verrou, dans la transaction ──
    // Chaque scénario tient une transaction concurrente : la requête doit ATTENDRE son
    // verrou, puis décider sur l'état validé (aucune décision périmée, aucune écriture).
    const { functionalRbacScopeLockKey: scopeLockKey } = require("./functionalRbacManagement");
    const concurrentRefusal = async (label, { prepare, request, mutate, status, code, reason, verify }) => {
      const auditBefore = await auditCount(pool, "delegation_refused");
      const holder = await pool.connect();
      let response;
      try {
        await holder.query("BEGIN");
        await prepare(holder);
        const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        let settled = false;
        const pending = request().then((r) => {
          settled = true;
          return r;
        });
        let waiting = false;
        for (let i = 0; i < 50 && !waiting && !settled; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const w = await pool.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1`,
            [pid],
          );
          waiting = w.rows[0].n > 0;
        }
        check(waiting && !settled, `${label} : décision en attente du verrou (prise après la modification concurrente)`);
        await mutate(holder);
        await holder.query("COMMIT");
        response = await pending;
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
      }
      expectStatus(response, status, label, code);
      if (reason) check(response.data?.details?.reason === reason, `${label} : motif ${reason} (reçu ${response.data?.details?.reason})`);
      if (code === "PRIVILEGE_ESCALATION") {
        check((await auditCount(pool, "delegation_refused")) === auditBefore + 1, `${label} : refus journalisé (survit au rollback)`);
      }
      await verify();
      return response;
    };
    const ADA4 = await login("SX-ADMIN-A", "A");
    const newTarget = async (tag) => {
      const r = await http("/backoffice/users", { method: "POST", token: ADA4, body: { firstName: "S17", lastName: tag, email: `s17.${tag}@exemple.invalid` } });
      expectStatus(r, 201, `S1-17 création cible ${tag}`);
      return r.data.id;
    };
    const rowHash = async (id) => (await pool.query("SELECT md5(t::text) AS h FROM users t WHERE id = $1", [id])).rows[0]?.h ?? null;
    const noGrantWritten = async (label, targetId, before) => {
      check((await activeRoles(targetId)).length === 0, `${label} : aucun rôle attribué`);
      check((await rowHash(targetId)) === before, `${label} : compte cible inchangé`);
    };

    // (a) Retrait concurrent de Utilisateurs:UPDATE à l'acteur (écriture de matrice, verrou exclusif de portée).
    {
      const target = await newTarget("a");
      const before = await rowHash(target);
      await concurrentRefusal("S1-17a retrait concurrent de Utilisateurs:UPDATE pendant une attribution", {
        prepare: (h) =>
          h.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 88224601))", [
            scopeLockKey({ roleKey: "SCHOOL_ADMIN", scopeType: "school", countryId: S.A.country_id, schoolId: S.A.id }),
          ]),
        request: () => grant(ADA4, target, "SECRETARY"),
        mutate: (h) =>
          h.query(
            `INSERT INTO role_module_permissions (role_key, scope_type, country_id, school_id, module_key, can_create, can_read, can_update, can_delete, status, created_by, updated_by)
             VALUES ('SCHOOL_ADMIN','school',$1,$2,'users',TRUE,TRUE,FALSE,FALSE,'active','s1-r4','s1-r4')`,
            [S.A.country_id, S.A.id],
          ),
        status: 403,
        code: "PRIVILEGE_ESCALATION",
        reason: "ACTOR_NOT_AUTHORIZED",
        verify: () => noGrantWritten("S1-17a", target, before),
      });
      await pool.query("DELETE FROM role_module_permissions WHERE created_by = 's1-r4'");
      expectStatus(await grant(ADA4, target, "SECRETARY"), 200, "S1-17a droit rétabli : la même attribution est acceptée");
    }

    // (b) Suspension concurrente de l'acteur pendant une attribution.
    {
      const target = await newTarget("b");
      const before = await rowHash(target);
      await concurrentRefusal("S1-17b suspension concurrente de l'acteur pendant une attribution", {
        prepare: (h) => h.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [U["SX-ADMIN-A"]]),
        request: () => grant(ADA4, target, "SECRETARY"),
        mutate: (h) => h.query("UPDATE users SET status = 'suspended' WHERE id = $1", [U["SX-ADMIN-A"]]),
        status: 403,
        code: "PRIVILEGE_ESCALATION",
        reason: "ACTOR_INACTIVE",
        verify: () => noGrantWritten("S1-17b", target, before),
      });
      await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [U["SX-ADMIN-A"]]);
    }

    // (c, d, e) Provisionnement par l'Admin Pays : rôle retiré, compte suspendu, pays modifié.
    const provisionBody = (tag) => ({
      firstName: "S17",
      lastName: tag,
      email: `s17.prov.${tag}@exemple.invalid`,
      temporaryPassword: SECRET,
      roleKey: "SCHOOL_ADMIN",
      countryCode: "CD",
      schoolCode: S.B.school_code,
    });
    const noAccountCreated = async (label, tag) =>
      check(
        (await pool.query("SELECT 1 FROM users WHERE email = $1", [`s17.prov.${tag}@exemple.invalid`])).rowCount === 0,
        `${label} : aucun compte ni rôle créé`,
      );
    const lockPays = (h) => h.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [U["SX-PAYS-CD"]]);
    const PAYS_CD4 = await login("SX-PAYS-CD");
    await concurrentRefusal("S1-17c retrait concurrent du rôle de l'acteur pendant un provisionnement", {
      prepare: lockPays,
      request: () => provision(PAYS_CD4, provisionBody("c")),
      mutate: (h) =>
        h.query(
          "UPDATE user_roles SET status = 'revoked', revoked_at = NOW() WHERE user_id = $1 AND role_key = 'COUNTRY_ADMIN' AND status = 'active'",
          [U["SX-PAYS-CD"]],
        ),
      status: 403,
      code: "PRIVILEGE_ESCALATION",
      reason: "ACTOR_NOT_IN_TARGET_SCHOOL",
      verify: () => noAccountCreated("S1-17c", "c"),
    });
    await pool.query("UPDATE user_roles SET status = 'active', revoked_at = NULL WHERE user_id = $1 AND role_key = 'COUNTRY_ADMIN'", [U["SX-PAYS-CD"]]);
    await concurrentRefusal("S1-17d suspension concurrente de l'acteur pendant un provisionnement", {
      prepare: lockPays,
      request: () => provision(PAYS_CD4, provisionBody("d")),
      mutate: (h) => h.query("UPDATE users SET status = 'suspended' WHERE id = $1", [U["SX-PAYS-CD"]]),
      status: 403,
      code: "PRIVILEGE_ESCALATION",
      reason: "ACTOR_INACTIVE",
      verify: () => noAccountCreated("S1-17d", "d"),
    });
    await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [U["SX-PAYS-CD"]]);
    const paysProfile = (await pool.query("SELECT profile_payload FROM users WHERE id = $1", [U["SX-PAYS-CD"]])).rows[0].profile_payload;
    await concurrentRefusal("S1-17e changement concurrent du pays de l'acteur pendant un provisionnement", {
      prepare: lockPays,
      request: () => provision(PAYS_CD4, provisionBody("e")),
      mutate: (h) =>
        h.query("UPDATE users SET profile_payload = $2::jsonb WHERE id = $1", [
          U["SX-PAYS-CD"],
          JSON.stringify({ ...paysProfile, countryCode: "BI", countryScope: "BI" }),
        ]),
      status: 403,
      code: "PRIVILEGE_ESCALATION",
      reason: "ACTOR_SCOPE_CHANGED",
      verify: () => noAccountCreated("S1-17e", "e"),
    });
    await pool.query("UPDATE users SET profile_payload = $2::jsonb WHERE id = $1", [U["SX-PAYS-CD"], JSON.stringify(paysProfile)]);
    expectStatus(await provision(await login("SX-PAYS-CD"), provisionBody("ok")), 201, "S1-17 Admin Pays rétabli : provisionnement accepté");

    // (f) Réaffectation concurrente de la cible pendant une attribution.
    {
      const ADA5 = await login("SX-ADMIN-A", "A");
      const target = await newTarget("f");
      await concurrentRefusal("S1-17f réaffectation concurrente de la cible pendant une attribution", {
        prepare: (h) => h.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [target]),
        request: () => grant(ADA5, target, "SECRETARY"),
        mutate: (h) => h.query("UPDATE users SET school_id = $2 WHERE id = $1", [target, S.B.id]),
        status: 403,
        code: "TENANT_MISMATCH",
        verify: async () => check((await activeRoles(target)).length === 0, "S1-17f : aucun rôle attribué"),
      });
      await pool.query("UPDATE users SET school_id = $2 WHERE id = $1", [target, S.A.id]);
    }

    // (g) LOT C : portée restreinte. Un enseignant doté exceptionnellement de la gestion
    // des utilisateurs ne peut pas déléguer TEACHER : l'inclusion des classes affectées
    // (les siennes, celles de la cible) n'est pas démontrable ⇒ refus (fail-closed).
    {
      await pool.query(
        `INSERT INTO role_module_permissions (role_key, scope_type, country_id, school_id, module_key, can_create, can_read, can_update, can_delete, status, created_by, updated_by)
         VALUES ('TEACHER','school',$1,$2,'users',TRUE,TRUE,TRUE,FALSE,'active','s1-r4c','s1-r4c')`,
        [S.A.country_id, S.A.id],
      );
      const TEA = await login("SX-TEACHER-A", "A");
      check(((await effective(TEA)).permissions ?? []).includes("Utilisateurs:UPDATE"), "S1-17g enseignant doté de Utilisateurs:UPDATE (surcharge)");
      const target = await newTarget("g");
      const refusal = await expectEscalationRefused("S1-17g enseignant gestionnaire d'utilisateurs attribue TEACHER", () => grant(TEA, target, "TEACHER"), {
        reason: "EXCEEDS_ACTOR",
      });
      const excess = refusal.data?.details?.excess ?? [];
      check(
        excess.length > 0 && excess.every((entry) => entry.targetScope === "assigned_classes" && entry.actorScopes.includes("assigned_classes")),
        "S1-17g portées restreintes de même catégorie : inclusion non démontrée, refus",
      );
      await pool.query("DELETE FROM role_module_permissions WHERE created_by = 's1-r4c'");
    }
    // (h) Retrait concurrent de l'attribuabilité du rôle après le contrôle initial.
    {
      const ADA6 = await login("SX-ADMIN-A", "A");
      const target = await newTarget("h");
      const before = await rowHash(target);
      // Les codes persistés du catalogue ne sont pas nécessairement les clés RBAC
      // natives (ex. SECRETAIRE). Résoudre la cible comme le garde, puis agir par ID.
      const { indexCatalog } = require("./delegationGuard");
      const catalogRows = (await pool.query(
        "SELECT id, role_code, role_name, status, school_assignable FROM establishment_roles",
      )).rows;
      const secretary = indexCatalog(catalogRows).resolve("SECRETARY");
      assert.ok(secretary?.id, "S1-17h : entrée secrétaire unique et active");
      assert.equal(secretary.school_assignable, true, "S1-17h : rôle initialement attribuable");
      try {
        await concurrentRefusal("S1-17h retrait concurrent de school_assignable", {
          prepare: (h) => h.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [target]),
          request: () => grant(ADA6, target, "SECRETARY"),
          mutate: async (h) => {
            const updated = await h.query(
              "UPDATE establishment_roles SET school_assignable = FALSE WHERE id = $1 RETURNING school_assignable",
              [secretary.id],
            );
            assert.equal(updated.rowCount, 1, "S1-17h : mutation réelle d'une seule ligne catalogue");
            assert.equal(updated.rows[0].school_assignable, false, "S1-17h : attribuabilité retirée");
          },
          status: 403,
          code: "PRIVILEGE_ESCALATION",
          reason: "TARGET_NOT_ASSIGNABLE",
          verify: () => noGrantWritten("S1-17h", target, before),
        });
      } finally {
        const restored = await pool.query(
          "UPDATE establishment_roles SET school_assignable = $2 WHERE id = $1 RETURNING school_assignable",
          [secretary.id, secretary.school_assignable],
        );
        assert.equal(restored.rowCount, 1, "S1-17h : entrée catalogue restaurée");
        assert.equal(restored.rows[0].school_assignable, secretary.school_assignable);
      }
      expectStatus(await grant(ADA6, target, "SECRETARY"), 200, "S1-17h attribuabilité rétablie : attribution acceptée");
    }
    ok("S1-17 révision 4 : acteur verrouillé et revalidé (statut, rôle, pays, droit d'opération), cible revalidée, portées restreintes fail-closed");

    // ── S1-18 (révision 5) : création d'enseignant — CREATE et UPDATE revalidés ensemble sous verrou ──
    // Retrait concurrent de Utilisateurs:CREATE (UPDATE conservé) pendant la création : refus,
    // aucune identité, aucun rôle, aucun profil enseignant ; refus journalisé ; droit rétabli → 201.
    {
      const ADA6 = await login("SX-ADMIN-A", "A");
      const teacherBody = (tag) => ({
        firstName: "S18",
        lastName: tag,
        email: `s18.${tag}@exemple.invalid`,
        phone: tag === "refus" ? "+243810000981" : "+243810000982",
      });
      const createTeacher = (tag) => http("/backoffice/users/create-teacher", { method: "POST", token: ADA6, body: teacherBody(tag) });
      const tablesState = async () => {
        const out = {};
        for (const table of ["users", "user_roles", "teachers"]) {
          const { rows } = await pool.query(
            `SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS h FROM ${table} t`,
          );
          out[table] = `${rows[0].n}:${rows[0].h}`;
        }
        return out;
      };
      const before = await tablesState();
      await concurrentRefusal("S1-18 retrait concurrent de Utilisateurs:CREATE (UPDATE conservé) pendant une création d'enseignant", {
        prepare: (h) =>
          h.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 88224601))", [
            scopeLockKey({ roleKey: "SCHOOL_ADMIN", scopeType: "school", countryId: S.A.country_id, schoolId: S.A.id }),
          ]),
        request: () => createTeacher("refus"),
        mutate: (h) =>
          h.query(
            `INSERT INTO role_module_permissions (role_key, scope_type, country_id, school_id, module_key, can_create, can_read, can_update, can_delete, status, created_by, updated_by)
             VALUES ('SCHOOL_ADMIN','school',$1,$2,'users',FALSE,TRUE,TRUE,FALSE,'active','s1-r5','s1-r5')`,
            [S.A.country_id, S.A.id],
          ),
        status: 403,
        code: "PRIVILEGE_ESCALATION",
        reason: "ACTOR_NOT_AUTHORIZED",
        verify: async () => {
          const after = await tablesState();
          for (const table of ["users", "user_roles", "teachers"]) {
            check(after[table] === before[table], `S1-18 aucune écriture persistée dans ${table}`);
          }
          check(
            (await pool.query("SELECT 1 FROM users WHERE email = 's18.refus@exemple.invalid'")).rowCount === 0,
            "S1-18 aucun compte enseignant créé",
          );
        },
      });
      const lastRefusal = await pool.query(
        "SELECT new_value::text AS v FROM audit_logs WHERE action = 'delegation_refused' ORDER BY created_at DESC LIMIT 1",
      );
      check(/ACTOR_NOT_AUTHORIZED/.test(lastRefusal.rows[0]?.v ?? ""), "S1-18 refus journalisé avec son motif, conservé après rollback");
      check(
        (await pool.query("SELECT 1 FROM role_module_permissions WHERE created_by = 's1-r5' AND can_update = TRUE AND can_create = FALSE")).rowCount === 1,
        "S1-18 surcharge : UPDATE conservé, seul CREATE retiré",
      );
      await pool.query("DELETE FROM role_module_permissions WHERE created_by = 's1-r5'");
      const restored = await createTeacher("ok");
      expectStatus(restored, 201, "S1-18 droit rétabli : création d'enseignant acceptée");
      check((await activeRoles(restored.data?.user?.id ?? restored.data?.id)).includes("TEACHER"), "S1-18 enseignant créé avec son rôle");
    }
    ok("S1-18 révision 5 : création d'enseignant — CREATE et UPDATE revalidés ensemble sous verrou");

    // ── Audit des refus : présent, sans secret ──
    const auditRows = await pool.query("SELECT new_value::text AS v FROM audit_logs WHERE action = 'delegation_refused'");
    check(auditRows.rowCount > 0, "AUDIT refus journalisés");
    check(
      auditRows.rows.every((row) => !/Bearer |accessToken|refreshToken|password|password_hash|pin_hash|eyJ/i.test(row.v)),
      "AUDIT aucun secret ni jeton dans le journal",
    );
    ok("AUDIT refus présents, sans secret");

    if (REPRO) {
      for (const defect of defects) console.log(`ÉCART ${defect}`);
      console.log(`rbacProfilsSecurity.http.pg.test.js: REPRO ${defects.length} écart(s)`);
      if (defects.length) process.exitCode = 1;
      return;
    }
    for (const label of passed) console.log(`OK ${label}`);
    console.log(`rbacProfilsSecurity.http.pg.test.js: ${passed.length} groupes OK`);
  } catch (error) {
    for (const label of passed) console.log(`OK ${label}`);
    throw error;
  } finally {
    await stopChild(child);
    await pool.end().catch(() => {});
    await repo.close?.().catch?.(() => {});
    await dropFixture(fixture).catch((error) => console.error(`nettoyage fixture : ${error.message}`));
  }
}

main().catch((error) => {
  console.error(`FAIL ${error.message}`);
  process.exit(1);
});
