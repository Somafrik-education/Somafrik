"use strict";

// SECURITY-TENANT-01 / FINAL-INTEGRITY: catalog-only readiness and virgin bootstrap.
// Existing databases must use the operator migrations. No repair, data mutation,
// or DDL is performed by this module on an existing database.
const fs = require("node:fs");
const path = require("node:path");

const SCHEMA_MARKER = "somafrik:security-tenant-01:schema";
const L1_MARKER = "somafrik:security-tenant-01:l1-migration";
const H4_MARKER = "somafrik:security-tenant-01:h4-migration";

const PARENTS = Object.freeze([
  ["classes", "uq_classes_school_id_id", true],
  ["teachers", "uq_teachers_school_id_id", true],
  ["academic_years", "uq_academic_years_school_id_id", true],
  ["subjects", "uq_subjects_school_id_id", false],
  ["students", "students_school_id_id_uidx", false],
].map(Object.freeze));

const FKS = Object.freeze([
  ["teacher_assignments", "class_id", "classes", "teacher_assignments_class_tenant_fk", L1_MARKER],
  ["teacher_assignments", "subject_id", "subjects", "teacher_assignments_subject_tenant_fk", L1_MARKER],
  ["teacher_assignments", "teacher_id", "teachers", "teacher_assignments_teacher_tenant_fk", L1_MARKER],
  ["teacher_assignments", "academic_year_id", "academic_years", "teacher_assignments_academic_year_tenant_fk", L1_MARKER],
  ["enrollments", "class_id", "classes", "enrollments_class_tenant_fk", L1_MARKER],
  ["enrollments", "student_id", "students", "enrollments_student_tenant_fk", L1_MARKER],
  ["enrollments", "academic_year_id", "academic_years", "enrollments_academic_year_tenant_fk", L1_MARKER],
  ["classes", "academic_year_id", "academic_years", "classes_academic_year_tenant_fk", H4_MARKER],
].map(Object.freeze));

// Inputs are static identifiers, never derived from requests or environment.
const lit = (value) => typeof value === "boolean" ? String(value) : "'" + value.replace(/'/g, "''") + "'";
const values = (rows) => rows.map((row) => "(" + row.map(lit).join(", ") + ")").join(",\n");
const ident = (value) => '"' + value.replace(/"/g, '""') + '"';

const REPLICATION_SQL = `
  pg_catalog.current_setting('session_replication_role') = 'origin'
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_db_role_setting s
    CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) cfg(value)
    WHERE s.setdatabase IN (0, (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()))
      AND pg_catalog.split_part(cfg.value, '=', 1) = 'session_replication_role'
      AND cfg.value <> 'session_replication_role=origin'
  )
`;

const READINESS_SQL = `
WITH parents(tbl, idx, reserved) AS (VALUES ${values(PARENTS)}),
fks(child, col, parent, name, marker) AS (VALUES ${values(FKS)}),
parent_rows AS (
  SELECT p.*, ic.oid AS index_oid,
    CASE
      WHEN ic.oid IS NULL THEN 'absent'
      WHEN NOT COALESCE(ic.relkind = 'i' AND i.indrelid = pg_catalog.to_regclass(pg_catalog.format('public.%I', p.tbl))
        AND am.amname = 'btree' AND i.indisunique AND NOT i.indisexclusion AND i.indimmediate
        AND NOT i.indnullsnotdistinct AND i.indnatts = 2 AND i.indnkeyatts = 2
        AND i.indexprs IS NULL AND i.indpred IS NULL
        AND (SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ord)
             FROM pg_catalog.unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum,ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum)
            = ARRAY['school_id','id']
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(i.indoption::int2[]) o(v) WHERE o.v <> 0)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(i.indclass::oid[]) oc(opc)
          JOIN pg_catalog.pg_opclass op ON op.oid = oc.opc WHERE NOT op.opcdefault), false) THEN 'foreign'
      WHEN NOT (i.indisvalid AND i.indisready AND i.indislive) THEN 'invalid'
      WHEN p.reserved AND COALESCE(pg_catalog.obj_description(ic.oid, 'pg_class'), '') NOT IN (${lit(SCHEMA_MARKER)}, ${lit(L1_MARKER)}) THEN 'unmarked_or_foreign'
      ELSE 'ready'
    END AS state
  FROM parents p
  LEFT JOIN pg_catalog.pg_class ic ON ic.oid = pg_catalog.to_regclass(pg_catalog.format('public.%I', p.idx))
  LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = ic.oid
  LEFT JOIN pg_catalog.pg_am am ON am.oid = ic.relam
), fk_rows AS (
  SELECT f.name,
    CASE
      WHEN c.oid IS NULL THEN 'absent'
      WHEN NOT COALESCE((SELECT count(*) FROM pg_catalog.pg_constraint dup
        WHERE dup.connamespace = 'public'::regnamespace AND dup.conname = f.name) = 1
        AND c.contype = 'f' AND c.conrelid = pg_catalog.to_regclass(pg_catalog.format('public.%I', f.child))
        AND c.confrelid = pg_catalog.to_regclass(pg_catalog.format('public.%I', f.parent))
        AND c.confmatchtype = 's' AND c.confupdtype = 'a' AND c.confdeltype = 'a'
        AND NOT c.condeferrable AND NOT c.condeferred AND c.conparentid = 0
        AND (SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ord)
             FROM pg_catalog.unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum)
            = ARRAY['school_id',f.col]
        AND (SELECT pg_catalog.array_agg(a.attname::text ORDER BY k.ord)
             FROM pg_catalog.unnest(c.confkey) WITH ORDINALITY k(attnum,ord)
             JOIN pg_catalog.pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum)
            = ARRAY['school_id','id']
        AND c.conindid = p.index_oid, false) THEN 'foreign'
      WHEN NOT c.convalidated THEN 'not_valid'
      WHEN COALESCE(pg_catalog.obj_description(c.oid, 'pg_constraint'), '') NOT IN (${lit(SCHEMA_MARKER)}, f.marker) THEN 'unmarked_or_foreign'
      WHEN NOT COALESCE((SELECT count(*) = 4 AND bool_and(t.tgisinternal AND t.tgenabled IN ('O','A'))
        AND count(*) FILTER (WHERE t.tgrelid = c.conrelid) = 2
        AND count(*) FILTER (WHERE t.tgrelid = c.confrelid) = 2
        FROM pg_catalog.pg_trigger t WHERE t.tgconstraint = c.oid), false) THEN 'ri_bad'
      ELSE 'ready'
    END AS state
  FROM fks f
  JOIN parent_rows p ON p.tbl = f.parent
  LEFT JOIN LATERAL (
    SELECT c.* FROM pg_catalog.pg_constraint c
    WHERE c.connamespace = 'public'::regnamespace AND c.conname = f.name ORDER BY c.oid LIMIT 1
  ) c ON true
)
SELECT 'environment' AS kind, 'session_replication_role' AS name,
  CASE WHEN ${REPLICATION_SQL} THEN 'ready' ELSE 'not_origin' END AS state
UNION ALL SELECT 'parent_key', idx, state FROM parent_rows
UNION ALL SELECT 'foreign_key', name, state FROM fk_rows
ORDER BY kind, name
`;

const EXPECTED_NAMES = new Set([
  "environment:session_replication_role",
  ...PARENTS.map(([, name]) => "parent_key:" + name),
  ...FKS.map(([, , , name]) => "foreign_key:" + name),
]);

class TenantIntegrityNotReadyError extends Error {
  constructor(status) {
    super("Intégrité tenant PostgreSQL non conforme ; intervention opérateur et redémarrage requis.");
    this.name = "TenantIntegrityNotReadyError";
    this.code = "TENANT_INTEGRITY_NOT_READY";
    this.statusCode = 503;
    this.integrity = status;
  }
}

function summarizeReadiness(rows) {
  // Fail closed on missing, duplicated or unexpected catalog rows.
  const seen = new Set();
  const issues = [];
  for (const row of rows) {
    const key = row.kind + ":" + row.name;
    if (!EXPECTED_NAMES.has(key) || seen.has(key)) {
      return { ready: false, code: "TENANT_INTEGRITY_NOT_READY", issues: [{ state: "invalid_catalog_result" }] };
    }
    seen.add(key);
    if (row.state !== "ready") issues.push({ kind: row.kind, name: row.name, state: row.state });
  }
  for (const key of EXPECTED_NAMES) {
    if (!seen.has(key)) issues.push({ name: key, state: "missing_catalog_result" });
  }
  return { ready: issues.length === 0, code: issues.length ? "TENANT_INTEGRITY_NOT_READY" : null, issues };
}

async function readTenantIntegrity(queryable) {
  const { rows } = await queryable.query(READINESS_SQL);
  return summarizeReadiness(rows);
}

// Require a genuinely virgin database. An existing empty schema, any user
// table/view/function/type, or any additional installed extension is not virgin.
const VIRGIN_SQL = `
SELECT NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_namespace
  WHERE nspname NOT IN ('public','pg_catalog','information_schema','pg_toast')
    AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%'
) AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public'
) AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
) AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'
) AND NOT EXISTS (
  SELECT 1 FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql'
) AND EXISTS (
  SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='public'
) AS virgin
`;

function schemaDdl() {
  const statements = [];
  for (const [table, index, reserved] of PARENTS) {
    // students_school_id_id_uidx is defined in schema.sql itself.
    if (table === "students") continue;
    statements.push("CREATE UNIQUE INDEX " + ident(index) + " ON public." + ident(table) + " (school_id, id)");
    if (reserved) statements.push("COMMENT ON INDEX public." + ident(index) + " IS " + lit(SCHEMA_MARKER));
  }
  for (const [child,col,parent,name] of FKS) {
    statements.push("ALTER TABLE public." + ident(child) + " ADD CONSTRAINT " + ident(name)
      + " FOREIGN KEY (school_id, " + ident(col) + ") REFERENCES public." + ident(parent) + " (school_id, id)");
    statements.push("COMMENT ON CONSTRAINT " + ident(name) + " ON public." + ident(child) + " IS " + lit(SCHEMA_MARKER));
  }
  return statements.join(";\n") + ";";
}

// The virgin decision, canonical base schema and tenant DDL commit together.
// The transaction lock serializes independent repository processes. An existing
// database only gets a catalog read, even when its business tables are empty.
async function initializeVirginTenantSchema(pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '30s'");
    await client.query("SELECT pg_catalog.pg_advisory_xact_lock(173211901, 20261221)");
    const { rows } = await client.query(VIRGIN_SQL);
    const virgin = rows[0]?.virgin === true;
    if (virgin) {
      const environment = await client.query("SELECT (" + REPLICATION_SQL + ") AS ok");
      if (environment.rows[0]?.ok !== true) throw new TenantIntegrityNotReadyError({ ready:false, code:"TENANT_INTEGRITY_NOT_READY", issues:[{kind:"environment",name:"session_replication_role",state:"not_origin"}] });
      // pg_catalog implicite en premier (UUID natif), public reste le schéma de création.
      await client.query("SET LOCAL search_path TO public, pg_temp");
      await client.query(fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
      await client.query(schemaDdl());
    }
    const status = await readTenantIntegrity(client);
    if (virgin && !status.ready) throw new TenantIntegrityNotReadyError(status);
    await client.query("COMMIT");
    return { installed: virgin, ...status };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { TenantIntegrityNotReadyError, PARENTS, FKS, READINESS_SQL, VIRGIN_SQL, summarizeReadiness, readTenantIntegrity, initializeVirginTenantSchema };
