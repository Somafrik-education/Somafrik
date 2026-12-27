"use strict";

/**
 * PEDAGO-PROGRESSION-01 — garde des bancs : resetIsolatedDatabase refuse toute cible non
 * autorisée avant le moindre CREATE DATABASE / DROP SCHEMA (garde SEC-AUTH-03 réutilisée).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { UnsafeTestDatabaseError } = require("./disposableTestDatabaseGuard");
const { resetIsolatedDatabase } = require("./pedagogicalProgressPgFixtures");

const LOCAL = "postgresql://localhost:5432/postgres";
const PROBE_DATABASE = "somafrik_pedago_guard_probe_it";

test("garde : cibles distantes, fournisseurs ou partagées refusées avant toute connexion", async () => {
  for (const url of [
    "postgresql://dpg-abc.frankfurt-postgres.render.com:5432/db",
    "postgresql://db.abcdefgh.supabase.co:5432/postgres",
    "postgresql://aws-0-eu-central-1.pooler.supabase.com:6543/postgres",
    "postgresql://10.0.0.5:5432/db",
    "postgresql://localhost:5432/db?host=db.fictif.example.org",
    "postgresql://localhost:5432/db?hostaddr=10.0.0.9",
    "postgresql:///x?host=/var/run/postgresql",
    "mysql://localhost/db",
    "",
  ]) {
    await assert.rejects(resetIsolatedDatabase(url, PROBE_DATABASE, { env: {} }), UnsafeTestDatabaseError, url || "(vide)");
  }
});

test("garde : environnements protégés refusés même sur une instance locale", async () => {
  for (const env of [{ NODE_ENV: "production" }, { APP_ENV: "preproduction" }, { APP_ENV: "demo" }, { RENDER: "true" }]) {
    await assert.rejects(resetIsolatedDatabase(LOCAL, PROBE_DATABASE, { env }), UnsafeTestDatabaseError, JSON.stringify(env));
  }
});

test("garde : nom de base non dédié au banc refusé", async () => {
  for (const name of ["postgres", "somafrik", "somafrik_prod", "somafrik_it; DROP DATABASE x", "", undefined]) {
    await assert.rejects(resetIsolatedDatabase(LOCAL, name, { env: {} }), /Nom de base de test refusé/, String(name));
  }
});

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
test("garde : refus sans effet — aucune base créée sur l'instance locale", { skip: !DATABASE_URL }, async () => {
  await assert.rejects(
    resetIsolatedDatabase(DATABASE_URL, PROBE_DATABASE, { env: { NODE_ENV: "production" } }),
    UnsafeTestDatabaseError,
  );
  const url = new URL(DATABASE_URL);
  url.pathname = "/postgres";
  const admin = new Pool({ connectionString: url.toString(), max: 1 });
  try {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [PROBE_DATABASE]);
    assert.equal(rowCount, 0, "la base sonde n'a pas été créée");
  } finally {
    await admin.end();
  }
});
