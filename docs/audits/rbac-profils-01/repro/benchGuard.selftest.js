"use strict";

/**
 * Auto-test de la garde benchGuard.js : chaque cas DOIT être refusé avant tout DROP.
 * Seule action en base : création puis suppression d'une base témoin NON marquée
 * (`somafrik_rbac_profils_01_unmarked`) sur le PostgreSQL local, pour prouver le refus du marqueur.
 *
 *   DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55432/postgres node .../benchGuard.selftest.js
 */

const path = require("path");
const ROOT = path.resolve(__dirname, "../../../..");
const { Pool } = require(path.join(ROOT, "backend", "node_modules/pg"));
const { resetBenchDatabase } = require("./benchGuard");

const BASE = String(process.env.DATABASE_URL ?? "").trim();
const DB = "somafrik_rbac_profils_01_selftest";
const UNMARKED = "somafrik_rbac_profils_01_unmarked";

async function expectRefusal(id, label, fn) {
  try {
    await fn();
    return { id, label, refused: false };
  } catch (error) {
    return { id, label, refused: true, error: `${error.name}: ${String(error.message).split(".")[0]}` };
  }
}

async function main() {
  const local = { ...process.env, RBAC_PROFILS_01_DESTRUCTIVE_OK: DB };
  const results = [];
  results.push(await expectRefusal("GUARD-1", "Opt-in absent", () => resetBenchDatabase(BASE, DB, { ...process.env, RBAC_PROFILS_01_DESTRUCTIVE_OK: "" })));
  results.push(await expectRefusal("GUARD-2", "Opt-in pour une autre base", () => resetBenchDatabase(BASE, DB, { ...process.env, RBAC_PROFILS_01_DESTRUCTIVE_OK: "postgres" })));
  results.push(await expectRefusal("GUARD-3", "Nom de base hors convention (postgres)", () => resetBenchDatabase(BASE, "postgres", { ...process.env, RBAC_PROFILS_01_DESTRUCTIVE_OK: "postgres" })));
  results.push(await expectRefusal("GUARD-4", "Hôte privé (10.0.0.5)", () => resetBenchDatabase("postgres://u:p@10.0.0.5:5432/postgres", DB, local)));
  results.push(await expectRefusal("GUARD-5", "Hôte fournisseur (render.com)", () => resetBenchDatabase("postgres://u:p@dpg-x.oregon-postgres.render.com:5432/postgres", DB, local)));
  results.push(await expectRefusal("GUARD-6", "Paramètre ?host= distant", () => resetBenchDatabase(`${BASE}?host=db.example.org`, DB, local)));
  results.push(await expectRefusal("GUARD-7", "NODE_ENV=production", () => resetBenchDatabase(BASE, DB, { ...local, NODE_ENV: "production" })));
  results.push(await expectRefusal("GUARD-8", "Service Render (RENDER=true)", () => resetBenchDatabase(BASE, DB, { ...local, RENDER: "true" })));
  const admin = new Pool({ connectionString: BASE, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${UNMARKED}`);
    await admin.query(`CREATE DATABASE ${UNMARKED}`);
    results.push(await expectRefusal("GUARD-9", "Base existante sans marqueur", () =>
      resetBenchDatabase(BASE, UNMARKED, { ...process.env, RBAC_PROFILS_01_DESTRUCTIVE_OK: UNMARKED })));
    await admin.query(`DROP DATABASE IF EXISTS ${UNMARKED}`);
  } finally {
    await admin.end();
  }
  const ok = results.every((r) => r.refused);
  process.stdout.write(`${JSON.stringify({ ok, results }, null, 2)}\n`);
  process.exit(ok ? 0 : 1);
}

main();
