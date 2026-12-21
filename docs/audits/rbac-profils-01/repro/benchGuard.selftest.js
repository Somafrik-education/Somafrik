"use strict";

/**
 * Auto-test de benchGuard.js (révision 3).
 *
 * Exigences :
 *  - chaque refus est comparé à la classe ET au code (ou à la raison de la garde produit) attendus :
 *    une exception quelconque ne vaut pas PASS (cas méta MET-1) ;
 *  - les refus hors connexion n'ouvrent AUCUNE connexion (compteur de clients) ;
 *  - la liste des bases du cluster est identique avant et après la phase de refus ;
 *  - aucune base préexistante n'est créée, modifiée ni supprimée : les seules bases écrites sont
 *    créées par ce test sous un nom aléatoire propre à l'exécution, et seules celles-ci sont nettoyées ;
 *  - contre-épreuves positives (préflight, création, nettoyage de la propre fixture) ;
 *  - concurrence : une session connectée à la fixture fait échouer le nettoyage (FIXTURE_IN_USE), sans
 *    effet sur aucune autre base.
 *
 *   RBAC_PROFILS_01_CLUSTER_ID=<system_identifier> \
 *   DATABASE_URL=postgres://postgres:<mdp-local>@127.0.0.1:55433/postgres \
 *     node docs/audits/rbac-profils-01/repro/benchGuard.selftest.js
 */

const path = require("path");
const crypto = require("crypto");
const ROOT = path.resolve(__dirname, "../../../..");
const { Client } = require(path.join(ROOT, "backend", "node_modules/pg"));
const guard = require("./benchGuard");

const BASE = String(process.env.DATABASE_URL ?? "").trim();
const results = [];

function countingFactory() {
  const counter = { opened: 0 };
  const factory = (cs) => {
    counter.opened += 1;
    return new Client({ connectionString: cs });
  };
  return { counter, factory };
}

/** Faux client : renvoie une identité de cluster forgée, ne contacte aucun serveur. */
function fakeFactory(row) {
  return () => ({
    connect: async () => {},
    end: async () => {},
    query: async (sql) => (/inet_server_addr/.test(sql) ? { rows: [row] } : { rows: [] }),
  });
}

async function expectRefusal(id, label, fn, expected, { counter = null, maxConnections = null } = {}) {
  let outcome;
  try {
    await fn();
    outcome = { passed: false, observed: "aucune exception" };
  } catch (error) {
    const observed = { name: error?.name, code: error?.code, reason: error?.reason };
    const match =
      observed.name === expected.name &&
      (expected.code === undefined || observed.code === expected.code) &&
      (expected.reason === undefined || observed.reason === expected.reason);
    outcome = { passed: match, observed };
  }
  if (counter && maxConnections !== null && counter.opened > maxConnections) {
    outcome.passed = false;
    outcome.connectionsOpened = counter.opened;
  } else if (counter) {
    outcome.connectionsOpened = counter.opened;
  }
  results.push({ id, label, expected, ...outcome });
  return outcome;
}

async function expectSuccess(id, label, fn) {
  try {
    const value = await fn();
    // L'URL de connexion (mot de passe) n'est jamais consignée.
    const { url: _url, ...observed } = value && typeof value === "object" ? value : { value };
    results.push({ id, label, passed: true, observed });
    return value;
  } catch (error) {
    results.push({ id, label, passed: false, observed: { name: error?.name, code: error?.code, message: String(error?.message).slice(0, 160) } });
    return null;
  }
}

async function listDatabases() {
  const c = new Client({ connectionString: BASE });
  await c.connect();
  try {
    const { rows } = await c.query("SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1");
    return rows.map((r) => r.datname);
  } finally {
    await c.end();
  }
}

async function main() {
  const env = { ...process.env };
  const clusterId = String(env.RBAC_PROFILS_01_CLUSTER_ID ?? "");
  const runNonce = crypto.randomBytes(6).toString("hex");

  // Porte d'entrée : aucune autre connexion (même en lecture) tant que le cluster n'est pas identifié.
  await guard.preflight(BASE, { env });

  // ---- Phase 1 : refus, aucune écriture attendue ----
  const before = await listDatabases();
  const offline = async (id, label, url, e, expected) => {
    const { counter, factory } = countingFactory();
    await expectRefusal(id, label, () => guard.createFixtureDatabase(url, "selftest", { env: e, clientFactory: factory }), expected, { counter, maxConnections: 0 });
  };
  await offline("GUARD-1", "Identifiant de cluster absent", BASE, { ...env, RBAC_PROFILS_01_CLUSTER_ID: "" }, { name: "BenchRefused", code: "CLUSTER_ID_REQUIRED" });
  await offline("GUARD-2", "Hôte privé (10.0.0.5)", "postgres://u:p@10.0.0.5:5432/postgres", env, { name: "UnsafeTestDatabaseError", reason: "hôte non local" });
  await offline("GUARD-3", "Hôte fournisseur (render.com)", "postgres://u:p@dpg-x.oregon-postgres.render.com:5432/postgres", env, { name: "UnsafeTestDatabaseError", reason: "hôte de fournisseur distant" });
  await offline("GUARD-4", "Paramètre ?host= distant", `${BASE}?host=db.example.org`, env, { name: "UnsafeTestDatabaseError", reason: "paramètre host non local" });
  await offline("GUARD-5", "NODE_ENV=production", BASE, { ...env, NODE_ENV: "production" }, { name: "UnsafeTestDatabaseError", reason: "NODE_ENV=production" });
  await offline("GUARD-6", "Service Render (RENDER=true)", BASE, { ...env, RENDER: "true" }, { name: "UnsafeTestDatabaseError", reason: "service Render" });
  await offline("GUARD-7", "URL ne visant pas la base de maintenance", BASE.replace(/\/postgres(\?|$)/, "/somafrik$1"), env, { name: "BenchRefused", code: "MAINTENANCE_DB_REQUIRED" });

  const fake = async (id, label, row, expected) =>
    expectRefusal(id, label, () => guard.createFixtureDatabase(BASE, "selftest", { env, clientFactory: fakeFactory(row) }), expected);
  const okRow = { addr: "127.0.0.1", replica: false, cluster_name: guard.CLUSTER_NAME, system_identifier: clusterId };
  await fake("GUARD-8", "Serveur non loopback (identité forgée)", { ...okRow, addr: "10.1.2.3" }, { name: "BenchRefused", code: "SERVER_NOT_LOOPBACK" });
  await fake("GUARD-9", "Serveur en réplication (identité forgée)", { ...okRow, replica: true }, { name: "BenchRefused", code: "SERVER_IS_REPLICA" });
  await fake("GUARD-10", "cluster_name d'un autre cluster (identité forgée)", { ...okRow, cluster_name: "main" }, { name: "BenchRefused", code: "CLUSTER_NAME_MISMATCH" });
  {
    const { counter, factory } = countingFactory();
    await expectRefusal("GUARD-11", "Cluster réel, identifiant déclaré erroné", () =>
      guard.createFixtureDatabase(BASE, "selftest", { env: { ...env, RBAC_PROFILS_01_CLUSTER_ID: "1234567890123456789" }, clientFactory: factory }),
    { name: "BenchRefused", code: "CLUSTER_ID_MISMATCH" }, { counter, maxConnections: 1 });
  }
  await expectRefusal("GUARD-12", "Nettoyage d'une base hors convention (`postgres`)", () =>
    guard.dropFixtureDatabase(BASE, { name: "postgres", nonce: runNonce }, { env }), { name: "BenchRefused", code: "NAME_OUT_OF_CONVENTION" });
  await expectRefusal("GUARD-13", "Nettoyage d'une fixture absente", () =>
    guard.dropFixtureDatabase(BASE, { name: `${guard.FIXTURE_PREFIX}absent_${runNonce}`, nonce: runNonce }, { env }), { name: "BenchRefused", code: "FIXTURE_ABSENT" });
  const afterRefusals = await listDatabases();
  results.push({
    id: "GUARD-14",
    label: "Bases du cluster inchangées après la phase de refus",
    passed: JSON.stringify(before) === JSON.stringify(afterRefusals),
    observed: { before, after: afterRefusals },
  });

  // ---- Phase 2 : contre-épreuves positives et refus sur bases créées par ce test ----
  await expectSuccess("POS-1", "Préflight sur le cluster jetable déclaré", () => guard.preflight(BASE, { env }));
  const fixture = await expectSuccess("POS-2", "Création d'une fixture neuve", () => guard.createFixtureDatabase(BASE, "selftest", { env, nonce: runNonce }));
  await expectRefusal("GUARD-15", "Création d'une fixture déjà existante (même nonce)", () =>
    guard.createFixtureDatabase(BASE, "selftest", { env, nonce: runNonce }), { name: "BenchRefused", code: "FIXTURE_EXISTS" });
  await expectRefusal("GUARD-16", "Nettoyage avec un nonce différent", () =>
    guard.dropFixtureDatabase(BASE, { name: fixture?.name, nonce: "0".repeat(12) }, { env }), { name: "BenchRefused", code: "FIXTURE_MARKER_MISMATCH" });

  // Témoin non marqué, créé par CE test sous un nom aléatoire (jamais une base préexistante).
  const witness = `${guard.FIXTURE_PREFIX}witness_${runNonce}`;
  const admin = new Client({ connectionString: BASE });
  await admin.connect();
  let witnessCreated = false;
  try {
    await guard.assertClusterIdentity(admin, clusterId);
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [witness]);
    if (!exists.rowCount) {
      await admin.query(`CREATE DATABASE ${witness}`);
      witnessCreated = true;
    }
  } finally {
    await admin.end();
  }
  await expectRefusal("GUARD-17", "Nettoyage d'une base sans marqueur (témoin créé par ce test)", () =>
    guard.dropFixtureDatabase(BASE, { name: witness, nonce: runNonce }, { env }), { name: "BenchRefused", code: "FIXTURE_MARKER_MISMATCH" });

  // Concurrence : une session ouverte sur la fixture fait échouer le DROP (sans FORCE).
  const squatter = new Client({ connectionString: fixture?.url });
  await squatter.connect();
  await expectRefusal("GUARD-18", "Nettoyage pendant qu'une autre session est connectée à la fixture", () =>
    guard.dropFixtureDatabase(BASE, fixture, { env }), { name: "BenchRefused", code: "FIXTURE_IN_USE" });
  await squatter.end();
  await expectSuccess("POS-3", "Nettoyage de sa propre fixture (marqueur et nonce conformes)", () => guard.dropFixtureDatabase(BASE, fixture, { env }));

  // Cas méta : une exception d'un autre type ne vaut pas PASS.
  const meta = await expectRefusal("MET-1-probe", "Sonde : TypeError alors que FIXTURE_EXISTS est attendu", async () => {
    throw new TypeError("erreur quelconque");
  }, { name: "BenchRefused", code: "FIXTURE_EXISTS" });
  results.pop();
  results.push({ id: "MET-1", label: "Une exception inattendue est classée en échec par le vérificateur", passed: meta.passed === false, observed: meta.observed });

  // Nettoyage du témoin : uniquement s'il a été créé par cette exécution.
  if (witnessCreated) {
    const c = new Client({ connectionString: BASE });
    await c.connect();
    try {
      await guard.assertClusterIdentity(c, clusterId);
      await c.query(`DROP DATABASE ${witness}`);
    } finally {
      await c.end();
    }
  }
  const final = await listDatabases();
  results.push({
    id: "GUARD-19",
    label: "Bases du cluster identiques à l'état initial après le test",
    passed: JSON.stringify(before) === JSON.stringify(final),
    observed: { before, after: final },
  });

  const ok = results.every((r) => r.passed);
  process.stdout.write(`${JSON.stringify({ ok, runNonce, cases: results.length, results }, null, 2)}\n`);
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({ ok: false, fatal: String(error?.stack || error), results }, null, 2)}\n`);
  process.exit(1);
});
