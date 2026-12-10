-- SECURITY-TENANT-01 / H4 — intégrité multi-tenant classes → academic_years (préflight, LECTURE SEULE).
--
-- CORRECTIF H4 (PR indépendante, Draft / HOLD) : jamais appliqué au démarrage ni par un déploiement.
-- Application réservée à une décision CTO explicite, après préflight H4 GO.
--
-- Contrainte : classes_academic_year_tenant_fk: FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years (school_id, id)
--   (classes.academic_year_id est NOT NULL ; elle remplace logiquement le contrôle simple existant
--    classes_academic_year_id_fkey, qui est CONSERVÉ.)
-- Prérequis : clé parente public.academic_years (school_id, id) = uq_academic_years_school_id_id,
--   créée par SECURITY-TENANT-01 / LOT 1 (20261208_tenant_integrity_01_parent_keys.sql, PR #1215).
--   Absente ou non conforme => TENANT_INTEGRITY_PREREQUISITES_MISSING, rien n'est créé.
-- Provenance : COMMENT 'somafrik:security-tenant-01:h4-migration' (posé dans la même transaction que la FK).
-- Préflight : transaction REPEATABLE READ READ ONLY, row_security = off, ROLLBACK final ; aucune écriture.
-- Compte les écarts qui feraient échouer la validation :
--   cross_tenant : classe dont l'année scolaire appartient à un AUTRE établissement (H4, C07 de l'audit LOT 0) ;
--   orphan       : année référencée inexistante ;   null_school : classes.school_id NULL.
-- Les identifiants concernés ne sont JAMAIS affichés (comptes seulement) ; aucune correction automatique.
-- Verdict : TENANT_INTEGRITY_H4_PREFLIGHT_STOP (exception, psql code 3) si un écart > 0, si la clé parente
-- est absente/non conforme, si le nom réservé est porté par un objet étranger ou si
-- session_replication_role n'est pas origin ; sinon NOTICE TENANT_INTEGRITY_H4_PREFLIGHT_GO.
-- Exécution : psql -X -v ON_ERROR_STOP=1 -v expected_db=<base> -v expected_fingerprint=<empreinte> -f backend/db/migrations/20261210_tenant_integrity_h4_classes_academic_year.preflight.sql
-- Connexion : variables PG*/service/.pgpass de l'opérateur, JAMAIS d'URL contenant un secret en argument.
-- Identité obligatoire (même empreinte que le gate LOT 0 #1211 et les fichiers LOT 1) :
--   -v expected_db=<base> -v expected_fingerprint=identify   (étape 1 : affiche l'empreinte puis s'arrête)
--   -v expected_db=<base> -v expected_fingerprint=<empreinte confirmée>   (étape 2 : exécution)
-- Sérialisation : verrou consultatif (735011, 1208) partagé avec tous les scripts SECURITY-TENANT-01.
-- Aucune donnée n'est modifiée, supprimée ni réattribuée.

\set ON_ERROR_STOP 1
SET search_path = pg_catalog, public, pg_temp;

CREATE OR REPLACE FUNCTION pg_temp.t01_marker() RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT 'somafrik:security-tenant-01:h4-migration'::text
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


CREATE TEMP TABLE t01_h4_preflight (check_id text, n bigint, detail text);

BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL row_security = off;
SET LOCAL statement_timeout = '120s';

INSERT INTO t01_h4_preflight
  SELECT 'ENV_session_replication_role', CASE WHEN pg_temp.t01_replication_role_state() = 'origin' THEN 0 ELSE 1 END, pg_temp.t01_replication_role_state();
INSERT INTO t01_h4_preflight (check_id, n)
  SELECT 'cross_tenant', count(*) FROM public.classes c JOIN public.academic_years ay ON ay.id = c.academic_year_id WHERE ay.school_id <> c.school_id
  UNION ALL SELECT 'orphan', count(*) FROM public.classes c WHERE c.academic_year_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.academic_years ay WHERE ay.id = c.academic_year_id)
  UNION ALL SELECT 'null_school', count(*) FROM public.classes c WHERE c.school_id IS NULL;
INSERT INTO t01_h4_preflight
  SELECT 'parent_key', CASE WHEN pg_temp.t01_index_shape('academic_years', 'uq_academic_years_school_id_id') = 'exact' THEN 0 ELSE 1 END,
         pg_temp.t01_index_shape('academic_years', 'uq_academic_years_school_id_id');
INSERT INTO t01_h4_preflight
  SELECT 'fk_state', CASE WHEN pg_temp.t01_fk_shape('classes_academic_year_tenant_fk', 'classes', 'academic_year_id', 'academic_years') = 'absent'
                            OR (pg_temp.t01_fk_shape('classes_academic_year_tenant_fk', 'classes', 'academic_year_id', 'academic_years') IN ('valid', 'not_valid')
                                AND pg_temp.t01_fk_owner('classes_academic_year_tenant_fk') IN ('migration', 'schema')) THEN 0 ELSE 1 END,
         pg_temp.t01_fk_shape('classes_academic_year_tenant_fk', 'classes', 'academic_year_id', 'academic_years') || ':' || coalesce(pg_temp.t01_fk_owner('classes_academic_year_tenant_fk'), '-');

SELECT check_id, n, coalesce(detail, '') AS detail FROM t01_h4_preflight ORDER BY check_id;

DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(check_id || '=' || n, ', ' ORDER BY check_id) INTO bad FROM t01_h4_preflight WHERE n > 0;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'TENANT_INTEGRITY_H4_PREFLIGHT_STOP : %', bad;
  END IF;
  RAISE NOTICE 'TENANT_INTEGRITY_H4_PREFLIGHT_GO';
END
$$;

ROLLBACK;
