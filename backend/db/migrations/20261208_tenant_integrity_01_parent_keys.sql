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
-- Exécution (HORS transaction : CONCURRENTLY l'interdit ; chaque instruction est autonome) :
--   psql "<url>" -X -v ON_ERROR_STOP=1 -f backend/db/migrations/20261208_tenant_integrity_01_parent_keys.sql
--
-- Refus (exception, aucun index créé) :
--   TENANT_INTEGRITY_PREREQUISITES_MISSING : table ou cible existante absente / non conforme ;
--   TENANT_INTEGRITY_FOREIGN_OBJECT        : un objet porte déjà un nom réservé sans être l'index
--                                            exact marqué (jamais supprimé ni réattribué) ;
--   TENANT_INTEGRITY_INVALID_LEFTOVER      : index INVALID laissé par une construction CONCURRENTLY
--                                            interrompue : exécuter le rollback, puis relancer.
-- Idempotent : un index déjà présent, valide, exact et marqué est conservé tel quel.
-- Verrous : CONCURRENTLY prend ShareUpdateExclusiveLock (écritures permises) et attend la fin des
-- transactions d'écriture en cours ; lock_timeout borne chaque attente (échec propre 55P03, l'index
-- éventuellement laissé INVALID est signalé au passage suivant).

SET lock_timeout = '5s';
SET statement_timeout = '30min';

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

-- Garde : prérequis, puis noms réservés. L'état initial est conservé (table temporaire de session)
-- pour ne marquer, à la fin, que les index créés par CETTE exécution.
DROP TABLE IF EXISTS pg_temp.t01_parent_keys_before;
CREATE TEMP TABLE t01_parent_keys_before (index_name text PRIMARY KEY, table_name text NOT NULL, state text NOT NULL);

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
  FOR r IN SELECT * FROM (VALUES ('uq_classes_school_id_id', 'classes'), ('uq_teachers_school_id_id', 'teachers'),
                                 ('uq_academic_years_school_id_id', 'academic_years')) v(idx, tbl) LOOP
    st := pg_temp.t01_index_state(r.tbl, r.idx);
    INSERT INTO t01_parent_keys_before VALUES (r.idx, r.tbl, st);
    IF st = 'invalid_exact' THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_INVALID_LEFTOVER : index % INVALID (construction CONCURRENTLY interrompue) : exécuter 20261208_tenant_integrity_01_parent_keys.rollback.sql puis relancer', r.idx;
    ELSIF st IN ('foreign', 'unmarked') THEN
      RAISE EXCEPTION 'TENANT_INTEGRITY_FOREIGN_OBJECT : % existe déjà sans être l''index exact marqué SECURITY-TENANT-01 (état %) : aucune modification', r.idx, st;
    END IF;
  END LOOP;
END
$$;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_classes_school_id_id ON public.classes USING btree (school_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_teachers_school_id_id ON public.teachers USING btree (school_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_academic_years_school_id_id ON public.academic_years USING btree (school_id, id);

-- Contrôle final et marquage de provenance des seuls index créés par cette exécution.
DO $$
DECLARE
  r record;
  st text;
BEGIN
  FOR r IN SELECT * FROM t01_parent_keys_before ORDER BY index_name LOOP
    st := pg_temp.t01_index_state(r.table_name, r.index_name);
    IF r.state = 'absent' AND st = 'unmarked' THEN
      EXECUTE format('COMMENT ON INDEX public.%I IS %L', r.index_name, pg_temp.t01_marker());
    ELSIF r.state = 'owned' AND st = 'owned' THEN
      NULL;
    ELSE
      RAISE EXCEPTION 'TENANT_INTEGRITY_POSTCHECK_FAILED : index % dans l''état % après création (état initial %)', r.index_name, st, r.state;
    END IF;
  END LOOP;
END
$$;

DROP TABLE pg_temp.t01_parent_keys_before;
