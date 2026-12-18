"use strict";

/**
 * SECURITY-TENANT-01 / #1222 rév. 6 — provenance hors runtime.
 *
 * Appelé uniquement par le provisionnement opérateur, jamais par le boot.
 * Transfère les trois tables de provenance, la fonction de garde et les
 * fonctions d'écriture vers somafrik_pedago_reset_owner (NOLOGIN).
 * Le runtime conserve SELECT. Il perd INSERT, UPDATE, DELETE et TRUNCATE.
 * service_role perd tout privilège de mutation et l'EXECUTE des fonctions d'écriture.
 *
 * La purge du reset tronque les tables métier en CASCADE, y compris les
 * marqueurs d'établissement et de compte. Le rôle de reset reçoit TRUNCATE
 * sur le schéma public, hors approbation, ticket et marqueur de base.
 * Le marqueur de base n'est pas purgé : il qualifie la Démo entre deux resets.
 */

const OWNER_ROLE = "somafrik_pedago_reset_owner";
const RESET_ROLE = "somafrik_pedago_demo_reset";
const TABLES = Object.freeze(["demo_seed_database", "demo_seed_schools", "seed_account_provenance"]);
const FUNCTIONS = Object.freeze([
  "public.somafrik_seed_provenance_write_guard()",
  "public.somafrik_record_demo_seed_database(text)",
  "public.somafrik_record_demo_seed_school(uuid, text)",
  "public.somafrik_record_seed_account_provenance(uuid, text)",
]);
const WRITERS = Object.freeze([
  "public.somafrik_record_demo_seed_database(text)",
  "public.somafrik_record_demo_seed_school(uuid, text)",
  "public.somafrik_record_seed_account_provenance(uuid, text)",
]);

async function lockDemoSeedProvenance(client, grantee) {
  if (!grantee || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(grantee)) {
    throw new Error("lockDemoSeedProvenance : grantee SQL invalide.");
  }
  const present = await client.query(`SELECT to_regclass('public.demo_seed_database') IS NOT NULL AS ready`);
  if (!present.rows[0].ready) return { locked: false };

  await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${OWNER_ROLE}`);
  for (const table of TABLES) {
    await client.query(`ALTER TABLE public.${table} OWNER TO ${OWNER_ROLE}`);
  }
  for (const fn of FUNCTIONS) {
    await client.query(`ALTER FUNCTION ${fn} OWNER TO ${OWNER_ROLE}`);
  }

  for (const table of TABLES) {
    await client.query(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC`);
    await client.query(`REVOKE ALL ON TABLE public.${table} FROM ${grantee}`);
    await client.query(`GRANT SELECT ON TABLE public.${table} TO ${grantee}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.${table} TO ${OWNER_ROLE}`);
  }
  await client.query(`REVOKE ALL ON FUNCTION public.somafrik_seed_provenance_write_guard() FROM PUBLIC`);
  await client.query(`GRANT EXECUTE ON FUNCTION public.somafrik_seed_provenance_write_guard() TO ${grantee}`);
  await client.query(`GRANT EXECUTE ON FUNCTION public.somafrik_seed_provenance_write_guard() TO ${OWNER_ROLE}`);
  for (const fn of WRITERS) {
    await client.query(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC`);
    await client.query(`REVOKE ALL ON FUNCTION ${fn} FROM ${grantee}`);
    await client.query(`GRANT EXECUTE ON FUNCTION ${fn} TO ${OWNER_ROLE}`);
  }

  await grantDemoResetWipePrivileges(client, grantee);
  const resetRole = await client.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1`, [RESET_ROLE]);
  if (resetRole.rowCount) {
    for (const fn of WRITERS) {
      await client.query(`GRANT EXECUTE ON FUNCTION ${fn} TO ${RESET_ROLE}`);
    }
  }

  await client.query(`
    DO $service_role_provenance$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        REVOKE ALL ON TABLE public.demo_seed_database FROM service_role;
        REVOKE ALL ON TABLE public.demo_seed_schools FROM service_role;
        REVOKE ALL ON TABLE public.seed_account_provenance FROM service_role;
        GRANT SELECT ON TABLE public.demo_seed_database TO service_role;
        GRANT SELECT ON TABLE public.demo_seed_schools TO service_role;
        GRANT SELECT ON TABLE public.seed_account_provenance TO service_role;
        REVOKE ALL ON FUNCTION public.somafrik_record_demo_seed_database(text) FROM service_role;
        REVOKE ALL ON FUNCTION public.somafrik_record_demo_seed_school(uuid, text) FROM service_role;
        REVOKE ALL ON FUNCTION public.somafrik_record_seed_account_provenance(uuid, text) FROM service_role;
      END IF;
    END
    $service_role_provenance$;
  `);

  return { locked: true };
}

/**
 * Privilèges de purge du rôle de reset. Appelé au provisionnement, même si les
 * tables de provenance ne sont pas encore présentes. Le runtime ne reçoit pas
 * ces droits par héritage (INHERIT FALSE) : SET ROLE reste requis.
 */
async function grantDemoResetWipePrivileges(client, grantee) {
  const resetRole = await client.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1`, [RESET_ROLE]);
  if (!resetRole.rowCount) return;
  await client.query(`GRANT USAGE ON SCHEMA public TO ${RESET_ROLE}`);
  await client.query(`GRANT TRUNCATE ON ALL TABLES IN SCHEMA public TO ${RESET_ROLE}`);
  await client.query(`
    DO $wipe_revoke$
    BEGIN
      IF to_regclass('public.pedago_demo_reset_approval') IS NOT NULL THEN
        REVOKE TRUNCATE ON TABLE public.pedago_demo_reset_approval FROM ${RESET_ROLE};
      END IF;
      IF to_regclass('public.pedago_demo_reset_ticket') IS NOT NULL THEN
        REVOKE TRUNCATE ON TABLE public.pedago_demo_reset_ticket FROM ${RESET_ROLE};
      END IF;
      IF to_regclass('public.demo_seed_database') IS NOT NULL THEN
        REVOKE TRUNCATE ON TABLE public.demo_seed_database FROM ${RESET_ROLE};
      END IF;
    END
    $wipe_revoke$;
  `);
  if (grantee && /^[A-Za-z_][A-Za-z0-9_]*$/.test(grantee)) {
    await client.query(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${grantee} IN SCHEMA public GRANT TRUNCATE ON TABLES TO ${RESET_ROLE}`,
    );
  }
}

module.exports = {
  OWNER_ROLE,
  lockDemoSeedProvenance,
  grantDemoResetWipePrivileges,
};
