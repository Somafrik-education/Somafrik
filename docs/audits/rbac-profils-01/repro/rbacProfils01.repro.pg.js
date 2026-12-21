"use strict";

/**
 * RBAC-PROFILS-01 — banc de reproduction (AUDIT, aucune correction produit).
 *
 * HTTP réel → backend/server.js → PostgreSQL LOCAL JETABLE (garde loopback).
 * Comptes fictifs, secrets générés à l'exécution, aucun jeton journalisé.
 * Sortie : JSON des requêtes (méthode, route, statut, champs non sensibles).
 *
 * Usage (garde renforcée : voir benchGuard.js) :
 *   RBAC_PROFILS_01_CLUSTER_ID=<system_identifier du cluster jetable> \
 *   DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55433/postgres \
 *   RBAC_PROFILS_01_OUT=/chemin/evidence.json \
 *     node docs/audits/rbac-profils-01/repro/rbacProfils01.repro.pg.js
 */

const path = require("path");
const crypto = require("crypto");
const { spawn } = require("node:child_process");
const ROOT = path.resolve(__dirname, "../../../..");
const req = (p) => require(path.join(ROOT, "backend", p));
const { Pool } = req("node_modules/pg");
const { createPostgresRepository } = req("db/repositoryFactory");
const { hashSecret } = req("services/credentialService");
const { createFixtureDatabase, dropFixtureDatabase, sanitizedChildEnv } = require("./benchGuard");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const HTTP_PORT = Number(process.env.RBAC_PROFILS_01_PORT ?? 19971);
const JWT_SECRET = crypto.randomBytes(32).toString("hex");
const SECRET = `Rbac-Prof-01-${crypto.randomBytes(6).toString("hex")}!`;
const NEW_SECRET = `Rbac-Prof-01-N-${crypto.randomBytes(6).toString("hex")}!`;
const PIN = String(100000 + crypto.randomInt(800000));

const log = [];
const record = (id, label, method, route, res, extra = {}) => {
  const d = res?.data && typeof res.data === "object" ? res.data : {};
  const entry = {
    id,
    label,
    request: `${method} /api${route}`,
    status: res?.status,
    message: d.message ?? d.error ?? undefined,
    code: d.code ?? undefined,
    ...extra,
  };
  log.push(entry);
  return res;
};
const claims = (token) => {
  try {
    const c = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
    return { role: c.role, roleKeys: c.roleKeys, schoolCode: c.schoolCode, permissionsCount: (c.permissions ?? []).length };
  } catch {
    return null;
  }
};

async function http(route, { method = "GET", token, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${HTTP_PORT}/api${route}`, {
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

async function waitForHealth(child, stderrRef) {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    if (child.exitCode != null) throw new Error(`Backend exited early: ${child.exitCode}\n${stderrRef.value}`);
    try {
      if ((await fetch(`http://127.0.0.1:${HTTP_PORT}/api/health`)).ok) return;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Backend health timeout\n${stderrRef.value}`);
}

async function seed(pool) {
  const country = await pool.query(
    `INSERT INTO countries (name, iso_code, phone_code, currency, is_active)
     VALUES ('RDC', 'CD', '+243', 'CDF', TRUE)
     ON CONFLICT (iso_code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
  );
  const insertSchool = async (code, shortCode, name) =>
    (
      await pool.query(
        `INSERT INTO schools (country_id, school_code, short_code, name, status)
         VALUES ($1, $2, $3, $4, 'active') RETURNING id, school_code, login_code`,
        [country.rows[0].id, code, shortCode, name],
      )
    ).rows[0];
  const schoolA = await insertSchool("CD-2026-0971", "RPA", "Institut Profils A");
  const schoolB = await insertSchool("CD-2026-0972", "RPB", "Institut Profils B");
  const passwordHash = hashSecret(SECRET);
  const pinHash = hashSecret(PIN);
  const insertUser = async (code, schoolId, role) =>
    (
      await pool.query(
        `INSERT INTO users (school_id, user_code, first_name, last_name, role, status,
                            password_hash, pin_hash, must_change_password, profile_payload)
         VALUES ($1, $2::text, 'Fictif', $7::text, $3, 'active', $4, $5, FALSE, $6::jsonb) RETURNING id`,
        [schoolId, code, role, passwordHash, pinHash, JSON.stringify({ countryCode: "CD", countryScope: "CD" }), code],
      )
    ).rows[0].id;
  const grant = (userId, schoolId, roleKey) =>
    pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1, $2, $3, 'active')`, [
      userId,
      schoolId,
      roleKey,
    ]);
  const users = {};
  users.super = await insertUser("RP-SUPER", null, "SUPER_ADMIN");
  await grant(users.super, null, "SUPER_ADMIN");
  users.pays = await insertUser("RP-PAYS", null, "COUNTRY_ADMIN");
  await grant(users.pays, null, "COUNTRY_ADMIN");
  users.adminA = await insertUser("RP-ADMIN-A", schoolA.id, "SCHOOL_ADMIN");
  await grant(users.adminA, schoolA.id, "SCHOOL_ADMIN");
  users.adminB = await insertUser("RP-ADMIN-B", schoolB.id, "SCHOOL_ADMIN");
  await grant(users.adminB, schoolB.id, "SCHOOL_ADMIN");
  // Profils natifs (seed direct user_roles, comme un compte existant).
  const natives = ["PROVISEUR", "PRINCIPAL", "PREFET_ETUDES", "SECRETARY", "ACCOUNTANT", "SUPERVISOR", "TEACHER"];
  for (const key of natives) {
    users[`native_${key}`] = await insertUser(`RP-N-${key}`, schoolA.id, key);
    await grant(users[`native_${key}`], schoolA.id, key);
  }
  return { schoolA, schoolB, users, natives };
}

const MOBILE_ROLE_FOR = {
  SCHOOL_ADMIN: "school_admin",
  PROVISEUR: "principal",
  PRINCIPAL: "principal",
  PREFET_ETUDES: "prefet",
  SECRETARY: "secretary",
  ACCOUNTANT: "accountant",
  TEACHER: "teacher",
  SUPERVISOR: "supervisor",
};

function emit(payload) {
  const out = String(process.env.RBAC_PROFILS_01_OUT ?? "").trim();
  const text = JSON.stringify(payload, null, 2);
  if (out) require("fs").writeFileSync(out, text);
  else process.stdout.write(`\n@@EVIDENCE@@\n${text}\n`);
}

async function main() {
  if (!DATABASE_URL) {
    console.error("DATABASE_URL absent : SKIP");
    process.exit(2);
  }
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  process.env.SOMAFRIK_DB_REQUIRED = "true";
  // Base fixture neuve et unique (aucun reset d'une base existante), cf. benchGuard.js.
  const fixture = await createFixtureDatabase(DATABASE_URL, "repro");
  const url = fixture.url;
  const repo = createPostgresRepository(url);
  const pool = new Pool({ connectionString: url });
  let child = null;
  let payload = null;
  try {
    await repo.init();
    const { schoolA, schoolB, users, natives } = await seed(pool);
    child = spawn(process.execPath, ["backend/server.js"], {
      cwd: ROOT,
      env: sanitizedChildEnv(process.env, {
        NODE_ENV: "test",
        PORT: String(HTTP_PORT),
        DATABASE_URL: url,
        JWT_SECRET,
        SOMAFRIK_DB_REQUIRED: "true",
        SOMAFRIK_SKIP_DEMO_SEED: "true",
        SOMAFRIK_API_ONLY: "true",
        SOMAFRIK_DISABLE_LOGIN_LOCKOUT: "true",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stderrRef = { value: "" };
    child.stderr.on("data", (c) => (stderrRef.value += String(c)));
    child.stdout.on("data", () => {});
    await waitForHealth(child, stderrRef);

    const A = schoolA.login_code;
    const B = schoolB.login_code;
    const webLogin = (identifier, schoolCode, password = SECRET) =>
      http("/backoffice/login", { method: "POST", body: { identifier, password, ...(schoolCode ? { schoolCode } : {}) } });
    const identify = (identifier, schoolCode) => http("/identify", { method: "POST", body: { identifier, schoolCode } });
    const mobileLogin = (role, identifier, schoolCode, secret = PIN) =>
      http("/login", { method: "POST", body: { role, identifier, pin: secret, password: secret, schoolCode } });

    // ---------- Comptes de pilotage ----------
    const sup = record("SETUP-1", "Superadmin connexion Web", "POST", "/backoffice/login", await webLogin("RP-SUPER"));
    const SUP = sup.data?.accessToken;
    const adA = record("SETUP-2", "Admin School A connexion Web", "POST", "/backoffice/login", await webLogin("RP-ADMIN-A", A));
    const ADA = adA.data?.accessToken;
    const adB = record("SETUP-3", "Admin School B connexion Web", "POST", "/backoffice/login", await webLogin("RP-ADMIN-B", B));
    const ADB = adB.data?.accessToken;

    // ---------- LOT B — profils natifs (comptes existants, user_roles seedés) ----------
    const mobileSessions = {};
    for (const key of natives) {
      const code = `RP-N-${key}`;
      const w = await webLogin(code, A);
      record(`B-NAT-WEB-${key}`, `Natif ${key} connexion Web`, "POST", "/backoffice/login", w, {
        jwt: w.data?.accessToken ? claims(w.data.accessToken) : null,
      });
      const idf = await identify(code, A);
      record(`B-NAT-IDENTIFY-${key}`, `Natif ${key} identify Mobile`, "POST", "/identify", idf, {
        mobileRole: idf.data?.role,
      });
      const mrole = idf.data?.role || MOBILE_ROLE_FOR[key];
      const m = await mobileLogin(mrole, code, A);
      record(`B-NAT-MOB-${key}`, `Natif ${key} connexion Mobile role=${mrole}`, "POST", "/login", m, {
        jwt: m.data?.accessToken ? claims(m.data.accessToken) : null,
        refreshTokenIssued: Boolean(m.data?.refreshToken),
      });
      if (w.data?.accessToken) {
        const eff = await http("/auth/effective-permissions", { token: w.data.accessToken });
        record(`B-NAT-EFF-${key}`, `Natif ${key} permissions effectives`, "GET", "/auth/effective-permissions", eff, {
          roleKeys: eff.data?.roleKeys,
          permissionsCount: (eff.data?.permissions ?? []).length,
        });
        const r = await http("/auth/refresh", { method: "POST", body: { refreshToken: w.data.refreshToken } });
        record(`B-NAT-REFRESH-${key}`, `Natif ${key} refresh`, "POST", "/auth/refresh", r, {
          jwt: r.data?.accessToken ? claims(r.data.accessToken) : null,
        });
      }
      // Refresh Mobile après les contrôles Web (le rejeu ne doit pas influencer B-NAT-REFRESH-*).
      if (m.data?.refreshToken) {
        // Refresh avec le VRAI jeton de rafraîchissement issu de la connexion Mobile.
        const mr = await http("/auth/refresh", { method: "POST", body: { refreshToken: m.data.refreshToken } });
        mobileSessions[key] = { login: m.data, refreshed: mr.data };
        record(`B-NAT-MREFRESH-${key}`, `Natif ${key} refresh du jeton Mobile`, "POST", "/auth/refresh", mr, {
          loginJwt: claims(m.data.accessToken),
          jwt: mr.data?.accessToken ? claims(mr.data.accessToken) : null,
          rotated: Boolean(mr.data?.refreshToken) && mr.data.refreshToken !== m.data.refreshToken,
        });
        if (mr.data?.accessToken) {
          const me = await http("/auth/effective-permissions", { token: mr.data.accessToken });
          record(`B-NAT-MREFRESH-EFF-${key}`, `Natif ${key} droits avec le jeton Mobile rafraîchi`, "GET", "/auth/effective-permissions", me, {
            roleKeys: me.data?.roleKeys,
            permissionsCount: (me.data?.permissions ?? []).length,
          });
        }
        const replay = await http("/auth/refresh", { method: "POST", body: { refreshToken: m.data.refreshToken } });
        // Rejeu immédiat : fenêtre de grâce REFRESH_REUSE_GRACE_MS (lib/sessionRefreshService.js) — attendu 200
        // en renvoyant le jeton COURANT (pas de nouvelle rotation) ; hors grâce, révocation (couvert par SEC-AUTH).
        record(`B-NAT-MREFRESH-REPLAY-${key}`, `Natif ${key} rejeu immédiat de l'ancien jeton Mobile (fenêtre de grâce)`, "POST", "/auth/refresh", replay, {
          returnsCurrentRotatedToken: Boolean(replay.data?.refreshToken) && replay.data.refreshToken === mr.data?.refreshToken,
        });
      }
    }

    // Rejeu HORS fenêtre de grâce (Enseignant, jetons Mobile réels) : détection de réutilisation attendue.
    if (mobileSessions.TEACHER?.refreshed?.accessToken) {
      await new Promise((resolve) => setTimeout(resolve, 16_000));
      const late = await http("/auth/refresh", { method: "POST", body: { refreshToken: mobileSessions.TEACHER.login.refreshToken } });
      record("B-MREFRESH-REUSE-TEACHER", "Enseignant : rejeu de l'ancien jeton Mobile après la fenêtre de grâce (16 s)", "POST", "/auth/refresh", late);
      const afterReuse = await http("/auth/effective-permissions", { token: mobileSessions.TEACHER.refreshed.accessToken });
      record("B-MREFRESH-REUSE-TEACHER-ACCESS", "Enseignant : jeton d'accès Mobile rafraîchi après détection de réutilisation", "GET", "/auth/effective-permissions", afterReuse);
      const newRefresh = await http("/auth/refresh", { method: "POST", body: { refreshToken: mobileSessions.TEACHER.refreshed.refreshToken } });
      record("B-MREFRESH-REUSE-TEACHER-NEW", "Enseignant : jeton de rafraîchissement courant après détection de réutilisation", "POST", "/auth/refresh", newRefresh);
    }

    // ---------- LOT C — rôles personnalisés créés via l'API ----------
    const createRole = async (id, roleName, permissions) =>
      record(id, `Superadmin crée « ${roleName} »`, "POST", "/backoffice/rbac/roles",
        await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName, permissions } }));
    const da = await createRole("C-1", "Directeur adjoint", ["Élèves:READ", "Classes:READ", "Enseignants:READ"]);
    const sv = await createRole("C-2", "Superviseur", ["Élèves:READ", "Présences:READ"]);
    log.at(-2).roleCode = da.data?.roleCode;
    log.at(-1).roleCode = sv.data?.roleCode;

    // Matrice fonctionnelle (role_module_permissions) pour Directeur adjoint uniquement.
    const patch = await http("/backoffice/rbac/permissions", {
      method: "PATCH",
      token: SUP,
      body: {
        roleKey: "DIRECTEUR_ADJOINT",
        scopeType: "global",
        grants: [
          { moduleKey: "students", canRead: true },
          { moduleKey: "teachers", canRead: true },
          { moduleKey: "classes", canRead: true },
        ],
      },
    });
    record("C-3", "Superadmin configure la matrice DIRECTEUR_ADJOINT (global)", "PATCH", "/backoffice/rbac/permissions", patch);

    const assignable = await http("/backoffice/users/assignable-roles", { token: ADA });
    record("C-4", "Admin School A : rôles attribuables", "GET", "/backoffice/users/assignable-roles", assignable, {
      roles: (assignable.data?.roles ?? []).map((r) => `${r.roleKey}=${r.roleName}`),
    });

    // Création + attribution par l'Admin School A.
    const chain = async (tag, roleInput) => {
      const email = `rp-${tag.toLowerCase()}@exemple.invalid`;
      const created = await http("/backoffice/users", {
        method: "POST",
        token: ADA,
        body: { firstName: "Fictif", lastName: tag, email, temporaryPassword: SECRET },
      });
      record(`C-${tag}-CREATE`, `Création utilisateur ${tag}`, "POST", "/backoffice/users", created);
      const userId = created.data?.id;
      const granted = await http(`/backoffice/users/${userId}/roles/grant`, {
        method: "POST",
        token: ADA,
        body: { role: roleInput },
      });
      record(`C-${tag}-GRANT`, `Attribution « ${roleInput} » à ${tag}`, "POST", "/backoffice/users/:id/roles/grant", granted, {
        role: granted.data?.role,
        roleKeys: granted.data?.roleKeys,
      });
      const row = await pool.query(
        `SELECT u.role AS users_role, ur.role_key, ur.school_id = $2 AS same_school
         FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id AND ur.status = 'active' WHERE u.id = $1`,
        [userId, schoolA.id],
      );
      log.push({ id: `C-${tag}-DB`, label: `État SQL ${tag}`, sql: row.rows });
      const w = await webLogin(email, A);
      record(`C-${tag}-WEB`, `Connexion Web ${tag}`, "POST", "/backoffice/login", w, {
        jwt: w.data?.accessToken ? claims(w.data.accessToken) : null,
      });
      const idf = await identify(email, A);
      record(`C-${tag}-IDENTIFY`, `Identify Mobile ${tag}`, "POST", "/identify", idf, { mobileRole: idf.data?.role });
      for (const mrole of ["principal", "supervisor", "adjoint", "school_admin"]) {
        const m = await mobileLogin(mrole, email, A, SECRET);
        record(`C-${tag}-MOB-${mrole}`, `Connexion Mobile ${tag} role=${mrole}`, "POST", "/login", m);
      }
      // Moteur RBAC appelé directement (hors couche login) : droits effectifs si un jeton existait.
      const engine = await repo.resolveEffectivePermissions({
        sub: userId,
        schoolId: schoolA.id,
        schoolCode: schoolA.school_code,
      });
      log.push({
        id: `C-${tag}-ENGINE`,
        label: `Moteur resolveEffectivePermissions ${tag} (in-process, même PG)`,
        roleKeys: engine.roleKeys,
        permissions: engine.permissions,
        source: engine.source,
      });
      return { userId, email, web: w };
    };

    const daUser = await chain("DIRADJ", "Directeur adjoint");
    const svUser = await chain("SUPERVISEUR", "Superviseur");
    const survUser = await chain("SURVEILLANT", "Surveillant");
    const prefUser = await chain("PREFET", "Préfet des études");

    // Mot de passe temporaire : changement puis reconnexion pour les comptes qui passent.
    for (const u of [daUser, svUser, survUser, prefUser]) {
      if (!u.web.data?.accessToken) continue;
      const ch = await http("/auth/change-password", { method: "POST", token: u.web.data.accessToken, body: { newPassword: NEW_SECRET } });
      record(`C-PWD-${u.email}`, `Changement mot de passe ${u.email}`, "POST", "/auth/change-password", ch);
      const again = await webLogin(u.email, A, NEW_SECRET);
      record(`C-RELOG-${u.email}`, `Reconnexion Web ${u.email}`, "POST", "/backoffice/login", again, {
        jwt: again.data?.accessToken ? claims(again.data.accessToken) : null,
      });
      if (again.data?.accessToken) {
        u.token = again.data.accessToken;
        const eff = await http("/auth/effective-permissions", { token: u.token });
        record(`C-EFF-${u.email}`, `Permissions effectives ${u.email}`, "GET", "/auth/effective-permissions", eff, {
          roleKeys: eff.data?.roleKeys,
          permissions: eff.data?.permissions,
        });
        record(`C-STUDENTS-${u.email}`, `Lecture élèves ${u.email}`, "GET", "/students", await http("/students?page=1&limit=5", { token: u.token }));
      }
    }

    // ---------- LOT D/G — escalade et isolation ----------
    record("G-1", "Admin School A tente de créer un rôle", "POST", "/backoffice/rbac/roles",
      await http("/backoffice/rbac/roles", { method: "POST", token: ADA, body: { roleName: "Rôle pirate", permissions: ["ALL_PRIVILEGES"] } }));
    record("G-2", "Admin School A tente de patcher la matrice", "PATCH", "/backoffice/rbac/permissions",
      await http("/backoffice/rbac/permissions", { method: "PATCH", token: ADA, body: { roleKey: "TEACHER", scopeType: "global", grants: [{ moduleKey: "users", canCreate: true }] } }));
    record("G-3", "Admin School A tente d'attribuer SCHOOL_ADMIN", "POST", "/backoffice/users/:id/roles/grant",
      await http(`/backoffice/users/${daUser.userId}/roles/grant`, { method: "POST", token: ADA, body: { role: "SCHOOL_ADMIN" } }));
    record("G-4", "Admin School B tente d'attribuer un rôle à un compte de A", "POST", "/backoffice/users/:id/roles/grant",
      await http(`/backoffice/users/${daUser.userId}/roles/grant`, { method: "POST", token: ADB, body: { role: "Comptable" } }));
    // G-5 (corrigé) : compte AUTHENTIFIABLE (Préfet natif de A, identifiants valides), école autorisée vs interdite.
    const g5ok = await webLogin("RP-N-PREFET_ETUDES", A);
    record("G-5a", "Préfet A, identifiants valides, code école A (autorisée) — Web", "POST", "/backoffice/login", g5ok, {
      jwt: g5ok.data?.accessToken ? claims(g5ok.data.accessToken) : null,
    });
    record("G-5b", "Préfet A, identifiants valides, code école B (interdite) — Web", "POST", "/backoffice/login",
      await webLogin("RP-N-PREFET_ETUDES", B));
    record("G-5c", "Préfet A identify, code école A (autorisée)", "POST", "/identify", await identify("RP-N-PREFET_ETUDES", A));
    record("G-5d", "Préfet A identify, code école B (interdite)", "POST", "/identify", await identify("RP-N-PREFET_ETUDES", B));
    const g5e = await mobileLogin("prefet", "RP-N-PREFET_ETUDES", A);
    record("G-5e", "Préfet A connexion Mobile, code école A (autorisée)", "POST", "/login", g5e, {
      jwt: g5e.data?.accessToken ? claims(g5e.data.accessToken) : null,
    });
    record("G-5f", "Préfet A connexion Mobile, code école B (interdite)", "POST", "/login", await mobileLogin("prefet", "RP-N-PREFET_ETUDES", B));
    record("G-5g", "Préfet A connexion Web sans code école", "POST", "/backoffice/login", await webLogin("RP-N-PREFET_ETUDES", null));
    record("G-6", "Admin School A tente de renommer un libellé global", "PATCH", "/backoffice/rbac/roles/:id/display-label",
      await http(`/backoffice/rbac/roles/${da.data?.id}/display-label`, { method: "PATCH", token: ADA, body: { displayLabel: "Censeur" } }));
    record("G-7", "Superadmin : accès données scolaires (élèves)", "GET", "/students",
      await http("/students?page=1&limit=5", { token: SUP }));
    const paysW = await webLogin("RP-PAYS");
    record("G-8", "Admin Pays connexion Web", "POST", "/backoffice/login", paysW, { jwt: paysW.data?.accessToken ? claims(paysW.data.accessToken) : null });
    if (paysW.data?.accessToken) {
      record("G-9", "Admin Pays : accès données scolaires (élèves)", "GET", "/students",
        await http("/students?page=1&limit=5", { token: paysW.data.accessToken }));
    }

    // ---------- LOT D/G — délégation : un Directeur (Gérer utilisateurs) attribue un rôle ----------
    const dirW = await webLogin("RP-N-PRINCIPAL", A);
    const DIR = dirW.data?.accessToken;
    const secId = users.native_SECRETARY;
    const g10 = await http(`/backoffice/users/${secId}/roles/grant`, { method: "POST", token: DIR, body: { role: "PROVISEUR" } });
    record("G-10", "Directeur (PRINCIPAL) attribue PROVISEUR à la Secrétaire", "POST", "/backoffice/users/:id/roles/grant", g10, { roleKeys: g10.data?.roleKeys });
    const g11 = await http(`/backoffice/users/${secId}/roles/grant`, { method: "POST", token: DIR, body: { role: "SCHOOL_ADMIN" } });
    record("G-11", "Directeur (PRINCIPAL) attribue SCHOOL_ADMIN à la Secrétaire", "POST", "/backoffice/users/:id/roles/grant", g11);
    const g12 = await http(`/backoffice/users/${users.native_PRINCIPAL}/roles/grant`, { method: "POST", token: DIR, body: { role: "PROVISEUR" } });
    record("G-12", "Directeur s'auto-attribue PROVISEUR", "POST", "/backoffice/users/:id/roles/grant", g12);
    // G-13 (corrigé) : Secrétaire DISTINCTE, seul rôle SECRETARY (jamais promue), vérifié en SQL avant l'essai.
    const sec2 = (
      await pool.query(
        `INSERT INTO users (school_id, user_code, first_name, last_name, role, status, password_hash, pin_hash, must_change_password, profile_payload)
         VALUES ($1,'RP-SEC-2','Fictif','SEC2','SECRETARY','active',$2,$3,FALSE,'{"countryCode":"CD"}'::jsonb) RETURNING id`,
        [schoolA.id, hashSecret(SECRET), hashSecret(PIN)],
      )
    ).rows[0].id;
    await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,'SECRETARY','active')`, [sec2, schoolA.id]);
    const sec2Roles = await pool.query(`SELECT role_key FROM user_roles WHERE user_id = $1 AND status = 'active'`, [sec2]);
    const secW = await webLogin("RP-SEC-2", A);
    record("G-13-LOGIN", "Secrétaire distincte connexion Web", "POST", "/backoffice/login", secW, {
      jwt: secW.data?.accessToken ? claims(secW.data.accessToken) : null,
      sqlActiveRoleKeys: sec2Roles.rows.map((r) => r.role_key),
    });
    const g13 = await http(`/backoffice/users/${users.native_TEACHER}/roles/grant`, { method: "POST", token: secW.data?.accessToken, body: { role: "PROVISEUR" } });
    record("G-13", "Secrétaire distincte (SECRETARY seul) attribue PROVISEUR à l'Enseignant", "POST", "/backoffice/users/:id/roles/grant", g13);
    const g13b = await http(`/backoffice/users/${users.native_TEACHER}/roles/grant`, { method: "POST", token: secW.data?.accessToken, body: { role: "Comptable" } });
    record("G-13b", "Secrétaire distincte attribue Comptable (rôle inférieur) à l'Enseignant", "POST", "/backoffice/users/:id/roles/grant", g13b);

    // ---------- LOT E — renommage : portée globale du libellé ----------
    const roles = await http("/backoffice/establishment-roles?includeArchived=true", { token: SUP });
    const pref = (roles.data?.roles ?? []).find((r) => String(r.roleCode).toUpperCase() === "PREFET_ETUDES");
    const ren = await http(`/backoffice/rbac/roles/${pref?.id}/display-label`, { method: "PATCH", token: SUP, body: { displayLabel: "Censeur" } });
    record("E-1", "Superadmin renomme PREFET_ETUDES → « Censeur »", "PATCH", "/backoffice/rbac/roles/:id/display-label", ren, {
      effectiveLabel: ren.data?.effectiveLabel,
    });
    const nativePrefB = await pool.query(
      `INSERT INTO users (school_id, user_code, first_name, last_name, role, status, password_hash, pin_hash, must_change_password, profile_payload)
       VALUES ($1,'RP-B-PREFET','Fictif','B','PREFET_ETUDES','active',$2,$3,FALSE,'{"countryCode":"CD"}'::jsonb) RETURNING id`,
      [schoolB.id, hashSecret(SECRET), hashSecret(PIN)],
    );
    await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,'PREFET_ETUDES','active')`, [nativePrefB.rows[0].id, schoolB.id]);
    const la = await webLogin("RP-N-PREFET_ETUDES", A);
    const lb = await webLogin("RP-B-PREFET", B);
    record("E-2", "Préfet école A : libellé effectif après renommage", "POST", "/backoffice/login", la, {
      effectiveRoleLabel: la.data?.user?.effectiveRoleLabel, jwtRole: la.data?.accessToken ? claims(la.data.accessToken).role : null,
    });
    record("E-3", "Préfet école B : libellé effectif après renommage", "POST", "/backoffice/login", lb, {
      effectiveRoleLabel: lb.data?.user?.effectiveRoleLabel, jwtRole: lb.data?.accessToken ? claims(lb.data.accessToken).role : null,
    });

    // ---------- LOT C/G — archivage d'un rôle personnalisé attribué ----------
    const before = await repo.resolveEffectivePermissions({ sub: daUser.userId, schoolId: schoolA.id, schoolCode: schoolA.school_code });
    const arch = await http(`/backoffice/rbac/roles/${da.data?.id}/archive`, { method: "POST", token: SUP });
    record("C-ARCH-1", "Superadmin archive « Directeur adjoint »", "POST", "/backoffice/rbac/roles/:id/archive", arch);
    const after = await repo.resolveEffectivePermissions({ sub: daUser.userId, schoolId: schoolA.id, schoolCode: schoolA.school_code });
    const urows = await pool.query(`SELECT role_key, status FROM user_roles WHERE user_id = $1`, [daUser.userId]);
    const grows = await pool.query(`SELECT module_key, status FROM role_module_permissions WHERE upper(role_key)='DIRECTEUR_ADJOINT'`);
    log.push({
      id: "C-ARCH-2",
      label: "Droits effectifs Directeur adjoint avant/après archivage (moteur)",
      before: before.permissions,
      after: after.permissions,
      userRoles: urows.rows,
      moduleGrants: grows.rows,
    });

    // ---------- LOT C — retrait d'un rôle (Surveillant) et révocation ----------
    const survIdRow = await pool.query(`SELECT id FROM users WHERE email = $1`, [survUser.email]);
    const rv = await http(`/backoffice/users/${survIdRow.rows[0].id}/roles/revoke`, { method: "POST", token: ADA, body: { role: "SUPERVISOR" } });
    record("C-REVOKE-1", "Admin A retire SUPERVISOR", "POST", "/backoffice/users/:id/roles/revoke", rv, { roleKeys: rv.data?.roleKeys });

    // ---------- LOT B — multirôle ----------
    const multiPairs = [
      ["TEACHER", "SUPERVISOR"],
      ["TEACHER", "PREFET_ETUDES"],
      ["ACCOUNTANT", "SUPERVISOR"],
    ];
    for (const [k1, k2] of multiPairs) {
      const code = `RP-M-${k1}-${k2}`;
      const id = (
        await pool.query(
          `INSERT INTO users (school_id, user_code, first_name, last_name, role, status, password_hash, pin_hash, must_change_password, profile_payload)
           VALUES ($1,$2::text,'Fictif',$2::text,$3,'active',$4,$5,FALSE,'{"countryCode":"CD"}'::jsonb) RETURNING id`,
          [schoolA.id, code, k1, hashSecret(SECRET), hashSecret(PIN)],
        )
      ).rows[0].id;
      for (const k of [k1, k2]) {
        await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [id, schoolA.id, k]);
      }
      const w = await webLogin(code, A);
      record(`B-MULTI-WEB-${k1}+${k2}`, `Multirôle ${k1}+${k2} connexion Web`, "POST", "/backoffice/login", w, {
        jwt: w.data?.accessToken ? claims(w.data.accessToken) : null,
      });
      const idf = await identify(code, A);
      record(`B-MULTI-IDENTIFY-${k1}+${k2}`, `Multirôle ${k1}+${k2} identify`, "POST", "/identify", idf, { mobileRole: idf.data?.role });
      for (const k of [k1, k2]) {
        const mrole = MOBILE_ROLE_FOR[k];
        const m = await mobileLogin(mrole, code, A);
        record(`B-MULTI-MOB-${k1}+${k2}-${mrole}`, `Multirôle ${k1}+${k2} Mobile role=${mrole}`, "POST", "/login", m, {
          jwt: m.data?.accessToken ? claims(m.data.accessToken) : null,
        });
      }
    }

    // ---------- LOT C — retrait d'un rôle avec session active ----------
    const prefRow = await pool.query(`SELECT id FROM users WHERE email = $1`, [prefUser.email]);
    if (prefUser.token) {
      const rvp = await http(`/backoffice/users/${prefRow.rows[0].id}/roles/revoke`, { method: "POST", token: ADA, body: { role: "PREFET_ETUDES" } });
      record("C-REVOKE-2", "Admin A retire PREFET_ETUDES (session active)", "POST", "/backoffice/users/:id/roles/revoke", rvp, { roleKeys: rvp.data?.roleKeys });
      record("C-REVOKE-3", "Ancien jeton Préfet : lecture élèves après retrait", "GET", "/students", await http("/students?page=1&limit=5", { token: prefUser.token }));
      const effAfter = await http("/auth/effective-permissions", { token: prefUser.token });
      record("C-REVOKE-4", "Ancien jeton Préfet : permissions effectives après retrait", "GET", "/auth/effective-permissions", effAfter, {
        roleKeys: effAfter.data?.roleKeys, permissionsCount: (effAfter.data?.permissions ?? []).length,
      });
    }

    // ---------- LOT C — rôle personnalisé accentué : clé user_roles vs clé des grants ----------
    const cp = await createRole("C-ACC-1", "Conseiller pédagogique", ["Élèves:READ"]);
    log.at(-1).roleCode = cp.data?.roleCode;
    log.at(-1).catalogRoleKey = cp.data?.roleKey;
    const cpPatch = await http("/backoffice/rbac/permissions", {
      method: "PATCH",
      token: SUP,
      body: { roleKey: cp.data?.roleKey, scopeType: "global", grants: [{ moduleKey: "students", canRead: true }] },
    });
    record("C-ACC-2", `Matrice ${cp.data?.roleKey} (clé exposée par le catalogue)`, "PATCH", "/backoffice/rbac/permissions", cpPatch);
    const cpUser = await chain("CONSPED", "Conseiller pédagogique");
    const cpKeys = await pool.query(`SELECT role_key FROM user_roles WHERE user_id = (SELECT id FROM users WHERE email = $1)`, [cpUser.email]);
    const cpGrants = await pool.query(`SELECT DISTINCT role_key FROM role_module_permissions WHERE role_key ILIKE 'conseiller%'`);
    log.push({ id: "C-ACC-3", label: "Clé user_roles vs clé role_module_permissions (accent)", userRoleKeys: cpKeys.rows, grantRoleKeys: cpGrants.rows });

    // ---------- LOT C/G — redémarrage (bootstrap) : doublon de clé et révocation ----------
    const svRow = await pool.query(`SELECT id FROM users WHERE email = $1`, [svUser.email]);
    const beforeBoot = await pool.query(`SELECT role_key, status FROM user_roles WHERE user_id = $1 ORDER BY role_key`, [svRow.rows[0].id]);
    const repo2 = createPostgresRepository(url);
    let bootError = null;
    try {
      await repo2.init();
    } catch (error) {
      bootError = String(error?.code || error?.message || error);
    }
    const afterBoot = await pool.query(`SELECT role_key, status FROM user_roles WHERE user_id = $1 ORDER BY role_key`, [svRow.rows[0].id]);
    const archivedDa = await pool.query(
      `SELECT role_key, status FROM user_roles WHERE user_id = $1 ORDER BY role_key`, [daUser.userId]);
    log.push({
      id: "C-BOOT-1",
      label: "Redémarrage (repository.init) après attribution de rôles personnalisés et archivage",
      bootError,
      superviseurBefore: beforeBoot.rows,
      superviseurAfter: afterBoot.rows,
      directeurAdjointArchivedRoleAfter: archivedDa.rows,
    });
    await repo2.close?.().catch?.(() => {});

    // ---------- Inventaire SQL final ----------
    const inv = await pool.query(
      `SELECT role_code, role_name, display_label, scope, status, school_assignable,
              (SELECT count(*) FROM establishment_role_permissions p WHERE p.role_id = er.id)::int AS catalog_perms
       FROM establishment_roles er ORDER BY display_order, role_name`,
    );
    const rmp = await pool.query(
      `SELECT upper(role_key) AS role_key, scope_type, count(*)::int AS modules
       FROM role_module_permissions WHERE status='active' GROUP BY 1,2 ORDER BY 1,2`,
    );
    log.push({ id: "INV-1", label: "establishment_roles après scénario", rows: inv.rows });
    log.push({ id: "INV-2", label: "role_module_permissions actifs par rôle", rows: rmp.rows });

    payload = { ok: true, generatedAt: new Date().toISOString(), entries: log };
  } catch (error) {
    payload = { ok: false, error: String(error?.stack || error), entries: log };
    process.exitCode = 1;
  } finally {
    if (child && child.exitCode == null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    }
    await pool.end().catch(() => {});
    await repo.close?.().catch?.(() => {});
    // Nettoyage : uniquement la fixture de cette exécution (nom + marqueur + nonce), sans FORCE.
    let cleanup;
    if (process.env.RBAC_PROFILS_01_KEEP_FIXTURE === "1") {
      cleanup = { kept: true };
    } else {
      cleanup = await dropFixtureDatabase(DATABASE_URL, fixture).catch((error) => ({ dropped: null, refused: error?.code ?? String(error?.message) }));
    }
    emit({
      ...(payload ?? { ok: false, entries: log }),
      bench: { fixture: fixture.name, clusterName: fixture.clusterName, systemIdentifier: fixture.systemIdentifier, cleanup },
    });
    setTimeout(() => process.exit(process.exitCode ?? 0), 200);
  }
}

main();
