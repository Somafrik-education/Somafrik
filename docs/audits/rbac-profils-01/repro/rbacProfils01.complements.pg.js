"use strict";

/**
 * RBAC-PROFILS-01 — banc COMPLÉMENTAIRE (revue CTO de #1234). AUDIT, aucune correction produit.
 *
 * Couvre : authentification Parent / Élève (Mobile, refresh réel, refus Web, cross-école),
 * isolation à deux pays et trois établissements, surcharges RBAC par pays / établissement
 * (profil natif en HTTP, profil personnalisé via le moteur), délégation excessive prouvée par
 * comparaison de permissions ET opération métier, contournement multirôle par union de rôles.
 *
 * HTTP réel → backend/server.js → PostgreSQL LOCAL JETABLE (garde renforcée benchGuard.js).
 * Usage :
 *   RBAC_PROFILS_01_CLUSTER_ID=<system_identifier du cluster jetable> \
 *   DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55433/postgres \
 *   RBAC_PROFILS_01_OUT=/chemin/evidence.json \
 *     node docs/audits/rbac-profils-01/repro/rbacProfils01.complements.pg.js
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
const HTTP_PORT = Number(process.env.RBAC_PROFILS_01_PORT ?? 19972);
const JWT_SECRET = crypto.randomBytes(32).toString("hex");
const SECRET = `Rbac-Prof-01-${crypto.randomBytes(6).toString("hex")}!`;
const PIN = String(100000 + crypto.randomInt(800000));

const log = [];
const record = (id, label, method, route, res, extra = {}) => {
  const d = res?.data && typeof res.data === "object" ? res.data : {};
  log.push({
    id,
    label,
    request: `${method} /api${route}`,
    status: res?.status,
    message: d.message ?? d.error ?? undefined,
    code: d.code ?? undefined,
    ...extra,
  });
  return res;
};
const note = (id, label, extra) => log.push({ id, label, ...extra });
const claims = (token) => {
  try {
    const c = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
    return { role: c.role, roleKeys: c.roleKeys, schoolCode: c.schoolCode, permissionsCount: (c.permissions ?? []).length };
  } catch {
    return null;
  }
};
const listOf = (data) => {
  if (Array.isArray(data)) return data;
  for (const key of ["items", "data", "rows", "results", "users", "students", "establishments"]) {
    if (Array.isArray(data?.[key])) return data[key];
  }
  return [];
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
    if (child.exitCode != null) throw new Error(`Backend exited early: ${child.exitCode}\n${stderrRef.value.slice(-2000)}`);
    try {
      if ((await fetch(`http://127.0.0.1:${HTTP_PORT}/api/health`)).ok) return;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Backend health timeout");
}

function emit(payload) {
  const out = String(process.env.RBAC_PROFILS_01_OUT ?? "").trim();
  const text = JSON.stringify(payload, null, 2);
  if (out) require("fs").writeFileSync(out, text);
  else process.stdout.write(`\n@@EVIDENCE@@\n${text}\n`);
}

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
    A: await school(cd, "CD-2026-0981", "RCA", "Institut Compléments A"),
    B: await school(cd, "CD-2026-0982", "RCB", "Institut Compléments B"),
    C: await school(bi, "BI-2026-0983", "RCC", "Institut Compléments C"),
  };
  const passwordHash = hashSecret(SECRET);
  const pinHash = hashSecret(PIN);
  const U = {};
  const user = async (code, schoolKey, roleKeys, { phone = null, countryCode = "CD" } = {}) => {
    const schoolId = schoolKey ? S[schoolKey].id : null;
    const id = (
      await pool.query(
        `INSERT INTO users (school_id, user_code, first_name, last_name, phone, role, status,
                            password_hash, pin_hash, must_change_password, profile_payload)
         VALUES ($1,$2::text,'Fictif',$2::text,$3,$4,'active',$5,$6,FALSE,$7::jsonb) RETURNING id`,
        [schoolId, code, phone, roleKeys[0], passwordHash, pinHash, JSON.stringify({ countryCode, countryScope: countryCode })],
      )
    ).rows[0].id;
    for (const key of roleKeys) {
      await pool.query(`INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1,$2,$3,'active')`, [id, schoolId, key]);
    }
    U[code] = id;
    return id;
  };
  await user("RC-SUPER", null, ["SUPER_ADMIN"]);
  await user("RC-PAYS-CD", null, ["COUNTRY_ADMIN"], { countryCode: "CD" });
  await user("RC-PAYS-BI", null, ["COUNTRY_ADMIN"], { countryCode: "BI" });
  for (const k of ["A", "B", "C"]) {
    await user(`RC-ADMIN-${k}`, k, ["SCHOOL_ADMIN"], { countryCode: k === "C" ? "BI" : "CD" });
    await user(`RC-PREFET-${k}`, k, ["PREFET_ETUDES"], { countryCode: k === "C" ? "BI" : "CD" });
  }
  await user("RC-DIR-A", "A", ["PRINCIPAL"]);
  await user("RC-SEC-D", "A", ["SECRETARY"]);
  await user("RC-TEACHER-A", "A", ["TEACHER"]);
  await user("RC-ACC-A", "A", ["ACCOUNTANT"]);
  // Multirôle : rôle primaire (users.role) = ACCOUNTANT, plus TEACHER.
  await user("RC-M-ACC-TEACHER", "A", ["ACCOUNTANT", "TEACHER"]);
  // Révision 3 : Proviseur SEUL (distinct du compte multirôle de D-7) et Enseignant + Préfet.
  await user("RC-PROV-A", "A", ["PROVISEUR"]);
  await user("RC-M-TEACHER-PREFET", "A", ["TEACHER", "PREFET_ETUDES"]);

  // Données scolaires (école A : 1 année, 1 classe, 2 élèves ; école B : 1 élève).
  const yearA = (
    await pool.query(
      `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
       VALUES ($1,'2026-2027','2026-09-01','2027-08-31',TRUE,'open') RETURNING id`,
      [S.A.id],
    )
  ).rows[0].id;
  const yearB = (
    await pool.query(
      `INSERT INTO academic_years (school_id, name, start_date, end_date, is_current, status)
       VALUES ($1,'2026-2027','2026-09-01','2027-08-31',TRUE,'open') RETURNING id`,
      [S.B.id],
    )
  ).rows[0].id;
  const classA = (
    await pool.query(
      `INSERT INTO classes (school_id, academic_year_id, class_code, name, status) VALUES ($1,$2,'RCA-6A','6e A','active') RETURNING id`,
      [S.A.id, yearA],
    )
  ).rows[0].id;
  const classB = (
    await pool.query(
      `INSERT INTO classes (school_id, academic_year_id, class_code, name, status) VALUES ($1,$2,'RCB-6A','6e A','active') RETURNING id`,
      [S.B.id, yearB],
    )
  ).rows[0].id;
  const student = async (schoolKey, classId, yearId, code, userId = null) => {
    const id = (
      await pool.query(
        `INSERT INTO students (school_id, student_code, first_name, last_name, status, user_id)
         VALUES ($1,$2::text,'Eleve',$2::text,'active',$3) RETURNING id`,
        [S[schoolKey].id, code, userId],
      )
    ).rows[0].id;
    await pool.query(
      `INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES ($1,$2,$3,$4,'active')`,
      [S[schoolKey].id, id, classId, yearId],
    );
    return id;
  };
  // Fiche élève d'abord : le trigger d'identité exige que le compte reprenne le matricule canonique.
  const st1 = await student("A", classA, yearA, "RC-ELEVE-A1");
  const st1Code = (await pool.query(`SELECT student_code FROM students WHERE id = $1`, [st1])).rows[0].student_code;
  const studentUser = await user(st1Code, "A", ["STUDENT"]);
  await pool.query(`UPDATE students SET user_id = $2 WHERE id = $1`, [st1, studentUser]);
  await student("A", classA, yearA, "RC-ELEVE-A2");
  const stB = await student("B", classB, yearB, "RC-ELEVE-B1");
  const parentUser = await user("RC-PARENT-A", "A", ["PARENT"], { phone: "+243990009801" });
  const contact = (
    await pool.query(
      `INSERT INTO contacts (school_id, country_id, first_name, last_name, contact_type, phone, status, user_id)
       VALUES ($1,$2,'Parent','A','parent','+243990009801','active',$3) RETURNING id`,
      [S.A.id, cd, parentUser],
    )
  ).rows[0].id;
  await pool.query(
    `INSERT INTO contact_relations (school_id, country_id, relation_type, contact_id, student_id, status)
     VALUES ($1,$2,'parent_student',$3,$4,'active')`,
    [S.A.id, cd, contact, st1],
  );
  return { S, U, yearA, stB, st1, st1Code };
}

async function main() {
  if (!DATABASE_URL) {
    console.error("DATABASE_URL absent : SKIP");
    process.exit(2);
  }
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  process.env.SOMAFRIK_DB_REQUIRED = "true";
  // Base fixture neuve et unique (aucun reset d'une base existante), cf. benchGuard.js.
  const fixture = await createFixtureDatabase(DATABASE_URL, "compl");
  const url = fixture.url;
  const repo = createPostgresRepository(url);
  const pool = new Pool({ connectionString: url });
  let child = null;
  let payload = null;
  try {
    await repo.init();
    const { S, U, yearA, st1Code } = await seed(pool);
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

    const code = (k) => S[k].login_code;
    const webLogin = (identifier, schoolCode, password = SECRET) =>
      http("/backoffice/login", { method: "POST", body: { identifier, password, ...(schoolCode ? { schoolCode } : {}) } });
    const identify = (identifier, schoolCode) => http("/identify", { method: "POST", body: { identifier, schoolCode } });
    const mobileLogin = (role, identifier, schoolCode, secret) =>
      http("/login", { method: "POST", body: { role, identifier, pin: secret, password: secret, schoolCode } });
    const token = async (id, identifier, schoolKey) => {
      const r = await webLogin(identifier, schoolKey ? code(schoolKey) : null);
      record(id, `Connexion Web ${identifier}`, "POST", "/backoffice/login", r, { jwt: r.data?.accessToken ? claims(r.data.accessToken) : null });
      return r.data?.accessToken;
    };
    const effective = async (tok) => {
      const r = await http("/auth/effective-permissions", { token: tok });
      return { status: r.status, permissions: r.data?.permissions ?? [], roleKeys: r.data?.roleKeys ?? [] };
    };

    const SUP = await token("K-SETUP-1", "RC-SUPER", null);
    const ADA = await token("K-SETUP-2", "RC-ADMIN-A", "A");
    const ADB = await token("K-SETUP-3", "RC-ADMIN-B", "B");
    const ADC = await token("K-SETUP-4", "RC-ADMIN-C", "C");

    // ================= Révision 3 : profils seuls qualifiés par opération (avant toute surcharge) =================
    {
      const pw = await webLogin("RC-PROV-A", code("A"));
      const PROV = pw.data?.accessToken;
      const pe = PROV ? await effective(PROV) : { permissions: [], roleKeys: [] };
      record("V-1", "Proviseur SEUL : modification de l'année académique (permission détenue)", "PATCH", "/v2/academic-years/:id",
        await http(`/v2/academic-years/${yearA}`, { method: "PATCH", token: PROV, body: { name: "2026-2027 (Proviseur seul)" } }), {
          loginStatus: pw.status,
          jwt: PROV ? claims(PROV) : null,
          roleKeys: pe.roleKeys,
          hasAnneesUpdate: pe.permissions.includes("Années Académiques:UPDATE"),
          hasUtilisateursCreate: pe.permissions.includes("Utilisateurs:CREATE"),
        });
      record("V-2", "Proviseur SEUL : création d'utilisateur (permission non détenue)", "POST", "/backoffice/users",
        await http("/backoffice/users", {
          method: "POST",
          token: PROV,
          body: { firstName: "Fictif", lastName: "V2", email: "rc-v2@exemple.invalid", temporaryPassword: SECRET },
        }));
      const tw = await webLogin("RC-M-TEACHER-PREFET", code("A"));
      const TP = tw.data?.accessToken;
      const te = TP ? await effective(TP) : { permissions: [], roleKeys: [] };
      const ts = TP ? await http("/students?page=1&limit=50", { token: TP }) : { status: null };
      record("V-3", "Enseignant + Préfet (sans classe affectée) : liste élèves de A", "GET", "/students", ts, {
        loginStatus: tw.status,
        jwt: TP ? claims(TP) : null,
        roleKeys: te.roleKeys,
        studentCodes: listOf(ts.data).map((x) => x.studentCode ?? x.matricule),
      });
      const tm = await mobileLogin("teacher", "RC-M-TEACHER-PREFET", code("A"), PIN);
      const tms = tm.data?.accessToken ? await http("/students?page=1&limit=50", { token: tm.data.accessToken }) : { status: null };
      record("V-4", "Enseignant + Préfet, session Mobile « teacher » : liste élèves de A", "GET", "/students", tms, {
        loginStatus: tm.status,
        jwt: tm.data?.accessToken ? claims(tm.data.accessToken) : null,
        studentCodes: listOf(tms.data).map((x) => x.studentCode ?? x.matricule),
      });
    }

    // ================= 4. Parent / Élève =================
    const ownCode = st1Code;
    const siblingCode = (await pool.query(`SELECT student_code FROM students WHERE school_id = $1 AND student_code <> $2 LIMIT 1`, [S.A.id, st1Code])).rows[0]?.student_code;
    const bCode = (await pool.query(`SELECT student_code FROM students WHERE school_id = $1 LIMIT 1`, [S.B.id])).rows[0]?.student_code;
    for (const [tag, identifier, mobileRole] of [
      ["PARENT", "+243990009801", "parent_student"],
      ["ELEVE", st1Code, "student"],
    ]) {
      const idf = await identify(identifier, code("A"));
      record(`P-${tag}-1`, `${tag} identify école A`, "POST", "/identify", idf, { mobileRole: idf.data?.role });
      const m = await mobileLogin(mobileRole, identifier, code("A"), SECRET);
      record(`P-${tag}-2`, `${tag} connexion Mobile role=${mobileRole} (mot de passe)`, "POST", "/login", m, {
        jwt: m.data?.accessToken ? claims(m.data.accessToken) : null,
        childrenCount: Array.isArray(m.data?.user?.children) ? m.data.user.children.length : undefined,
        linkedStudentCode: m.data?.user?.linkedStudent?.studentCode,
        refreshTokenIssued: Boolean(m.data?.refreshToken),
      });
      if (m.data?.refreshToken) {
        const r = await http("/auth/refresh", { method: "POST", body: { refreshToken: m.data.refreshToken } });
        record(`P-${tag}-3`, `${tag} refresh du jeton Mobile réel`, "POST", "/auth/refresh", r, {
          jwt: r.data?.accessToken ? claims(r.data.accessToken) : null,
        });
        const eff = await http("/auth/effective-permissions", { token: r.data?.accessToken ?? m.data.accessToken });
        record(`P-${tag}-4`, `${tag} permissions effectives (jeton rafraîchi)`, "GET", "/auth/effective-permissions", eff, {
          roleKeys: eff.data?.roleKeys,
          permissions: eff.data?.permissions,
          childrenCount: Array.isArray(eff.data?.children) ? eff.data.children.length : undefined,
        });
        const st = await http("/students?page=1&limit=50", { token: m.data.accessToken });
        record(`P-${tag}-5`, `${tag} liste élèves`, "GET", "/students", st, {
          studentCodes: listOf(st.data).map((s) => s.studentCode ?? s.matricule),
        });
        const other = await http(`/students/${encodeURIComponent(bCode)}`, { token: m.data.accessToken });
        record(`P-${tag}-6`, `${tag} lecture d'un élève de l'école B`, "GET", "/students/:code", other);
        const own = await http(`/students/${encodeURIComponent(ownCode)}`, { token: m.data.accessToken });
        record(`P-${tag}-6b`, `${tag} lecture de l'élève lié (contrôle positif de P-${tag}-6)`, "GET", "/students/:code", own, {
          studentCode: own.data?.studentCode ?? own.data?.matricule,
        });
        const sibling = await http(`/students/${encodeURIComponent(siblingCode)}`, { token: m.data.accessToken });
        record(`P-${tag}-6c`, `${tag} lecture d'un autre élève de la même classe (école A, non lié)`, "GET", "/students/:code", sibling);
      }
      // Accès Web famille voulu (« Espace Parent », WEB_PLATFORM_DEMO_ROLES) : on vérifie l'isolement de cette session.
      const w = await webLogin(identifier, code("A"));
      record(`P-${tag}-7`, `${tag} connexion Web (espace famille)`, "POST", "/backoffice/login", w, {
        jwt: w.data?.accessToken ? claims(w.data.accessToken) : null,
      });
      if (w.data?.accessToken) {
        const ws = await http("/students?page=1&limit=50", { token: w.data.accessToken });
        record(`P-${tag}-7b`, `${tag} session Web : liste élèves`, "GET", "/students", ws, {
          studentCodes: listOf(ws.data).map((s) => s.studentCode ?? s.matricule),
        });
        record(`P-${tag}-7c`, `${tag} session Web : liste des utilisateurs (back-office)`, "GET", "/backoffice/users",
          await http("/backoffice/users?limit=5", { token: w.data.accessToken }));
      }
      record(`P-${tag}-8`, `${tag} identify avec code école B`, "POST", "/identify", await identify(identifier, code("B")));
      record(`P-${tag}-9`, `${tag} connexion Mobile avec code école B`, "POST", "/login", await mobileLogin(mobileRole, identifier, code("B"), SECRET));
      record(`P-${tag}-10`, `${tag} connexion Mobile mot de passe erroné`, "POST", "/login", await mobileLogin(mobileRole, identifier, code("A"), `${SECRET}x`));
      record(`P-${tag}-11`, `${tag} connexion Mobile role=teacher (rôle non détenu)`, "POST", "/login", await mobileLogin("teacher", identifier, code("A"), SECRET));
    }

    // ================= 5. Deux pays, trois établissements =================
    const PCD = await token("X-1", "RC-PAYS-CD", null);
    const PBI = await token("X-2", "RC-PAYS-BI", null);
    for (const [id, tok, label] of [["X-3", PCD, "Admin Pays CD"], ["X-4", PBI, "Admin Pays BI"]]) {
      const est = await http("/backoffice/establishments?limit=100", { token: tok });
      record(id, `${label} : liste des établissements`, "GET", "/backoffice/establishments", est, {
        codes: listOf(est.data).map((e) => e.code ?? e.schoolCode),
      });
    }
    for (const [id, tok, label] of [["X-5", PCD, "Admin Pays CD"], ["X-6", PBI, "Admin Pays BI"], ["X-7", ADA, "Admin School A"], ["X-8", ADC, "Admin School C"]]) {
      const us = await http("/backoffice/users?limit=200", { token: tok });
      record(id, `${label} : liste des utilisateurs`, "GET", "/backoffice/users", us, {
        schoolCodes: [...new Set(listOf(us.data).map((u) => u.schoolCode ?? null))],
      });
    }
    record("X-9", "Admin Pays CD modifie l'établissement C (BI)", "PATCH", "/backoffice/establishments/:code",
      await http(`/backoffice/establishments/${S.C.school_code}`, { method: "PATCH", token: PCD, body: { city: "Audit-X9" } }));
    record("X-10", "Admin Pays CD lit les paramètres de l'établissement C (BI)", "GET", "/backoffice/establishments/:code/school-settings",
      await http(`/backoffice/establishments/${S.C.school_code}/school-settings`, { token: PCD }));
    record("X-11", "Admin Pays BI lit les paramètres de l'établissement A (CD)", "GET", "/backoffice/establishments/:code/school-settings",
      await http(`/backoffice/establishments/${S.A.school_code}/school-settings`, { token: PBI }));
    record("X-12", "Admin School C (BI) attribue un rôle à un compte de A (CD)", "POST", "/backoffice/users/:id/roles/grant",
      await http(`/backoffice/users/${U["RC-TEACHER-A"]}/roles/grant`, { method: "POST", token: ADC, body: { role: "Comptable" } }));
    record("X-13", "Préfet C (BI), identifiants valides, code école C", "POST", "/backoffice/login", await webLogin("RC-PREFET-C", code("C")));
    record("X-14", "Préfet C (BI), identifiants valides, code école A (CD)", "POST", "/backoffice/login", await webLogin("RC-PREFET-C", code("A")));
    const cityC = await pool.query(`SELECT city FROM schools WHERE id = $1`, [S.C.id]);
    note("X-15", "SQL : ville de l'établissement C après X-9", { city: cityC.rows[0]?.city ?? null });

    // ================= 6. Surcharges RBAC pays / établissement =================
    // 6a. Profil natif authentifiable (PREFET_ETUDES) : preuve HTTP.
    const prefStudents = async (id, label) => {
      for (const k of ["A", "B", "C"]) {
        const tok = (await webLogin(`RC-PREFET-${k}`, code(k))).data?.accessToken;
        const e = await effective(tok);
        const st = await http("/students?page=1&limit=5", { token: tok });
        record(`${id}-${k}`, `${label} — Préfet ${k}`, "GET", "/students", st, {
          hasElevesRead: e.permissions.includes("Élèves:READ"),
        });
      }
    };
    await prefStudents("O-0", "Avant surcharge");
    const ovCountry = await http("/backoffice/rbac/permissions", {
      method: "PATCH",
      token: SUP,
      body: { roleKey: "PREFET_ETUDES", scopeType: "country", countryCode: "CD", grants: [{ moduleKey: "students", canRead: false, canCreate: false, canUpdate: false, canDelete: false }] },
    });
    record("O-1", "Superadmin : surcharge PAYS CD — PREFET_ETUDES sans lecture élèves", "PATCH", "/backoffice/rbac/permissions", ovCountry);
    await prefStudents("O-2", "Après surcharge pays CD");
    const ovSchool = await http("/backoffice/rbac/permissions", {
      method: "PATCH",
      token: SUP,
      body: { roleKey: "PREFET_ETUDES", scopeType: "school", schoolId: S.B.id, grants: [{ moduleKey: "students", canRead: true }] },
    });
    record("O-3", "Superadmin : surcharge ÉTABLISSEMENT B — PREFET_ETUDES lecture élèves rétablie", "PATCH", "/backoffice/rbac/permissions", ovSchool);
    await prefStudents("O-4", "Après surcharge établissement B");
    record("O-5", "Admin School A tente une surcharge sur son propre établissement", "PATCH", "/backoffice/rbac/permissions",
      await http("/backoffice/rbac/permissions", {
        method: "PATCH",
        token: ADA,
        body: { roleKey: "PREFET_ETUDES", scopeType: "school", schoolId: S.A.id, grants: [{ moduleKey: "students", canRead: true }] },
      }));

    // 6b. Profil personnalisé : création, matrice globale, surcharges A et B, attribution A et B.
    const da = await http("/backoffice/rbac/roles", { method: "POST", token: SUP, body: { roleName: "Directeur adjoint", permissions: ["Élèves:READ"] } });
    record("O-6", "Superadmin crée « Directeur adjoint »", "POST", "/backoffice/rbac/roles", da, { roleCode: da.data?.roleCode, roleKey: da.data?.roleKey });
    const daKey = "DIRECTEUR_ADJOINT";
    const patch = (scope, grants) =>
      http("/backoffice/rbac/permissions", { method: "PATCH", token: SUP, body: { roleKey: daKey, ...scope, grants } });
    record("O-7", "Matrice globale : élèves + classes en lecture", "PATCH", "/backoffice/rbac/permissions",
      await patch({ scopeType: "global" }, [{ moduleKey: "students", canRead: true }, { moduleKey: "classes", canRead: true }]));
    record("O-8", "Surcharge école A : élèves retirés, enseignants ajoutés", "PATCH", "/backoffice/rbac/permissions",
      await patch({ scopeType: "school", schoolId: S.A.id }, [{ moduleKey: "students", canRead: false }, { moduleKey: "teachers", canRead: true }]));
    record("O-9", "Surcharge école B : présences ajoutées", "PATCH", "/backoffice/rbac/permissions",
      await patch({ scopeType: "school", schoolId: S.B.id }, [{ moduleKey: "attendance", canRead: true }]));
    const daUsers = {};
    for (const [k, tok] of [["A", ADA], ["B", ADB]]) {
      const created = await http("/backoffice/users", {
        method: "POST",
        token: tok,
        body: { firstName: "Fictif", lastName: `DA${k}`, email: `rc-da-${k.toLowerCase()}@exemple.invalid`, temporaryPassword: SECRET },
      });
      const g = await http(`/backoffice/users/${created.data?.id}/roles/grant`, { method: "POST", token: tok, body: { role: "Directeur adjoint" } });
      record(`O-10-${k}`, `Admin School ${k} crée et attribue « Directeur adjoint »`, "POST", "/backoffice/users/:id/roles/grant", g, {
        createStatus: created.status,
        roleKeys: g.data?.roleKeys,
      });
      daUsers[k] = created.data?.id;
    }
    const engine = async (userId, schoolKey) =>
      repo.resolveEffectivePermissions({ sub: userId, schoolId: S[schoolKey].id, schoolCode: S[schoolKey].school_code });
    const eA = await engine(daUsers.A, "A");
    const eB = await engine(daUsers.B, "B");
    const eAinB = await engine(daUsers.A, "B");
    note("O-11", "Moteur : Directeur adjoint école A (surcharge A)", { roleKeys: eA.roleKeys, permissions: eA.permissions });
    note("O-12", "Moteur : Directeur adjoint école B (surcharge B)", { roleKeys: eB.roleKeys, permissions: eB.permissions });
    note("O-13", "Moteur : compte de A évalué avec le périmètre école B (rôle non détenu en B)", { roleKeys: eAinB.roleKeys, permissions: eAinB.permissions });
    const rmp = await pool.query(
      `SELECT r.scope_type, s.school_code, c.iso_code AS country, r.module_key, r.can_read
       FROM role_module_permissions r LEFT JOIN schools s ON s.id = r.school_id LEFT JOIN countries c ON c.id = r.country_id
       WHERE upper(r.role_key) IN ('DIRECTEUR_ADJOINT','PREFET_ETUDES') AND r.scope_type <> 'global' AND r.status = 'active'
       ORDER BY 1,2,4`,
    );
    note("O-14", "SQL : surcharges non globales enregistrées", { rows: rmp.rows });
    record("O-15", "Directeur adjoint A : connexion Web (surcharges inexerçables en HTTP tant que RC-01)", "POST", "/backoffice/login",
      await webLogin("rc-da-a@exemple.invalid", code("A")));

    // ================= 7. Délégation excessive : permissions + opération métier =================
    const DIR = await token("D-1", "RC-DIR-A", "A");
    const SEC = await token("D-2", "RC-SEC-D", "A");
    const dirEff = await effective(DIR);
    const secBefore = await effective(SEC);
    const yearBody = { name: "2026-2027 (modifié par audit)" };
    record("D-3", "Directeur (PRINCIPAL) modifie l'année académique de A", "PATCH", "/v2/academic-years/:id",
      await http(`/v2/academic-years/${yearA}`, { method: "PATCH", token: DIR, body: yearBody }), {
        hasAnneesUpdate: dirEff.permissions.includes("Années Académiques:UPDATE"),
      });
    record("D-4", "Secrétaire (avant attribution) modifie l'année académique", "PATCH", "/v2/academic-years/:id",
      await http(`/v2/academic-years/${yearA}`, { method: "PATCH", token: SEC, body: yearBody }));
    const g = await http(`/backoffice/users/${U["RC-SEC-D"]}/roles/grant`, { method: "POST", token: DIR, body: { role: "PROVISEUR" } });
    record("D-5", "Directeur attribue PROVISEUR à la Secrétaire", "POST", "/backoffice/users/:id/roles/grant", g, { roleKeys: g.data?.roleKeys });
    const SEC2 = (await webLogin("RC-SEC-D", code("A"))).data?.accessToken;
    const secAfter = await effective(SEC2);
    const dirSet = new Set(dirEff.permissions);
    note("D-6", "Comparaison des permissions effectives (HTTP /auth/effective-permissions)", {
      directeurCount: dirEff.permissions.length,
      secretaireAvantCount: secBefore.permissions.length,
      secretaireApresCount: secAfter.permissions.length,
      secretaireApresRoleKeys: secAfter.roleKeys,
      excedentSurDirecteur: secAfter.permissions.filter((p) => !dirSet.has(p)),
    });
    const op = await http(`/v2/academic-years/${yearA}`, { method: "PATCH", token: SEC2, body: yearBody });
    record("D-7", "Secrétaire promue modifie l'année académique (opération que le Directeur ne peut pas faire)", "PATCH", "/v2/academic-years/:id", op, {
      returnedName: op.data?.name,
    });
    const yr = await pool.query(`SELECT name FROM academic_years WHERE id = $1`, [yearA]);
    const audit = await pool
      .query(`SELECT action FROM audit_logs WHERE action = 'academic_year_update' ORDER BY created_at DESC LIMIT 1`)
      .catch(() => ({ rows: [] }));
    note("D-8", "SQL : effet de l'opération D-7", { academicYearName: yr.rows[0]?.name, auditAction: audit.rows[0]?.action ?? null });

    // ================= Multirôle : union TEACHER + ACCOUNTANT =================
    for (const [id, identifier] of [["M-1", "RC-TEACHER-A"], ["M-2", "RC-ACC-A"], ["M-3", "RC-M-ACC-TEACHER"]]) {
      const w = await webLogin(identifier, code("A"));
      const tok = w.data?.accessToken;
      const e = tok ? await effective(tok) : { permissions: [] };
      const st = tok ? await http("/students?page=1&limit=50", { token: tok }) : { status: null };
      record(id, `${identifier} : liste élèves de A (aucune affectation de classe)`, "GET", "/students", st, {
        loginStatus: w.status,
        jwt: tok ? claims(tok) : null,
        hasElevesRead: e.permissions.includes("Élèves:READ"),
        studentCodes: listOf(st.data).map((s) => s.studentCode ?? s.matricule),
      });
    }
    const mm = await mobileLogin("teacher", "RC-M-ACC-TEACHER", code("A"), PIN);
    const mst = mm.data?.accessToken ? await http("/students?page=1&limit=50", { token: mm.data.accessToken }) : { status: null };
    record("M-4", "RC-M-ACC-TEACHER session Mobile « teacher » : liste élèves", "GET", "/students", mst, {
      loginStatus: mm.status,
      jwt: mm.data?.accessToken ? claims(mm.data.accessToken) : null,
      studentCodes: listOf(mst.data).map((s) => s.studentCode ?? s.matricule),
    });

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
