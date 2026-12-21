"use strict";

/**
 * SECURITY-TENANT-01 / #1219 — approbation du bootstrap Démo au démarrage du backend
 * (arbitrage CTO : option 2, l'exception « boot » est supprimée).
 *
 * Le démarrage ne qualifie JAMAIS une base non marquée sans approbation indépendante.
 * Deux sources d'approbation, et seulement deux :
 *
 *   1. « operator » : identité approuvée explicitement par l'opérateur, comme pour le CLI
 *      demo:bootstrap — SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET (host:port/base),
 *      _SYSTEM_IDENTIFIER et _DATABASE_OID. Une configuration partielle est refusée.
 *
 *   2. « disposable-test-cluster » : helper commun des bases de tests jetables. L'identifiant
 *      système d'un cluster PostgreSQL de test jetable est fourni hors bande par l'outillage
 *      de test (runner de baseline après vérification de la base sentinelle, ou étape CI
 *      en lecture seule sur le service PostgreSQL éphémère du job) :
 *      SOMAFRIK_TEST_DISPOSABLE_CLUSTER_SYSTEM_IDENTIFIER. Il n'est jamais déduit par le
 *      backend. Il n'est accepté que si :
 *        - NODE_ENV=test, APP_ENV ni production/préproduction/démo, hors service Render ;
 *        - l'URL de connexion est loopback, sans hôte de fournisseur ni paramètre ambigu ;
 *        - côté serveur : adresse du serveur loopback/privée (ou socket), port de l'URL,
 *          base courante = base de l'URL, OID lu dans pg_database pour cette base
 *          (enregistré dans l'approbation puis dans le marqueur), system_identifier =
 *          identifiant approuvé.
 *      Les bases de tests créées par les ~170 harnais sur ce cluster sont ainsi approuvées
 *      sans modification dispersée ; une base d'un autre cluster (préprod, prod, copie
 *      restaurée ailleurs) a un system_identifier différent et reste refusée.
 *
 * Tout est vérifié AVANT tout DDL ; l'approbation produite ({systemIdentifier, database,
 * databaseOid}) est ensuite comparée de nouveau à l'identité réelle par la portée de seed
 * (mode "seed"), qui n'effectue le bootstrap que sur une base strictement vierge.
 */

const {
  DEMO_BOOTSTRAP_APPROVED_DATABASE_OID_ENV,
  DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER_ENV,
  DEMO_BOOTSTRAP_APPROVED_TARGET_ENV,
} = require("../lib/demoResetSafety");
const {
  assertDisposableLocalDatabaseUrl,
  isLoopbackOrPrivateAddress,
} = require("../lib/disposableTestDatabaseGuard");

const DISPOSABLE_TEST_CLUSTER_ENV = "SOMAFRIK_TEST_DISPOSABLE_CLUSTER_SYSTEM_IDENTIFIER";
const SYSTEM_IDENTIFIER_RE = /^[0-9]{6,20}$/;
const OID_RE = /^[0-9]{1,10}$/;
const AMBIGUOUS_URL_PARAMS = ["host", "hostaddr", "port", "dbname", "service"];

function bootRefusal(message) {
  const error = new Error(`Bootstrap Démo au démarrage refusé : ${message}`);
  error.code = "DEMO_BOOTSTRAP_NOT_APPROVED";
  return error;
}

function text(value) {
  return String(value ?? "").trim();
}

/**
 * Endpoint de connexion du pool : {url, host, port, database} depuis une chaîne de connexion
 * non ambiguë. Une configuration sans chaîne de connexion (objet host/port/database) n'est
 * pas une base approuvable : null.
 */
function poolEndpoint(poolConfig) {
  const connectionString = text(
    typeof poolConfig === "string" ? poolConfig : poolConfig?.connectionString,
  );
  if (!connectionString) return null;
  let parsed;
  try {
    parsed = new URL(connectionString);
  } catch {
    return null;
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) return null;
  for (const key of parsed.searchParams.keys()) {
    if (AMBIGUOUS_URL_PARAMS.includes(key.toLowerCase())) return null;
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!database || !parsed.hostname) return null;
  return {
    url: connectionString,
    host: parsed.hostname.toLowerCase(),
    port: parsed.port || "5432",
    database,
  };
}

async function serverIdentity(client) {
  const { rows } = await client.query(
    `SELECT pg_catalog.current_database() AS database,
            d.oid::text AS database_oid,
            (SELECT s.system_identifier::text FROM pg_catalog.pg_control_system() s) AS system_identifier,
            pg_catalog.host(pg_catalog.inet_server_addr()) AS addr,
            pg_catalog.inet_server_port()::text AS port
       FROM pg_catalog.pg_database d
      WHERE d.datname = pg_catalog.current_database()`,
  );
  return rows.length === 1 ? rows[0] : null;
}

/** Source 1 : identité explicitement approuvée par l'opérateur. */
function readOperatorApproval(env, endpoint) {
  const keys = [
    DEMO_BOOTSTRAP_APPROVED_TARGET_ENV,
    DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER_ENV,
    DEMO_BOOTSTRAP_APPROVED_DATABASE_OID_ENV,
  ];
  const set = keys.filter((key) => text(env[key]));
  if (!set.length) return null;
  if (set.length !== keys.length) {
    throw bootRefusal(`approbation opérateur partielle (${keys.join(", ")} sont tous requis).`);
  }
  if (!endpoint) throw bootRefusal("endpoint de connexion non approuvable (URL absente ou ambiguë).");
  const target = text(env[DEMO_BOOTSTRAP_APPROVED_TARGET_ENV]).toLowerCase();
  if (target !== `${endpoint.host}:${endpoint.port}/${endpoint.database}`.toLowerCase()) {
    throw bootRefusal(`la base de connexion n'est pas l'endpoint approuvé (${DEMO_BOOTSTRAP_APPROVED_TARGET_ENV}).`);
  }
  const systemIdentifier = text(env[DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER_ENV]);
  const databaseOid = text(env[DEMO_BOOTSTRAP_APPROVED_DATABASE_OID_ENV]);
  if (!SYSTEM_IDENTIFIER_RE.test(systemIdentifier)) {
    throw bootRefusal(`${DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER_ENV} invalide.`);
  }
  if (!OID_RE.test(databaseOid)) throw bootRefusal(`${DEMO_BOOTSTRAP_APPROVED_DATABASE_OID_ENV} invalide.`);
  return { systemIdentifier, database: endpoint.database, databaseOid };
}

/** Source 2 : cluster de test jetable approuvé hors bande. Refus = {approval: null, reason}. */
async function readDisposableTestClusterApproval(client, env, endpoint) {
  const approvedCluster = text(env[DISPOSABLE_TEST_CLUSTER_ENV]);
  if (!approvedCluster) return { approval: null, reason: "bootstrap_not_approved" };
  const refuse = (reason) => ({ approval: null, reason: `test_cluster_refused:${reason}` });
  if (!SYSTEM_IDENTIFIER_RE.test(approvedCluster)) return refuse("system_identifier_invalid");
  if (text(env.NODE_ENV).toLowerCase() !== "test") return refuse("node_env_not_test");
  if (!endpoint) return refuse("endpoint_not_approvable");
  try {
    assertDisposableLocalDatabaseUrl(endpoint.url, env);
  } catch {
    return refuse("endpoint_not_disposable");
  }
  const server = await serverIdentity(client);
  if (!server) return refuse("server_identity_unavailable");
  if (server.addr != null && !isLoopbackOrPrivateAddress(server.addr)) return refuse("server_address_not_local");
  if (server.port != null && server.port !== endpoint.port) return refuse("server_port_mismatch");
  if (server.database !== endpoint.database) return refuse("database_name_mismatch");
  if (!OID_RE.test(text(server.database_oid))) return refuse("database_oid_unavailable");
  if (server.system_identifier !== approvedCluster) return refuse("cluster_mismatch");
  return {
    approval: {
      systemIdentifier: server.system_identifier,
      database: server.database,
      databaseOid: server.database_oid,
    },
    basis: "disposable-test-cluster",
  };
}

/**
 * Résout l'approbation du bootstrap au démarrage, en lecture seule, AVANT tout DDL.
 * Retourne {approval, basis} si approuvé, sinon {approval: null, reason}. Une approbation
 * opérateur partielle ou incohérente lève DEMO_BOOTSTRAP_NOT_APPROVED.
 */
async function resolveBootBootstrapApproval(client, { poolConfig, env = process.env } = {}) {
  const endpoint = poolEndpoint(poolConfig);
  const operator = readOperatorApproval(env, endpoint);
  if (operator) return { approval: operator, basis: "operator" };
  return readDisposableTestClusterApproval(client, env, endpoint);
}

module.exports = {
  DISPOSABLE_TEST_CLUSTER_ENV,
  poolEndpoint,
  resolveBootBootstrapApproval,
};
