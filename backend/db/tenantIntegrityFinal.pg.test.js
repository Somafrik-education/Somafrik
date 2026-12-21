"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
const { assertDisposableLocalDatabaseUrl, assertConnectedToDisposableDatabase } = require("../lib/disposableTestDatabaseGuard");
const { initializeVirginTenantSchema, readTenantIntegrity, FKS } = require("./tenantIntegrityFinal");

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
    try { for (const name of created.reverse()) await admin.query("DROP DATABASE " + name + " WITH (FORCE)"); }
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
  await pool.query(ta,[a.id,a.teacher,a.cls,a.subject,a.year]);
  await pool.query(en,[a.id,a.student,null,a.year]);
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
