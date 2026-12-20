-- P0-1 — verrouillage Data API Supabase (anon / authenticated).
-- Idempotente. Conserve le contrat métier de service_role, hors objets
-- internes d'autorisation du reset Démo. Ne touche pas les schémas d'extensions.
-- INTERDIT : exécuter sur Somafrik-prod depuis Cursor. GO CTO obligatoire.
--
-- Cible : 0 privilège métier SELECT/INSERT/UPDATE/DELETE exploitable par
-- `anon`, `authenticated` ou PUBLIC sur le schéma public.
-- Le backend applicatif (rôle propriétaire / DATABASE_URL) n'est pas révoqué.

BEGIN;

DO $$
DECLARE
  target_role TEXT;
  owner_role TEXT;
  lockdown_roles TEXT[] := ARRAY['anon', 'authenticated'];
  obj RECORD;
  is_super BOOLEAN := current_setting('is_superuser') = 'on';
BEGIN
  FOREACH target_role IN ARRAY lockdown_roles
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = target_role) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA public FROM %I', target_role);
      IF is_super THEN
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', target_role);
        EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', target_role);
        EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', target_role);
        BEGIN
          EXECUTE format('REVOKE ALL ON ALL PROCEDURES IN SCHEMA public FROM %I', target_role);
        EXCEPTION
          WHEN undefined_object THEN
            NULL;
        END;
      ELSE
        -- Runtime non propriétaire de tous les objets (PEDAGO-DEMO-RESET-01) :
        -- REVOKE ALL ON ALL … exige d'être propriétaire.
        FOR obj IN
          SELECT c.oid::regclass AS ident, c.relkind
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public'
             AND pg_get_userbyid(c.relowner) = current_user
             AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
        LOOP
          IF obj.relkind = 'S' THEN
            EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM %I', obj.ident, target_role);
          ELSE
            EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', obj.ident, target_role);
          END IF;
        END LOOP;
        FOR obj IN
          SELECT p.oid::regprocedure AS ident
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public'
             AND pg_get_userbyid(p.proowner) = current_user
        LOOP
          EXECUTE format('REVOKE ALL ON ROUTINE %s FROM %I', obj.ident, target_role);
        END LOOP;
      END IF;
    END IF;
  END LOOP;

  -- PUBLIC : les grants hérités ouvriraient sinon anon/authenticated.
  REVOKE ALL ON SCHEMA public FROM PUBLIC;
  GRANT USAGE ON SCHEMA public TO PUBLIC;
  IF is_super THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
    REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
  ELSE
    FOR obj IN
      SELECT c.oid::regclass AS ident, c.relkind
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND pg_get_userbyid(c.relowner) = current_user
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    LOOP
      IF obj.relkind = 'S' THEN
        EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM PUBLIC', obj.ident);
      ELSE
        EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', obj.ident);
      END IF;
    END LOOP;
    FOR obj IN
      SELECT p.oid::regprocedure AS ident
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND pg_get_userbyid(p.proowner) = current_user
    LOOP
      EXECUTE format('REVOKE ALL ON ROUTINE %s FROM PUBLIC', obj.ident);
    END LOOP;
  END IF;

  -- Default privileges des rôles que la session peut réellement contrôler :
  -- current_user (rôle applicatif / owner) et postgres si accessible.
  -- supabase_admin : best-effort. En Supabase managé, ALTER DEFAULT PRIVILEGES
  -- FOR ROLE supabase_admin lève insufficient_privilege (42501). On ignore
  -- ce cas pour rester idempotent ; le REVOKE ALL ON ALL TABLES ci-dessus
  -- et le boot apply à chaque démarrage couvrent les objets déjà créés.
  FOREACH owner_role IN ARRAY ARRAY['postgres', 'supabase_admin', current_user::text]
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = owner_role) THEN
      CONTINUE;
    END IF;
    BEGIN
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC',
        owner_role
      );
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC',
        owner_role
      );
      EXECUTE format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC',
        owner_role
      );
      FOREACH target_role IN ARRAY lockdown_roles
      LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = target_role) THEN
          EXECUTE format(
            'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM %I',
            owner_role,
            target_role
          );
          EXECUTE format(
            'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I',
            owner_role,
            target_role
          );
          EXECUTE format(
            'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I',
            owner_role,
            target_role
          );
        END IF;
      END LOOP;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'P0-1: ALTER DEFAULT PRIVILEGES FOR ROLE % ignoré (insufficient_privilege)', owner_role;
    END;
  END LOOP;

  -- service_role : ne pas casser le rôle interne Supabase (bypass RLS).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA public TO service_role;
    -- GRANT objet par objet : le contrat métier de service_role est conservé,
    -- hors tables d'approbation / ticket et hors fonctions d'émission / validation.
    FOR obj IN
      SELECT c.oid::regclass AS ident, c.relkind
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND (is_super OR pg_get_userbyid(c.relowner) = current_user)
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
         AND c.relname NOT IN (
           'pedago_demo_reset_approval',
           'pedago_demo_reset_ticket',
           'demo_seed_database',
           'demo_seed_schools',
           'seed_account_provenance'
         )
    LOOP
      IF obj.relkind = 'S' THEN
        EXECUTE format('GRANT ALL ON SEQUENCE %s TO service_role', obj.ident);
      ELSE
        EXECUTE format('GRANT ALL ON TABLE %s TO service_role', obj.ident);
      END IF;
    END LOOP;
    FOR obj IN
      SELECT p.oid::regprocedure AS ident
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND (is_super OR pg_get_userbyid(p.proowner) = current_user)
         AND p.proname NOT IN (
           'pedago_issue_demo_history_reset_ticket',
           'pedago_issue_demo_history_reset_ticket_inner',
           'pedago_demo_history_reset_ticket_valid',
           'somafrik_record_demo_seed_database',
           'somafrik_record_demo_seed_school',
           'somafrik_record_seed_account_provenance',
           'somafrik_capture_seed_insert',
           'somafrik_wipe_demo_dataset'
         )
    LOOP
      EXECUTE format('GRANT ALL ON ROUTINE %s TO service_role', obj.ident);
    END LOOP;

    -- PEDAGO-DEMO-RESET-01 : service_role conserve le métier, pas l'autorisation
    -- interne du reset (approbation, ticket, émission / validation).
    IF to_regclass('public.pedago_demo_reset_approval') IS NOT NULL THEN
      BEGIN
        EXECUTE 'REVOKE ALL ON TABLE public.pedago_demo_reset_approval FROM service_role';
      EXCEPTION
        WHEN insufficient_privilege THEN
          IF is_super THEN RAISE; END IF;
      END;
    END IF;
    IF to_regclass('public.pedago_demo_reset_ticket') IS NOT NULL THEN
      BEGIN
        EXECUTE 'REVOKE ALL ON TABLE public.pedago_demo_reset_ticket FROM service_role';
      EXCEPTION
        WHEN insufficient_privilege THEN
          IF is_super THEN RAISE; END IF;
      END;
    END IF;
    IF to_regprocedure('public.pedago_issue_demo_history_reset_ticket()') IS NOT NULL THEN
      BEGIN
        EXECUTE 'REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket() FROM service_role';
      EXCEPTION
        WHEN insufficient_privilege THEN
          IF is_super THEN RAISE; END IF;
      END;
    END IF;
    IF to_regprocedure('public.pedago_issue_demo_history_reset_ticket_inner()') IS NOT NULL THEN
      BEGIN
        EXECUTE 'REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner() FROM service_role';
      EXCEPTION
        WHEN insufficient_privilege THEN
          IF is_super THEN RAISE; END IF;
      END;
    END IF;
    IF to_regprocedure('public.pedago_demo_history_reset_ticket_valid()') IS NOT NULL THEN
      BEGIN
        EXECUTE 'REVOKE ALL ON FUNCTION public.pedago_demo_history_reset_ticket_valid() FROM service_role';
      EXCEPTION
        WHEN insufficient_privilege THEN
          IF is_super THEN RAISE; END IF;
      END;
    END IF;
    -- #1222 rév. 6 : service_role lit la provenance, il ne la fabrique pas.
    IF to_regclass('public.demo_seed_database') IS NOT NULL THEN
      BEGIN
        EXECUTE 'REVOKE ALL ON TABLE public.demo_seed_database FROM service_role';
        EXECUTE 'REVOKE ALL ON TABLE public.demo_seed_schools FROM service_role';
        EXECUTE 'REVOKE ALL ON TABLE public.seed_account_provenance FROM service_role';
        EXECUTE 'GRANT SELECT ON TABLE public.demo_seed_database TO service_role';
        EXECUTE 'GRANT SELECT ON TABLE public.demo_seed_schools TO service_role';
        EXECUTE 'GRANT SELECT ON TABLE public.seed_account_provenance TO service_role';
      EXCEPTION
        WHEN insufficient_privilege THEN
          IF is_super THEN RAISE; END IF;
      END;
    END IF;
    IF to_regprocedure('public.somafrik_record_seed_account_provenance(uuid, text)') IS NOT NULL THEN
      BEGIN
        EXECUTE 'REVOKE ALL ON FUNCTION public.somafrik_record_demo_seed_database(text) FROM service_role';
        EXECUTE 'REVOKE ALL ON FUNCTION public.somafrik_record_demo_seed_school(uuid, text) FROM service_role';
        EXECUTE 'REVOKE ALL ON FUNCTION public.somafrik_record_seed_account_provenance(uuid, text) FROM service_role';
      EXCEPTION
        WHEN insufficient_privilege THEN
          IF is_super THEN RAISE; END IF;
      END;
    END IF;
    -- #1222 rév. 7 : la capture INSERT et la purge par ticket ne sont jamais
    -- exposées à service_role, même après réapplication privilégiée du lockdown.
    FOR obj IN
      SELECT p.oid::regprocedure AS ident
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('somafrik_capture_seed_insert', 'somafrik_wipe_demo_dataset')
         AND (is_super OR pg_get_userbyid(p.proowner) = current_user)
    LOOP
      EXECUTE format('REVOKE ALL ON ROUTINE %s FROM service_role', obj.ident);
    END LOOP;
  END IF;
END $$;

COMMIT;

