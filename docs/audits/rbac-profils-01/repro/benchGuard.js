"use strict";

/**
 * RBAC-PROFILS-01 — garde renforcée des bancs destructifs (DROP SCHEMA public).
 *
 * S'ajoute à la garde produit `backend/lib/disposableTestDatabaseGuard.js` (SEC-AUTH-03) :
 *  1. opt-in explicite : RBAC_PROFILS_01_DESTRUCTIVE_OK doit valoir exactement le nom de la base visée ;
 *  2. nom de base imposé : préfixe `somafrik_rbac_profils_01_`, caractères [a-z0-9_] ;
 *  3. hôte strictement loopback (pas de plage privée) côté URL ET côté serveur (`inet_server_addr()`),
 *     ou socket Unix locale (adresse NULL) ;
 *  4. marqueur : une base existante n'est réinitialisée que si elle porte le commentaire
 *     `rbac-profils-01:disposable` posé par le banc à sa création ; sinon refus ;
 *  5. aucune autre session connectée à la base visée au moment du DROP ;
 *  6. le serveur enfant reçoit un environnement assaini (aucune variable PG*, DATABASE_URL secondaire,
 *     SUPABASE*, RENDER*), afin qu'il ne puisse joindre aucune autre base.
 * Ne journalise jamais l'URL (mot de passe).
 */

const path = require("path");
const ROOT = path.resolve(__dirname, "../../../..");
const { Pool } = require(path.join(ROOT, "backend", "node_modules/pg"));
const {
  assertDisposableLocalDatabaseUrl,
  assertConnectedToDisposableDatabase,
} = require(path.join(ROOT, "backend", "lib/disposableTestDatabaseGuard"));

const DATABASE_PREFIX = "somafrik_rbac_profils_01_";
const MARKER = "rbac-profils-01:disposable";
const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const STRICT_LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1"]);
const CHILD_ENV_DENYLIST = /^(PG[A-Z_]*|DATABASE_URL_.+|.+_DATABASE_URL|SUPABASE.*|RENDER.*|PREPROD.*|PROD_.*)$/i;

class BenchRefused extends Error {
  constructor(reason) {
    super(`Banc RBAC-PROFILS-01 refusé : ${reason}`);
    this.name = "BenchRefused";
  }
}

function withDatabaseName(databaseUrl, databaseName) {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

function assertBenchPreconditions(databaseUrl, itDatabase, env = process.env) {
  if (!itDatabase.startsWith(DATABASE_PREFIX) || !/^[a-z0-9_]+$/.test(itDatabase)) {
    throw new BenchRefused("nom de base hors convention");
  }
  if (String(env.RBAC_PROFILS_01_DESTRUCTIVE_OK ?? "") !== itDatabase) {
    throw new BenchRefused(`opt-in absent : RBAC_PROFILS_01_DESTRUCTIVE_OK=${itDatabase} requis`);
  }
  assertDisposableLocalDatabaseUrl(databaseUrl, env);
  const host = new URL(databaseUrl).hostname.toLowerCase();
  if (!STRICT_LOOPBACK_HOSTS.has(host)) throw new BenchRefused("hôte non loopback");
}

async function assertStrictLoopbackServer(pool) {
  const { rows } = await pool.query("SELECT host(inet_server_addr()) AS addr, pg_is_in_recovery() AS replica");
  const addr = rows[0]?.addr == null ? null : String(rows[0].addr);
  if (addr !== null && !STRICT_LOOPBACK_ADDRS.has(addr)) throw new BenchRefused("serveur non loopback");
  if (rows[0]?.replica) throw new BenchRefused("serveur en réplication");
}

async function databaseMarker(pool, name) {
  const { rows } = await pool.query(
    "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = $1",
    [name],
  );
  if (!rows.length) return { exists: false, marker: null };
  return { exists: true, marker: rows[0].marker };
}

/** Crée (ou réinitialise) la base du banc après toutes les vérifications ; renvoie son URL. */
async function resetBenchDatabase(databaseUrl, itDatabase, env = process.env) {
  assertBenchPreconditions(databaseUrl, itDatabase, env);
  const admin = new Pool({ connectionString: withDatabaseName(databaseUrl, "postgres"), max: 1 });
  try {
    await assertStrictLoopbackServer(admin);
    const state = await databaseMarker(admin, itDatabase);
    if (!state.exists) {
      await admin.query(`CREATE DATABASE ${itDatabase}`);
      await admin.query(`COMMENT ON DATABASE ${itDatabase} IS '${MARKER}'`);
    } else if (state.marker !== MARKER) {
      throw new BenchRefused("base existante non marquée comme jetable par ce banc");
    }
    const others = await admin.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [itDatabase],
    );
    if (others.rows[0].n > 0) throw new BenchRefused("autres sessions connectées à la base du banc");
  } finally {
    await admin.end();
  }
  const url = withDatabaseName(databaseUrl, itDatabase);
  const reset = new Pool({ connectionString: url, max: 1 });
  try {
    await assertConnectedToDisposableDatabase(reset, itDatabase);
    await assertStrictLoopbackServer(reset);
    const again = await databaseMarker(reset, itDatabase);
    if (again.marker !== MARKER) throw new BenchRefused("marqueur absent sur la connexion de réinitialisation");
    await reset.query("DROP SCHEMA public CASCADE");
    await reset.query("CREATE SCHEMA public");
  } finally {
    await reset.end();
  }
  return url;
}

/** Environnement du serveur enfant : variables de connexion parasites retirées. */
function sanitizedChildEnv(base, overrides) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (CHILD_ENV_DENYLIST.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...overrides };
}

module.exports = { resetBenchDatabase, sanitizedChildEnv, assertBenchPreconditions, BenchRefused, MARKER };
