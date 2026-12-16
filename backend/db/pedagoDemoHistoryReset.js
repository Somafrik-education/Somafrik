"use strict";

/**
 * Autorisation indépendante du TRUNCATE pédagogique (PEDAGO-DEMO-RESET-01 / rév. 2).
 *
 * Réutilise le modèle d'identité #1222 :
 *   live { system_identifier, database name, database oid }
 * confronté à l'approbation process (`assertDemoResetSafety().approval`).
 *
 * Ensuite :
 *   1. advisory xact lock
 *   2. SET LOCAL ROLE somafrik_pedago_demo_reset
 *   3. ticket SECURITY DEFINER (pid + identité live)
 *   4. RESET ROLE (TRUNCATE/INSERT sous le rôle applicatif)
 *
 * Le GUC somafrik.demo_destructive_reset n'est PAS une autorisation.
 */

const ADVISORY_LOCK_KEY = "somafrik:pedago-demo-history-reset";

async function readLiveDatabaseIdentity(client) {
  // Même triplet que SECURITY-TENANT-01 / #1222 (pg_control_system + nom + oid).
  const { rows } = await client.query(
    `SELECT
       (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier,
       pg_catalog.current_database() AS database_name,
       (SELECT oid::text FROM pg_catalog.pg_database
         WHERE datname = pg_catalog.current_database()) AS database_oid`
  );
  const row = rows[0] || {};
  return {
    systemIdentifier: String(row.system_identifier || ""),
    database: String(row.database_name || ""),
    databaseOid: String(row.database_oid || ""),
  };
}

function assertIdentityMatch(approval, live) {
  if (
    !approval ||
    String(approval.systemIdentifier) !== live.systemIdentifier ||
    String(approval.database) !== live.database ||
    String(approval.databaseOid) !== live.databaseOid
  ) {
    const error = new Error(
      "Reset Démo refusé : identité live de la base distincte de l'approbation (system_identifier / name / oid)."
    );
    error.code = "DEMO_RESET_IDENTITY_MISMATCH";
    throw error;
  }
}

/**
 * Pose le ticket de TRUNCATE pédagogique pour la transaction courante.
 * Prérequis : BEGIN déjà ouvert sur `client`.
 *
 * @param {import("pg").PoolClient} client
 * @param {{ systemIdentifier: string, database: string, databaseOid: string }} approval
 */
async function authorizePedagoHistoryTruncate(client, approval) {
  const live = await readLiveDatabaseIdentity(client);
  assertIdentityMatch(approval, live);

  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [
    ADVISORY_LOCK_KEY,
  ]);

  try {
    await client.query("SET LOCAL ROLE somafrik_pedago_demo_reset");
  } catch (err) {
    const error = new Error(
      `Reset Démo refusé : rôle PostgreSQL somafrik_pedago_demo_reset inaccessible (${err.message}).`
    );
    error.code = "DEMO_RESET_ROLE_DENIED";
    error.cause = err;
    throw error;
  }

  try {
    await client.query(
      `SELECT public.pedago_issue_demo_history_reset_ticket($1::text, $2::text, $3::oid)`,
      [live.systemIdentifier, live.database, live.databaseOid]
    );
  } catch (err) {
    const error = new Error(
      `Reset Démo refusé : émission du ticket de purge pédagogique impossible (${err.message}).`
    );
    error.code = "DEMO_RESET_TICKET_DENIED";
    error.cause = err;
    throw error;
  } finally {
    await client.query("RESET ROLE");
  }

  return live;
}

module.exports = {
  ADVISORY_LOCK_KEY,
  readLiveDatabaseIdentity,
  authorizePedagoHistoryTruncate,
  assertIdentityMatch,
};
