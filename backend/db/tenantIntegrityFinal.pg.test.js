"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { Pool } = require("pg");
const { assertDisposableLocalDatabaseUrl, assertConnectedToDisposableDatabase } = require("../lib/disposableTestDatabaseGuard");
const { initializeVirginTenantSchema, readTenantIntegrity, FKS } = require("./tenantIntegrityFinal");
const { createPostgresRepository, initializeRepository } = require("./repositoryFactory");

const url = String(process.env.DATABASE_URL || "").trim();
const skip = url ? false : "DATABASE_URL absent";
const created = [];
const prefix = "somafrik_tenant_final_it_" + randomBytes(5).toString("hex");
let admin;
const pools = [];
function namedUrl(name) {
  const parsed = new URL(url);
  parsed.pathname = "/" + name;
  return parsed.toString();
}
async function database(suffix) {
  const name = prefix + "_" + suffix;
  assert.match(name, /^somafrik_tenant_final_it_[a-f0-9]+_[a-z]+$/);
  await admin.query("CREATE DATABASE " + name);
  created.push(name);
  const pool = new Pool({connectionString:namedUrl(name), max:4});
  pools.push(pool);
  await assertConnectedToDisposableDatabase(pool,name);
  return pool;
}
before(async () => {
  if (!url) return;
  assertDisposableLocalDatabaseUrl(url);
  admin = new Pool({connectionString:namedUrl("postgres"),max:1});
  await assertConnectedToDisposableDatabase(admin,"postgres");
  const { rows } = await admin.query(`
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_database WHERE datname='somafrik_disposable_test_cluster'
      AND pg_catalog.shobj_description(oid,'pg_database')='somafrik:disposable-test-cluster'
    ) AS approved
  `);
  assert.equal(rows[0].approved,true,"cluster jetable explicitement marqué requis");
});
after(async () => {
  for (const pool of pools) await pool.end();
  if (admin) {
    try {
      const { waitForNoDatabaseSessions } = require("../lib/pgTestLifecycle");
      for (const name of created.reverse()) {
        assert.equal(await waitForNoDatabaseSessions(admin,name),0,"fixture encore connectée");
        await admin.query("DROP DATABASE " + name);
      }
    }
    finally { await admin.end(); }
  }
});

async function fixture(pool) {
  const country = (await pool.query("INSERT INTO public.countries(name,iso_code,phone_code,currency) VALUES ('Test','ZZ','+000','XXX') RETURNING id")).rows[0].id;
  return Promise.all(["A","B"].map(async tag => {
    const id = (await pool.query("INSERT INTO public.schools(country_id,school_code,name) VALUES ($1,$2,$3) RETURNING id",[country,"FI-"+tag,"School "+tag])).rows[0].id;
    const year = (await pool.query("INSERT INTO public.academic_years(school_id,name) VALUES ($1,'2026') RETURNING id",[id])).rows[0].id;
    const cls = (await pool.query("INSERT INTO public.classes(school_id,academic_year_id,class_code,name) VALUES ($1,$2,$3,$4) RETURNING id",[id,year,"CLASS-"+tag,"Class "+tag])).rows[0].id;
    const subject = (await pool.query("INSERT INTO public.subjects(school_id,subject_code,name) VALUES ($1,$2,$3) RETURNING id",[id,"SUB-"+tag,"Subject "+tag])).rows[0].id;
    const teacher = (await pool.query("INSERT INTO public.teachers(school_id,teacher_code) VALUES ($1,$2) RETURNING id",[id,"TEACH-"+tag])).rows[0].id;
    const student = (await pool.query("INSERT INTO public.students(school_id,student_code,first_name,last_name) VALUES ($1,$2,'Test','Student') RETURNING id",[id,"STU-"+tag])).rows[0].id;
    return {id,year,cls,subject,teacher,student};
  }));
}

test("FINAL-INTEGRITY PG: boot vierge concurrent, 8 FK validées, rejet SQL strict et témoin", {skip}, async () => {
  const pool = await database("fresh");
  const results = await Promise.all([initializeVirginTenantSchema(pool),initializeVirginTenantSchema(pool)]);
  const { rows: uuidDefaults } = await pool.query(`
    SELECT count(*)::int AS n FROM pg_catalog.pg_depend d
    WHERE d.classid='pg_catalog.pg_attrdef'::regclass
      AND d.refclassid='pg_catalog.pg_proc'::regclass
      AND d.refobjid=pg_catalog.to_regprocedure('public.gen_random_uuid()')
  `);
  assert.equal(uuidDefaults[0].n,0,"aucun DEFAULT lié à la fonction publique pgcrypto révocable");
  assert.deepEqual(results.map(x=>x.installed).sort(),[false,true]);
  assert.ok(results.every(x=>x.ready));
  assert.deepEqual(await readTenantIntegrity(pool),{ready:true,code:null,issues:[]});
  const [a,b] = await fixture(pool);
  const ta = "INSERT INTO public.teacher_assignments(school_id,teacher_id,class_id,subject_id,academic_year_id) VALUES ($1,$2,$3,$4,$5)";
  const en = "INSERT INTO public.enrollments(school_id,student_id,class_id,academic_year_id) VALUES ($1,$2,$3,$4)";
  const cls = "INSERT INTO public.classes(school_id,academic_year_id,class_code,name) VALUES ($1,$2,'BAD','BAD')";
  const cases = [
    [ta,[a.id,a.teacher,b.cls,a.subject,a.year],FKS[0][3]],
    [ta,[a.id,a.teacher,a.cls,b.subject,a.year],FKS[1][3]],
    [ta,[a.id,b.teacher,a.cls,a.subject,a.year],FKS[2][3]],
    [ta,[a.id,a.teacher,a.cls,a.subject,b.year],FKS[3][3]],
    [en,[a.id,a.student,b.cls,a.year],FKS[4][3]],
    [en,[a.id,b.student,a.cls,a.year],FKS[5][3]],
    [en,[a.id,a.student,a.cls,b.year],FKS[6][3]],
    [cls,[a.id,b.year],FKS[7][3]],
  ];
  for (const [sql,params,name] of cases) {
    await assert.rejects(pool.query(sql,params),err=>err.code==="23503" && err.constraint===name,name);
  }
  const assignment = (await pool.query(ta + " RETURNING id",[a.id,a.teacher,a.cls,a.subject,a.year])).rows[0].id;
  const enrollment = (await pool.query(en + " RETURNING id",[a.id,a.student,null,a.year])).rows[0].id;
  // Les mêmes huit FK doivent refuser UPDATE et UPSERT, sans changer les témoins.
  for (const [child,col,parent,name] of FKS) {
    const row = child === "teacher_assignments" ? assignment : child === "enrollments" ? enrollment : a.cls;
    const foreign = { classes:b.cls, subjects:b.subject, teachers:b.teacher, students:b.student, academic_years:b.year }[parent];
    await assert.rejects(pool.query(`UPDATE public.${child} SET ${col}=$2 WHERE id=$1`,[row,foreign]), err=>err.code==="23503" && err.constraint===name, name+" UPDATE");
    const sql = child === "teacher_assignments" ? ta : child === "enrollments" ? en : cls.replace("'BAD','BAD'","'UPSERT','UPSERT'");
    const params = child === "teacher_assignments" ? [a.id,a.teacher,a.cls,a.subject,a.year] : child === "enrollments" ? [a.id,a.student,null,a.year] : [a.id,a.year];
    // ID explicit dans INSERT, conflit sur PK, la branche DO UPDATE change une seule FK.
    const insert = sql.replace("(school_id,", "(id,school_id,").replace("VALUES (", "VALUES ($"+(params.length+1)+",");
    const valueIndex = params.length+2;
    // L'INSERT enrollments touche aussi l'unicité (student_id,academic_year_id), même ligne.
    await assert.rejects(pool.query(insert + ` ON CONFLICT (id) DO UPDATE SET ${col}=$${valueIndex}`, [...params,row,foreign]), err=>err.code==="23503" && err.constraint===name, name+" UPSERT");
  }
  // Rebinding parent : isoler le témoin de chaque FK pour vérifier son nom exact.
  const newYear = async tag => (await pool.query("INSERT INTO public.academic_years(school_id,name) VALUES ($1,$2) RETURNING id",[a.id,tag])).rows[0].id;
  const newClass = async (tag,year) => (await pool.query("INSERT INTO public.classes(school_id,academic_year_id,class_code,name) VALUES ($1,$2,$3,'Parent probe') RETURNING id",[a.id,year,tag])).rows[0].id;
  const taYear = await newYear("TA-PARENT");
  await pool.query("UPDATE public.teacher_assignments SET academic_year_id=$2 WHERE id=$1",[assignment,taYear]);
  const enYear = await newYear("EN-PARENT");
  const enClass = await newClass("PARENT-EN",a.year);
  await pool.query("UPDATE public.enrollments SET class_id=$2,academic_year_id=$3 WHERE id=$1",[enrollment,enClass,enYear]);
  const h4Year = await newYear("H4-PARENT");
  await newClass("PARENT-H4",h4Year);
  const parentCases = [
    ["classes",a.cls,b.year,FKS[0][3]],["subjects",a.subject,null,FKS[1][3]],
    ["teachers",a.teacher,null,FKS[2][3]],["academic_years",taYear,null,FKS[3][3]],
    ["classes",enClass,b.year,FKS[4][3]],["students",a.student,null,FKS[5][3]],
    ["academic_years",enYear,null,FKS[6][3]],["academic_years",h4Year,null,FKS[7][3]],
  ];
  for (const [table,id,year,name] of parentCases) {
    const sql = `UPDATE public.${table} SET school_id=$2` + (year ? ",academic_year_id=$3" : "") + " WHERE id=$1";
    await assert.rejects(pool.query(sql,year ? [id,b.id,year] : [id,b.id]),err=>err.code==="23503" && err.constraint===name,name+" parent UPDATE");
  }
  const reboot=await initializeVirginTenantSchema(pool);
  assert.equal(reboot.installed,false);
  assert.equal(reboot.ready,true);
  const {rows}=await pool.query("SELECT count(*)::int AS n FROM pg_catalog.pg_constraint WHERE conname=ANY($1::text[]) AND convalidated",[FKS.map(x=>x[3])]);
  assert.equal(rows[0].n,8);

  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    const {rows:triggers}=await client.query("SELECT t.tgname FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_constraint c ON c.oid=t.tgconstraint WHERE c.conname=$1 AND t.tgrelid='public.classes'::regclass LIMIT 1",[FKS[7][3]]);
    assert.ok(triggers.length);
    await client.query('ALTER TABLE public.classes DISABLE TRIGGER "'+triggers[0].tgname.replace(/"/g,'""')+'"');
    const status=await readTenantIntegrity(client);
    assert.equal(status.ready,false);
    assert.ok(status.issues.some(x=>x.name===FKS[7][3] && x.state==="ri_bad"));
    await client.query("ROLLBACK");
    await client.query("BEGIN");
    await client.query("SET LOCAL session_replication_role = replica");
    assert.equal((await readTenantIntegrity(client)).ready,false);
    await client.query("ROLLBACK");
  } finally {
    await client.query("ROLLBACK").catch(()=>{});
    client.release();
  }
  assert.equal((await readTenantIntegrity(pool)).ready,true);
});

test("FINAL-INTEGRITY PG: base ancienne vide de données et objet homonyme jamais migrés automatiquement", {skip}, async () => {
  const pool=await database("legacy");
  await pool.query(fs.readFileSync(path.join(__dirname,"schema.sql"),"utf8"));
  const reserved=FKS.map(x=>x[3]);
  const before=await pool.query("SELECT conname FROM pg_catalog.pg_constraint WHERE conname=ANY($1::text[]) ORDER BY 1",[reserved]);
  assert.equal(before.rowCount,0);
  const status=await initializeVirginTenantSchema(pool);
  assert.equal(status.installed,false);
  assert.equal(status.ready,false);
  assert.deepEqual((await pool.query("SELECT conname FROM pg_catalog.pg_constraint WHERE conname=ANY($1::text[]) ORDER BY 1",[reserved])).rows,before.rows);
  const other=await database("other");
  await other.query("CREATE TABLE public.uq_classes_school_id_id (id int)");
  const result=await initializeVirginTenantSchema(other);
  assert.equal(result.installed,false);
  assert.equal(result.ready,false);
  assert.equal((await other.query("SELECT to_regclass('public.schools') AS tbl")).rows[0].tbl,null);
});

test("FINAL-INTEGRITY PG: repository réel neuf et factory legacy bloquée sans migration", {skip}, async () => {
  const oldSkip = process.env.SOMAFRIK_SKIP_DEMO_SEED;
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const fresh = await database("runtime");
  const legacy = await database("blocked");
  const freshName = (await fresh.query("SELECT current_database() AS db")).rows[0].db;
  const legacyName = (await legacy.query("SELECT current_database() AS db")).rows[0].db;
  const repo = createPostgresRepository(namedUrl(freshName));
  const blocked = createPostgresRepository(namedUrl(legacyName));
  try {
    await Promise.all([repo.init(),repo.init()]);
    assert.equal((await repo.getTenantIntegrityReadiness()).ready,true);
    assert.equal((await readTenantIntegrity(fresh)).ready,true);
    await legacy.query(fs.readFileSync(path.join(__dirname,"schema.sql"),"utf8"));
    const fingerprint = async () => (await legacy.query(`
      SELECT c.oid::text, c.relname, c.relkind
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' ORDER BY c.oid
    `)).rows;
    const before = await fingerprint();
    const result = await initializeRepository({repository:blocked,required:true});
    assert.equal(result.repository,blocked);
    assert.equal(result.usedFallback,false);
    assert.equal((await blocked.getTenantIntegrityReadiness()).ready,false);
    await assert.rejects(blocked.init(), e=>e.code==="TENANT_INTEGRITY_NOT_READY");
    await assert.rejects(blocked.query("SELECT 1"), e=>e.code==="TENANT_INTEGRITY_NOT_READY");
    assert.deepEqual(await fingerprint(),before);
    assert.equal((await readTenantIntegrity(legacy)).ready,false);
  } finally {
    await repo.close();
    await blocked.close();
    if (oldSkip === undefined) delete process.env.SOMAFRIK_SKIP_DEMO_SEED;
    else process.env.SOMAFRIK_SKIP_DEMO_SEED = oldSkip;
  }
});

test("FINAL-INTEGRITY PG: démarrage HTTP technique, health et routes métier 503 sur legacy", {skip}, async () => {
  const legacy = await database("http");
  await legacy.query(fs.readFileSync(path.join(__dirname,"schema.sql"),"utf8"));
  const name = (await legacy.query("SELECT current_database() AS db")).rows[0].db;
  const probe = net.createServer();
  await new Promise((resolve,reject)=>{probe.once("error",reject);probe.listen(0,"127.0.0.1",resolve);});
  const port = probe.address().port;
  await new Promise(resolve=>probe.close(resolve));
  const child = spawn(process.execPath,[path.join(__dirname,"../server.js")],{
    cwd:path.join(__dirname,".."),
    env:{...process.env,NODE_ENV:"test",DATABASE_URL:namedUrl(name),PORT:String(port),
      SOMAFRIK_DB_REQUIRED:"true",SOMAFRIK_SKIP_DEMO_SEED:"true",SOMAFRIK_API_ONLY:"true"},
    stdio:"ignore",
  });
  const exited = new Promise(resolve => { child.once("exit",resolve); child.once("error",resolve); });
  try {
    let health;
    for (let i=0;i<100;i++) {
      assert.equal(child.exitCode,null,"serveur technique arrêté avant readiness");
      try { health=await fetch(`http://127.0.0.1:${port}/api/health`,{signal:AbortSignal.timeout(1000)}); break; }
      catch { await delay(100); }
    }
    assert.ok(health,"serveur technique non accessible");
    assert.equal(health.status,503);
    const payload=await health.json();
    assert.equal(payload.code,"TENANT_INTEGRITY_NOT_READY");
    assert.equal(payload.database,"postgresql");
    for (const [method,route] of [["GET","/api/classes"],["GET","/api/schools/UNKNOWN"],["POST","/api/login"],["POST","/api/classes"]]) {
      const response=await fetch(`http://127.0.0.1:${port}${route}`,{method});
      assert.equal(response.status,503,route);
      assert.equal((await response.json()).code,"TENANT_INTEGRITY_NOT_READY",route);
    }
    assert.equal((await readTenantIntegrity(legacy)).ready,false);
  } finally {
    child.kill("SIGTERM");
    const timer=setTimeout(()=>child.kill("SIGKILL"),2000);
    await exited;
    clearTimeout(timer);
  }
});
