"use strict";

/**
 * SECURITY-TENANT-01 / H4 — FK composite classes (school_id, academic_year_id) → academic_years (school_id, id)
 * (PostgreSQL réel, bases jetables, AUCUN mock).
 *
 * Les fichiers backend/db/migrations/20261210_tenant_integrity_h4_classes_academic_year.* sont exécutés par
 * `psql`, comme l'opérateur. Une fixture legacy explicite permet de vérifier le préflight et
 * le démarrage réel reste compatible une fois toutes les FK posées.
 *
 * Prérequis de la migration : clé parente uq_academic_years_school_id_id (LOT 1, PR #1215). Elle est posée
 * ici par une instruction équivalente (même nom, même forme, même marqueur) pour garder la PR indépendante.
 *
 * Bases créées : somafrik_tenant_h4_it_* (supprimées à la fin ; seules celles créées ici).
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const { Pool } = require("pg");
const { createPostgresRepository } = require("./repositoryFactory");
const { FKS, PARENTS, readTenantIntegrity } = require("./tenantIntegrityFinal");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent (exécuter via npm run test:backend-baseline:pg)";
const DB_PREFIX = "somafrik_tenant_h4_it";
const MIGRATIONS = path.resolve(__dirname, "migrations");
const BASE = "20261210_tenant_integrity_h4_classes_academic_year";
const F = {
  preflight: `${BASE}.preflight.sql`,
  apply: `${BASE}.sql`,
  validate: `${BASE}.validate.sql`,
  rollback: `${BASE}.rollback.sql`,
  verify: `${BASE}.verify.sql`,
};
const SINGLE_TRANSACTION = new Set([F.apply, F.rollback]);
const FK = "classes_academic_year_tenant_fk";
const MARKER = "somafrik:security-tenant-01:h4-migration";
const L1_MARKER = "somafrik:security-tenant-01:l1-migration";

const created = [];
const pools = new Map();

function withDatabase(url, name) {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

function pool(name) {
  if (!pools.has(name)) pools.set(name, new Pool({ connectionString: withDatabase(DATABASE_URL, name), max: 4 }));
  return pools.get(name);
}

async function one(name, sql, params) {
  return (await pool(name).query(sql, params)).rows[0];
}

async function createDatabase(suffix) {
  const name = `${DB_PREFIX}_${suffix}`;
  assert.match(name, /^somafrik_tenant_h4_it_[a-z0-9_]+$/);
  const admin = new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres"), max: 1 });
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    assert.equal(existing.rowCount, 0, `base ${name} déjà présente : résidu d'une exécution précédente`);
    await admin.query(`CREATE DATABASE ${name}`);
    created.push(name);
  } finally {
    await admin.end();
  }
  return name;
}

async function boot(name) {
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(withDatabase(DATABASE_URL, name));
  try {
    await repo.init();
  } finally {
    await repo.pool.end().catch(() => {});
  }
}


// Fixture historique explicite : retrait des seuls objets du bootstrap neuf,
// sur la base jetable créée et suivie par CE fichier, jamais dans le runtime.
async function makeLegacyFixture(name) {
  assert.ok(created.includes(name), "base non créée par ce banc");
  const p = pool(name);
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT current_database() = $1 AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_database WHERE datname = 'somafrik_disposable_test_cluster'
        AND pg_catalog.shobj_description(oid,'pg_database') = 'somafrik:disposable-test-cluster'
    ) AS ok`, [name]);
    assert.equal(rows[0].ok, true);
    assert.equal((await readTenantIntegrity(client)).ready, true);
    for (const [child,,,fk] of FKS) await client.query(`ALTER TABLE public.${child} DROP CONSTRAINT ${fk}`);
    for (const [,index,reserved] of PARENTS) if (reserved) await client.query(`DROP INDEX public.${index}`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function fingerprint(name) {
  return (await one(name,
    `SELECT md5(concat_ws('|', current_database(), current_setting('server_version_num')::int / 10000,
       (SELECT count(*) FROM public.schools), (SELECT min(created_at)::date FROM public.schools),
       (SELECT string_agg(md5(id::text), ',' ORDER BY id) FROM public.schools))) AS f`)).f;
}

/** Exécute un fichier H4 avec psql ; connexion par variables PG*, jamais d'URL ni de secret en argument. */
async function psql(name, file, { vars, fingerprint: fp, env: extraEnv } = {}) {
  const parsed = new URL(withDatabase(DATABASE_URL, name));
  const vs = { expected_db: name, expected_fingerprint: fp ?? (await fingerprint(name)), ...vars };
  const args = ["-X", "-A", "-F", "|", "-v", "ON_ERROR_STOP=1"];
  for (const [k, v] of Object.entries(vs)) if (v !== undefined) args.push("-v", `${k}=${v}`);
  if (SINGLE_TRANSACTION.has(file)) args.push("--single-transaction");
  args.push("-f", path.join(MIGRATIONS, file));
  assert.ok(!args.some((a) => /:\/\/|password/i.test(a)), "aucun secret ni URL en argument");
  const env = {
    PATH: process.env.PATH,
    PGCONNECT_TIMEOUT: "10",
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || "5432",
    PGDATABASE: name,
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    ...extraEnv,
  };
  return new Promise((resolve, reject) => {
    const child = spawn("psql", args, { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function psqlOk(name, file, opts) {
  const res = await psql(name, file, opts);
  assert.equal(res.code, 0, `${file} : code ${res.code}\n${res.stdout}\n${res.stderr}`);
  return res;
}

async function psqlFails(name, file, pattern, opts) {
  const res = await psql(name, file, opts);
  assert.equal(res.code, 3, `${file} devait échouer (ON_ERROR_STOP) : code ${res.code}\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stderr, pattern);
  return res;
}

async function readiness(name, opts) {
  const { stdout } = await psqlOk(name, F.verify, opts);
  const rows = stdout.split("\n").map((l) => l.split("|")).filter((c) => c.length === 3 && c[0] !== "item");
  return Object.fromEntries(rows.map(([item, state, ok]) => [item, { state, ok: ok === "t" }]));
}

async function fkState(name) {
  return one(name,
    `SELECT con.convalidated AS validated, obj_description(con.oid, 'pg_constraint') AS note, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con WHERE con.conname = $1 AND con.conrelid = 'public.classes'::regclass`, [FK]);
}

async function classesFingerprint(name) {
  return (await one(name, "SELECT md5(coalesce(string_agg(c::text, ',' ORDER BY id), '')) AS f FROM classes c")).f;
}

/** Prérequis LOT 1 : même nom, même forme, même marqueur que 20261208_tenant_integrity_01_parent_keys.sql. */
async function parentKey(name) {
  await pool(name).query("CREATE UNIQUE INDEX uq_academic_years_school_id_id ON public.academic_years USING btree (school_id, id)");
  await pool(name).query(`COMMENT ON INDEX public.uq_academic_years_school_id_id IS '${L1_MARKER}'`);
}

const SCHOOL_CODES = { A: "CD-2026-0941", B: "CD-2026-0942" };

async function seedSchool(name, short) {
  const p = pool(name);
  const countryId = (await one(name,
    `INSERT INTO countries (name, iso_code, phone_code, currency) VALUES ('RDC','CD','+243','CDF')
     ON CONFLICT (iso_code) DO UPDATE SET name = EXCLUDED.name RETURNING id`)).id;
  await p.query("ALTER TABLE schools DISABLE TRIGGER USER");
  let schoolId;
  try {
    schoolId = (await one(name,
      "INSERT INTO schools (country_id, school_code, login_code, short_code, name, status) VALUES ($1,$2,$3,$4,$5,'active') RETURNING id",
      [countryId, SCHOOL_CODES[short], `CD-H4${short}-26-001`, `H4${short}`, `École H4 ${short}`])).id;
  } finally {
    await p.query("ALTER TABLE schools ENABLE TRIGGER USER");
  }
  const yearId = (await one(name, "INSERT INTO academic_years (school_id, name) VALUES ($1,'2026-2027') RETURNING id", [schoolId])).id;
  const classId = (await one(name,
    "INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES ($1,$2,$3,'Classe') RETURNING id",
    [schoolId, yearId, `H4-${short}-C1`])).id;
  return { schoolId, yearId, classId };
}

async function database(suffix) {
  const name = await createDatabase(suffix);
  await boot(name);
  await makeLegacyFixture(name);
  const A = await seedSchool(name, "A");
  const B = await seedSchool(name, "B");
  return { name, A, B };
}

let seq = 0;
function insertClass(name, schoolId, yearId) {
  seq += 1;
  return pool(name).query("INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES ($1,$2,$3,$4) RETURNING id",
    [schoolId, yearId, `H4-X-${seq}`, `Classe X${seq}`]);
}

before(() => {
  if (skip) return;
  execFileSync("psql", ["--version"], { stdio: "ignore" });
  const host = new URL(DATABASE_URL).hostname;
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(host), `cluster de test non local : ${host}`);
});

after(async () => {
  for (const p of pools.values()) await p.end().catch(() => {});
  if (skip || !created.length) return;
  const admin = new Pool({ connectionString: withDatabase(DATABASE_URL, "postgres"), max: 1 });
  try {
    for (const name of created) {
      assert.match(name, /^somafrik_tenant_h4_it_[a-z0-9_]+$/);
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
});

test("H4-01. fichiers : aucune référence au démarrage, en-têtes opérateur, aucune écriture de données", () => {
  const files = Object.values(F);
  for (const file of files) {
    const sql = fs.readFileSync(path.join(MIGRATIONS, file), "utf8");
    assert.match(sql, /psql -X -v ON_ERROR_STOP=1/, file);
    assert.match(sql, /SET search_path = pg_catalog, public, pg_temp;/, file);
    assert.match(sql, /expected_fingerprint/, file);
    assert.doesNotMatch(sql, /postgres(ql)?:\/\//i, file);
    assert.doesNotMatch(sql, /^\s*(UPDATE|DELETE|TRUNCATE|COPY|INSERT INTO public\.)/im, `${file} : aucune écriture de données`);
    assert.doesNotMatch(sql, /CASCADE/i, file);
    assert.match(sql, new RegExp(MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), file);
  }
  for (const file of [F.apply, F.validate, F.rollback]) {
    assert.match(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"), /pg_try_advisory_(xact_)?lock\(735011, 1208\)/, file);
  }
  // Aucune référence dans le code runtime/déploiement. Seuls les deux bancs opérateur
  // explicitement nommés peuvent exécuter ces scripts sur leurs fixtures jetables.
  let refs = "";
  try {
    refs = execFileSync("git", ["grep", "-l", BASE, "--", "backend", "scripts", "package.json", ":!backend/db/migrations",
      ":!backend/db/secTenantClassYearH4.migration.pg.test.js",
      ":!backend/db/secTenantIntegrityL1.migration.pg.test.js"], { cwd: path.resolve(__dirname, "../.."), encoding: "utf8" });
  } catch (error) {
    if (error.status !== 1) throw error; // 1 = aucune occurrence
  }
  assert.equal(refs.trim(), "");
});

test("H4-02. fixture legacy : FK absente ; écart H4 encore accepté ; préflight STOP sans clé parente puis GO", { skip }, async () => {
  const { name, A, B } = await database("boot");
  assert.equal(await fkState(name), undefined, "la fixture legacy ne possède pas la FK");
  await assert.rejects(boot(name), error => error.code === "TENANT_INTEGRITY_NOT_READY");
  assert.equal(await fkState(name), undefined, "le démarrage ne répare pas la FK");
  // Sans FK, une classe de A peut référencer l'année de B : c'est l'écart H4.
  const leak = await insertClass(name, A.schoolId, B.yearId);
  await pool(name).query("DELETE FROM classes WHERE id = $1", [leak.rows[0].id]); // ligne créée par CE test uniquement
  await psqlFails(name, F.preflight, /TENANT_INTEGRITY_H4_PREFLIGHT_STOP : parent_key=1/);
  await parentKey(name);
  const pre = await psqlOk(name, F.preflight);
  assert.match(pre.stderr, /TENANT_INTEGRITY_H4_PREFLIGHT_GO/);
  assert.match(pre.stdout, /^cross_tenant\|0\|$/m);
});

test("H4-03. application : prérequis manquant refusé ; NOT VALID marquée ; écritures inter-établissements rejetées (23503)", { skip }, async () => {
  const { name, A, B } = await database("apply");
  await psqlFails(name, F.apply, /TENANT_INTEGRITY_PREREQUISITES_MISSING/);
  assert.equal(await fkState(name), undefined, "rien de créé");

  await parentKey(name);
  const before = await classesFingerprint(name);
  await psqlOk(name, F.apply);
  const fk = await fkState(name);
  assert.equal(fk.validated, false);
  assert.equal(fk.note, MARKER);
  assert.equal(fk.def, "FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years(school_id, id) NOT VALID");
  assert.equal(await classesFingerprint(name), before, "aucune donnée modifiée");

  await assert.rejects(insertClass(name, A.schoolId, B.yearId), (e) => e.code === "23503" && e.constraint === FK);
  await assert.rejects(pool(name).query("UPDATE classes SET academic_year_id = $1 WHERE id = $2", [B.yearId, A.classId]),
    (e) => e.code === "23503" && e.constraint === FK);
  await assert.rejects(pool(name).query("UPDATE classes SET school_id = $1 WHERE id = $2", [B.schoolId, A.classId]),
    (e) => e.code === "23503" && e.constraint === FK);
  await insertClass(name, A.schoolId, A.yearId); // même établissement : accepté
  // Suppression d'une année encore référencée : refusée (NO ACTION), aucune cascade.
  await assert.rejects(pool(name).query("DELETE FROM academic_years WHERE id = $1", [B.yearId]), (e) => e.code === "23503");
});

test("H4-04. validation, readiness, idempotence, démarrage réel compatible, retour arrière par provenance", { skip }, async () => {
  const { name } = await database("validate");
  await parentKey(name);
  assert.equal((await readiness(name)).READY.ok, false);
  await psqlFails(name, F.verify, /TENANT_INTEGRITY_H4_NOT_READY/, { vars: { gate: 1 } });

  await psqlOk(name, F.apply);
  await psqlOk(name, F.validate);
  assert.equal((await fkState(name)).validated, true);
  const r = await readiness(name);
  assert.deepEqual(r.foreign_key, { state: `valid:migration:ri_ok`, ok: true });
  assert.equal(r.READY.ok, true);
  assert.match((await psqlOk(name, F.verify, { vars: { gate: 1 } })).stderr, /TENANT_INTEGRITY_H4_READY/);

  // Idempotence.
  await psqlOk(name, F.apply);
  await psqlOk(name, F.validate);
  assert.equal((await fkState(name)).validated, true);

  // H4 seul ne suffit pas : fournir le témoin complémentaire des 7 FK LOT 1.
  await assert.rejects(boot(name), error => error.code === "TENANT_INTEGRITY_NOT_READY");
  for (const [tbl,index,reserved] of PARENTS) {
    if (!reserved || tbl === "academic_years") continue;
    await pool(name).query(`CREATE UNIQUE INDEX ${index} ON public.${tbl} (school_id,id)`);
    await pool(name).query(`COMMENT ON INDEX public.${index} IS 'somafrik:security-tenant-01:schema'`);
  }
  for (const [child,col,parent,fk] of FKS.slice(0,7)) {
    await pool(name).query(`ALTER TABLE public.${child} ADD CONSTRAINT ${fk} FOREIGN KEY (school_id,${col}) REFERENCES public.${parent}(school_id,id)`);
    await pool(name).query(`COMMENT ON CONSTRAINT ${fk} ON public.${child} IS 'somafrik:security-tenant-01:schema'`);
  }
  // Démarrage réel avec le schéma complet : H4 migrée conservée.
  await boot(name);
  assert.equal((await fkState(name)).note, MARKER);
  assert.equal((await readiness(name)).READY.ok, true);

  // Retour arrière : supprime uniquement la FK marquée ; la clé parente (LOT 1) est conservée.
  await psqlOk(name, F.rollback);
  assert.equal(await fkState(name), undefined);
  assert.ok(await one(name, "SELECT 1 AS ok FROM pg_class WHERE relname = 'uq_academic_years_school_id_id'"));
  await psqlOk(name, F.rollback); // idempotent
});

test("H4-05. écart préexistant : préflight STOP, VALIDATE échoue sans rien corriger, FK reste NOT VALID", { skip }, async () => {
  const { name, A, B } = await database("gap");
  await parentKey(name);
  await insertClass(name, A.schoolId, B.yearId); // écart H4 injecté AVANT la FK
  const before = await classesFingerprint(name);

  await psqlFails(name, F.preflight, /TENANT_INTEGRITY_H4_PREFLIGHT_STOP : cross_tenant=1/);
  await psqlOk(name, F.apply); // NOT VALID : n'examine pas l'existant
  const res = await psql(name, F.validate);
  assert.equal(res.code, 3);
  assert.match(res.stderr, /classes_academic_year_tenant_fk/);
  assert.equal((await fkState(name)).validated, false);
  assert.equal(await classesFingerprint(name), before, "aucune correction ni suppression automatique");
  assert.equal((await readiness(name)).READY.ok, false);
});

test("H4-06. objet étranger homonyme : application et retour arrière refusés, objet intact", { skip }, async () => {
  const { name } = await database("foreign");
  await parentKey(name);
  // Même nom, autre définition (CHECK) et sans marqueur.
  await pool(name).query(`ALTER TABLE classes ADD CONSTRAINT ${FK} CHECK (academic_year_id IS NOT NULL)`);
  await psqlFails(name, F.apply, /TENANT_INTEGRITY_FOREIGN_OBJECT/);
  await psqlFails(name, F.rollback, /TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT/);
  assert.match((await fkState(name)).def, /^CHECK/);
  await pool(name).query(`ALTER TABLE classes DROP CONSTRAINT ${FK}`); // objet créé par CE test

  // FK exacte mais NON marquée (créée hors procédure) : refusée aussi.
  await pool(name).query(`ALTER TABLE classes ADD CONSTRAINT ${FK} FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years (school_id, id) NOT VALID`);
  await psqlFails(name, F.apply, /TENANT_INTEGRITY_FOREIGN_OBJECT/);
  await psqlFails(name, F.rollback, /TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT/);
  assert.equal((await fkState(name)).note, null);
});

test("H4-07. identité, opérateur concurrent, lock_timeout : refus propres, rien de créé", { skip }, async () => {
  const { name } = await database("guards");
  await parentKey(name);
  await psqlFails(name, F.apply, /TENANT_INTEGRITY_IDENTITY : base courante différente/, { vars: { expected_db: "autre_base" } });
  const id = await psqlFails(name, F.apply, /étape 1 \(identify\) terminée/, { fingerprint: "identify" });
  assert.match(id.stdout, new RegExp(await fingerprint(name)));
  await psqlFails(name, F.apply, /empreinte différente/, { fingerprint: "0".repeat(32) });

  const holder = await pool(name).connect();
  try {
    await holder.query("SELECT pg_advisory_lock(735011, 1208)");
    await psqlFails(name, F.apply, /TENANT_INTEGRITY_CONCURRENT_OPERATOR/);
    await psqlFails(name, F.validate, /TENANT_INTEGRITY_CONCURRENT_OPERATOR/);
    await holder.query("SELECT pg_advisory_unlock(735011, 1208)");

    // Écriture en cours sur academic_years (RowExclusiveLock) : ADD FK attend puis échoue en 55P03.
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE academic_years IN ROW EXCLUSIVE MODE");
    const res = await psqlFails(name, F.apply, /lock timeout|canceling statement due to lock timeout/i);
    assert.ok(res);
    await holder.query("ROLLBACK");
  } finally {
    holder.release();
  }
  assert.equal(await fkState(name), undefined, "aucun objet partiel");
});

test("H4-08. readiness : triggers RI hors origin ou session_replication_role ≠ origin => non prêt", { skip }, async () => {
  const { name } = await database("ri");
  await parentKey(name);
  await psqlOk(name, F.apply);
  await psqlOk(name, F.validate);
  assert.equal((await readiness(name)).READY.ok, true);

  const r1 = await readiness(name, { env: { PGOPTIONS: "-c session_replication_role=replica" } });
  assert.equal(r1.environment.ok, false);
  assert.equal(r1.READY.ok, false);

  const trig = await one(name,
    `SELECT t.tgname FROM pg_trigger t JOIN pg_constraint c ON c.oid = t.tgconstraint
      WHERE c.conname = $1 AND t.tgrelid = 'public.classes'::regclass LIMIT 1`, [FK]);
  await pool(name).query(`ALTER TABLE classes ENABLE REPLICA TRIGGER "${trig.tgname}"`);
  const r2 = await readiness(name);
  assert.match(r2.foreign_key.state, /ri_bad\(4:/);
  assert.equal(r2.READY.ok, false);
  await psqlFails(name, F.verify, /TENANT_INTEGRITY_H4_NOT_READY/, { vars: { gate: 1 } });
  await pool(name).query(`ALTER TABLE classes ENABLE TRIGGER "${trig.tgname}"`);
  assert.equal((await readiness(name)).READY.ok, true);
});
