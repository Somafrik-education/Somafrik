"use strict";

/**
 * SECURITY-TENANT-01 / #1219 — bootstrap Démo NON destructif d'une base VIERGE.
 *
 * Pose le marqueur persistant de propriété démo (demo_seed_database, lié à l'identifiant système
 * du cluster, au nom et à l'oid de la base) et les objets de provenance. N'écrit aucune donnée
 * métier, ne purge rien. Refus si la base contient déjà un établissement ou un compte sans
 * marqueur (base réelle ou non qualifiée) : aucun DDL, aucune écriture.
 *
 * Seul ce marqueur ouvre ensuite le canal reset (demo:reset), qui exige en plus son autorisation
 * distincte et l'identité approuvée affichée ici.
 *
 * Usage (base jetable locale ou CI) :
 *   SOMAFRIK_DEMO_SEED_AUTHORIZED=true DATABASE_URL=… node backend/scripts/demo-bootstrap-database.js
 */
const { Pool } = require("pg");
const { assertDemoScopeQualified, openDemoSeedScope } = require("../db/demoSeedProvenance");
const { assertDemoSeedCliAllowed } = require("../lib/demoSeedPolicy");

async function main(env = process.env) {
  assertDemoSeedCliAllowed(env, { script: "demo-bootstrap-database" });
  const databaseUrl = String(env.DATABASE_URL ?? "").trim();
  if (!databaseUrl) throw new Error("demo-bootstrap-database : DATABASE_URL explicite obligatoire.");
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const scope = assertDemoScopeQualified(
      await openDemoSeedScope(client, { mode: "seed", source: "cli:demo-bootstrap-database" }),
      "demo-bootstrap-database",
    );
    if (scope.status === "demo" && !scope.identityMatches) {
      const error = new Error(
        "SECURITY-TENANT-01/#1219 : demo-bootstrap-database refusé : marqueur démo d'une autre base (copie). Aucune écriture.",
      );
      error.code = "DEMO_RESET_TARGET_REFUSED";
      throw error;
    }
    await client.query("COMMIT");
    // Identité publique (non secrète) à faire approuver indépendamment avant tout reset.
    console.log(
      `demo-bootstrap-database : ${scope.status === "bootstrapped" ? "base vierge marquée" : "marqueur déjà présent"} ; ` +
        `system_identifier=${scope.identity.systemIdentifier} database=${scope.identity.databaseName}`,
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
