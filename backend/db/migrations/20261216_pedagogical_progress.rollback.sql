-- PEDAGO-PROGRESSION-01 / PR 1 — retour arrière NON DESTRUCTIF de 20261216_pedagogical_progress.sql.
--
-- À exécuter manuellement, uniquement sur décision CTO, APRÈS retrait du code qui applique la
-- migration au démarrage (sinon elle est réappliquée au boot suivant).
--
-- Non destructif : le retour arrière est REFUSÉ (aucun objet supprimé) dès qu'une table du module
-- contient une ligne ou qu'un établissement a activé le module. Dans ce cas, exporter et décider
-- explicitement du sort des données AVANT toute nouvelle tentative : ce script ne les efface jamais.
-- Aucune table, colonne ou donnée préexistante à la migration n'est modifiée.

DO $pedago_rollback$
DECLARE
  v_rows BIGINT := 0;
  v_table TEXT;
BEGIN
  FOREACH v_table IN ARRAY ARRAY[
    'pedago_validation_decisions',
    'pedago_progress_events',
    'pedago_chapters',
    'pedago_programs',
    'pedago_class_settings'
  ]
  LOOP
    IF to_regclass('public.' || v_table) IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM %I', v_table) INTO v_rows;
      IF v_rows > 0 THEN
        RAISE EXCEPTION 'PEDAGO_ROLLBACK_REFUSED: % contient % ligne(s) ; retour arrière non destructif refusé', v_table, v_rows
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END IF;
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'school_settings'
       AND column_name = 'pedagogical_progress_enabled'
  ) THEN
    EXECUTE 'SELECT count(*) FROM school_settings
              WHERE pedagogical_progress_enabled OR pedagogical_progress_families_validated_only'
      INTO v_rows;
    IF v_rows > 0 THEN
      RAISE EXCEPTION 'PEDAGO_ROLLBACK_REFUSED: % établissement(s) ont paramétré le module ; retour arrière refusé', v_rows
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END IF;
END
$pedago_rollback$;

DROP TRIGGER IF EXISTS trg_pedago_guard_school_courses ON school_courses;
DROP TRIGGER IF EXISTS trg_pedago_guard_classes ON classes;
DROP TRIGGER IF EXISTS trg_pedago_guard_academic_years ON academic_years;
DROP TRIGGER IF EXISTS trg_pedago_guard_subjects ON subjects;

DROP TABLE IF EXISTS pedago_validation_decisions;
DROP TABLE IF EXISTS pedago_progress_events;
DROP TABLE IF EXISTS pedago_chapters;
DROP TABLE IF EXISTS pedago_programs;
DROP TABLE IF EXISTS pedago_class_settings;

DROP FUNCTION IF EXISTS pedago_guard_parent_rebinding();
DROP FUNCTION IF EXISTS pedago_reject_history_mutation();
DROP FUNCTION IF EXISTS public.pedago_issue_demo_history_reset_ticket();
DROP FUNCTION IF EXISTS public.pedago_issue_demo_history_reset_ticket_inner();
DROP FUNCTION IF EXISTS public.pedago_issue_demo_history_reset_ticket(text, text, oid);
DROP FUNCTION IF EXISTS public.pedago_issue_demo_history_reset_ticket_inner(text, text, oid);
DROP FUNCTION IF EXISTS public.pedago_demo_history_reset_ticket_valid();
DROP TABLE IF EXISTS public.pedago_demo_reset_ticket;
DROP TABLE IF EXISTS public.pedago_demo_reset_approval;

-- Restaurer le propriétaire par défaut PG 15+ avant DROP ROLE owner.
DO $pedago_demo_reset_schema_owner$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_namespace
     WHERE nspname = 'public'
       AND pg_get_userbyid(nspowner) = 'somafrik_pedago_reset_owner'
  ) THEN
    EXECUTE 'ALTER SCHEMA public OWNER TO pg_database_owner';
  END IF;
END
$pedago_demo_reset_schema_owner$;
DROP FUNCTION IF EXISTS pedago_assert_decision_scope();
DROP FUNCTION IF EXISTS pedago_assert_event_scope();
DROP FUNCTION IF EXISTS pedago_assert_chapter_shape();
DROP FUNCTION IF EXISTS pedago_assert_program_scope();
DROP FUNCTION IF EXISTS pedago_assert_class_settings_scope();
DROP FUNCTION IF EXISTS pedago_raise(TEXT, TEXT);

DO $pedago_demo_reset_role_drop$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_pedago_demo_reset') THEN
    EXECUTE 'DROP ROLE somafrik_pedago_demo_reset';
  END IF;
EXCEPTION
  WHEN dependent_objects_still_exist THEN
    RAISE NOTICE 'PEDAGO-DEMO-RESET-01 rollback : rôle somafrik_pedago_demo_reset conservé (membres restants)';
END
$pedago_demo_reset_role_drop$;

DO $pedago_demo_reset_owner_drop$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_pedago_reset_owner') THEN
    EXECUTE 'DROP ROLE somafrik_pedago_reset_owner';
  END IF;
EXCEPTION
  WHEN dependent_objects_still_exist THEN
    RAISE NOTICE 'PEDAGO-DEMO-RESET-01 rollback : rôle somafrik_pedago_reset_owner conservé (objets restants)';
END
$pedago_demo_reset_owner_drop$;

ALTER TABLE school_settings DROP COLUMN IF EXISTS pedagogical_progress_families_validated_only;
ALTER TABLE school_settings DROP COLUMN IF EXISTS pedagogical_progress_enabled;
