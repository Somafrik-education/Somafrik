"use strict";

/**
 * RBAC-PROFILS-01 / S1-BIS — protection des comptes privilégiés (HTTP réel, PostgreSQL jetable).
 *
 * Règle : pouvoir administrer un compte ne permet pas d'en prendre le contrôle. Réinitialiser
 * le mot de passe d'un tiers, modifier son email ou son téléphone de connexion n'est permis que
 * si l'acteur (actif, rôles relus en base, droit de l'opération) couvre par ses droits
 * d'EXÉCUTION l'intégralité des droits effectifs de la cible (tous ses rôles actifs), dans le
 * même établissement ; sinon 403 ACCOUNT_CONTROL_FORBIDDEN, aucune écriture (hash, identifiants,
 * sessions, verrous de connexion), refus journalisé après rollback.
 * Exception plateforme bornée (arbitrage CTO) : Superadmin → Admin Pays / Admin School,
 * Admin Pays → Admin School de son pays, cible ne détenant aucun autre rôle.
 *
 * Mêmes protections de base jetable que rbacProfilsSecurity.http.pg.test.js (PR0) ; aucun SKIP.
 * RBAC_PROFILS_S1BIS_REPRO=1 : relevé de tous les écarts sans arrêt (preuve RED sur la base).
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
const FIXTURE_PREFIX = "somafrik_rbac_profils_acct_";
const MARKER_PREFIX = "rbac-profils-01:account-protection:";
const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const JWT_SECRET = crypto.randomBytes(32).toString("hex");
const SECRET = `Rbac-S1b-${crypto.randomBytes(6).toString("hex")}!`;
const PIN = String(100000 + crypto.randomInt(800000));
const REPRO = process.env.RBAC_PROFILS_S1_REPRO === "1" || process.env.RBAC_PROFILS_S1BIS_REPRO === "1";

// ───────────────────────────── garde base jetable ─────────────────────────────

class BenchRefused extends Error {
  constructor(code, reason) {
    super(`Banc RBAC-PROFILS-01 S1-BIS refusé [${code}] : ${reason}`);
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
    A: await school(cd, "CD-2026-0981", "SBA", "Institut Comptes A"),
    B: await school(cd, "CD-2026-0982", "SBB", "Institut Comptes B"),
    C: await school(bi, "BI-2026-0983", "SBC", "Institut Comptes C"),
  };
  const passwordHash = hashSecret(SECRET);
  const pinHash = hashSecret(PIN);
  const U = {};
  let phoneSeq = 0;
  // legacyRole : rôle de connexion (users.role) d'un compte jamais migré dans user_roles.
  // revokedRoles : rôles réellement retirés (historique user_roles « revoked »).
  const user = async (code, schoolKey, roleKeys, { status = "active", countryCode, legacyRole, revokedRoles = [] } = {}) => {
    const schoolId = schoolKey ? S[schoolKey].id : null;
    const cc = countryCode ?? (schoolKey === "C" ? "BI" : "CD");
    phoneSeq += 1;
    const id = (
      await pool.query(
        `INSERT INTO users (school_id, user_code, first_name, last_name, role, status, email, phone,
                            password_hash, pin_hash, must_change_password, profile_payload)
         VALUES ($1,$2::text,'Fictif',$2::text,$3,$4,$5,$6,$7,$8,FALSE,$9::jsonb) RETURNING id`,
        [
          schoolId,
          code,
          legacyRole ?? revokedRoles[0] ?? roleKeys[0] ?? null,
          status,
          `${code.toLowerCase()}@exemple.invalid`,
          `+24381000${String(1000 + phoneSeq)}`,
          passwordHash,
          pinHash,
          JSON.stringify({ countryCode: cc, countryScope: cc }),
        ],
      )
    ).rows[0].id;
    for (const key of roleKeys) {
      await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [
        id,
        ["SUPER_ADMIN", "COUNTRY_ADMIN"].includes(key) ? null : schoolId,
        key,
      ]);
    }
    for (const key of revokedRoles) {
      await pool.query(
        `INSERT INTO user_roles (user_id, school_id, role_key, status, revoked_at) VALUES ($1,$2,$3,'revoked',NOW())`,
        [id, ["SUPER_ADMIN", "COUNTRY_ADMIN"].includes(key) ? null : schoolId, key],
      );
    }
    U[code] = id;
    return id;
  };
  await user("SB-SUPER", null, ["SUPER_ADMIN"]);
  await user("SB-PAYS-CD", null, ["COUNTRY_ADMIN"], { countryCode: "CD" });
  await user("SB-PAYS-BI", null, ["COUNTRY_ADMIN"], { countryCode: "BI" });
  for (const k of ["A", "B", "C"]) await user(`SB-ADMIN-${k}`, k, ["SCHOOL_ADMIN"]);
  await user("SB-DIR-A", "A", ["PRINCIPAL"]);
  await user("SB-PROV-A", "A", ["PROVISEUR"]);
  await user("SB-SELF-A", "A", ["PROVISEUR"]); // jamais ciblé : parcours « son propre mot de passe »
  await user("SB-PREFET-A", "A", ["PREFET_ETUDES"]); // cible
  await user("SB-PREFET2-A", "A", ["PREFET_ETUDES"]); // acteur, jamais ciblé
  await user("SB-SEC-A", "A", ["SECRETARY"]);
  await user("SB-SUP-A", "A", ["SUPERVISOR"]);
  await user("SB-PARENT-A", "A", ["PARENT"]);
  await user("SB-MULTI-A", "A", ["TEACHER", "PROVISEUR"]);
  await user("SB-ADMTEACH-A", "A", ["SCHOOL_ADMIN", "TEACHER"]);
  await user("SB-ADMIN2-A", "A", ["SCHOOL_ADMIN"]); // acteur jamais ciblé (B19, B21..B23)
  for (const tag of ["T1", "T2", "T3", "T4", "T5", "T6"]) await user(`SB-TEACHER-${tag}-A`, "A", ["TEACHER"]);
  await user("SB-TEACHER-B", "B", ["TEACHER"]);
  await user("SB-TEACHER-C", "C", ["TEACHER"]);
  // Révision 2 — B20 : rôles réellement retirés (historique « revoked », jamais rétabli au boot).
  // Les comptes historiques de B19 sont créés APRÈS le démarrage du serveur (voir main) :
  // le boot rétro-remplit user_roles depuis users.role ; un compte écrit ensuite reste sans
  // historique jusqu'au boot suivant, comme en production.
  await user("SB-REVOKED-A", "A", [], { revokedRoles: ["PROVISEUR"] }); // rôles réellement retirés
  // B21..B23 : mises à jour concurrentes.
  for (const tag of ["C1", "C2", "C3"]) await user(`SB-CIVIL-${tag}-A`, "A", ["SECRETARY"]);
  // Profils enseignants (module Enseignants) liés aux comptes.
  for (const code of ["SB-MULTI-A", "SB-TEACHER-T6-A"]) {
    await pool.query(`INSERT INTO teachers (school_id, user_id, teacher_code, status) VALUES ($1,$2,$3,'active')`, [
      S.A.id,
      U[code],
      `ENS-${code}`,
    ]);
  }
  return { S, U, user };
}

/** Empreinte de l'accès au compte cible : hash, identifiants, statut, sessions, verrous. */
async function accountState(pool, userId) {
  const user = (
    await pool.query(
      `SELECT md5(coalesce(password_hash,'') || '|' || coalesce(pin_hash,'')) AS secret, email, phone, user_code, status,
              must_change_password FROM users WHERE id = $1`,
      [userId],
    )
  ).rows[0];
  const sessions = (
    await pool.query(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE revoked_at IS NULL)::int AS live FROM sessions WHERE user_id = $1`,
      [userId],
    )
  ).rows[0];
  const roles = (
    await pool.query(`SELECT string_agg(role_key || ':' || status, ',' ORDER BY role_key) AS r FROM user_roles WHERE user_id = $1`, [userId])
  ).rows[0].r;
  const lockouts = (await pool.query("SELECT count(*)::int AS n FROM login_lockouts")).rows[0].n;
  return JSON.stringify({ ...user, sessions, roles, lockouts });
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
  const pool = new Pool({ connectionString: fixture.url, max: 8 });
  let child = null;
  try {
    await repo.init();
    const { S, U, user: seedUser } = await seed(pool);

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

    const loginWith = (identifier, schoolKey, password = SECRET) =>
      http("/backoffice/login", {
        method: "POST",
        body: { identifier, password, ...(schoolKey ? { schoolCode: S[schoolKey].login_code } : {}) },
      });
    const login = async (identifier, schoolKey) => {
      const r = await loginWith(identifier, schoolKey);
      assert.equal(r.status, 200, `connexion ${identifier} : ${r.status} ${JSON.stringify(r.data)}`);
      return r.data.accessToken;
    };
    let secretSeq = 0;
    const newSecret = () => `Reset-S1b-${crypto.randomBytes(4).toString("hex")}-${(secretSeq += 1)}!`;
    const reset = (token, userId, temporaryPassword = newSecret()) =>
      http(`/users/${userId}/reset-password`, { method: "POST", token, body: { temporaryPassword } });
    const patchUser = (token, userId, body) => http(`/backoffice/users/${userId}`, { method: "PATCH", token, body });
    const patchTeacher = (token, teacherCode, body) =>
      http(`/teachers/${encodeURIComponent(teacherCode)}`, { method: "PATCH", token, body });

    /** Refus attendu : statut, code, état du compte cible inchangé, refus journalisé. */
    const expectRefused = async (label, call, targetId, { status = 403, code = "ACCOUNT_CONTROL_FORBIDDEN", audited = true } = {}) => {
      const before = await accountState(pool, targetId);
      const auditBefore = await auditCount(pool, "account_control_refused");
      const response = await call();
      expectStatus(response, status, label, code ?? undefined);
      check((await accountState(pool, targetId)) === before, `${label} : hash, identifiants, statut, rôles, sessions et verrous inchangés`);
      if (audited) {
        check((await auditCount(pool, "account_control_refused")) === auditBefore + 1, `${label} : refus journalisé (survit au rollback)`);
      }
      return response;
    };

    const DIR = await login("SB-DIR-A", "A");
    const ADA = await login("SB-ADMIN-A", "A");
    const PREFET = await login("SB-PREFET2-A", "A");
    const SUP = await login("SB-SUPER");
    const PAYS_CD = await login("SB-PAYS-CD");

    // ── B01..B03 : Directeur → Proviseur (plus privilégié : Années Académiques:UPDATE) ──
    await expectRefused("B01 Directeur réinitialise le mot de passe du Proviseur", () => reset(DIR, U["SB-PROV-A"]), U["SB-PROV-A"]);
    await expectRefused("B02 Directeur modifie l'email de connexion du Proviseur", () => patchUser(DIR, U["SB-PROV-A"], { email: "pirate.b02@exemple.invalid" }), U["SB-PROV-A"]);
    await expectRefused("B03 Directeur modifie le téléphone de connexion du Proviseur", () => patchUser(DIR, U["SB-PROV-A"], { phone: "+243819990003" }), U["SB-PROV-A"]);
    const civil = await patchUser(DIR, U["SB-PROV-A"], { firstName: "Civil" });
    expectStatus(civil, 200, "B03b donnée civile sans effet sur l'authentification : contrat existant préservé");
    ok("B01..B03 Directeur → Proviseur : réinitialisation et identifiants refusés, donnée civile préservée");

    // ── B04 : cible multirôle (TEACHER + PROVISEUR) ──
    await expectRefused("B04 Directeur réinitialise une cible Enseignant + Proviseur", () => reset(DIR, U["SB-MULTI-A"]), U["SB-MULTI-A"]);
    await expectRefused("B04b Préfet modifie l'email (module Enseignants) d'une cible Enseignant + Proviseur", () => patchTeacher(PREFET, "ENS-SB-MULTI-A", { email: "pirate.b04@exemple.invalid" }), U["SB-MULTI-A"]);
    ok("B04 cible multirôle : tous les rôles actifs comptent");

    // ── B05 : autorité de délégation S1 ≠ droit d'exécution ──
    for (const code of ["SB-PREFET-A", "SB-PROV-A", "SB-TEACHER-T1-A"]) {
      await expectRefused(`B05 Admin School réinitialise ${code} (autorité de délégation S1 seulement)`, () => reset(ADA, U[code]), U[code]);
    }
    await expectRefused("B05b Admin School modifie l'email du Préfet", () => patchUser(ADA, U["SB-PREFET-A"], { email: "pirate.b05@exemple.invalid" }), U["SB-PREFET-A"]);
    ok("B05 Admin School : l'autorité de délégation S1 n'ouvre aucun contrôle de compte");

    // ── B06 / B07 : autre établissement, autre pays ──
    await expectRefused("B06 Directeur A réinitialise un enseignant de B", () => reset(DIR, U["SB-TEACHER-B"]), U["SB-TEACHER-B"], { status: [403, 404], code: null, audited: false });
    await expectRefused("B07 Admin Pays CD réinitialise l'Admin School C (BI)", () => reset(PAYS_CD, U["SB-ADMIN-C"]), U["SB-ADMIN-C"], { status: [403, 404], code: null, audited: false });
    await expectRefused("B07b Admin Pays CD réinitialise l'Admin Pays BI", () => reset(PAYS_CD, U["SB-PAYS-BI"]), U["SB-PAYS-BI"], { status: [403, 404], code: null, audited: false });
    ok("B06 / B07 autre établissement, autre pays : refus");

    // ── B08..B11 : concurrence (la requête attend le verrou, puis décide sur l'état validé) ──
    const { functionalRbacScopeLockKey: scopeLockKey } = require("./functionalRbacManagement");
    const concurrent = async (label, { prepare, request, mutate, targetId }) => {
      const before = await accountState(pool, targetId);
      const auditBefore = await auditCount(pool, "account_control_refused");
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
        check(waiting && !settled, `${label} : décision en attente du verrou`);
        await mutate(holder);
        await holder.query("COMMIT");
        response = await pending;
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
      }
      expectStatus(response, 403, label, "ACCOUNT_CONTROL_FORBIDDEN");
      const after = JSON.parse(await accountState(pool, targetId));
      const prev = JSON.parse(before);
      check(after.secret === prev.secret && after.sessions.live === prev.sessions.live && after.email === prev.email, `${label} : hash, identifiants et sessions inchangés`);
      check((await auditCount(pool, "account_control_refused")) === auditBefore + 1, `${label} : refus journalisé (survit au rollback)`);
    };
    await concurrent("B08 Directeur suspendu pendant la réinitialisation d'un enseignant", {
      prepare: (h) => h.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [U["SB-DIR-A"]]),
      request: () => reset(DIR, U["SB-TEACHER-T2-A"]),
      mutate: (h) => h.query("UPDATE users SET status = 'suspended' WHERE id = $1", [U["SB-DIR-A"]]),
      targetId: U["SB-TEACHER-T2-A"],
    });
    await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [U["SB-DIR-A"]]);
    const DIR2 = await login("SB-DIR-A", "A");
    await concurrent("B09 Utilisateurs:UPDATE retiré au Directeur pendant la réinitialisation", {
      prepare: (h) =>
        h.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 88224601))", [
          scopeLockKey({ roleKey: "PRINCIPAL", scopeType: "school", countryId: S.A.country_id, schoolId: S.A.id }),
        ]),
      request: () => reset(DIR2, U["SB-TEACHER-T3-A"]),
      mutate: (h) =>
        h.query(
          `INSERT INTO role_module_permissions (role_key, scope_type, country_id, school_id, module_key, can_create, can_read, can_update, can_delete, status, created_by, updated_by)
           VALUES ('PRINCIPAL','school',$1,$2,'users',TRUE,TRUE,FALSE,FALSE,'active','s1bis-b09','s1bis-b09')`,
          [S.A.country_id, S.A.id],
        ),
      targetId: U["SB-TEACHER-T3-A"],
    });
    await pool.query("DELETE FROM role_module_permissions WHERE created_by = 's1bis-b09'");
    await concurrent("B10 rôle Proviseur attribué à la cible pendant la réinitialisation", {
      prepare: (h) => h.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [U["SB-TEACHER-T4-A"]]),
      request: () => reset(DIR2, U["SB-TEACHER-T4-A"]),
      mutate: (h) =>
        h.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,'PROVISEUR','active')`, [
          U["SB-TEACHER-T4-A"],
          S.A.id,
        ]),
      targetId: U["SB-TEACHER-T4-A"],
    });
    await concurrent("B11 surcharge rendant la cible (Enseignant) plus privilégiée pendant la réinitialisation", {
      prepare: (h) =>
        h.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 88224601))", [
          scopeLockKey({ roleKey: "TEACHER", scopeType: "school", countryId: S.A.country_id, schoolId: S.A.id }),
        ]),
      request: () => reset(DIR2, U["SB-TEACHER-T5-A"]),
      mutate: (h) =>
        h.query(
          `INSERT INTO role_module_permissions (role_key, scope_type, country_id, school_id, module_key, can_create, can_read, can_update, can_delete, status, created_by, updated_by)
           VALUES ('TEACHER','school',$1,$2,'academic_years',FALSE,TRUE,TRUE,FALSE,'active','s1bis-b11','s1bis-b11')`,
          [S.A.country_id, S.A.id],
        ),
      targetId: U["SB-TEACHER-T5-A"],
    });
    await pool.query("DELETE FROM role_module_permissions WHERE created_by = 's1bis-b11'");
    ok("B08..B11 concurrence : suspension, droit retiré, rôle supérieur, surcharge — aucune décision périmée");

    // ── B12 / B16 : réinitialisation légitime d'un compte entièrement couvert ──
    const secOld = await login("SB-SEC-A", "A");
    const secSecret = newSecret();
    const legit = await reset(ADA, U["SB-SEC-A"], secSecret);
    expectStatus(legit, 200, "B12 Admin School réinitialise la Secrétaire (entièrement couverte)");
    check((await http("/auth/effective-permissions", { token: secOld })).status === 401, "B16 anciennes sessions de la cible invalidées");
    check((await loginWith("SB-SEC-A", "A", secSecret)).status === 200, "B12 connexion de la cible avec le nouveau secret");
    check((await loginWith("SB-SEC-A", "A", SECRET)).status === 401, "B16 ancien secret refusé");
    expectStatus(await reset(DIR2, U["SB-TEACHER-T1-A"]), 200, "B12 Directeur réinitialise un Enseignant (couvert)");
    expectStatus(await patchTeacher(PREFET, "ENS-SB-TEACHER-T6-A", { email: "t6.nouveau@exemple.invalid" }), 200, "B12 Préfet modifie l'email d'un Enseignant (couvert)");
    expectStatus(await patchUser(ADA, U["SB-SUP-A"], { phone: "+243819990012" }), 200, "B12 Admin School modifie le téléphone du Surveillant (couvert)");
    ok("B12 / B16 réinitialisation et identifiants d'un compte couvert : succès, anciennes sessions invalidées");

    // ── B13 : changement sécurisé de son propre mot de passe ──
    const selfToken = await login("SB-SELF-A", "A");
    const own = newSecret();
    expectStatus(await http("/auth/change-password", { method: "POST", token: selfToken, body: { newPassword: own } }), 200, "B13 Proviseur change son propre mot de passe");
    check((await loginWith("SB-SELF-A", "A", own)).status === 200, "B13 connexion avec le nouveau mot de passe");
    ok("B13 changement de son propre mot de passe : parcours conservé");

    // ── B14 : Parent (compte famille couvert) ──
    const parentSecret = newSecret();
    expectStatus(await reset(ADA, U["SB-PARENT-A"], parentSecret), 200, "B14 Admin School réinitialise un compte Parent");
    ok("B14 Parent : réinitialisation par l'Admin School conservée");

    // ── B15 : compétences plateforme (exception bornée, arbitrage CTO) ──
    expectStatus(await reset(SUP, U["SB-ADMIN-B"]), 200, "B15 Superadmin réinitialise un Admin School");
    expectStatus(await reset(PAYS_CD, U["SB-ADMIN-A"]), 200, "B15 Admin Pays CD réinitialise un Admin School de CD");
    await expectRefused("B15 Superadmin réinitialise une Secrétaire (hors compétence plateforme)", () => reset(SUP, U["SB-SEC-A"]), U["SB-SEC-A"], { status: [403, 404], code: null, audited: false });
    await expectRefused("B15 Superadmin réinitialise un Admin School également Enseignant (cible multirôle)", () => reset(SUP, U["SB-ADMTEACH-A"]), U["SB-ADMTEACH-A"]);
    await expectRefused("B15 Admin Pays réinitialise un Admin School également Enseignant", () => reset(PAYS_CD, U["SB-ADMTEACH-A"]), U["SB-ADMTEACH-A"]);
    ok("B15 compétences plateforme légitimes conservées, bornées aux comptes plateforme sans autre rôle");

    // ── B19 : compte privilégié historique (aucun historique user_roles) ──
    // Admin School de A jamais ciblé (SB-ADMIN-A est réinitialisé en B15).
    const ADA2 = await login("SB-ADMIN2-A", "A");
    // Comptes historiques créés serveur démarré : aucune ligne user_roles (SEC-AUTH-05 « legacy »).
    await seedUser("SB-LEGACY-PROV-A", "A", [], { legacyRole: "PROVISEUR" });
    await seedUser("SB-LEGACY-TEACHER-A", "A", [], { legacyRole: "TEACHER" });
    await seedUser("SB-LEGACY-ADMIN-B", "B", [], { legacyRole: "SCHOOL_ADMIN" });
    await seedUser("SB-LEGACY-UNKNOWN-A", "A", [], { legacyRole: "Directeur adjoint honoraire" });
    const legacyHistory = await pool.query(
      "SELECT count(*)::int AS n FROM user_roles WHERE user_id = ANY($1::uuid[])",
      [[U["SB-LEGACY-PROV-A"], U["SB-LEGACY-TEACHER-A"], U["SB-LEGACY-ADMIN-B"], U["SB-LEGACY-UNKNOWN-A"]]],
    );
    check(legacyHistory.rows[0].n === 0, "B19 comptes historiques sans aucune ligne user_roles");
    await expectRefused("B19 Directeur réinitialise un Proviseur historique (sans user_roles)", () => reset(DIR2, U["SB-LEGACY-PROV-A"]), U["SB-LEGACY-PROV-A"]);
    await expectRefused("B19 Directeur modifie l'email d'un Proviseur historique", () => patchUser(DIR2, U["SB-LEGACY-PROV-A"], { email: "pirate.b19@exemple.invalid" }), U["SB-LEGACY-PROV-A"]);
    await expectRefused("B19 Admin School réinitialise un Proviseur historique", () => reset(ADA2, U["SB-LEGACY-PROV-A"]), U["SB-LEGACY-PROV-A"]);
    await expectRefused("B19c rôle de connexion historique non reconnu : refus (fail-closed)", () => reset(DIR2, U["SB-LEGACY-UNKNOWN-A"]), U["SB-LEGACY-UNKNOWN-A"]);
    expectStatus(await reset(DIR2, U["SB-LEGACY-TEACHER-A"]), 200, "B19b Directeur réinitialise un Enseignant historique (couvert)");
    // Admin School historique : la route ne l'expose pas au Superadmin (filtre préexistant,
    // 404 avant tout contrôle de compte) ; aucune écriture.
    await expectRefused("B19d Superadmin → Admin School historique : non exposé par la route (contrat préexistant)", () => reset(SUP, U["SB-LEGACY-ADMIN-B"]), U["SB-LEGACY-ADMIN-B"], { status: [403, 404], code: null, audited: false });
    ok("B19 compte historique : son rôle de connexion compte entièrement (SEC-AUTH-05) ; comptes couverts conservés");

    // ── B20 : rôles réellement révoqués : aucun droit restant ──
    const revokedSecret = newSecret();
    expectStatus(await reset(DIR2, U["SB-REVOKED-A"], revokedSecret), 200, "B20 Directeur réinitialise un compte aux rôles révoqués");
    const revokedLogin = await loginWith("SB-REVOKED-A", "A", revokedSecret);
    if (revokedLogin.status === 200) {
      const perms = await http("/auth/effective-permissions", { token: revokedLogin.data.accessToken });
      const list = Array.isArray(perms.data?.permissions) ? perms.data.permissions : [];
      check(!list.includes("Années Académiques:UPDATE"), "B20 le compte révoqué ne retrouve aucun droit de Proviseur");
    }
    ok("B20 rôles réellement révoqués : aucun droit, réinitialisation par un acteur habilité conservée");

    // ── B21..B23 : écriture concurrente sur la cible — aucune écriture obsolète ──
    const concurrentCivil = async (label, { targetCode, holderSql, holderParams, patch, expect }) => {
      const targetId = U[targetCode];
      const holder = await pool.connect();
      let response;
      try {
        await holder.query("BEGIN");
        await holder.query(holderSql, [targetId, ...holderParams]);
        const pid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        let settled = false;
        const pending = patchUser(ADA2, targetId, patch).then((r) => {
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
        check(waiting && !settled, `${label} : la mise à jour attend le verrou du compte`);
        await holder.query("COMMIT");
        response = await pending;
      } finally {
        await holder.query("ROLLBACK").catch(() => {});
        holder.release();
      }
      expectStatus(response, 200, `${label} : mise à jour civile acceptée`);
      const row = (await pool.query("SELECT first_name, email, phone, status FROM users WHERE id = $1", [targetId])).rows[0];
      for (const [field, value] of Object.entries(expect)) {
        check(row[field] === value, `${label} : ${field} = ${value} conservé (reçu ${row[field]})`);
      }
    };
    await concurrentCivil("B21 email modifié pendant une mise à jour civile", {
      targetCode: "SB-CIVIL-C1-A",
      holderSql: "UPDATE users SET email = $2 WHERE id = $1",
      holderParams: ["civil.c1.nouveau@exemple.invalid"],
      patch: { firstName: "CivilB21" },
      expect: { first_name: "CivilB21", email: "civil.c1.nouveau@exemple.invalid" },
    });
    await concurrentCivil("B22 téléphone modifié pendant une mise à jour civile", {
      targetCode: "SB-CIVIL-C2-A",
      holderSql: "UPDATE users SET phone = $2 WHERE id = $1",
      holderParams: ["+243819992222"],
      patch: { lastName: "CivilB22" },
      expect: { phone: "+243819992222" },
    });
    await concurrentCivil("B23 compte suspendu et identifiants changés pendant une mise à jour civile", {
      targetCode: "SB-CIVIL-C3-A",
      holderSql: "UPDATE users SET status = 'suspended', email = $2, phone = $3 WHERE id = $1",
      holderParams: ["civil.c3.nouveau@exemple.invalid", "+243819993333"],
      patch: { firstName: "CivilB23" },
      expect: {
        first_name: "CivilB23",
        status: "suspended",
        email: "civil.c3.nouveau@exemple.invalid",
        phone: "+243819993333",
      },
    });
    ok("B21..B23 mises à jour concurrentes : identifiants et statut jamais écrasés, aucune réactivation");

    // ── B17 / B18 : refus sans effet ; audit sans secret ──
    const rows = await pool.query("SELECT new_value::text AS v FROM audit_logs WHERE action = 'account_control_refused'");
    check(rows.rowCount > 0, "B18 refus journalisés");
    check(
      rows.rows.every(
        (row) =>
          // Valeurs secrètes réelles (secrets générés, hash, jetons) et clés de secret ;
          // le nom d'opération « resetPassword » n'est pas un secret.
          !row.v.includes(SECRET) &&
          !row.v.includes(PIN) &&
          !/Reset-S1b-|Bearer |eyJ|accessToken|refreshToken|password_hash|pin_hash|scrypt|\$2[aby]\$/i.test(row.v) &&
          !/"(password|pin|newPassword|temporaryPassword|secret)"\s*:/i.test(row.v),
      ),
      "B18 audit sans mot de passe ni jeton",
    );
    ok("B17 / B18 refus sans écriture (hash, identifiants, sessions, verrous) ; audit conservé, sans secret");

    if (REPRO) {
      for (const defect of defects) console.log(`ÉCART ${defect}`);
      console.log(`rbacProfilsAccountProtection.http.pg.test.js: REPRO ${defects.length} écart(s)`);
      if (defects.length) process.exitCode = 1;
      return;
    }
    for (const label of passed) console.log(`OK ${label}`);
    console.log(`rbacProfilsAccountProtection.http.pg.test.js: ${passed.length} groupes OK`);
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
