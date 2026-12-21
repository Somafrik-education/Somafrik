"use strict";

/**
 * RBAC-PROFILS-01 — garde des bancs (révision 3).
 *
 * Plus AUCUN reset destructif (ni DROP SCHEMA, ni réutilisation d'une base existante) :
 * chaque exécution crée une base FIXTURE neuve et unique, puis ne supprime que cette fixture.
 *
 * Ordre imposé, sans aucune écriture avant l'étape 3 :
 *  1. Préconditions hors connexion (aucune connexion ouverte si l'une échoue) :
 *     - identifiant système du cluster jetable déclaré par l'opérateur (RBAC_PROFILS_01_CLUSTER_ID) ;
 *     - garde produit `disposableTestDatabaseGuard` (loopback, pas de fournisseur, pas de `?host=`,
 *       ni NODE_ENV=production, ni APP_ENV sensible, ni service Render) ;
 *     - hôte strictement loopback, connexion de maintenance sur la base `postgres`.
 *  2. Identité du cluster, en transaction READ ONLY sur la connexion qui fera l'écriture :
 *     adresse serveur loopback (ou socket), pas de réplication,
 *     `cluster_name` = `rbac_profils_01_disposable` (posé au démarrage du cluster dédié),
 *     `system_identifier` = RBAC_PROFILS_01_CLUSTER_ID.
 *  3. Création de la fixture `somafrik_rbac_profils_01_<usage>_<nonce>` : refus si elle existe déjà
 *     (aucune base préexistante n'est réutilisée ni modifiée) ; commentaire `rbac-profils-01:fixture:<nonce>`.
 *  4. Nettoyage : seulement la base dont le nom ET le commentaire portent le nonce de l'exécution ;
 *     identité du cluster revérifiée sur la même connexion juste avant `DROP DATABASE` (sans FORCE).
 *
 * Concurrence : il n'existe pas de verrou PostgreSQL atomique « vérifier puis DROP DATABASE ». La garde
 * ne prétend donc pas exclure une session concurrente : elle la rend sans effet. La fixture a un nom
 * aléatoire propre à l'exécution, n'est connue que de ses processus (arrêtés avant le nettoyage), et
 * `DROP DATABASE` sans FORCE ÉCHOUE (55006, FIXTURE_IN_USE) si une autre session y est connectée :
 * la fixture est alors conservée, jamais une autre base touchée.
 *
 * Ne journalise jamais l'URL (mot de passe).
 */

const path = require("path");
const crypto = require("crypto");
const ROOT = path.resolve(__dirname, "../../../..");
const { Client } = require(path.join(ROOT, "backend", "node_modules/pg"));
const { assertDisposableLocalDatabaseUrl } = require(path.join(ROOT, "backend", "lib/disposableTestDatabaseGuard"));

const CLUSTER_NAME = "rbac_profils_01_disposable";
const FIXTURE_PREFIX = "somafrik_rbac_profils_01_";
const MARKER_PREFIX = "rbac-profils-01:fixture:";
const STRICT_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const STRICT_LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1"]);
const CHILD_ENV_DENYLIST = /^(PG[A-Z_]*|DATABASE_URL_.+|.+_DATABASE_URL|SUPABASE.*|RENDER.*|PREPROD.*|PROD_.*)$/i;

class BenchRefused extends Error {
  constructor(code, reason) {
    super(`Banc RBAC-PROFILS-01 refusé [${code}] : ${reason}`);
    this.name = "BenchRefused";
    this.code = code;
    this.reason = reason;
  }
}

const defaultClientFactory = (connectionString) => new Client({ connectionString });

function withDatabaseName(databaseUrl, databaseName) {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

/** Étape 1 : aucune connexion. */
function assertOfflinePreconditions(databaseUrl, env = process.env) {
  const clusterId = String(env.RBAC_PROFILS_01_CLUSTER_ID ?? "").trim();
  if (!/^\d{6,20}$/.test(clusterId)) {
    throw new BenchRefused("CLUSTER_ID_REQUIRED", "RBAC_PROFILS_01_CLUSTER_ID (system_identifier du cluster jetable) absent ou invalide");
  }
  assertDisposableLocalDatabaseUrl(databaseUrl, env); // UnsafeTestDatabaseError (reason)
  const parsed = new URL(databaseUrl);
  if (!STRICT_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new BenchRefused("HOST_NOT_LOOPBACK", "hôte non loopback strict");
  }
  if (parsed.pathname !== "/postgres") {
    throw new BenchRefused("MAINTENANCE_DB_REQUIRED", "DATABASE_URL doit viser la base de maintenance `postgres`");
  }
  return clusterId;
}

/** Étape 2 : lecture seule, sur la connexion qui exécutera l'écriture. */
async function assertClusterIdentity(client, clusterId) {
  await client.query("BEGIN READ ONLY");
  let row;
  try {
    const result = await client.query(
      `SELECT host(inet_server_addr()) AS addr,
              pg_is_in_recovery() AS replica,
              current_setting('cluster_name') AS cluster_name,
              (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier`,
    );
    row = result.rows[0] ?? {};
  } finally {
    await client.query("ROLLBACK");
  }
  const addr = row.addr == null ? null : String(row.addr);
  if (addr !== null && !STRICT_LOOPBACK_ADDRS.has(addr)) throw new BenchRefused("SERVER_NOT_LOOPBACK", "adresse serveur non loopback");
  if (row.replica) throw new BenchRefused("SERVER_IS_REPLICA", "serveur en réplication");
  if (row.cluster_name !== CLUSTER_NAME) throw new BenchRefused("CLUSTER_NAME_MISMATCH", `cluster_name différent de ${CLUSTER_NAME}`);
  if (String(row.system_identifier) !== clusterId) throw new BenchRefused("CLUSTER_ID_MISMATCH", "system_identifier différent du cluster déclaré");
  return { clusterName: row.cluster_name, systemIdentifier: String(row.system_identifier) };
}

async function withMaintenanceClient(databaseUrl, clientFactory, fn) {
  const client = clientFactory(withDatabaseName(databaseUrl, "postgres"));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Préflight complet sans aucune écriture. */
async function preflight(databaseUrl, { env = process.env, clientFactory = defaultClientFactory } = {}) {
  const clusterId = assertOfflinePreconditions(databaseUrl, env);
  return withMaintenanceClient(databaseUrl, clientFactory, (client) => assertClusterIdentity(client, clusterId));
}

function fixtureName(purpose, nonce) {
  if (!/^[a-z0-9]{1,20}$/.test(purpose)) throw new BenchRefused("FIXTURE_PURPOSE_INVALID", "usage de fixture invalide");
  if (!/^[a-f0-9]{8,32}$/.test(nonce)) throw new BenchRefused("FIXTURE_NONCE_INVALID", "nonce invalide");
  return `${FIXTURE_PREFIX}${purpose}_${nonce}`;
}

async function readMarker(client, name) {
  const { rows } = await client.query(
    "SELECT shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = $1",
    [name],
  );
  return rows.length ? { exists: true, marker: rows[0].marker } : { exists: false, marker: null };
}

/** Étape 3 : crée une fixture neuve ; refuse toute base existante. */
async function createFixtureDatabase(
  databaseUrl,
  purpose,
  { env = process.env, clientFactory = defaultClientFactory, nonce = crypto.randomBytes(6).toString("hex") } = {},
) {
  const clusterId = assertOfflinePreconditions(databaseUrl, env);
  const name = fixtureName(purpose, nonce);
  return withMaintenanceClient(databaseUrl, clientFactory, async (client) => {
    const identity = await assertClusterIdentity(client, clusterId);
    const state = await readMarker(client, name);
    if (state.exists) throw new BenchRefused("FIXTURE_EXISTS", "la base fixture existe déjà : aucune base préexistante n'est réutilisée");
    await client.query(`CREATE DATABASE ${name}`);
    await client.query(`COMMENT ON DATABASE ${name} IS '${MARKER_PREFIX}${nonce}'`);
    return { name, nonce, url: withDatabaseName(databaseUrl, name), ...identity };
  });
}

/** Étape 4 : ne supprime que la fixture de cette exécution. */
async function dropFixtureDatabase(databaseUrl, fixture, { env = process.env, clientFactory = defaultClientFactory } = {}) {
  const clusterId = assertOfflinePreconditions(databaseUrl, env);
  const name = String(fixture?.name ?? "");
  const nonce = String(fixture?.nonce ?? "");
  if (!name.startsWith(FIXTURE_PREFIX)) throw new BenchRefused("NAME_OUT_OF_CONVENTION", "nom hors convention fixture");
  if (!/^[a-f0-9]{8,32}$/.test(nonce) || !name.endsWith(`_${nonce}`)) {
    throw new BenchRefused("FIXTURE_MARKER_MISMATCH", "le nom ne porte pas le nonce de l'exécution");
  }
  return withMaintenanceClient(databaseUrl, clientFactory, async (client) => {
    await assertClusterIdentity(client, clusterId);
    const state = await readMarker(client, name);
    if (!state.exists) throw new BenchRefused("FIXTURE_ABSENT", "fixture absente");
    if (state.marker !== `${MARKER_PREFIX}${nonce}`) throw new BenchRefused("FIXTURE_MARKER_MISMATCH", "commentaire de base différent du marqueur de l'exécution");
    try {
      await client.query(`DROP DATABASE ${name}`);
    } catch (error) {
      if (error?.code === "55006") throw new BenchRefused("FIXTURE_IN_USE", "fixture utilisée par une autre session : conservée");
      throw error;
    }
    return { dropped: name };
  });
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

module.exports = {
  CLUSTER_NAME,
  FIXTURE_PREFIX,
  MARKER_PREFIX,
  BenchRefused,
  assertOfflinePreconditions,
  assertClusterIdentity,
  preflight,
  createFixtureDatabase,
  dropFixtureDatabase,
  sanitizedChildEnv,
};
