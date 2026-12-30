"use strict";

/**
 * PEDAGO-DEMO-RESET-01 / rév. 2 — lecture seule de l'identité live d'une base
 * (triplet #1222 : system_identifier / name / oid).
 *
 * Aucun DDL, aucun marqueur, aucune purge. Sert à peupler les variables
 * SOMAFRIK_DEMO_RESET_APPROVED_* avant demo:reset (CI / local).
 *
 * Usage :
 *   DATABASE_URL=… node backend/scripts/print-demo-database-identity.js
 */
const { Pool } = require("pg");
const { readLiveDatabaseIdentity } = require("../db/pedagoDemoHistoryReset");
const { databaseEndpoint, parseUnambiguousPostgresUrl } = require("../lib/demoResetSafety");

function formatIdentity(identity) {
  return `system_identifier=${identity.systemIdentifier} database=${identity.database} database_oid=${identity.databaseOid}`;
}

async function main(env = process.env) {
  const databaseUrl = String(env.DATABASE_URL ?? "").trim();
  if (!databaseUrl) {
    throw new Error("print-demo-database-identity : DATABASE_URL explicite obligatoire.");
  }
  const parsed = parseUnambiguousPostgresUrl(databaseUrl, (message) => {
    throw new Error(`print-demo-database-identity : ${message}`);
  });
  const endpoint = databaseEndpoint(parsed);

  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const identity = await readLiveDatabaseIdentity(client);
    await client.query("ROLLBACK");
    console.log(
      `print-demo-database-identity : identité (lecture seule) endpoint=${endpoint} ; ${formatIdentity(identity)}`,
    );
    return { endpoint, identity };
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}

module.exports = { main, formatIdentity };
