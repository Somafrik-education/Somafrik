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
 * marqueurs d'établissement et de compte. Le rôle de reset ne reçoit que
 * EXECUTE sur une purge bornée à la fermeture FK vérifiée et contrôlée par ticket.
 * Le marqueur de base n'est pas purgé : il qualifie la Démo entre deux resets.
 */

const OWNER_ROLE = "somafrik_pedago_reset_owner";
const RESET_ROLE = "somafrik_pedago_demo_reset";
const TABLES = Object.freeze(["demo_seed_database", "demo_seed_schools", "seed_account_provenance"]);
const FUNCTIONS = Object.freeze([
  "public.somafrik_seed_provenance_write_guard()",
  "public.somafrik_capture_seed_insert()",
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

  for (const fn of [...WRITERS, "public.somafrik_capture_seed_insert()"]) {
    await client.query(`REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC, ${grantee}, ${RESET_ROLE}`);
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
        REVOKE ALL ON FUNCTION public.somafrik_capture_seed_insert() FROM service_role;
      END IF;
    END
    $service_role_provenance$;
  `);

  return { locked: true };
}

const WIPE_ROOTS = Object.freeze([
  "sessions",
  "audit_logs",
  "backoffice_state",
  "notifications",
  "announcements",
  "payments",
  "attendance",
  "promotion_decisions",
  "student_documents",
  "exam_results",
  "exams",
  "grades",
  "teacher_assignments",
  "enrollments",
  "students",
  "teachers",
  "subject_class_assignments",
  "subjects",
  "classes",
  "terms",
  "academic_years",
  "users",
  "subscriptions",
  "schools",
  "countries",
]);

// The provisioner grants the NOLOGIN owner only the current FK closure of the
// exact reset roots. The login-accessible role receives no raw TRUNCATE.
// A later table in the closure requires another explicit provision.
async function grantDemoResetWipePrivileges(client, grantee) {
  if (!grantee || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(grantee) ||
      grantee === OWNER_ROLE || grantee === RESET_ROLE) {
    throw new Error("grantDemoResetWipePrivileges : grantee SQL invalide");
  }
  await client.query(`REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM ${RESET_ROLE}`);
  await client.query(
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${grantee} IN SCHEMA public REVOKE TRUNCATE ON TABLES FROM ${RESET_ROLE}`,
  );
  await client.query(`GRANT USAGE ON SCHEMA public TO ${RESET_ROLE}`);
  const { rows } = await client.query(`
    WITH RECURSIVE edges(parent, child) AS (
      SELECT confrelid, conrelid FROM pg_catalog.pg_constraint WHERE contype = 'f'
      UNION SELECT inhparent, inhrelid FROM pg_catalog.pg_inherits
    ), closure(oid) AS (
      SELECT pg_catalog.to_regclass('public.' || pg_catalog.quote_ident(root))::oid
      FROM unnest($1::text[]) AS root
      UNION
      SELECT e.child FROM closure c JOIN edges e ON e.parent = c.oid
    )
    SELECT c.relname, n.nspname, c.relkind,
           pg_catalog.format('%I.%I', n.nspname, c.relname) AS ident
    FROM closure x LEFT JOIN pg_catalog.pg_class c ON x.oid = c.oid
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    ORDER BY n.nspname, c.relname
  `, [WIPE_ROOTS]);
  const forbidden = new Set(["pedago_demo_reset_approval", "pedago_demo_reset_ticket", "demo_seed_database"]);
  for (const row of rows) {
    if (row.nspname !== "public" || row.relkind !== "r" || !/^[a-z_][a-z0-9_]*$/.test(row.relname) || forbidden.has(row.relname)) {
      throw new Error("DEMO_RESET_WIPE_SCOPE_INVALID: " + (row.ident ?? "table absente"));
    }
  }
  // RESTRICT, not CASCADE at execution: a new FK cannot expand the wipe silently.
  // ONLY on each table keeps inheritance/partition expansion explicit.
  const targets = rows.map((row) => `ONLY ${row.ident}`).join(", ");
  await client.query(`GRANT TRUNCATE ON TABLE ${rows.map((row) => row.ident).join(", ")} TO ${OWNER_ROLE}`);
  await client.query(`
    CREATE OR REPLACE FUNCTION public.somafrik_wipe_demo_dataset()
    RETURNS void LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO pg_catalog, public, pg_temp
    AS $wipe$
    BEGIN
      IF NOT public.pedago_demo_history_reset_ticket_valid() THEN
        RAISE EXCEPTION 'DEMO_RESET_WIPE_TICKET_REQUIRED: ticket transactionnel requis' USING ERRCODE = '42501';
      END IF;
      IF pg_catalog.to_regclass('public.demo_seed_database') IS NULL THEN
        RAISE EXCEPTION 'DEMO_RESET_WIPE_SCOPE_INVALID: marqueur absent' USING ERRCODE = '42501';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.demo_seed_database d
        JOIN public.pedago_demo_reset_approval a
          ON a.system_identifier = d.system_identifier
         AND a.database_name = d.database_name AND a.database_oid = d.database_oid
        WHERE d.database_name = pg_catalog.current_database()
          AND d.database_oid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
          AND d.system_identifier = (SELECT system_identifier::text FROM pg_catalog.pg_control_system())
      ) THEN
        RAISE EXCEPTION 'DEMO_RESET_WIPE_SCOPE_INVALID: identité non approuvée' USING ERRCODE = '42501';
      END IF;
      TRUNCATE TABLE ${targets} CONTINUE IDENTITY RESTRICT;
    END
    $wipe$
  `);
  await client.query(`ALTER FUNCTION public.somafrik_wipe_demo_dataset() OWNER TO ${OWNER_ROLE}`);
  await client.query(`REVOKE ALL ON FUNCTION public.somafrik_wipe_demo_dataset() FROM PUBLIC, ${grantee}`);
  await client.query(`GRANT EXECUTE ON FUNCTION public.somafrik_wipe_demo_dataset() TO ${RESET_ROLE}`);
  await client.query(`
    DO $wipe_acl$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'service_role') THEN
        REVOKE ALL ON FUNCTION public.somafrik_wipe_demo_dataset() FROM service_role;
      END IF;
    END
    $wipe_acl$;
  `);
}

module.exports = {
  OWNER_ROLE,
  lockDemoSeedProvenance,
  grantDemoResetWipePrivileges,
};
