-- SECURITY-TENANT-01 / LOT 1 — préflight d'APPLICATION des FK composites d'intégrité tenant.
--
-- Complète, sans le remplacer, le gate d'environnement LOT 0 (#1211 :
-- docs/audit/security-tenant-01/preflight_cross_tenant_readonly.sql, rôle lecture seule, RLS). À
-- exécuter juste avant 01/02/03, par l'opérateur, sur la base cible :
--   psql -X -A -v ON_ERROR_STOP=1 -v expected_db=<base> -v expected_fingerprint=<empreinte> \
--        -f backend/db/migrations/20261208_tenant_integrity.preflight.sql
-- Connexion : variables PG*/service/.pgpass de l'opérateur, JAMAIS d'URL contenant un secret en argument.
-- Identité obligatoire (même empreinte que le gate LOT 0 #1211) :
--   -v expected_db=<base> -v expected_fingerprint=identify   (étape 1 : affiche l'empreinte puis s'arrête)
--   -v expected_db=<base> -v expected_fingerprint=<empreinte confirmée>   (étape 2 : exécution)
--
-- Lecture seule pour les données : les comptages s'exécutent dans une transaction REPEATABLE READ
-- READ ONLY avec row_security = off (une visibilité partielle sous RLS fait ÉCHOUER le préflight au
-- lieu de compter faux). Seuls des objets temporaires de session (pg_temp) sont créés.
-- Sortie : agrégats anonymes (compteurs), états des noms réservés, puis VERDICT.
-- STOP (exception TENANT_INTEGRITY_PREFLIGHT_STOP, code de sortie psql 3) si :
--   - une ligne cross-tenant, orpheline ou à clé NULL existe (hors enrollments.class_id NULL, MATCH SIMPLE) ;
--   - un nom réservé est porté par un objet étranger, non marqué ou non valide ;
--   - une table ou une cible (subjects, students) manque ;
--   - session_replication_role n'est pas origin (session, base ou rôle).
-- Un écart n'est JAMAIS corrigé : arrêt, rapport, décision CTO.

\set ON_ERROR_STOP 1
SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION pg_temp.t01_marker() RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT 'somafrik:security-tenant-01:l1-migration'::text
$$;

-- Empreinte d'identité, identique au gate LOT 0 (#1211) : base, version majeure, nombre
-- d'établissements, date du premier, hachage agrégé des identifiants (jamais de valeur en clair).
CREATE OR REPLACE FUNCTION pg_temp.t01_fingerprint() RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  n bigint;
  first_on date;
  ids text;
BEGIN
  IF to_regclass('public.schools') IS NULL THEN
    RETURN md5(concat_ws('|', current_database(), current_setting('server_version_num')::int / 10000, 'no-schools'));
  END IF;
  EXECUTE 'SELECT count(*), min(created_at)::date, string_agg(md5(id::text), '','' ORDER BY id) FROM public.schools'
    INTO n, first_on, ids;
  RETURN md5(concat_ws('|', current_database(), current_setting('server_version_num')::int / 10000, n, first_on, ids));
END
$$;

-- Forme d'un nom d'index (commentaire ignoré) :
--   absent | foreign (autre objet ou autre définition) | invalid (définition exacte, non valide/prêt/vivant) | exact.
-- Exact = index btree UNIQUE de public.<table> sur (school_id, id) dans cet ordre, opclass par défaut,
-- ordre ASC par défaut, sans INCLUDE, expression, prédicat ni NULLS NOT DISTINCT, contrôle immédiat.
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
       AND i.indisunique AND NOT i.indisexclusion AND i.indimmediate
       AND coalesce((to_jsonb(i) ->> 'indnullsnotdistinct')::boolean, false) = false
       AND i.indnatts = 2 AND i.indnkeyatts = 2 AND i.indexprs IS NULL AND i.indpred IS NULL
       AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
              FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) = ARRAY['school_id', 'id']
       AND NOT EXISTS (SELECT 1 FROM unnest(i.indoption::int2[]) AS o(v) WHERE o.v <> 0)
       AND NOT EXISTS (SELECT 1 FROM unnest(i.indclass::oid[]) AS oc(opc) JOIN pg_opclass op ON op.oid = oc.opc WHERE NOT op.opcdefault)
  ) THEN
    RETURN 'foreign';
  END IF;
  IF NOT (SELECT indisvalid AND indisready AND indislive FROM pg_index WHERE indexrelid = r.oid) THEN
    RETURN 'invalid';
  END IF;
  RETURN 'exact';
END
$$;

-- État d'un nom d'index réservé SECURITY-TENANT-01 (forme + provenance) :
--   absent | owned (exact, marqué migration ou schéma) | unmarked (exact, sans commentaire)
--   | invalid_owned (non valide, marqué migration) | invalid_unmarked (non valide, sans commentaire)
--   | foreign (autre objet, autre définition, ou commentaire d'un autre chantier).
CREATE OR REPLACE FUNCTION pg_temp.t01_index_state(p_table text, p_name text) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  shape text := pg_temp.t01_index_shape(p_table, p_name);
  note text;
BEGIN
  IF shape IN ('absent', 'foreign') THEN
    RETURN shape;
  END IF;
  note := obj_description(format('public.%I', p_name)::regclass, 'pg_class');
  IF shape = 'invalid' THEN
    RETURN CASE WHEN note IS NULL THEN 'invalid_unmarked' WHEN note = pg_temp.t01_marker() THEN 'invalid_owned' ELSE 'foreign' END;
  END IF;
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

-- Provenance : migration | schema | none | other (NULL si absente).
CREATE OR REPLACE FUNCTION pg_temp.t01_fk_owner(p_name text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE obj_description(c.oid, 'pg_constraint')
           WHEN pg_temp.t01_marker() THEN 'migration'
           WHEN 'somafrik:security-tenant-01:schema' THEN 'schema'
           ELSE CASE WHEN obj_description(c.oid, 'pg_constraint') IS NULL THEN 'none' ELSE 'other' END
         END
    FROM pg_constraint c WHERE c.conname = p_name AND c.connamespace = 'public'::regnamespace
$$;

-- Triggers RI d'une FK : exactement 4 (2 sur l'enfant : contrôle INSERT/UPDATE ; 2 sur le parent :
-- NO ACTION DELETE/UPDATE), tous actifs en mode origin (tgenabled O ou A). R (replica seulement)
-- ou D (désactivé) => la FK n'est pas appliquée en fonctionnement normal.
CREATE OR REPLACE FUNCTION pg_temp.t01_fk_ri_state(p_name text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN count(t.oid) = 4 AND bool_and(t.tgenabled IN ('O', 'A')) THEN 'ri_ok'
              ELSE format('ri_bad(%s:%s)', count(t.oid), coalesce(string_agg(t.tgenabled::text, '' ORDER BY t.tgenabled), '')) END
    FROM pg_constraint c LEFT JOIN pg_trigger t ON t.tgconstraint = c.oid
   WHERE c.conname = p_name AND c.connamespace = 'public'::regnamespace
$$;

-- session_replication_role : doit valoir origin dans la session ET n'être forcé à une autre valeur
-- ni pour la base courante ni globalement (ALTER DATABASE/ROLE ... SET).
CREATE OR REPLACE FUNCTION pg_temp.t01_replication_role_state() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN current_setting('session_replication_role') <> 'origin'
                THEN 'session:' || current_setting('session_replication_role')
              WHEN EXISTS (SELECT 1 FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS cfg(v)
                            WHERE s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
                              AND cfg.v LIKE 'session\_replication\_role=%' AND cfg.v <> 'session_replication_role=origin')
                THEN 'forced_by_db_or_role_setting'
              ELSE 'origin' END
$$;

\if :{?expected_db}
\else
  DO $e$ BEGIN RAISE EXCEPTION 'TENANT_INTEGRITY_IDENTITY : -v expected_db=<base> est obligatoire'; END $e$;
\endif
\if :{?expected_fingerprint}
\else
  DO $e$ BEGIN RAISE EXCEPTION 'TENANT_INTEGRITY_IDENTITY : -v expected_fingerprint=identify|<empreinte> est obligatoire'; END $e$;
\endif
SELECT current_database() = :'expected_db' AS t01_db_ok, pg_temp.t01_fingerprint() AS t01_fingerprint \gset
\echo 'IDENTITÉ : base_attendue=' :t01_db_ok ' fingerprint=' :t01_fingerprint
\if :t01_db_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'TENANT_INTEGRITY_IDENTITY : base courante différente de expected_db : STOP'; END $e$;
\endif
SELECT :'expected_fingerprint' = 'identify' AS t01_identify_only, :'expected_fingerprint' = :'t01_fingerprint' AS t01_fingerprint_ok \gset
\if :t01_identify_only
  DO $e$ BEGIN RAISE EXCEPTION 'TENANT_INTEGRITY_IDENTITY : étape 1 (identify) terminée : confirmer l''empreinte par un canal indépendant puis relancer avec -v expected_fingerprint=<empreinte>. Aucune action exécutée.'; END $e$;
\endif
\if :t01_fingerprint_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'TENANT_INTEGRITY_IDENTITY : empreinte différente de expected_fingerprint (mauvaise base ou données modifiées) : STOP'; END $e$;
\endif

DROP TABLE IF EXISTS pg_temp.t01_preflight;
CREATE TEMP TABLE t01_preflight (scope text, item text, check_name text, n bigint, blocking boolean);

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL row_security = off;
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public, pg_temp;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['schools', 'teacher_assignments', 'enrollments', 'classes', 'teachers', 'academic_years', 'subjects', 'students'] LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_PREFLIGHT_STOP : table public.% absente', t;
    END IF;
  END LOOP;
END
$$;

INSERT INTO t01_preflight (scope, item, check_name, n, blocking)
SELECT 'environment', 'session_replication_role', 'state:' || pg_temp.t01_replication_role_state(), NULL,
       pg_temp.t01_replication_role_state() <> 'origin';

INSERT INTO t01_preflight (scope, item, check_name, n, blocking)
SELECT g.scope, g.item, g.check_name, g.n, g.check_name <> 'null_info' AND g.n > 0
  FROM (
  SELECT 'teacher_assignments', 'class_id', 'cross_tenant', count(*) FROM public.teacher_assignments x JOIN public.classes p ON p.id = x.class_id WHERE p.school_id IS DISTINCT FROM x.school_id
  UNION ALL
  SELECT 'teacher_assignments', 'class_id', 'orphan', count(*) FROM public.teacher_assignments x WHERE x.class_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.classes p WHERE p.id = x.class_id)
  UNION ALL
  SELECT 'teacher_assignments', 'class_id', 'null', count(*) FROM public.teacher_assignments x WHERE x.class_id IS NULL
  UNION ALL
  SELECT 'teacher_assignments', 'subject_id', 'cross_tenant', count(*) FROM public.teacher_assignments x JOIN public.subjects p ON p.id = x.subject_id WHERE p.school_id IS DISTINCT FROM x.school_id
  UNION ALL
  SELECT 'teacher_assignments', 'subject_id', 'orphan', count(*) FROM public.teacher_assignments x WHERE x.subject_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.subjects p WHERE p.id = x.subject_id)
  UNION ALL
  SELECT 'teacher_assignments', 'subject_id', 'null', count(*) FROM public.teacher_assignments x WHERE x.subject_id IS NULL
  UNION ALL
  SELECT 'teacher_assignments', 'teacher_id', 'cross_tenant', count(*) FROM public.teacher_assignments x JOIN public.teachers p ON p.id = x.teacher_id WHERE p.school_id IS DISTINCT FROM x.school_id
  UNION ALL
  SELECT 'teacher_assignments', 'teacher_id', 'orphan', count(*) FROM public.teacher_assignments x WHERE x.teacher_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.teachers p WHERE p.id = x.teacher_id)
  UNION ALL
  SELECT 'teacher_assignments', 'teacher_id', 'null', count(*) FROM public.teacher_assignments x WHERE x.teacher_id IS NULL
  UNION ALL
  SELECT 'teacher_assignments', 'academic_year_id', 'cross_tenant', count(*) FROM public.teacher_assignments x JOIN public.academic_years p ON p.id = x.academic_year_id WHERE p.school_id IS DISTINCT FROM x.school_id
  UNION ALL
  SELECT 'teacher_assignments', 'academic_year_id', 'orphan', count(*) FROM public.teacher_assignments x WHERE x.academic_year_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.academic_years p WHERE p.id = x.academic_year_id)
  UNION ALL
  SELECT 'teacher_assignments', 'academic_year_id', 'null', count(*) FROM public.teacher_assignments x WHERE x.academic_year_id IS NULL
  UNION ALL
  SELECT 'enrollments', 'class_id', 'cross_tenant', count(*) FROM public.enrollments x JOIN public.classes p ON p.id = x.class_id WHERE p.school_id IS DISTINCT FROM x.school_id
  UNION ALL
  SELECT 'enrollments', 'class_id', 'orphan', count(*) FROM public.enrollments x WHERE x.class_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.classes p WHERE p.id = x.class_id)
  UNION ALL
  SELECT 'enrollments', 'class_id', 'null_info', count(*) FROM public.enrollments x WHERE x.class_id IS NULL
  UNION ALL
  SELECT 'enrollments', 'student_id', 'cross_tenant', count(*) FROM public.enrollments x JOIN public.students p ON p.id = x.student_id WHERE p.school_id IS DISTINCT FROM x.school_id
  UNION ALL
  SELECT 'enrollments', 'student_id', 'orphan', count(*) FROM public.enrollments x WHERE x.student_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.students p WHERE p.id = x.student_id)
  UNION ALL
  SELECT 'enrollments', 'student_id', 'null', count(*) FROM public.enrollments x WHERE x.student_id IS NULL
  UNION ALL
  SELECT 'enrollments', 'academic_year_id', 'cross_tenant', count(*) FROM public.enrollments x JOIN public.academic_years p ON p.id = x.academic_year_id WHERE p.school_id IS DISTINCT FROM x.school_id
  UNION ALL
  SELECT 'enrollments', 'academic_year_id', 'orphan', count(*) FROM public.enrollments x WHERE x.academic_year_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.academic_years p WHERE p.id = x.academic_year_id)
  UNION ALL
  SELECT 'enrollments', 'academic_year_id', 'null', count(*) FROM public.enrollments x WHERE x.academic_year_id IS NULL
  UNION ALL
  SELECT 'teacher_assignments', 'school_id', 'null', count(*) FROM public.teacher_assignments x WHERE x.school_id IS NULL
  UNION ALL
  SELECT 'enrollments', 'school_id', 'null', count(*) FROM public.enrollments x WHERE x.school_id IS NULL
  UNION ALL
  SELECT 'classes', 'school_id', 'null', count(*) FROM public.classes x WHERE x.school_id IS NULL
  UNION ALL
  SELECT 'teachers', 'school_id', 'null', count(*) FROM public.teachers x WHERE x.school_id IS NULL
  UNION ALL
  SELECT 'academic_years', 'school_id', 'null', count(*) FROM public.academic_years x WHERE x.school_id IS NULL
  UNION ALL
  SELECT 'subjects', 'school_id', 'null', count(*) FROM public.subjects x WHERE x.school_id IS NULL
  UNION ALL
  SELECT 'students', 'school_id', 'null', count(*) FROM public.students x WHERE x.school_id IS NULL
  ) g(scope, item, check_name, n);

INSERT INTO t01_preflight (scope, item, check_name, n, blocking)
SELECT 'parent_key', p.idx, 'state:' || s.state, NULL,
       CASE WHEN p.reserved THEN s.state NOT IN ('absent', 'owned') ELSE s.state <> 'exact' END
  FROM (VALUES ('classes','uq_classes_school_id_id',true), ('teachers','uq_teachers_school_id_id',true), ('academic_years','uq_academic_years_school_id_id',true), ('subjects','uq_subjects_school_id_id',false), ('students','students_school_id_id_uidx',false)) p(parent, idx, reserved)
  CROSS JOIN LATERAL (SELECT CASE WHEN p.reserved THEN pg_temp.t01_index_state(p.parent, p.idx)
                                  ELSE pg_temp.t01_index_shape(p.parent, p.idx) END AS state) s;

INSERT INTO t01_preflight (scope, item, check_name, n, blocking)
SELECT f.child, f.fk, 'state:' || s.shape || coalesce(':' || s.owner, ''), NULL,
       NOT (s.shape = 'absent' OR (s.shape IN ('valid', 'not_valid') AND s.owner IN ('migration', 'schema')))
  FROM (VALUES
         ('teacher_assignments','teacher_assignments_class_tenant_fk','class_id','classes'),
         ('teacher_assignments','teacher_assignments_subject_tenant_fk','subject_id','subjects'),
         ('teacher_assignments','teacher_assignments_teacher_tenant_fk','teacher_id','teachers'),
         ('teacher_assignments','teacher_assignments_academic_year_tenant_fk','academic_year_id','academic_years'),
         ('enrollments','enrollments_class_tenant_fk','class_id','classes'),
         ('enrollments','enrollments_student_tenant_fk','student_id','students'),
         ('enrollments','enrollments_academic_year_tenant_fk','academic_year_id','academic_years')) f(child, fk, col, parent)
  CROSS JOIN LATERAL (SELECT pg_temp.t01_fk_shape(f.fk, f.child, f.col, f.parent) AS shape, pg_temp.t01_fk_owner(f.fk) AS owner) s;

SELECT scope, item, check_name, n, blocking FROM t01_preflight ORDER BY blocking DESC, scope, item, check_name;

DO $$
DECLARE
  k int;
BEGIN
  SELECT count(*) INTO k FROM t01_preflight WHERE blocking;
  IF k > 0 THEN
    RAISE EXCEPTION 'TENANT_INTEGRITY_PREFLIGHT_STOP : % contrôle(s) bloquant(s) : aucune application, aucune correction', k;
  END IF;
  RAISE NOTICE 'TENANT_INTEGRITY_PREFLIGHT_GO';
END
$$;

ROLLBACK;
