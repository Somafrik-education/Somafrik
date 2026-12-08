-- SECURITY-TENANT-01 / LOT 1 — retour arrière CONTRÔLÉ de 20261208_tenant_integrity_01_parent_keys.sql.
--
-- JAMAIS automatique. Manuel, après retour arrière des FK (02, 03), dans UNE transaction :
--   psql "<url>" -X -v ON_ERROR_STOP=1 --single-transaction \
--        -f backend/db/migrations/20261208_tenant_integrity_01_parent_keys.rollback.sql
--
-- Supprime UNIQUEMENT :
--   - un index réservé exact portant le marqueur `somafrik:security-tenant-01:l1-migration` ;
--   - un index réservé de définition exacte resté INVALID (construction CONCURRENTLY interrompue :
--     il ne garantit rien et bloque la relance).
-- REFUSÉ (exception, rien n'est supprimé) :
--   TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT : objet homonyme d'un autre chantier (jamais supprimé) ;
--   TENANT_INTEGRITY_ROLLBACK_DEPENDENT      : une contrainte s'appuie encore sur l'index
--                                              (retirer d'abord les FK 02/03).
-- Conservés : index marqués `somafrik:security-tenant-01:schema` (installation neuve), cibles
-- uq_subjects_school_id_id et students_school_id_id_uidx, toutes les données.
-- Verrou : DROP INDEX prend AccessExclusiveLock sur la table parente le temps de la transaction ;
-- lock_timeout borne l'attente (échec propre 55P03, rien de supprimé).

SELECT set_config('lock_timeout', '5s', true);
SELECT set_config('statement_timeout', '60s', true);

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

DO $$
DECLARE
  r record;
  st text;
  todo text[] := ARRAY[]::text[];
  dep text;
BEGIN
  FOR r IN SELECT * FROM (VALUES ('uq_classes_school_id_id', 'classes'), ('uq_teachers_school_id_id', 'teachers'),
                                 ('uq_academic_years_school_id_id', 'academic_years')) v(idx, tbl) LOOP
    IF to_regclass(format('public.%I', r.tbl)) IS NULL THEN
      CONTINUE;
    END IF;
    st := pg_temp.t01_index_state(r.tbl, r.idx);
    IF st = 'absent' THEN
      CONTINUE;
    ELSIF st = 'invalid_exact' THEN
      todo := todo || r.idx;
    ELSIF st = 'owned' AND obj_description(format('public.%I', r.idx)::regclass, 'pg_class') = pg_temp.t01_marker() THEN
      SELECT string_agg(format('%s (%s)', c.conname, c.conrelid::regclass), ', ') INTO dep
        FROM pg_constraint c WHERE c.conindid = format('public.%I', r.idx)::regclass;
      IF dep IS NOT NULL THEN
        RAISE EXCEPTION 'TENANT_INTEGRITY_ROLLBACK_DEPENDENT : index % encore utilisé par % : retirer d''abord les FK', r.idx, dep;
      END IF;
      todo := todo || r.idx;
    ELSIF st = 'owned' THEN
      RAISE NOTICE 'index % marqué schéma (installation neuve) : conservé', r.idx;
    ELSE
      RAISE EXCEPTION 'TENANT_INTEGRITY_ROLLBACK_FOREIGN_OBJECT : % (état %) n''a pas été créé par SECURITY-TENANT-01 / LOT 1 : retour arrière refusé', r.idx, st;
    END IF;
  END LOOP;
  FOR i IN 1 .. coalesce(array_length(todo, 1), 0) LOOP
    EXECUTE format('DROP INDEX public.%I', todo[i]);
  END LOOP;
END
$$;
