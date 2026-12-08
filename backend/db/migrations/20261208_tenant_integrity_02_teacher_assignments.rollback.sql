-- SECURITY-TENANT-01 / LOT 1 — retour arrière CONTRÔLÉ de 20261208_tenant_integrity_02_teacher_assignments.sql (+ .validate.sql).
--
-- JAMAIS automatique. Manuel, dans UNE transaction :
--   psql "<url>" -X -v ON_ERROR_STOP=1 --single-transaction -f backend/db/migrations/20261208_tenant_integrity_02_teacher_assignments.rollback.sql
--
-- Supprime UNIQUEMENT les FK exactes portant le marqueur `somafrik:security-tenant-01:l1-migration`
-- (validées ou non). REFUSÉ (exception, rien n'est supprimé) dès qu'un nom réservé est porté par
-- un objet d'un autre chantier : TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT.
-- Conservées : FK marquées `somafrik:security-tenant-01:schema` (installation neuve), clés parentes,
-- toutes les données (aucune ligne lue ni modifiée).
-- Verrou : DROP CONSTRAINT prend AccessExclusiveLock sur teacher_assignments et sur les tables parentes le temps
-- de la transaction ; lock_timeout = 5s borne l'attente (échec propre 55P03, rien de supprimé).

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

DO $$
DECLARE
  r record;
  st text;
  owner text;
  todo text[] := ARRAY[]::text[];
BEGIN
  IF to_regclass('public.teacher_assignments') IS NULL THEN
    RETURN;
  END IF;
  FOR r IN SELECT * FROM (VALUES
      ('teacher_assignments_class_tenant_fk', 'class_id', 'classes', 'uq_classes_school_id_id'),
      ('teacher_assignments_subject_tenant_fk', 'subject_id', 'subjects', 'uq_subjects_school_id_id'),
      ('teacher_assignments_teacher_tenant_fk', 'teacher_id', 'teachers', 'uq_teachers_school_id_id'),
      ('teacher_assignments_academic_year_tenant_fk', 'academic_year_id', 'academic_years', 'uq_academic_years_school_id_id')
    ) v(fk, col, parent, parent_key) LOOP
    st := pg_temp.t01_fk_shape(r.fk, 'teacher_assignments', r.col, r.parent);
    IF st = 'absent' THEN
      CONTINUE;
    END IF;
    owner := pg_temp.t01_fk_owner(r.fk);
    IF st IN ('valid', 'not_valid') AND owner = 'migration' THEN
      todo := todo || r.fk;
    ELSIF st IN ('valid', 'not_valid') AND owner = 'schema' THEN
      RAISE NOTICE 'FK % marquée schéma (installation neuve) : conservée', r.fk;
    ELSE
      RAISE EXCEPTION 'TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT : % (forme %, provenance %) n''a pas été créé par SECURITY-TENANT-01 / LOT 1 : retour arrière refusé',
        r.fk, st, owner;
    END IF;
  END LOOP;
  FOR i IN 1 .. coalesce(array_length(todo, 1), 0) LOOP
    EXECUTE format('ALTER TABLE public.teacher_assignments DROP CONSTRAINT %I', todo[i]);
  END LOOP;
END
$$;
