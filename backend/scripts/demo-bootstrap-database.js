"use strict";

/**
 * SECURITY-TENANT-01 / #1219 — bootstrap Démo NON destructif d'une base VIERGE.
 *
 * Pose le marqueur persistant de propriété démo (demo_seed_database, lié à l'identifiant système
 * du cluster, au nom et à l'oid de la base) et les objets de provenance. N'écrit aucune donnée
 * métier, ne purge rien. Refus si une table métier contient une ligne (seuls les catalogues de
 * référence du boot sont admis) sans marqueur (base réelle ou non qualifiée) : aucun DDL, aucune
 * écriture.
 *
 * L'identité de la base (system_identifier du cluster, nom, oid) doit être approuvée
 * indépendamment AVANT le bootstrap et son DDL (SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET,
 * …_SYSTEM_IDENTIFIER, …_DATABASE_OID) ; `--print-identity` l'affiche en lecture seule
 * (transaction READ ONLY, aucun verrou d'écriture, aucun DDL).
 *
 * Seul ce marqueur ouvre ensuite le canal reset (demo:reset), qui exige en plus son autorisation
 * distincte et l'identité approuvée (oid compris). Un marqueur d'une autre base (copie,
 * restauration, homonyme recréé) est refusé.
 *
 * Usage (base jetable locale ou CI) :
 *   DATABASE_URL=… node backend/scripts/demo-bootstrap-database.js --print-identity
 *   SOMAFRIK_DEMO_SEED_AUTHORIZED=true DATABASE_URL=… \
 *     SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET=host:port/base \
 *     SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER=… SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID=… \
 *     node backend/scripts/demo-bootstrap-database.js
 */
const { Pool } = require("pg");
const {
  assertDemoScopeQualified,
  currentDatabaseIdentity,
  openDemoSeedScope,
} = require("../db/demoSeedProvenance");
const { assertDemoSeedCliAllowed } = require("../lib/demoSeedPolicy");
const { resolveDemoBootstrapApproval } = require("../lib/demoResetSafety");

function formatIdentity(identity) {
  return `system_identifier=${identity.systemIdentifier} database=${identity.databaseName} database_oid=${identity.databaseOid}`;
}

async function printIdentity(databaseUrl) {
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const identity = await currentDatabaseIdentity(client);
    await client.query("ROLLBACK");
    console.log(`demo-bootstrap-database : identité (lecture seule) ; ${formatIdentity(identity)}`);
    return identity;
  } finally {
    client.release();
    await pool.end();
  }
}

async function main(env = process.env, argv = process.argv.slice(2)) {
  const databaseUrl = String(env.DATABASE_URL ?? "").trim();
  if (!databaseUrl) throw new Error("demo-bootstrap-database : DATABASE_URL explicite obligatoire.");
  if (argv.includes("--print-identity")) return printIdentity(databaseUrl);

  assertDemoSeedCliAllowed(env, { script: "demo-bootstrap-database" });
  const approval = resolveDemoBootstrapApproval(env, { required: true });
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const scope = assertDemoScopeQualified(
      await openDemoSeedScope(client, { mode: "seed", approval, source: "cli:demo-bootstrap-database" }),
      "demo-bootstrap-database",
    );
    await client.query("COMMIT");
    // Identité publique (non secrète) à faire approuver indépendamment avant tout reset.
    console.log(
      `demo-bootstrap-database : ${scope.status === "bootstrapped" ? "base vierge marquée" : "marqueur déjà présent"} ; ` +
        formatIdentity(scope.identity),
    );
    return scope;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.code ? `${error.code}: ${error.message}` : error.message || error);
    process.exit(1);
  });
}

module.exports = { main };
