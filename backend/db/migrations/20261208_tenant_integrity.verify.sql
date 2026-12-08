-- SECURITY-TENANT-01 / LOT 1 — readiness : état des objets d'intégrité tenant (lecture du catalogue).
--
-- N'écrit AUCUNE donnée : seulement des fonctions temporaires de session (pg_temp), puis une lecture
-- du catalogue système (aucune table métier lue). Conçu pour :
--   - l'opérateur, après chaque étape :  psql "<url>" -X -A -v ON_ERROR_STOP=1 -f <ce fichier>
--   - le futur garde de démarrage / readiness (LOT 2/3, NON câblé en LOT 1).
--
-- Sortie : une ligne par objet (kind, scope, name, state, ok) puis une ligne READY par périmètre :
--   READY | teacher_assignments | t/f   et   READY | enrollments | t/f
-- Un périmètre est prêt si ses clés parentes sont exactes et valides, et si chacune de ses FK est
-- exacte, marquée (migration ou schéma), VALIDÉE et dont les triggers RI ne sont pas désactivés.

CREATE OR REPLACE FUNCTION pg_temp.t01_marker() RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT 'somafrik:security-tenant-01:l1-migration'::text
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

-- État d'un nom d'index réservé SECURITY-TENANT-01 :
--   absent | owned (exact, marqué migration ou schéma) | unmarked (exact, sans commentaire)
--   | invalid_exact | foreign (autre objet, autre définition ou autre commentaire).
CREATE OR REPLACE FUNCTION pg_temp.t01_index_state(p_table text, p_name text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  shape text := pg_temp.t01_index_shape(p_table, p_name);
  note text;
BEGIN
  IF shape = 'absent' OR shape = 'foreign' THEN
    RETURN shape;
  END IF;
  IF shape = 'invalid' THEN
    RETURN 'invalid_exact';
  END IF;
  note := obj_description(format('public.%I', p_name)::regclass, 'pg_class');
  IF note IS NULL THEN
    RETURN 'unmarked';
  END IF;
  IF note IN (pg_temp.t01_marker(), 'somafrik:security-tenant-01:schema') THEN
    RETURN 'owned';
  END IF;
  RETURN 'foreign';
END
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

CREATE OR REPLACE FUNCTION pg_temp.t01_fk_ri_enabled(p_name text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_trigger t ON t.tgconstraint = c.oid
     WHERE c.conname = p_name AND c.connamespace = 'public'::regnamespace AND t.tgenabled = 'D'
  )
$$;

WITH parents(parent, idx, reserved) AS (VALUES ('classes','uq_classes_school_id_id',true), ('teachers','uq_teachers_school_id_id',true), ('academic_years','uq_academic_years_school_id_id',true), ('subjects','uq_subjects_school_id_id',false), ('students','students_school_id_id_uidx',false)),
fks(child, fk, col, parent) AS (VALUES
         ('teacher_assignments','teacher_assignments_class_tenant_fk','class_id','classes'),
         ('teacher_assignments','teacher_assignments_subject_tenant_fk','subject_id','subjects'),
         ('teacher_assignments','teacher_assignments_teacher_tenant_fk','teacher_id','teachers'),
         ('teacher_assignments','teacher_assignments_academic_year_tenant_fk','academic_year_id','academic_years'),
         ('enrollments','enrollments_class_tenant_fk','class_id','classes'),
         ('enrollments','enrollments_student_tenant_fk','student_id','students'),
         ('enrollments','enrollments_academic_year_tenant_fk','academic_year_id','academic_years')),
parent_rows AS (
  SELECT 'parent_key'::text AS kind, f.child AS scope, p.idx AS name,
         CASE WHEN to_regclass(format('public.%I', p.parent)) IS NULL THEN 'table_absent'
              WHEN p.reserved THEN pg_temp.t01_index_state(p.parent, p.idx)
              ELSE pg_temp.t01_index_shape(p.parent, p.idx) END AS state
    FROM parents p JOIN (SELECT DISTINCT child, parent FROM fks) f ON f.parent = p.parent
),
fk_rows AS (
  SELECT 'foreign_key'::text AS kind, f.child AS scope, f.fk AS name,
         CASE WHEN to_regclass(format('public.%I', f.child)) IS NULL OR to_regclass(format('public.%I', f.parent)) IS NULL THEN 'table_absent'
              ELSE pg_temp.t01_fk_shape(f.fk, f.child, f.col, f.parent)
                   || coalesce(':' || pg_temp.t01_fk_owner(f.fk), '')
                   || CASE WHEN pg_temp.t01_fk_ri_enabled(f.fk) THEN '' ELSE ':ri_disabled' END END AS state
    FROM fks f
),
all_rows AS (
  SELECT kind, scope, name, state, state IN ('owned', 'exact') AS ok FROM parent_rows
  UNION ALL
  SELECT kind, scope, name, state, state IN ('valid:migration', 'valid:schema') AS ok FROM fk_rows
)
SELECT kind, scope, name, state, ok FROM all_rows
UNION ALL
SELECT 'READY', scope, NULL, NULL, bool_and(ok) FROM all_rows GROUP BY scope
ORDER BY 1 DESC, 2, 3;
