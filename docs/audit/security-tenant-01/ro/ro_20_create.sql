-- SECURITY-TENANT-01 / rôle RO — étape 2 : création SANS LOGIN (propriétaire de la base de préproduction).
-- Usage : psql -X -v ON_ERROR_STOP=1 -v expected_db="$EXPECTED_DB" -v expected_host="$EXPECTED_HOST" \
--              -v expected_fingerprint="$EXPECTED_FINGERPRINT" -f ro_10_identify.sql -f ro_20_create.sql
-- - refus si le rôle existe déjà (aucune réutilisation ni modification d'un rôle existant) ;
-- - une seule transaction : en cas d'erreur, rien n'est créé ;
-- - VALID UNTIL calculé par le serveur (J+7), pas de valeur à saisir ;
-- - le rôle reste NOLOGIN tant que ro_40_activate.sql n'a pas validé les privilèges effectifs ;
-- - marqueur de provenance posé dans la même transaction (COMMENT ON ROLE), vérifié par ro_90_revoke.sql.
\set ON_ERROR_STOP on
\ir ro_00_require_identity.sql
SELECT current_database() AS db, to_char(current_date + 7, 'YYYY-MM-DD') AS valid_until,
       -- Marqueur de provenance (pg_shdescription, global au cluster) : identifie CE rôle comme créé par cette
       -- procédure, dans CE cluster, depuis CETTE base. ro_90 refuse tout rôle homonyme sans ce marqueur.
       format('somafrik:security-tenant-01:ro-audit:v1:cluster=%s:db=%s:dboid=%s:fp=%s',
              :'id_cluster_id', current_database(), :'id_database_oid', :'id_fingerprint') AS provenance \gset
BEGIN;
DO $e$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_audit_ro') THEN
    RAISE EXCEPTION 'RO_ROLE_EXISTS : le rôle somafrik_audit_ro existe déjà. Aucune réutilisation : révoquer (ro_90_revoke.sql), puis recommencer. STOP.';
  END IF;
END $e$;
CREATE ROLE somafrik_audit_ro NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
  CONNECTION LIMIT 2 VALID UNTIL :'valid_until';
GRANT CONNECT, TEMPORARY ON DATABASE :"db" TO somafrik_audit_ro;
GRANT USAGE ON SCHEMA public TO somafrik_audit_ro;
GRANT SELECT (id, created_at) ON public.schools TO somafrik_audit_ro;
GRANT SELECT (id, school_id) ON public.academic_years, public.subjects, public.teachers, public.students TO somafrik_audit_ro;
GRANT SELECT (id, school_id, academic_year_id) ON public.classes TO somafrik_audit_ro;
GRANT SELECT (id, school_id, teacher_id, class_id, subject_id, academic_year_id, status) ON public.teacher_assignments TO somafrik_audit_ro;
GRANT SELECT (id, school_id, student_id, class_id, academic_year_id, status) ON public.enrollments TO somafrik_audit_ro;
ALTER ROLE somafrik_audit_ro SET statement_timeout = '120s';
ALTER ROLE somafrik_audit_ro SET lock_timeout = '2s';
ALTER ROLE somafrik_audit_ro SET idle_in_transaction_session_timeout = '60s';
COMMENT ON ROLE somafrik_audit_ro IS :'provenance';
COMMIT;
\echo 'RO_CREATED_NOLOGIN valid_until=' :valid_until
\echo 'Étape suivante : ro_30_checks.sql, ro_35_other_databases.sql, puis ro_40_activate.sql. Le mot de passe n''est posé qu''APRÈS l''activation.'
