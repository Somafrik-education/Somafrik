-- SECURITY-TENANT-01 / LOT 1 — clés parentes (school_id, id) des FK composites d'intégrité tenant.
--
-- CONCEPTION LOT 1 : ce fichier n'est appliqué NI au démarrage (repository.init) NI par un
-- déploiement. Aucune application sur un environnement existant sans GO CTO explicite et sans
-- gate préflight (LOT 0 #1211 puis 20261208_tenant_integrity.preflight.sql) au statut GO.
--
-- Crée, sans bloquer les écritures (CREATE UNIQUE INDEX CONCURRENTLY) :
--   uq_classes_school_id_id         ON classes (school_id, id)
--   uq_teachers_school_id_id        ON teachers (school_id, id)
--   uq_academic_years_school_id_id  ON academic_years (school_id, id)
-- Cibles déjà posées par le démarrage et seulement VÉRIFIÉES ici (jamais modifiées) :
--   uq_subjects_school_id_id, students_school_id_id_uidx.
--
-- Exécution (psql obligatoire ; HORS transaction : CONCURRENTLY l'interdit) :
--   psql -X -v ON_ERROR_STOP=1 -v expected_db=<base> -v expected_fingerprint=<empreinte> \
--        -f backend/db/migrations/20261208_tenant_integrity_01_parent_keys.sql
-- Connexion : variables PG*/service/.pgpass de l'opérateur, JAMAIS d'URL contenant un secret en argument.
-- Identité obligatoire (même empreinte que le gate LOT 0 #1211) :
--   -v expected_db=<base> -v expected_fingerprint=identify   (étape 1 : affiche l'empreinte puis s'arrête)
--   -v expected_db=<base> -v expected_fingerprint=<empreinte confirmée>   (étape 2 : exécution)
--
-- Propriété (aucune adoption d'objet étranger) :
--   - opérateurs sérialisés par verrou consultatif (TENANT_INTEGRITY_CONCURRENT_OPERATOR sinon) ;
--   - chaque index n'est créé que s'il est absent, SANS « IF NOT EXISTS » : un homonyme apparu entre
--     le contrôle et la création fait échouer la création (42P07), il n'est jamais adopté ;
--   - chaque création est immédiatement suivie de son marquage. Une interruption ENTRE la création et
--     le marquage laisse un index exact non marqué : la relance le refuse (unmarked) et la procédure
--     manuelle de LOT1-CONCEPTION-MIGRATION.md §3.2 s'applique.
-- Refus (exception, aucun index créé) :
--   TENANT_INTEGRITY_IDENTITY               : base ou empreinte non confirmée ;
--   TENANT_INTEGRITY_PREREQUISITES_MISSING  : table ou cible existante absente / non conforme ;
--   TENANT_INTEGRITY_FOREIGN_OBJECT         : nom réservé porté par un autre objet, ou index non marqué ;
--   TENANT_INTEGRITY_INVALID_LEFTOVER       : index INVALID (construction CONCURRENTLY interrompue).
-- Idempotent : un index déjà présent, exact, valide et marqué est conservé tel quel.
-- Verrous : CONCURRENTLY prend ShareUpdateExclusiveLock (écritures permises) et attend la fin des
-- transactions d'écriture en cours ; lock_timeout borne chaque attente (échec propre 55P03).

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

-- Sérialisation des opérateurs : verrou consultatif de SESSION (libéré à la fin de psql).
DO $e$ BEGIN
  IF NOT pg_try_advisory_lock(735011, 1208) THEN
    RAISE EXCEPTION 'TENANT_INTEGRITY_CONCURRENT_OPERATOR : un autre script SECURITY-TENANT-01 est en cours : STOP';
  END IF;
END $e$;

SET lock_timeout = '5s';
SET statement_timeout = '30min';

DO $$
DECLARE
  t text;
  r record;
  st text;
BEGIN
  FOREACH t IN ARRAY ARRAY['schools', 'classes', 'teachers', 'academic_years', 'subjects', 'students'] LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_PREREQUISITES_MISSING : table public.% absente', t;
    END IF;
  END LOOP;
  -- Cibles existantes posées par le démarrage : exactes et valides, quel que soit leur commentaire.
  FOR r IN SELECT * FROM (VALUES ('subjects', 'uq_subjects_school_id_id'), ('students', 'students_school_id_id_uidx')) v(tbl, idx) LOOP
    st := pg_temp.t01_index_shape(r.tbl, r.idx);
    IF st <> 'exact' THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_PREREQUISITES_MISSING : index cible %.% absent ou non conforme (%)', r.tbl, r.idx, st;
    END IF;
  END LOOP;
  FOR r IN SELECT * FROM (VALUES ('uq_classes_school_id_id', 'classes'), ('uq_teachers_school_id_id', 'teachers'), ('uq_academic_years_school_id_id', 'academic_years')) v(idx, tbl) LOOP
    st := pg_temp.t01_index_state(r.tbl, r.idx);
    IF st IN ('invalid_unmarked', 'invalid_owned') THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_INVALID_LEFTOVER : index % non valide (%) : construction interrompue, voir la procédure LOT1-CONCEPTION-MIGRATION.md §3.2', r.idx, st;
    ELSIF st NOT IN ('absent', 'owned') THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_FOREIGN_OBJECT : % existe déjà sans être l''index exact marqué SECURITY-TENANT-01 (état %) : aucune modification', r.idx, st;
    END IF;
  END LOOP;
END
$$;

SELECT pg_temp.t01_index_state('classes', 'uq_classes_school_id_id') = 'absent' AS t01_create \gset
\if :t01_create
CREATE UNIQUE INDEX CONCURRENTLY uq_classes_school_id_id ON public.classes USING btree (school_id, id);
COMMENT ON INDEX public.uq_classes_school_id_id IS 'somafrik:security-tenant-01:l1-migration';
\endif

SELECT pg_temp.t01_index_state('teachers', 'uq_teachers_school_id_id') = 'absent' AS t01_create \gset
\if :t01_create
CREATE UNIQUE INDEX CONCURRENTLY uq_teachers_school_id_id ON public.teachers USING btree (school_id, id);
COMMENT ON INDEX public.uq_teachers_school_id_id IS 'somafrik:security-tenant-01:l1-migration';
\endif

SELECT pg_temp.t01_index_state('academic_years', 'uq_academic_years_school_id_id') = 'absent' AS t01_create \gset
\if :t01_create
CREATE UNIQUE INDEX CONCURRENTLY uq_academic_years_school_id_id ON public.academic_years USING btree (school_id, id);
COMMENT ON INDEX public.uq_academic_years_school_id_id IS 'somafrik:security-tenant-01:l1-migration';
\endif

-- Contrôle final : les trois clés sont exactes, valides et marquées.
DO $$
DECLARE
  r record;
  st text;
BEGIN
  FOR r IN SELECT * FROM (VALUES ('uq_classes_school_id_id', 'classes'), ('uq_teachers_school_id_id', 'teachers'), ('uq_academic_years_school_id_id', 'academic_years')) v(idx, tbl) LOOP
    st := pg_temp.t01_index_state(r.tbl, r.idx);
    IF st <> 'owned' THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_POSTCHECK_FAILED : index % dans l''état % après création', r.idx, st;
    END IF;
  END LOOP;
END
$$;
