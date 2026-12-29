"use strict";

/**
 * PEDAGO-DEMO-RESET-01 — verrouillage de propriété HORS runtime applicatif.
 *
 * Après le boot (qui crée les objets sous le compte DATABASE_URL), l'opérateur
 * transfère les tables / fonctions de reset et les tables pedago protégées
 * vers le rôle NOLOGIN `somafrik_pedago_reset_owner`. Le runtime n'en est
 * plus propriétaire : il ne peut plus modifier l'approbation, fabriquer un
 * ticket, remplacer les fonctions, ni DISABLE/DROP les triggers.
 *
 * Le propriétaire de base est membre implicite de `pg_database_owner`, donc
 * propriétaire du schéma `public` tant que celui-ci n'est pas transféré.
 * En PostgreSQL 16, le propriétaire du schéma peut DROP les tables et
 * fonctions qu'il ne possède pas. Le schéma `public` est donc aussi transféré
 * au rôle owner ; le runtime conserve USAGE + CREATE pour le DML et les
 * migrations additives.
 */

const OWNER_ROLE = "somafrik_pedago_reset_owner";
const RESET_ROLE = "somafrik_pedago_demo_reset";

const PROTECTED_TABLES = Object.freeze([
  "pedago_demo_reset_approval",
  "pedago_demo_reset_ticket",
  "pedago_class_settings",
  "pedago_programs",
  "pedago_chapters",
  "pedago_progress_events",
  "pedago_validation_decisions",
]);

const PROTECTED_FUNCTIONS = Object.freeze([
  "public.pedago_demo_history_reset_ticket_valid()",
  "public.pedago_issue_demo_history_reset_ticket_inner()",
  "public.pedago_issue_demo_history_reset_ticket()",
  "public.pedago_reject_history_mutation()",
  "public.pedago_raise(text, text)",
  "public.pedago_assert_class_settings_scope()",
  "public.pedago_assert_program_scope()",
  "public.pedago_assert_chapter_shape()",
  "public.pedago_assert_event_scope()",
  "public.pedago_assert_decision_scope()",
  "public.pedago_guard_parent_rebinding()",
]);

async function lockPedagoDemoResetOwnership(client, grantee) {
  if (!grantee || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(grantee)) {
    throw new Error("lockPedagoDemoResetOwnership : grantee SQL invalide.");
  }
  if (grantee === OWNER_ROLE || grantee === RESET_ROLE) {
    throw new Error("lockPedagoDemoResetOwnership : le grantee ne peut pas être un rôle de protection.");
  }

  await client.query(`
    DO $owner$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER_ROLE}') THEN
        CREATE ROLE ${OWNER_ROLE} NOLOGIN;
      END IF;
    END
    $owner$;
  `);

  // ALTER … OWNER exige CREATE sur le schéma pour le nouveau propriétaire.
  await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${OWNER_ROLE}`);

  for (const table of PROTECTED_TABLES) {
    await client.query(`ALTER TABLE IF EXISTS public.${table} OWNER TO ${OWNER_ROLE}`);
  }
  for (const fn of PROTECTED_FUNCTIONS) {
    await client.query(`ALTER FUNCTION ${fn} OWNER TO ${OWNER_ROLE}`);
  }

  // Empêche DROP TABLE / DROP FUNCTION CASCADE / DROP SCHEMA par le runtime
  // propriétaire de la base (membre implicite de pg_database_owner).
  await client.query(`ALTER SCHEMA public OWNER TO ${OWNER_ROLE}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO PUBLIC`);
  await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${grantee}`);

  await client.query(`REVOKE ALL ON TABLE public.pedago_demo_reset_approval FROM PUBLIC`);
  await client.query(`REVOKE ALL ON TABLE public.pedago_demo_reset_ticket FROM PUBLIC`);
  await client.query(`REVOKE ALL ON TABLE public.pedago_demo_reset_approval FROM ${grantee}`);
  await client.query(`REVOKE ALL ON TABLE public.pedago_demo_reset_ticket FROM ${grantee}`);
  await client.query(`
    DO $service_role_reset$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        REVOKE ALL ON TABLE public.pedago_demo_reset_approval FROM service_role;
        REVOKE ALL ON TABLE public.pedago_demo_reset_ticket FROM service_role;
        REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket() FROM service_role;
        REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner() FROM service_role;
        REVOKE ALL ON FUNCTION public.pedago_demo_history_reset_ticket_valid() FROM service_role;
      END IF;
    END
    $service_role_reset$;
  `);

  await client.query(`
    GRANT SELECT, INSERT, UPDATE, TRUNCATE ON TABLE
      public.pedago_class_settings,
      public.pedago_programs,
      public.pedago_chapters
      TO ${grantee};
    GRANT SELECT, INSERT, TRUNCATE ON TABLE
      public.pedago_progress_events,
      public.pedago_validation_decisions
      TO ${grantee};
  `);

  await client.query(`
    REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket() FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner() FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.pedago_demo_history_reset_ticket_valid() FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.pedago_reject_history_mutation() FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket() FROM ${grantee};
    REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner() FROM ${grantee};
    GRANT EXECUTE ON FUNCTION public.pedago_issue_demo_history_reset_ticket() TO ${RESET_ROLE};
    GRANT EXECUTE ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner() TO ${RESET_ROLE};
    GRANT EXECUTE ON FUNCTION public.pedago_raise(TEXT, TEXT) TO ${OWNER_ROLE};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_class_settings_scope() TO ${OWNER_ROLE};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_program_scope() TO ${OWNER_ROLE};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_chapter_shape() TO ${OWNER_ROLE};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_event_scope() TO ${OWNER_ROLE};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_decision_scope() TO ${OWNER_ROLE};
    GRANT EXECUTE ON FUNCTION public.pedago_guard_parent_rebinding() TO ${OWNER_ROLE};
    -- Triggers INVOKER s'exécutent sous le runtime : EXECUTE requis après transfert.
    GRANT EXECUTE ON FUNCTION public.pedago_raise(TEXT, TEXT) TO ${grantee};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_class_settings_scope() TO ${grantee};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_program_scope() TO ${grantee};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_chapter_shape() TO ${grantee};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_event_scope() TO ${grantee};
    GRANT EXECUTE ON FUNCTION public.pedago_assert_decision_scope() TO ${grantee};
    GRANT EXECUTE ON FUNCTION public.pedago_guard_parent_rebinding() TO ${grantee};
    GRANT SELECT ON TABLE public.schools, public.users TO ${OWNER_ROLE};
    GRANT SELECT, UPDATE ON TABLE
      public.classes,
      public.academic_years,
      public.school_courses,
      public.subjects
      TO ${OWNER_ROLE};
  `);
}

module.exports = {
  OWNER_ROLE,
  RESET_ROLE,
  PROTECTED_TABLES,
  PROTECTED_FUNCTIONS,
  lockPedagoDemoResetOwnership,
};
