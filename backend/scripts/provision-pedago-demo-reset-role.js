"use strict";

/**
 * PEDAGO-DEMO-RESET-01 / rév. 5 — provisionnement HORS runtime applicatif.
 *
 * 1. Crée le rôle NOLOGIN somafrik_pedago_demo_reset (si absent) et l'attribue
 *    à un grantee explicite avec INHERIT FALSE (SET ROLE requis).
 * 2. Enregistre l'approbation opérateur pour CETTE base : identité LIVE lue
 *    depuis PostgreSQL (system_identifier / current_database / oid).
 * 3. Transfère la propriété des objets de reset / pedago protégés et du
 *    schéma public vers somafrik_pedago_reset_owner (NOLOGIN, jamais membre
 *    du runtime) et révoque les droits du grantee sur l'approbation et le ticket.
 *
 * Usage (opérateur / CI jetable uniquement) :
 *   DATABASE_URL=… SOMAFRIK_DEMO_RESET_PG_GRANTEE=demo_reset_operator \
 *     node backend/scripts/provision-pedago-demo-reset-role.js
 *
 * Ne jamais appeler depuis le boot applicatif.
 * DATABASE_URL doit être un rôle capable de CREATE ROLE / ALTER OWNER
 * (opérateur), distinct du runtime si celui-ci n'est pas superuser.
 */
const { Pool } = require("pg");
const { lockPedagoDemoResetOwnership } = require("../db/pedagoDemoResetOwnership");
const { grantDemoResetWipePrivileges, lockDemoSeedProvenance } = require("../db/demoSeedProvenanceLock");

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
    await client.query("SAVEPOINT prov_revoke");
    try {
      await client.query(`REVOKE ${ROLE} FROM ${grantee}`);
      await client.query("RELEASE SAVEPOINT prov_revoke");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT prov_revoke");
    }
    await client.query(`GRANT ${ROLE} TO ${grantee} WITH INHERIT FALSE`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.pedago_demo_reset_approval (
        singleton boolean PRIMARY KEY DEFAULT TRUE CHECK (singleton),
        system_identifier text NOT NULL,
        database_name text NOT NULL,
        database_oid oid NOT NULL,
        approved_by name NOT NULL,
        approved_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await client.query(`REVOKE ALL ON TABLE public.pedago_demo_reset_approval FROM PUBLIC`);
    const { rows: liveRows } = await client.query(`
      SELECT
        (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier,
        pg_catalog.current_database() AS database_name,
        (SELECT oid FROM pg_catalog.pg_database
          WHERE datname = pg_catalog.current_database()) AS database_oid,
        session_user AS approved_by
    `);
    const live = liveRows[0];
    await client.query(
      `INSERT INTO public.pedago_demo_reset_approval (
         singleton, system_identifier, database_name, database_oid, approved_by, approved_at
       ) VALUES (TRUE, $1, $2, $3, $4::name, now())
       ON CONFLICT (singleton) DO UPDATE
         SET system_identifier = EXCLUDED.system_identifier,
             database_name = EXCLUDED.database_name,
             database_oid = EXCLUDED.database_oid,
             approved_by = EXCLUDED.approved_by,
             approved_at = EXCLUDED.approved_at`,
      [live.system_identifier, live.database_name, live.database_oid, live.approved_by],
    );

    await client.query("SAVEPOINT prov_fn_grants");
    try {
      await client.query(`
        GRANT EXECUTE ON FUNCTION public.pedago_issue_demo_history_reset_ticket()
          TO ${ROLE};
        GRANT EXECUTE ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner()
          TO ${ROLE};
      `);
      await client.query("RELEASE SAVEPOINT prov_fn_grants");
    } catch {
      await client.query("ROLLBACK TO SAVEPOINT prov_fn_grants");
    }

    await lockPedagoDemoResetOwnership(client, grantee);
    await lockDemoSeedProvenance(client, grantee);
    await grantDemoResetWipePrivileges(client, grantee);

    await client.query("COMMIT");
    console.log(
      `provision-pedago-demo-reset-role : ${ROLE} prêt ; GRANT … TO ${grantee} WITH INHERIT FALSE ; ` +
        `approbation ${live.database_name} oid=${live.database_oid} ; ownership → somafrik_pedago_reset_owner`,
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

