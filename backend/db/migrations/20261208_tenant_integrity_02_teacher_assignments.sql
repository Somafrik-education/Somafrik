-- SECURITY-TENANT-01 / LOT 1 — FK composites d'intégrité tenant sur teacher_assignments (étape 1/2 : NOT VALID).
--
-- CONCEPTION LOT 1 : jamais appliqué au démarrage ni par un déploiement. Application réservée au
-- LOT 2 (activation teacher_assignments), après GO CTO, gate préflight GO et 01_parent_keys appliqué.
--
-- Contraintes (posées NOT VALID : contrôlent toute écriture nouvelle, sans relire l'existant) :
--   teacher_assignments_class_tenant_fk: FOREIGN KEY (school_id, class_id) REFERENCES classes (school_id, id)
--   teacher_assignments_subject_tenant_fk: FOREIGN KEY (school_id, subject_id) REFERENCES subjects (school_id, id)
--   teacher_assignments_teacher_tenant_fk: FOREIGN KEY (school_id, teacher_id) REFERENCES teachers (school_id, id)
--   teacher_assignments_academic_year_tenant_fk: FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years (school_id, id)
--
-- Exécution, dans UNE transaction courte :
--   psql "<url>" -X -v ON_ERROR_STOP=1 --single-transaction -f backend/db/migrations/20261208_tenant_integrity_02_teacher_assignments.sql
-- puis, séparément, 20261208_tenant_integrity_02_teacher_assignments.validate.sql.
--
-- Refus (exception, aucune contrainte créée) :
--   TENANT_INTEGRITY_PREREQUISITES_MISSING : table ou clé parente (school_id, id) absente / non conforme ;
--   TENANT_INTEGRITY_FOREIGN_OBJECT        : nom réservé déjà porté par un autre objet (jamais supprimé).
-- Idempotent : une contrainte exacte déjà marquée est conservée (valide ou non).
-- Verrous : ADD FOREIGN KEY ... NOT VALID prend ShareRowExclusiveLock sur teacher_assignments ET sur chaque table
-- parente jusqu'au COMMIT (lectures permises, écritures bloquées) ; lock_timeout = 5s borne l'attente
-- (échec propre 55P03, rien de créé). Aucune donnée n'est lue, modifiée, supprimée ni réattribuée.

SELECT set_config('lock_timeout', '5s', true);
SELECT set_config('statement_timeout', '60s', true);

CREATE OR REPLACE FUNCTION pg_temp.t01_marker() RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT 'somafrik:security-tenant-01:l1-migration'::text
$$;

-- Forme d'une contrainte réservée (commentaire ignoré) :
--   absent | foreign (autre table, autre type ou autre définition) | not_valid | valid.
-- Exacte = FOREIGN KEY (school_id, <col>) REFERENCES public.<parent> (school_id, id),
-- MATCH SIMPLE, ON UPDATE/DELETE NO ACTION, non différable.
CREATE OR REPLACE FUNCTION pg_temp.t01_fk_shape(p_name text, p_child text, p_col text, p_parent text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  n int;
  r record;
BEGIN
  SELECT count(*) INTO n FROM pg_constraint c WHERE c.conname = p_name AND c.connamespace = 'public'::regnamespace;
  IF n = 0 THEN
    RETURN 'absent';
  END IF;
  IF n > 1 THEN
    RETURN 'foreign';
  END IF;
  SELECT c.* INTO r FROM pg_constraint c WHERE c.conname = p_name AND c.connamespace = 'public'::regnamespace;
  IF r.contype <> 'f' OR r.conrelid <> to_regclass(format('public.%I', p_child))
     OR r.confrelid <> to_regclass(format('public.%I', p_parent))
     OR r.confmatchtype <> 's' OR r.confupdtype <> 'a' OR r.confdeltype <> 'a' OR r.condeferrable
     OR (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(r.conkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = r.conrelid AND a.attnum = k.attnum) IS DISTINCT FROM ARRAY['school_id', p_col]
     OR (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(r.confkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = r.confrelid AND a.attnum = k.attnum) IS DISTINCT FROM ARRAY['school_id', 'id']
  THEN
    RETURN 'foreign';
  END IF;
  RETURN CASE WHEN r.convalidated THEN 'valid' ELSE 'not_valid' END;
END
$$;

-- Provenance : migration | schema | none | other.
CREATE OR REPLACE FUNCTION pg_temp.t01_fk_owner(p_name text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE obj_description(c.oid, 'pg_constraint')
           WHEN pg_temp.t01_marker() THEN 'migration'
           WHEN 'somafrik:security-tenant-01:schema' THEN 'schema'
           ELSE CASE WHEN obj_description(c.oid, 'pg_constraint') IS NULL THEN 'none' ELSE 'other' END
         END
    FROM pg_constraint c WHERE c.conname = p_name AND c.connamespace = 'public'::regnamespace
$$;

-- Forme d'un nom d'index (commentaire ignoré) :
--   absent | foreign (autre objet ou autre définition) | invalid (définition exacte mais INVALID) | exact.
-- Exact = index btree UNIQUE de public.<table> sur (school_id, id) dans cet ordre, sans INCLUDE,
-- sans expression ni prédicat.
CREATE OR REPLACE FUNCTION pg_temp.t01_index_shape(p_table text, p_name text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  r record;
BEGIN
  SELECT c.oid, c.relkind INTO r FROM pg_class c WHERE c.relname = p_name AND c.relnamespace = 'public'::regnamespace;
  IF NOT FOUND THEN
    RETURN 'absent';
  END IF;
  IF r.relkind <> 'i' OR NOT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_am am ON am.oid = ic.relam
     WHERE i.indexrelid = r.oid AND i.indrelid = to_regclass(format('public.%I', p_table)) AND am.amname = 'btree'
       AND i.indisunique AND i.indnatts = 2 AND i.indnkeyatts = 2 AND i.indexprs IS NULL AND i.indpred IS NULL
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) = ARRAY['school_id', 'id']
  ) THEN
    RETURN 'foreign';
  END IF;
  IF NOT (SELECT indisvalid AND indisready FROM pg_index WHERE indexrelid = r.oid) THEN
    RETURN 'invalid';
  END IF;
  RETURN 'exact';
END
$$;

DO $$
DECLARE
  r record;
  st text;
BEGIN
  IF to_regclass('public.teacher_assignments') IS NULL THEN
    RAISE EXCEPTION 'TENANT_INTEGRITY_PREREQUISITES_MISSING : table public.teacher_assignments absente';
  END IF;
  FOR r IN SELECT * FROM (VALUES
      ('teacher_assignments_class_tenant_fk', 'class_id', 'classes', 'uq_classes_school_id_id'),
      ('teacher_assignments_subject_tenant_fk', 'subject_id', 'subjects', 'uq_subjects_school_id_id'),
      ('teacher_assignments_teacher_tenant_fk', 'teacher_id', 'teachers', 'uq_teachers_school_id_id'),
      ('teacher_assignments_academic_year_tenant_fk', 'academic_year_id', 'academic_years', 'uq_academic_years_school_id_id')
    ) v(fk, col, parent, parent_key) LOOP
    IF to_regclass(format('public.%I', r.parent)) IS NULL THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_PREREQUISITES_MISSING : table public.% absente', r.parent;
    END IF;
    st := pg_temp.t01_index_shape(r.parent, r.parent_key);
    IF st <> 'exact' THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_PREREQUISITES_MISSING : clé parente %.% absente ou non conforme (%) : appliquer 20261208_tenant_integrity_01_parent_keys.sql', r.parent, r.parent_key, st;
    END IF;
    st := pg_temp.t01_fk_shape(r.fk, 'teacher_assignments', r.col, r.parent);
    IF st = 'absent' THEN
      EXECUTE format('ALTER TABLE public.teacher_assignments ADD CONSTRAINT %I FOREIGN KEY (school_id, %I) REFERENCES public.%I (school_id, id) NOT VALID',
                     r.fk, r.col, r.parent);
      EXECUTE format('COMMENT ON CONSTRAINT %I ON public.teacher_assignments IS %L', r.fk, pg_temp.t01_marker());
    ELSIF st = 'foreign' OR pg_temp.t01_fk_owner(r.fk) NOT IN ('migration', 'schema') THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_FOREIGN_OBJECT : % existe déjà sans être la FK exacte marquée SECURITY-TENANT-01 (forme %, provenance %) : aucune modification',
        r.fk, st, pg_temp.t01_fk_owner(r.fk);
    END IF;
  END LOOP;
END
$$;
