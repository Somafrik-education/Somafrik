"use strict";

/**
 * SECURITY-TENANT-01 / LOT 1 — garde statique des fichiers de migration (sans PostgreSQL).
 *
 * - aucun code exécuté (hors tests) ne référence les fichiers 20261208_tenant_integrity_* :
 *   pas d'activation au démarrage ni par un script ;
 * - aucune écriture de données métier (INSERT/UPDATE/DELETE/TRUNCATE/COPY), aucun CASCADE ;
 * - les fonctions d'aide dupliquées (fichiers autonomes) sont strictement identiques d'un fichier à l'autre ;
 * - chaque fichier annonce son mode d'exécution et chaque migration a son rollback.
 * La preuve d'intégrité elle-même est PostgreSQL réelle : secTenantIntegrityL1.migration.pg.test.js.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const MIGRATIONS = path.join(__dirname, "migrations");
const FILES = fs.readdirSync(MIGRATIONS).filter((n) => n.startsWith("20261208_tenant_integrity")).sort();
const read = (name) => fs.readFileSync(path.join(MIGRATIONS, name), "utf8");

test("inventaire : préflight, verify, et migration + rollback par étape", () => {
  assert.deepEqual(FILES, [
    "20261208_tenant_integrity.preflight.sql",
    "20261208_tenant_integrity.verify.sql",
    "20261208_tenant_integrity_01_parent_keys.rollback.sql",
    "20261208_tenant_integrity_01_parent_keys.sql",
    "20261208_tenant_integrity_02_teacher_assignments.rollback.sql",
    "20261208_tenant_integrity_02_teacher_assignments.sql",
    "20261208_tenant_integrity_02_teacher_assignments.validate.sql",
    "20261208_tenant_integrity_03_enrollments.rollback.sql",
    "20261208_tenant_integrity_03_enrollments.sql",
    "20261208_tenant_integrity_03_enrollments.validate.sql",
  ]);
});

test("aucune activation : aucun code exécuté ne référence ces fichiers", () => {
  const hits = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(js|mjs|cjs|ts|sh|ya?ml|json)$/.test(entry.name) || /\.test\.js$/.test(entry.name)) continue;
      if (fs.readFileSync(full, "utf8").includes("20261208_tenant_integrity")) hits.push(path.relative(ROOT, full));
    }
  };
  for (const dir of ["backend", "scripts", ".github", "packages"]) {
    if (fs.existsSync(path.join(ROOT, dir))) walk(path.join(ROOT, dir));
  }
  for (const file of ["render.yaml", "package.json", "Dockerfile"]) {
    const full = path.join(ROOT, file);
    if (fs.existsSync(full) && fs.readFileSync(full, "utf8").includes("20261208_tenant_integrity")) hits.push(file);
  }
  assert.deepEqual(hits, []);
});

test("aucune écriture de données métier ni suppression en cascade", () => {
  for (const name of FILES) {
    const sql = read(name).replace(/--[^\n]*/g, "");
    assert.doesNotMatch(sql, /\b(UPDATE|DELETE\s+FROM|TRUNCATE|COPY)\b/i, name);
    for (const m of sql.matchAll(/\bINSERT\s+INTO\s+([\w.]+)/gi)) {
      assert.match(m[1], /^t01_/, `${name} : INSERT INTO ${m[1]} (seules les tables temporaires t01_* sont permises)`);
    }
    assert.doesNotMatch(sql, /\bCASCADE\b/i, name);
    assert.doesNotMatch(sql, /\bDROP\s+(TABLE|SCHEMA|DATABASE)\b(?!\s+IF\s+EXISTS\s+pg_temp\.)(?!\s+pg_temp\.)/i, name);
  }
});

test("fonctions d'aide identiques dans tous les fichiers autonomes", () => {
  const defs = new Map();
  for (const name of FILES) {
    for (const m of read(name).matchAll(/CREATE OR REPLACE FUNCTION (pg_temp\.\w+)[\s\S]*?\n\$\$;/g)) {
      const fn = m[1];
      if (!defs.has(fn)) defs.set(fn, { body: m[0], from: name });
      assert.equal(m[0], defs.get(fn).body, `${fn} diffère entre ${defs.get(fn).from} et ${name}`);
    }
  }
  assert.ok(defs.has("pg_temp.t01_marker"));
  assert.ok(defs.has("pg_temp.t01_index_shape"));
  assert.ok(defs.has("pg_temp.t01_fk_shape"));
});

test("en-têtes : mode d'exécution, verrous bornés, statut LOT 1 non activé", () => {
  for (const name of FILES) {
    const sql = read(name);
    assert.match(sql, /^-- SECURITY-TENANT-01 \/ LOT 1/, name);
    assert.match(sql, /psql -X /, name);
    assert.doesNotMatch(sql, /<url>|postgres(ql)?:\/\//i, `${name} : jamais d'URL (secret) en argument`);
    assert.match(sql, /SET search_path = pg_catalog, public, pg_temp;/, name);
    assert.match(sql, /\\if :\{\?expected_db\}/, `${name} : garde d'identité`);
    assert.match(sql, /pg_temp\.t01_fingerprint\(\) AS t01_fingerprint \\gset/, name);
    if (!/\.(verify|preflight)\.sql$/.test(name)) assert.match(sql, /lock_timeout/, name);
  }
  for (const name of FILES.filter((n) => /_0\d_[a-z_]+\.sql$/.test(n) && !/\.(rollback|validate)\.sql$/.test(n))) {
    assert.match(read(name), /jamais appliqué au démarrage|NI au démarrage/, name);
    assert.ok(FILES.includes(name.replace(/\.sql$/, ".rollback.sql")), `${name} sans rollback`);
  }
  for (const name of FILES.filter((n) => !/\.(verify|preflight)\.sql$/.test(n))) {
    assert.match(read(name), /pg_try_advisory(_xact)?_lock\(735011, 1208\)/, `${name} : opérateurs sérialisés`);
  }
  const keys = read("20261208_tenant_integrity_01_parent_keys.sql");
  assert.match(keys, /HORS transaction/);
  assert.doesNotMatch(keys.replace(/--[^\n]*/g, ""), /IF NOT EXISTS/i, "aucune adoption d'un homonyme concurrent");
  assert.match(read("20261208_tenant_integrity_02_teacher_assignments.sql"), /--single-transaction/);
  assert.match(read("20261208_tenant_integrity_03_enrollments.sql"), /--single-transaction/);
});
