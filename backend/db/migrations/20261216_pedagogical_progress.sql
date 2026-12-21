-- PEDAGO-PROGRESSION-01 / PR 1 — table des matières, progression pédagogique et journal de classe.
--
-- Additive, idempotente, non destructive :
-- - cinq tables nouvelles (préfixe pedago_) et deux colonnes booléennes FALSE sur school_settings ;
-- - aucune donnée créée, aucune ligne existante réécrite, aucun backfill ;
-- - aucune classe activée : absence de ligne pedago_class_settings = module inactif.
--
-- Isolation multi-tenant autonome (indépendante de SECURITY-TENANT-01) :
-- - chaque table porte school_id ; clés étrangères simples vers les entités existantes ;
-- - clés étrangères COMPOSITES internes au module, toutes portées par (school_id, …) ;
-- - triggers de cohérence établissement / classe / cours / matière / année à l'INSERT et à l'UPDATE ;
-- - triggers de garde sur les entités parentes (school_courses, classes, academic_years, subjects) :
--   une modification qui invaliderait une relation du module est refusée ;
-- - historique immuable : journal et décisions en ajout seul (UPDATE / DELETE / TRUNCATE refusés),
--   aucune suppression physique de paramétrage, programme ou chapitre (archivage logique).
-- - PEDAGO-DEMO-RESET-01 / rév. 5 : exception étroite — TRUNCATE seul autorisé
--   via ticket lié à la transaction (pg_current_xact_id), émis uniquement si
--   une approbation opérateur est enregistrée en base (identité live du cluster
--   et de la base, indépendante des paramètres appelant). Rôle
--   somafrik_pedago_demo_reset provisionné hors-bande ; aucun GRANT ni
--   auto-autorisation au boot applicatif. Table ticket idempotente (pas de
--   DROP systématique). GUC somafrik.demo_destructive_reset ≠ autorisation.
--   UPDATE / DELETE restent toujours refusés ; les triggers restent actifs.
--
-- Notifications : aucune émission ici (PR 3). Les identifiants stables sont préparés dans
-- pedago_progress_events.notification_key (unique par établissement).
--
-- Retour arrière : 20261216_pedagogical_progress.rollback.sql (refusé si une table contient des données).

-- ---------------------------------------------------------------------------
-- 0. Activation établissement (maître) et option familles « progression validée uniquement ».
-- ---------------------------------------------------------------------------
ALTER TABLE school_settings
  ADD COLUMN IF NOT EXISTS pedagogical_progress_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE school_settings
  ADD COLUMN IF NOT EXISTS pedagogical_progress_families_validated_only BOOLEAN NOT NULL DEFAULT FALSE;

-- ---------------------------------------------------------------------------
-- 1. Activation par classe (rattachée à l'année scolaire de la classe).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pedago_class_settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id),
  class_id UUID NOT NULL REFERENCES classes(id),
  academic_year_id UUID NOT NULL REFERENCES academic_years(id),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  self_validation_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  row_version BIGINT NOT NULL DEFAULT 1,
  enabled_at TIMESTAMPTZ,
  enabled_by UUID REFERENCES users(id),
  disabled_at TIMESTAMPTZ,
  disabled_by UUID REFERENCES users(id),
  created_by UUID REFERENCES users(id),
  updated_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pedago_class_settings_school_class_key UNIQUE (school_id, class_id),
  CONSTRAINT pedago_class_settings_school_id_key UNIQUE (school_id, id),
  CONSTRAINT pedago_class_settings_row_version_check CHECK (row_version >= 1)
);

CREATE INDEX IF NOT EXISTS idx_pedago_class_settings_school_year
  ON pedago_class_settings (school_id, academic_year_id, enabled);

-- ---------------------------------------------------------------------------
-- 2. Programme (table des matières) d'un cours canonique : un seul programme actif par cours.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pedago_programs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id),
  school_course_id UUID NOT NULL REFERENCES school_courses(id),
  class_id UUID NOT NULL REFERENCES classes(id),
  subject_id UUID NOT NULL REFERENCES subjects(id),
  academic_year_id UUID NOT NULL REFERENCES academic_years(id),
  weighting_method TEXT NOT NULL DEFAULT 'equal',
  status TEXT NOT NULL DEFAULT 'active',
  structure_version INTEGER NOT NULL DEFAULT 1,
  row_version BIGINT NOT NULL DEFAULT 1,
  created_by UUID REFERENCES users(id),
  updated_by UUID REFERENCES users(id),
  archived_at TIMESTAMPTZ,
  archived_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pedago_programs_school_id_key UNIQUE (school_id, id),
  CONSTRAINT pedago_programs_weighting_check CHECK (weighting_method IN ('equal', 'weight', 'hours')),
  CONSTRAINT pedago_programs_status_check CHECK (status IN ('active', 'archived')),
  CONSTRAINT pedago_programs_archive_shape_check CHECK ((status = 'archived') = (archived_at IS NOT NULL)),
  CONSTRAINT pedago_programs_versions_check CHECK (structure_version >= 1 AND row_version >= 1),
  -- FK composite interne : un programme n'existe que pour une classe paramétrée du même établissement.
  CONSTRAINT pedago_programs_class_settings_fk
    FOREIGN KEY (school_id, class_id) REFERENCES pedago_class_settings (school_id, class_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pedago_programs_active_course
  ON pedago_programs (school_id, school_course_id)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_pedago_programs_school_class
  ON pedago_programs (school_id, class_id, academic_year_id);

-- ---------------------------------------------------------------------------
-- 3. Chapitres et sous-chapitres (un seul niveau de sous-chapitre).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pedago_chapters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id),
  program_id UUID NOT NULL,
  parent_chapter_id UUID,
  title TEXT NOT NULL,
  description TEXT,
  objectives TEXT,
  display_order INTEGER NOT NULL DEFAULT 0,
  planned_hours NUMERIC(6, 2),
  weight NUMERIC(6, 2) NOT NULL DEFAULT 1,
  planned_start_date DATE,
  planned_end_date DATE,
  actual_start_date DATE,
  actual_end_date DATE,
  teaching_status TEXT NOT NULL DEFAULT 'not_started',
  validation_status TEXT NOT NULL DEFAULT 'none',
  declared_percent SMALLINT NOT NULL DEFAULT 0,
  validated_percent SMALLINT,
  cycle INTEGER NOT NULL DEFAULT 1,
  progress_version INTEGER NOT NULL DEFAULT 0,
  submitted_progress_version INTEGER,
  submitted_percent SMALLINT,
  submitted_at TIMESTAMPTZ,
  submitted_by UUID REFERENCES users(id),
  validated_at TIMESTAMPTZ,
  validated_by UUID REFERENCES users(id),
  covered_topics TEXT,
  public_note TEXT,
  row_version BIGINT NOT NULL DEFAULT 1,
  archived_at TIMESTAMPTZ,
  archived_by UUID REFERENCES users(id),
  archive_reason TEXT,
  created_by UUID REFERENCES users(id),
  updated_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pedago_chapters_school_id_key UNIQUE (school_id, id),
  CONSTRAINT pedago_chapters_school_program_id_key UNIQUE (school_id, program_id, id),
  CONSTRAINT pedago_chapters_program_fk
    FOREIGN KEY (school_id, program_id) REFERENCES pedago_programs (school_id, id),
  CONSTRAINT pedago_chapters_parent_fk
    FOREIGN KEY (school_id, program_id, parent_chapter_id)
    REFERENCES pedago_chapters (school_id, program_id, id),
  CONSTRAINT pedago_chapters_parent_not_self CHECK (parent_chapter_id IS NULL OR parent_chapter_id <> id),
  CONSTRAINT pedago_chapters_title_check CHECK (btrim(title) <> '' AND char_length(title) <= 300),
  CONSTRAINT pedago_chapters_display_order_check CHECK (display_order >= 0),
  CONSTRAINT pedago_chapters_planned_hours_check CHECK (planned_hours IS NULL OR planned_hours > 0),
  CONSTRAINT pedago_chapters_weight_check CHECK (weight > 0),
  CONSTRAINT pedago_chapters_planned_dates_check
    CHECK (planned_start_date IS NULL OR planned_end_date IS NULL OR planned_end_date >= planned_start_date),
  CONSTRAINT pedago_chapters_actual_dates_check
    CHECK (actual_start_date IS NULL OR actual_end_date IS NULL OR actual_end_date >= actual_start_date),
  CONSTRAINT pedago_chapters_teaching_status_check
    CHECK (teaching_status IN ('not_started', 'in_progress', 'completed')),
  CONSTRAINT pedago_chapters_validation_status_check
    CHECK (validation_status IN ('none', 'pending', 'validated', 'correction_requested')),
  CONSTRAINT pedago_chapters_declared_percent_check CHECK (declared_percent BETWEEN 0 AND 100),
  CONSTRAINT pedago_chapters_validated_percent_check
    CHECK (validated_percent IS NULL OR validated_percent BETWEEN 0 AND 100),
  CONSTRAINT pedago_chapters_submitted_percent_check
    CHECK (submitted_percent IS NULL OR submitted_percent BETWEEN 0 AND 100),
  -- Cohérence état pédagogique / pourcentage déclaré.
  CONSTRAINT pedago_chapters_status_percent_check CHECK (
    (teaching_status = 'not_started' AND declared_percent = 0)
    OR (teaching_status = 'in_progress' AND declared_percent < 100)
    OR (teaching_status = 'completed' AND declared_percent = 100)
  ),
  -- Une progression validée n'est jamais dépassée par le bas sans révocation explicite.
  CONSTRAINT pedago_chapters_validated_le_declared_check
    CHECK (validated_percent IS NULL OR validated_percent <= declared_percent),
  -- Une soumission porte sur une version exacte de la progression.
  CONSTRAINT pedago_chapters_pending_shape_check CHECK (
    validation_status <> 'pending'
    OR (
      submitted_progress_version IS NOT NULL
      AND submitted_progress_version = progress_version
      AND submitted_percent = declared_percent
      AND submitted_at IS NOT NULL
    )
  ),
  CONSTRAINT pedago_chapters_validated_shape_check CHECK (
    validation_status <> 'validated'
    OR (validated_percent IS NOT NULL AND validated_at IS NOT NULL)
  ),
  CONSTRAINT pedago_chapters_counters_check
    CHECK (cycle >= 1 AND progress_version >= 0 AND row_version >= 1),
  CONSTRAINT pedago_chapters_archive_shape_check CHECK (
    (archived_at IS NULL AND archived_by IS NULL)
    OR (archived_at IS NOT NULL AND validation_status <> 'pending')
  )
);

CREATE INDEX IF NOT EXISTS idx_pedago_chapters_program_order
  ON pedago_chapters (school_id, program_id, parent_chapter_id, display_order)
  WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pedago_chapters_pending
  ON pedago_chapters (school_id, validation_status)
  WHERE validation_status = 'pending' AND archived_at IS NULL;

-- ---------------------------------------------------------------------------
-- 4. Événements pédagogiques : source unique et immuable du journal de classe.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pedago_progress_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id),
  chapter_id UUID,
  program_id UUID NOT NULL,
  school_course_id UUID NOT NULL REFERENCES school_courses(id),
  class_id UUID NOT NULL REFERENCES classes(id),
  subject_id UUID NOT NULL REFERENCES subjects(id),
  academic_year_id UUID NOT NULL REFERENCES academic_years(id),
  event_type TEXT NOT NULL,
  visibility TEXT NOT NULL,
  cycle INTEGER,
  progress_version INTEGER,
  structure_version INTEGER,
  declared_percent SMALLINT,
  previous_declared_percent SMALLINT,
  validated_percent SMALLINT,
  teaching_status TEXT,
  validation_status TEXT,
  covered_topics TEXT,
  public_note TEXT,
  internal_note TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Libellés figés au moment de l'événement (renommages ultérieurs sans effet sur l'historique).
  chapter_title TEXT,
  parent_chapter_title TEXT,
  subject_name TEXT NOT NULL,
  class_name TEXT NOT NULL,
  actor_user_id UUID REFERENCES users(id),
  actor_role_keys TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  actor_display_name TEXT,
  occurred_on DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Identifiant stable préparé pour les notifications (PR 3) : début / fin = chapitre + cycle,
  -- soumissions et décisions = propre à l'événement.
  notification_key TEXT,
  client_mutation_id UUID,
  -- Empreinte (SHA-256) de l'opération rejouable : opération + cible + charge utile normalisée.
  client_mutation_fingerprint TEXT,
  CONSTRAINT pedago_progress_events_school_id_key UNIQUE (school_id, id),
  CONSTRAINT pedago_progress_events_chapter_fk
    FOREIGN KEY (school_id, program_id, chapter_id) REFERENCES pedago_chapters (school_id, program_id, id),
  CONSTRAINT pedago_progress_events_program_fk
    FOREIGN KEY (school_id, program_id) REFERENCES pedago_programs (school_id, id),
  CONSTRAINT pedago_progress_events_type_check CHECK (event_type IN (
    'program_created', 'weighting_changed',
    'chapter_added', 'chapter_updated', 'chapter_reordered', 'chapter_archived',
    'chapter_started', 'progress_declared', 'chapter_completed',
    'submitted', 'submission_invalidated', 'validated', 'correction_requested', 'chapter_reopened'
  )),
  CONSTRAINT pedago_progress_events_visibility_check CHECK (visibility IN ('public', 'internal')),
  CONSTRAINT pedago_progress_events_chapter_required_check CHECK (
    chapter_id IS NOT NULL OR event_type IN ('program_created', 'weighting_changed', 'chapter_reordered')
  ),
  CONSTRAINT pedago_progress_events_percents_check CHECK (
    (declared_percent IS NULL OR declared_percent BETWEEN 0 AND 100)
    AND (previous_declared_percent IS NULL OR previous_declared_percent BETWEEN 0 AND 100)
    AND (validated_percent IS NULL OR validated_percent BETWEEN 0 AND 100)
  ),
  CONSTRAINT pedago_progress_events_internal_note_visibility_check
    CHECK (visibility = 'internal' OR internal_note IS NULL)
);

-- Idempotence : base créée par une version antérieure de cette migration.
ALTER TABLE pedago_progress_events ADD COLUMN IF NOT EXISTS client_mutation_fingerprint TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_pedago_progress_events_notification_key
  ON pedago_progress_events (school_id, notification_key)
  WHERE notification_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_pedago_progress_events_client_mutation
  ON pedago_progress_events (school_id, client_mutation_id)
  WHERE client_mutation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pedago_progress_events_class_journal
  ON pedago_progress_events (school_id, class_id, academic_year_id, occurred_on DESC, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_pedago_progress_events_course_journal
  ON pedago_progress_events (school_id, school_course_id, occurred_on DESC, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_pedago_progress_events_chapter
  ON pedago_progress_events (school_id, chapter_id, created_at, id);

-- ---------------------------------------------------------------------------
-- 5. Décisions de validation : preuves immuables, avec instantané de la version validée.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pedago_validation_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id),
  chapter_id UUID NOT NULL,
  program_id UUID NOT NULL,
  event_id UUID NOT NULL,
  decision TEXT NOT NULL,
  submitted_percent SMALLINT,
  validated_percent SMALLINT,
  progress_version INTEGER NOT NULL,
  structure_version INTEGER NOT NULL,
  cycle INTEGER NOT NULL,
  weighting_method TEXT NOT NULL,
  chapter_weight NUMERIC(6, 2) NOT NULL,
  chapter_planned_hours NUMERIC(6, 2),
  chapter_title TEXT NOT NULL,
  reason TEXT,
  submitted_by UUID REFERENCES users(id),
  submitted_at TIMESTAMPTZ,
  decided_by UUID NOT NULL REFERENCES users(id),
  decided_role_keys TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pedago_validation_decisions_school_id_key UNIQUE (school_id, id),
  CONSTRAINT pedago_validation_decisions_chapter_fk
    FOREIGN KEY (school_id, program_id, chapter_id) REFERENCES pedago_chapters (school_id, program_id, id),
  CONSTRAINT pedago_validation_decisions_event_fk
    FOREIGN KEY (school_id, event_id) REFERENCES pedago_progress_events (school_id, id),
  CONSTRAINT pedago_validation_decisions_event_key UNIQUE (school_id, event_id),
  CONSTRAINT pedago_validation_decisions_decision_check
    CHECK (decision IN ('validated', 'correction_requested', 'validation_revoked')),
  CONSTRAINT pedago_validation_decisions_reason_check CHECK (
    decision = 'validated' OR (reason IS NOT NULL AND btrim(reason) <> '')
  ),
  CONSTRAINT pedago_validation_decisions_validated_shape_check CHECK (
    decision <> 'validated' OR validated_percent IS NOT NULL
  ),
  CONSTRAINT pedago_validation_decisions_percents_check CHECK (
    (submitted_percent IS NULL OR submitted_percent BETWEEN 0 AND 100)
    AND (validated_percent IS NULL OR validated_percent BETWEEN 0 AND 100)
  )
);

CREATE INDEX IF NOT EXISTS idx_pedago_validation_decisions_chapter
  ON pedago_validation_decisions (school_id, chapter_id, created_at, id);

-- ---------------------------------------------------------------------------
-- 6. Contrôles PostgreSQL de cohérence établissement / classe / cours / matière / année.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pedago_raise(p_code TEXT, p_message TEXT)
RETURNS VOID
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '%: %', p_code, p_message USING ERRCODE = 'check_violation', CONSTRAINT = lower(p_code);
END;
$$;

CREATE OR REPLACE FUNCTION pedago_assert_class_settings_scope()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
    NEW.school_id IS DISTINCT FROM OLD.school_id
    OR NEW.class_id IS DISTINCT FROM OLD.class_id
    OR NEW.academic_year_id IS DISTINCT FROM OLD.academic_year_id
  ) THEN
    PERFORM pedago_raise('PEDAGO_IMMUTABLE_SCOPE', 'établissement, classe et année d''un paramétrage sont immuables');
  END IF;
  -- Verrou FOR SHARE sur les parents : un re-rattachement concurrent (UPDATE classes /
  -- academic_years) attend la fin de cette transaction puis est refusé par la garde parente ;
  -- un re-rattachement déjà en cours est attendu puis revérifié (READ COMMITTED) → refus ici.
  PERFORM 1
     FROM classes c
     JOIN academic_years ay ON ay.id = c.academic_year_id
    WHERE c.id = NEW.class_id
      AND c.school_id = NEW.school_id
      AND c.academic_year_id = NEW.academic_year_id
      AND ay.school_id = NEW.school_id
      FOR SHARE OF c, ay;
  IF NOT FOUND THEN
    PERFORM pedago_raise('PEDAGO_TENANT_MISMATCH', 'classe, année et établissement incohérents');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pedago_class_settings_scope ON pedago_class_settings;
CREATE TRIGGER trg_pedago_class_settings_scope
  BEFORE INSERT OR UPDATE ON pedago_class_settings
  FOR EACH ROW EXECUTE FUNCTION pedago_assert_class_settings_scope();

CREATE OR REPLACE FUNCTION pedago_assert_program_scope()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
    NEW.school_id IS DISTINCT FROM OLD.school_id
    OR NEW.school_course_id IS DISTINCT FROM OLD.school_course_id
    OR NEW.class_id IS DISTINCT FROM OLD.class_id
    OR NEW.subject_id IS DISTINCT FROM OLD.subject_id
    OR NEW.academic_year_id IS DISTINCT FROM OLD.academic_year_id
  ) THEN
    PERFORM pedago_raise('PEDAGO_IMMUTABLE_SCOPE', 'le rattachement d''un programme est immuable');
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Même verrouillage que le paramétrage : cours, classe, matière et année en FOR SHARE.
    PERFORM 1
       FROM school_courses sc
       JOIN classes c ON c.id = sc.class_id
       JOIN subjects s ON s.id = sc.subject_id
       JOIN academic_years ay ON ay.id = c.academic_year_id
      WHERE sc.id = NEW.school_course_id
        AND sc.school_id = NEW.school_id
        AND sc.class_id = NEW.class_id
        AND sc.subject_id = NEW.subject_id
        AND c.school_id = NEW.school_id
        AND c.academic_year_id = NEW.academic_year_id
        AND s.school_id = NEW.school_id
        AND ay.school_id = NEW.school_id
        FOR SHARE OF sc, c, s, ay;
    IF NOT FOUND THEN
      PERFORM pedago_raise('PEDAGO_TENANT_MISMATCH', 'cours, classe, matière, année et établissement incohérents');
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pedago_programs_scope ON pedago_programs;
CREATE TRIGGER trg_pedago_programs_scope
  BEFORE INSERT OR UPDATE ON pedago_programs
  FOR EACH ROW EXECUTE FUNCTION pedago_assert_program_scope();

-- Un seul niveau de sous-chapitre ; un chapitre qui porte des sous-chapitres ne porte pas de
-- progression propre (calculée à partir des sous-chapitres : aucune double saisie).
CREATE OR REPLACE FUNCTION pedago_assert_chapter_shape()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
  v_parent pedago_chapters%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND (
    NEW.school_id IS DISTINCT FROM OLD.school_id
    OR NEW.program_id IS DISTINCT FROM OLD.program_id
    OR NEW.parent_chapter_id IS DISTINCT FROM OLD.parent_chapter_id
  ) THEN
    PERFORM pedago_raise('PEDAGO_IMMUTABLE_SCOPE', 'programme et chapitre parent d''un chapitre sont immuables');
  END IF;
  IF NEW.parent_chapter_id IS NOT NULL AND TG_OP = 'INSERT' THEN
    SELECT * INTO v_parent
      FROM pedago_chapters
     WHERE id = NEW.parent_chapter_id AND school_id = NEW.school_id AND program_id = NEW.program_id
     FOR UPDATE;
    IF NOT FOUND THEN
      PERFORM pedago_raise('PEDAGO_TENANT_MISMATCH', 'chapitre parent introuvable dans ce programme');
    END IF;
    IF v_parent.parent_chapter_id IS NOT NULL THEN
      PERFORM pedago_raise('PEDAGO_DEPTH_EXCEEDED', 'un seul niveau de sous-chapitre est autorisé');
    END IF;
    IF v_parent.archived_at IS NOT NULL THEN
      PERFORM pedago_raise('PEDAGO_PARENT_ARCHIVED', 'le chapitre parent est archivé');
    END IF;
    IF v_parent.teaching_status <> 'not_started'
       OR v_parent.declared_percent <> 0
       OR v_parent.validation_status <> 'none'
       OR v_parent.validated_percent IS NOT NULL THEN
      PERFORM pedago_raise(
        'PEDAGO_PARENT_HAS_PROGRESS',
        'un chapitre qui porte déjà une progression ne peut pas recevoir de sous-chapitre'
      );
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.parent_chapter_id IS NULL AND (
    NEW.teaching_status <> 'not_started'
    OR NEW.declared_percent <> 0
    OR NEW.validation_status <> 'none'
    OR NEW.validated_percent IS NOT NULL
  ) AND EXISTS (
    SELECT 1 FROM pedago_chapters child
     WHERE child.school_id = NEW.school_id
       AND child.parent_chapter_id = NEW.id
       AND child.archived_at IS NULL
  ) THEN
    PERFORM pedago_raise(
      'PEDAGO_PARENT_PROGRESS_DERIVED',
      'la progression d''un chapitre à sous-chapitres est calculée à partir de ceux-ci'
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pedago_chapters_shape ON pedago_chapters;
CREATE TRIGGER trg_pedago_chapters_shape
  BEFORE INSERT OR UPDATE ON pedago_chapters
  FOR EACH ROW EXECUTE FUNCTION pedago_assert_chapter_shape();

-- Événements et décisions : rattachement identique à celui du chapitre / programme.
CREATE OR REPLACE FUNCTION pedago_assert_event_scope()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pedago_programs p
     WHERE p.id = NEW.program_id
       AND p.school_id = NEW.school_id
       AND p.school_course_id = NEW.school_course_id
       AND p.class_id = NEW.class_id
       AND p.subject_id = NEW.subject_id
       AND p.academic_year_id = NEW.academic_year_id
  ) THEN
    PERFORM pedago_raise('PEDAGO_TENANT_MISMATCH', 'événement incohérent avec son programme');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pedago_progress_events_scope ON pedago_progress_events;
CREATE TRIGGER trg_pedago_progress_events_scope
  BEFORE INSERT ON pedago_progress_events
  FOR EACH ROW EXECUTE FUNCTION pedago_assert_event_scope();

CREATE OR REPLACE FUNCTION pedago_assert_decision_scope()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pedago_progress_events e
     WHERE e.id = NEW.event_id
       AND e.school_id = NEW.school_id
       AND e.program_id = NEW.program_id
       AND e.chapter_id = NEW.chapter_id
  ) THEN
    PERFORM pedago_raise('PEDAGO_TENANT_MISMATCH', 'décision incohérente avec son événement');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_pedago_validation_decisions_scope ON pedago_validation_decisions;
CREATE TRIGGER trg_pedago_validation_decisions_scope
  BEFORE INSERT ON pedago_validation_decisions
  FOR EACH ROW EXECUTE FUNCTION pedago_assert_decision_scope();

-- ---------------------------------------------------------------------------
-- 7. Historique immuable et absence de suppression physique.
--    PEDAGO-DEMO-RESET-01 / rév. 5 — rôle NOLOGIN + ticket lié à la TX
--    (pg_current_xact_id) + approbation opérateur en base (pas au boot).
-- ---------------------------------------------------------------------------
DO $pedago_demo_reset_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_pedago_demo_reset') THEN
    BEGIN
      CREATE ROLE somafrik_pedago_demo_reset NOLOGIN;
    EXCEPTION
      WHEN insufficient_privilege THEN
        -- Boot applicatif sans CREATEROLE : le schéma reste applicable ;
        -- le reset Démo reste indisponible jusqu'au provisionnement opérateur.
        RAISE NOTICE
          'PEDAGO-DEMO-RESET-01 : rôle somafrik_pedago_demo_reset absent (CREATEROLE refusé) — provisionnement hors-bande requis';
    END;
  END IF;
  -- Aucune attribution automatique ; retirer tout GRANT hérité (rév. 2).
  BEGIN
    EXECUTE format('REVOKE somafrik_pedago_demo_reset FROM %I', session_user);
  EXCEPTION
    WHEN undefined_object THEN NULL;
    WHEN insufficient_privilege THEN NULL;
  END;
END
$pedago_demo_reset_role$;

-- Approbation opérateur (singleton) : identité LIVE enregistrée hors runtime.
-- Le boot applicatif ne doit JAMAIS écrire cette table.
CREATE TABLE IF NOT EXISTS public.pedago_demo_reset_approval (
  singleton boolean PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  system_identifier text NOT NULL,
  database_name text NOT NULL,
  database_oid oid NOT NULL,
  approved_by name NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE public.pedago_demo_reset_approval FROM PUBLIC;

-- Table de ticket : migration idempotente (pas de DROP — démarrages concurrents).
CREATE TABLE IF NOT EXISTS public.pedago_demo_reset_ticket (
  backend_pid integer PRIMARY KEY,
  tx_id xid8 NOT NULL,
  system_identifier text NOT NULL,
  database_name text NOT NULL,
  database_oid oid NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now()
);

DO $pedago_demo_reset_ticket_upgrade$
BEGIN
  -- Schéma antérieur (sans tx_id) : ajouter la colonne sans DROP.
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'pedago_demo_reset_ticket'
  ) AND NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'pedago_demo_reset_ticket'
       AND column_name = 'tx_id'
  ) THEN
    ALTER TABLE public.pedago_demo_reset_ticket ADD COLUMN tx_id xid8;
    -- Invalider toute ligne préexistante (ne peut correspondre à aucun xact courant).
    UPDATE public.pedago_demo_reset_ticket SET tx_id = '0'::xid8 WHERE tx_id IS NULL;
    ALTER TABLE public.pedago_demo_reset_ticket ALTER COLUMN tx_id SET NOT NULL;
  END IF;
END
$pedago_demo_reset_ticket_upgrade$;

REVOKE ALL ON TABLE public.pedago_demo_reset_ticket FROM PUBLIC;
-- Aucun GRANT table : seuls les SECURITY DEFINER y accèdent.

CREATE OR REPLACE FUNCTION public.pedago_demo_history_reset_ticket_valid()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
  live_sys text;
  live_name text;
  live_oid oid;
BEGIN
  SELECT system_identifier::text INTO live_sys FROM pg_catalog.pg_control_system();
  live_name := pg_catalog.current_database();
  SELECT oid INTO live_oid FROM pg_catalog.pg_database WHERE datname = live_name;

  -- Ticket valide uniquement dans la MÊME transaction (tx_id) et le même backend.
  -- Après COMMIT/ROLLBACK, ou sur connexion recyclée (nouveau xact), le ticket est inerte.
  -- Un boot ultérieur ne réactive jamais une ligne au tx_id expiré.
  RETURN EXISTS (
    SELECT 1
      FROM public.pedago_demo_reset_ticket t
     WHERE t.backend_pid = pg_backend_pid()
       AND t.tx_id = pg_current_xact_id()
       AND t.system_identifier = live_sys
       AND t.database_name = live_name
       AND t.database_oid = live_oid
  );
END;
$$;

-- Pas de GRANT PUBLIC : le lockdown Data API (boot) révoque EXECUTE PUBLIC sur
-- toutes les fonctions. L'appel passe par pedago_reject_history_mutation
-- (SECURITY DEFINER, propriétaire du schéma).
REVOKE ALL ON FUNCTION public.pedago_demo_history_reset_ticket_valid() FROM PUBLIC;

-- Ancienne signature (rév. 2–4) : retire les paramètres appelant comme source d'auth.
DROP FUNCTION IF EXISTS public.pedago_issue_demo_history_reset_ticket(text, text, oid);
DROP FUNCTION IF EXISTS public.pedago_issue_demo_history_reset_ticket_inner(text, text, oid);

-- Worker DEFINER : lit l'approbation opérateur en base (indépendante de l'appelant).
CREATE OR REPLACE FUNCTION public.pedago_issue_demo_history_reset_ticket_inner()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
DECLARE
  live_sys text;
  live_name text;
  live_oid oid;
  approved_sys text;
  approved_name text;
  approved_oid oid;
BEGIN
  SELECT system_identifier::text INTO live_sys FROM pg_catalog.pg_control_system();
  live_name := pg_catalog.current_database();
  SELECT oid INTO live_oid FROM pg_catalog.pg_database WHERE datname = live_name;

  SELECT a.system_identifier, a.database_name, a.database_oid
    INTO approved_sys, approved_name, approved_oid
    FROM public.pedago_demo_reset_approval a
   WHERE a.singleton IS TRUE;

  IF NOT FOUND THEN
    RAISE EXCEPTION
      'PEDAGO_DEMO_RESET_NOT_APPROVED: aucune approbation opérateur pour cette base'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF approved_sys IS DISTINCT FROM live_sys
     OR approved_name IS DISTINCT FROM live_name
     OR approved_oid IS DISTINCT FROM live_oid THEN
    RAISE EXCEPTION
      'PEDAGO_DEMO_RESET_IDENTITY_MISMATCH: identité live distincte de l''approbation opérateur'
      USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO public.pedago_demo_reset_ticket (
    backend_pid, tx_id, system_identifier, database_name, database_oid, issued_at
  ) VALUES (
    pg_backend_pid(), pg_current_xact_id(), live_sys, live_name, live_oid, now()
  )
  ON CONFLICT (backend_pid) DO UPDATE
    SET tx_id = EXCLUDED.tx_id,
        system_identifier = EXCLUDED.system_identifier,
        database_name = EXCLUDED.database_name,
        database_oid = EXCLUDED.database_oid,
        issued_at = EXCLUDED.issued_at;
END;
$$;

REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner() FROM PUBLIC;

-- Wrapper INVOKER : exige current_user = somafrik_pedago_demo_reset (SET LOCAL ROLE).
CREATE OR REPLACE FUNCTION public.pedago_issue_demo_history_reset_ticket()
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user IS DISTINCT FROM 'somafrik_pedago_demo_reset' THEN
    RAISE EXCEPTION 'PEDAGO_DEMO_RESET_ROLE_DENIED: SET ROLE somafrik_pedago_demo_reset requis'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM public.pedago_issue_demo_history_reset_ticket_inner();
END;
$$;

REVOKE ALL ON FUNCTION public.pedago_issue_demo_history_reset_ticket() FROM PUBLIC;

DO $pedago_demo_reset_grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_pedago_demo_reset') THEN
    GRANT EXECUTE ON FUNCTION public.pedago_issue_demo_history_reset_ticket_inner()
      TO somafrik_pedago_demo_reset;
    GRANT EXECUTE ON FUNCTION public.pedago_issue_demo_history_reset_ticket()
      TO somafrik_pedago_demo_reset;
  END IF;
END
$pedago_demo_reset_grants$;

-- SECURITY DEFINER : compatible avec REVOKE ALL ON ALL FUNCTIONS FROM PUBLIC
-- (lockdown Data API au boot). Le ticket reste le seul chemin TRUNCATE.
CREATE OR REPLACE FUNCTION pedago_reject_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  -- PEDAGO-DEMO-RESET-01 / rév. 5 : TRUNCATE seul, ticket de la transaction courante.
  IF TG_OP = 'TRUNCATE' AND public.pedago_demo_history_reset_ticket_valid() THEN
    RETURN NULL;
  END IF;
  PERFORM pedago_raise('PEDAGO_HISTORY_IMMUTABLE', TG_TABLE_NAME || ' : ' || TG_OP || ' interdit (historique immuable)');
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION pedago_reject_history_mutation() FROM PUBLIC;
-- Triggers PostgreSQL invoquent la fonction sans privilege EXECUTE du rôle courant.

DROP TRIGGER IF EXISTS trg_pedago_progress_events_immutable ON pedago_progress_events;
CREATE TRIGGER trg_pedago_progress_events_immutable
  BEFORE UPDATE OR DELETE ON pedago_progress_events
  FOR EACH ROW EXECUTE FUNCTION pedago_reject_history_mutation();
DROP TRIGGER IF EXISTS trg_pedago_progress_events_no_truncate ON pedago_progress_events;
CREATE TRIGGER trg_pedago_progress_events_no_truncate
  BEFORE TRUNCATE ON pedago_progress_events
  FOR EACH STATEMENT EXECUTE FUNCTION pedago_reject_history_mutation();

DROP TRIGGER IF EXISTS trg_pedago_validation_decisions_immutable ON pedago_validation_decisions;
CREATE TRIGGER trg_pedago_validation_decisions_immutable
  BEFORE UPDATE OR DELETE ON pedago_validation_decisions
  FOR EACH ROW EXECUTE FUNCTION pedago_reject_history_mutation();
DROP TRIGGER IF EXISTS trg_pedago_validation_decisions_no_truncate ON pedago_validation_decisions;
CREATE TRIGGER trg_pedago_validation_decisions_no_truncate
  BEFORE TRUNCATE ON pedago_validation_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION pedago_reject_history_mutation();

-- Paramétrage, programmes et chapitres : désactivation / archivage logique, jamais de DELETE.
DROP TRIGGER IF EXISTS trg_pedago_class_settings_no_delete ON pedago_class_settings;
CREATE TRIGGER trg_pedago_class_settings_no_delete
  BEFORE DELETE ON pedago_class_settings
  FOR EACH ROW EXECUTE FUNCTION pedago_reject_history_mutation();
DROP TRIGGER IF EXISTS trg_pedago_programs_no_delete ON pedago_programs;
CREATE TRIGGER trg_pedago_programs_no_delete
  BEFORE DELETE ON pedago_programs
  FOR EACH ROW EXECUTE FUNCTION pedago_reject_history_mutation();
DROP TRIGGER IF EXISTS trg_pedago_chapters_no_delete ON pedago_chapters;
CREATE TRIGGER trg_pedago_chapters_no_delete
  BEFORE DELETE ON pedago_chapters
  FOR EACH ROW EXECUTE FUNCTION pedago_reject_history_mutation();

-- ---------------------------------------------------------------------------
-- 8. Gardes sur les entités parentes : une modification qui invaliderait une relation existante
--    du module est refusée (aucun effet tant qu'aucune ligne pedago_ ne référence l'entité).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pedago_guard_parent_rebinding()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'school_courses' THEN
    IF (NEW.school_id IS DISTINCT FROM OLD.school_id
        OR NEW.class_id IS DISTINCT FROM OLD.class_id
        OR NEW.subject_id IS DISTINCT FROM OLD.subject_id)
       AND EXISTS (SELECT 1 FROM pedago_programs WHERE school_course_id = OLD.id) THEN
      PERFORM pedago_raise('PEDAGO_PARENT_REBIND_FORBIDDEN', 'cours rattaché à un programme pédagogique');
    END IF;
  ELSIF TG_TABLE_NAME = 'classes' THEN
    IF (NEW.school_id IS DISTINCT FROM OLD.school_id
        OR NEW.academic_year_id IS DISTINCT FROM OLD.academic_year_id)
       AND EXISTS (SELECT 1 FROM pedago_class_settings WHERE class_id = OLD.id) THEN
      PERFORM pedago_raise('PEDAGO_PARENT_REBIND_FORBIDDEN', 'classe rattachée au module de progression');
    END IF;
  ELSIF TG_TABLE_NAME = 'academic_years' THEN
    IF NEW.school_id IS DISTINCT FROM OLD.school_id
       AND EXISTS (SELECT 1 FROM pedago_class_settings WHERE academic_year_id = OLD.id) THEN
      PERFORM pedago_raise('PEDAGO_PARENT_REBIND_FORBIDDEN', 'année rattachée au module de progression');
    END IF;
  ELSIF TG_TABLE_NAME = 'subjects' THEN
    IF NEW.school_id IS DISTINCT FROM OLD.school_id
       AND EXISTS (SELECT 1 FROM pedago_programs WHERE subject_id = OLD.id) THEN
      PERFORM pedago_raise('PEDAGO_PARENT_REBIND_FORBIDDEN', 'matière rattachée à un programme pédagogique');
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_pedago_programs_course ON pedago_programs (school_course_id);
CREATE INDEX IF NOT EXISTS idx_pedago_programs_subject ON pedago_programs (subject_id);
CREATE INDEX IF NOT EXISTS idx_pedago_class_settings_class ON pedago_class_settings (class_id);
CREATE INDEX IF NOT EXISTS idx_pedago_class_settings_year ON pedago_class_settings (academic_year_id);

DROP TRIGGER IF EXISTS trg_pedago_guard_school_courses ON school_courses;
CREATE TRIGGER trg_pedago_guard_school_courses
  BEFORE UPDATE OF school_id, class_id, subject_id ON school_courses
  FOR EACH ROW EXECUTE FUNCTION pedago_guard_parent_rebinding();
DROP TRIGGER IF EXISTS trg_pedago_guard_classes ON classes;
CREATE TRIGGER trg_pedago_guard_classes
  BEFORE UPDATE OF school_id, academic_year_id ON classes
  FOR EACH ROW EXECUTE FUNCTION pedago_guard_parent_rebinding();
DROP TRIGGER IF EXISTS trg_pedago_guard_academic_years ON academic_years;
CREATE TRIGGER trg_pedago_guard_academic_years
  BEFORE UPDATE OF school_id ON academic_years
  FOR EACH ROW EXECUTE FUNCTION pedago_guard_parent_rebinding();
DROP TRIGGER IF EXISTS trg_pedago_guard_subjects ON subjects;
CREATE TRIGGER trg_pedago_guard_subjects
  BEFORE UPDATE OF school_id ON subjects
  FOR EACH ROW EXECUTE FUNCTION pedago_guard_parent_rebinding();
