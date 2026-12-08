-- SECURITY-TENANT-01 / LOT 1 — FK composites d'intégrité tenant sur teacher_assignments (étape 2/2 : VALIDATE).
--
-- CONCEPTION LOT 1 : jamais appliqué au démarrage ni par un déploiement (LOT 2 (activation teacher_assignments) seulement).
--
-- Exécution HORS transaction unique : chaque VALIDATE est sa propre transaction (autocommit psql) :
--   psql "<url>" -X -v ON_ERROR_STOP=1 -f backend/db/migrations/20261208_tenant_integrity_02_teacher_assignments.validate.sql
--
-- VALIDATE relit l'existant. Un écart (ligne cross-tenant ou orpheline) fait échouer la contrainte
-- concernée en 23503 : elle RESTE NOT VALID (les écritures nouvelles restent contrôlées), AUCUNE
-- donnée n'est corrigée, supprimée ni réattribuée. Arrêt, rapport, décision CTO.
-- Verrous : ShareUpdateExclusiveLock sur teacher_assignments (lectures ET écritures permises) et RowShareLock
-- sur la table parente ; lock_timeout = 5s borne l'acquisition.
-- Idempotent : VALIDATE d'une contrainte déjà validée ne fait rien.

SET lock_timeout = '5s';
SET statement_timeout = '30min';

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

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('teacher_assignments_class_tenant_fk', 'class_id', 'classes', 'uq_classes_school_id_id'),
      ('teacher_assignments_subject_tenant_fk', 'subject_id', 'subjects', 'uq_subjects_school_id_id'),
      ('teacher_assignments_teacher_tenant_fk', 'teacher_id', 'teachers', 'uq_teachers_school_id_id'),
      ('teacher_assignments_academic_year_tenant_fk', 'academic_year_id', 'academic_years', 'uq_academic_years_school_id_id')
    ) v(fk, col, parent, parent_key) LOOP
    IF pg_temp.t01_fk_shape(r.fk, 'teacher_assignments', r.col, r.parent) NOT IN ('valid', 'not_valid')
       OR pg_temp.t01_fk_owner(r.fk) NOT IN ('migration', 'schema') THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_PREREQUISITES_MISSING : FK % absente ou non conforme : appliquer 20261208_tenant_integrity_02_teacher_assignments.sql', r.fk;
    END IF;
  END LOOP;
END
$$;

ALTER TABLE public.teacher_assignments VALIDATE CONSTRAINT teacher_assignments_class_tenant_fk;
ALTER TABLE public.teacher_assignments VALIDATE CONSTRAINT teacher_assignments_subject_tenant_fk;
ALTER TABLE public.teacher_assignments VALIDATE CONSTRAINT teacher_assignments_teacher_tenant_fk;
ALTER TABLE public.teacher_assignments VALIDATE CONSTRAINT teacher_assignments_academic_year_tenant_fk;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.teacher_assignments'::regclass AND NOT convalidated
              AND conname IN ('teacher_assignments_class_tenant_fk', 'teacher_assignments_subject_tenant_fk', 'teacher_assignments_teacher_tenant_fk', 'teacher_assignments_academic_year_tenant_fk')) THEN
    RAISE EXCEPTION 'TENANT_INTEGRITY_POSTCHECK_FAILED : une FK de teacher_assignments reste NOT VALID';
  END IF;
END
$$;
