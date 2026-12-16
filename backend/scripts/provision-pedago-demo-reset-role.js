"use strict";

/**
 * PEDAGO-DEMO-RESET-01 / rév. 4 — provisionnement HORS runtime applicatif.
 *
 * Crée le rôle NOLOGIN somafrik_pedago_demo_reset (si absent) et l'attribue
 * à un grantee explicite avec INHERIT FALSE (SET ROLE requis, pas d'héritage).
 *
 * Usage (opérateur / CI jetable uniquement) :
 *   DATABASE_URL=… SOMAFRIK_DEMO_RESET_PG_GRANTEE=demo_reset_operator \
 *     node backend/scripts/provision-pedago-demo-reset-role.js
 *
 * Ne jamais appeler depuis le boot applicatif.
 */
const { Pool } = require("pg");

const ROLE = "somafrik_pedago_demo_reset";

async function main(env = process.env) {
  const databaseUrl = String(env.DATABASE_URL ?? "").trim();
  if (!databaseUrl) throw new Error("provision-pedago-demo-reset-role : DATABASE_URL obligatoire.");

  const grantee = String(env.SOMAFRIK_DEMO_RESET_PG_GRANTEE ?? "").trim();
  if (!grantee || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(grantee)) {
    throw new Error(
      "provision-pedago-demo-reset-role : SOMAFRIK_DEMO_RESET_PG_GRANTEE=<role> (identifiant SQL) requis.",
    );
  }
  if (grantee === ROLE) {
    throw new Error("provision-pedago-demo-reset-role : le grantee ne peut pas être le rôle de reset.");
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      DO $prov$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN
          CREATE ROLE ${ROLE} NOLOGIN;
        END IF;
      END
      $prov$;
    `);
    // REVOKE optionnel (membre absent) : SAVEPOINT pour ne pas avorter la TX.
    await client.query("SAVEPOINT prov_revoke");
    try {
      await client.query(`REVOKE ${ROLE} FROM ${grantee}`);
      await client.query("RELEASE SAVEPOINT prov_revoke");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT prov_revoke");
    }
    await client.query(`GRANT ${ROLE} TO ${grantee} WITH INHERIT FALSE`);
    await client.query("SAVEPOINT prov_fn_grants");
    try {
      await client.query(`
        GRANT EXECUTE ON FUNCTION public.pedago_issue_demo_history_reset_ticket(text, text, oid)
          TO ${ROLE};
        GRANT EXECUTE ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner(text, text, oid)
          TO ${ROLE};
      `);
      await client.query("RELEASE SAVEPOINT prov_fn_grants");
    } catch {
      // Fonctions absentes si schéma pedago pas encore appliqué : le GRANT sera rejoué au boot SQL.
      await client.query("ROLLBACK TO SAVEPOINT prov_fn_grants");
    }
    await client.query("COMMIT");
    console.log(
      `provision-pedago-demo-reset-role : ${ROLE} prêt ; GRANT … TO ${grantee} WITH INHERIT FALSE`,
    );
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
    console.error(error.message || error);
    process.exit(1);
  });
}

module.exports = { main, ROLE };
