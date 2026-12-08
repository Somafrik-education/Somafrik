-- SECURITY-TENANT-01 / LOT 1 — readiness : état des objets d'intégrité tenant (lecture du catalogue).
--
-- N'écrit AUCUNE donnée : seulement des objets temporaires de session (pg_temp), puis une lecture du
-- catalogue système (aucune table métier lue, hors empreinte d'identité). Conçu pour :
--   - l'opérateur, après chaque étape :
--       psql -X -A -v ON_ERROR_STOP=1 -v expected_db=<base> -v expected_fingerprint=<empreinte> \
--            [-v gate=teacher_assignments|enrollments|all] -f backend/db/migrations/20261208_tenant_integrity.verify.sql
--   - le futur garde de démarrage / readiness (LOT 2/3, NON câblé en LOT 1).
-- Connexion : variables PG*/service/.pgpass de l'opérateur, JAMAIS d'URL contenant un secret en argument.
-- Identité obligatoire (même empreinte que le gate LOT 0 #1211) :
--   -v expected_db=<base> -v expected_fingerprint=identify   (étape 1 : affiche l'empreinte puis s'arrête)
--   -v expected_db=<base> -v expected_fingerprint=<empreinte confirmée>   (étape 2 : exécution)
--
-- Sortie : une ligne par objet (kind, scope, name, state, ok) puis une ligne READY par périmètre.
-- Un périmètre est prêt si :
--   - session_replication_role vaut origin (session, base et rôles : aucun forçage) ;
--   - ses clés parentes sont exactes, valides, vivantes, à contrôle immédiat, opclass par défaut ;
--   - chacune de ses FK est exacte, marquée (migration ou schéma), VALIDÉE, avec exactement 4 triggers
--     RI actifs en mode origin (O ou A ; R seul ou D = non appliqué).
-- Mode gate (-v gate=...) : READY faux pour le périmètre demandé => exception
-- TENANT_INTEGRITY_NOT_READY (code de sortie psql 3).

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

DROP TABLE IF EXISTS pg_temp.t01_readiness;
CREATE TEMP TABLE t01_readiness (kind text, scope text, name text, state text, ok boolean);

INSERT INTO t01_readiness
WITH parents(parent, idx, reserved) AS (VALUES ('classes','uq_classes_school_id_id',true), ('teachers','uq_teachers_school_id_id',true), ('academic_years','uq_academic_years_school_id_id',true), ('subjects','uq_subjects_school_id_id',false), ('students','students_school_id_id_uidx',false)),
fks(child, fk, col, parent) AS (VALUES
         ('teacher_assignments','teacher_assignments_class_tenant_fk','class_id','classes'),
         ('teacher_assignments','teacher_assignments_subject_tenant_fk','subject_id','subjects'),
         ('teacher_assignments','teacher_assignments_teacher_tenant_fk','teacher_id','teachers'),
         ('teacher_assignments','teacher_assignments_academic_year_tenant_fk','academic_year_id','academic_years'),
         ('enrollments','enrollments_class_tenant_fk','class_id','classes'),
         ('enrollments','enrollments_student_tenant_fk','student_id','students'),
         ('enrollments','enrollments_academic_year_tenant_fk','academic_year_id','academic_years')),
scopes(scope) AS (SELECT DISTINCT child FROM fks),
env_rows AS (
  SELECT 'environment'::text AS kind, s.scope, 'session_replication_role'::text AS name,
         pg_temp.t01_replication_role_state() AS state
    FROM scopes s
),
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
              WHEN pg_temp.t01_fk_shape(f.fk, f.child, f.col, f.parent) = 'absent' THEN 'absent'
              ELSE pg_temp.t01_fk_shape(f.fk, f.child, f.col, f.parent) || ':' || pg_temp.t01_fk_owner(f.fk)
                   || ':' || pg_temp.t01_fk_ri_state(f.fk) END AS state
    FROM fks f
)
SELECT kind, scope, name, state, state = 'origin' FROM env_rows
UNION ALL
SELECT kind, scope, name, state, state IN ('owned', 'exact') FROM parent_rows
UNION ALL
SELECT kind, scope, name, state, state IN ('valid:migration:ri_ok', 'valid:schema:ri_ok') FROM fk_rows;

INSERT INTO t01_readiness SELECT 'READY', scope, NULL, NULL, bool_and(ok) FROM t01_readiness GROUP BY scope;

SELECT kind, scope, name, state, ok FROM t01_readiness ORDER BY kind = 'READY', kind, scope, name;

\if :{?gate}
SELECT set_config('somafrik.t01_gate', :'gate', false) AS t01_gate_set \gset
DO $$
DECLARE
  g text := current_setting('somafrik.t01_gate');
  bad text;
BEGIN
  IF g NOT IN ('teacher_assignments', 'enrollments', 'all') THEN
    RAISE EXCEPTION 'TENANT_INTEGRITY_NOT_READY : gate « % » inconnu (teacher_assignments | enrollments | all)', g;
  END IF;
  SELECT string_agg(scope, ', ') INTO bad FROM t01_readiness
   WHERE kind = 'READY' AND NOT ok AND (g = 'all' OR scope = g);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'TENANT_INTEGRITY_NOT_READY : périmètre(s) non prêt(s) : %', bad;
  END IF;
  RAISE NOTICE 'TENANT_INTEGRITY_READY : %', g;
END
$$;
\endif
