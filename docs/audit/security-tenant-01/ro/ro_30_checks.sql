-- SECURITY-TENANT-01 / rôle RO — étape 3 : privilèges EFFECTIFS (lecture seule, propriétaire). Diagnostic détaillé.
-- has_*_privilege / pg_has_role incluent les droits de PUBLIC et les droits hérités (rôles pg_* compris).
-- Attendu : 0 ligne partout, sauf 4.4 (exactement les 26 colonnes de ro_20_create.sql) et 4.9 (les 3 timeouts).
-- ro_40_activate.sql recalcule les mêmes contrôles et refuse LOGIN au moindre écart.
\set ON_ERROR_STOP on
\pset pager off
\echo '-- 4.1 Attributs (aucune ligne attendue ; rolcanlogin doit être f avant activation)'
SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = 'somafrik_audit_ro'
   AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolinherit OR rolreplication
        OR rolconnlimit NOT BETWEEN 1 AND 2 OR rolvaliduntil IS NULL OR rolvaliduntil > now() + interval '8 days');
\echo '-- 4.2 Appartenances directes ou héritées, dont pg_* (aucune ligne attendue ; avec NOINHERIT elles restent utilisables par SET ROLE)'
SELECT r.rolname FROM pg_roles r WHERE r.rolname <> 'somafrik_audit_ro' AND pg_has_role('somafrik_audit_ro', r.oid, 'MEMBER');
\echo '-- 4.3 Écriture de table effective (aucune ligne attendue)'
SELECT n.nspname, c.relname, p.priv FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(priv)
 WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
   AND has_table_privilege('somafrik_audit_ro', c.oid, p.priv);
\echo '-- 4.3 bis Écriture de colonne (aucune ligne attendue)'
SELECT n.nspname, c.relname, a.attname, p.priv FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
 CROSS JOIN unnest(ARRAY['INSERT','UPDATE','REFERENCES']) p(priv)
 WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
   AND has_column_privilege('somafrik_audit_ro', c.oid, a.attnum, p.priv);
\echo '-- 4.4 Lecture effective : écarts avec la liste accordée (aucune ligne attendue ; + = colonne en trop, - = colonne manquante)'
WITH expected(relname, attname) AS (VALUES
  ('schools','id'),('schools','created_at'),
  ('academic_years','id'),('academic_years','school_id'),('subjects','id'),('subjects','school_id'),
  ('teachers','id'),('teachers','school_id'),('students','id'),('students','school_id'),
  ('classes','id'),('classes','school_id'),('classes','academic_year_id'),
  ('teacher_assignments','id'),('teacher_assignments','school_id'),('teacher_assignments','teacher_id'),('teacher_assignments','class_id'),
  ('teacher_assignments','subject_id'),('teacher_assignments','academic_year_id'),('teacher_assignments','status'),
  ('enrollments','id'),('enrollments','school_id'),('enrollments','student_id'),('enrollments','class_id'),('enrollments','academic_year_id'),('enrollments','status')),
effective AS (
  SELECT CASE WHEN n.nspname = 'public' THEN c.relname::text ELSE n.nspname || '.' || c.relname END AS relname, a.attname::text AS attname
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
     AND n.nspname NOT LIKE 'pg_toast%' AND has_column_privilege('somafrik_audit_ro', c.oid, a.attnum, 'SELECT'))
SELECT '+' AS ecart, * FROM (SELECT * FROM effective EXCEPT SELECT * FROM expected) x
UNION ALL SELECT '-', * FROM (SELECT * FROM expected EXCEPT SELECT * FROM effective) y ORDER BY 1, 2, 3;
\echo '-- 4.5 Séquences (aucune ligne attendue)'
SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind = 'S' AND (has_sequence_privilege('somafrik_audit_ro', c.oid, 'USAGE') OR has_sequence_privilege('somafrik_audit_ro', c.oid, 'UPDATE'));
\echo '-- 4.6 CREATE sur un schéma ou sur la base (aucune ligne attendue)'
SELECT 'schema:' || nspname AS objet FROM pg_namespace
 WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' AND has_schema_privilege('somafrik_audit_ro', oid, 'CREATE')
UNION ALL SELECT 'database:' || current_database() WHERE has_database_privilege('somafrik_audit_ro', current_database(), 'CREATE');
\echo '-- 4.7 Fonctions SECURITY DEFINER exécutables (aucune ligne attendue ; sinon examen une par une et décision CTO)'
SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema') AND has_function_privilege('somafrik_audit_ro', p.oid, 'EXECUTE');
\echo '-- 4.8 RLS sur les 8 tables auditées (aucune ligne attendue)'
SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
 WHERE oid IN ('public.schools'::regclass, 'public.academic_years'::regclass, 'public.classes'::regclass, 'public.subjects'::regclass,
               'public.teachers'::regclass, 'public.students'::regclass, 'public.teacher_assignments'::regclass, 'public.enrollments'::regclass)
   AND (relrowsecurity OR relforcerowsecurity);
\echo '-- 4.9 Réglages forcés (exactement les 3 timeouts du rôle attendus)'
SELECT coalesce(d.datname, '*') AS db, cfg FROM pg_db_role_setting s LEFT JOIN pg_database d ON d.oid = s.setdatabase
 CROSS JOIN LATERAL unnest(s.setconfig) cfg
 WHERE s.setrole = 'somafrik_audit_ro'::regrole
    OR (s.setrole = 0 AND cfg LIKE ANY (ARRAY['default_transaction_read_only=%', 'session_replication_role=%', 'row_security=%']));
\echo '-- 4.11 Droits par défaut vers PUBLIC ou un rôle dont le rôle RO est membre (aucune ligne attendue)'
SELECT pg_get_userbyid(d.defaclrole) AS owner, CASE WHEN d.defaclnamespace = 0 THEN '*' ELSE d.defaclnamespace::regnamespace::text END AS schema,
       d.defaclobjtype AS objtype, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type
  FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
 WHERE a.grantee = 0 OR pg_has_role('somafrik_audit_ro', a.grantee, 'MEMBER');
\echo '-- 4.12 Autres bases du cluster où le rôle peut se connecter (CONNECT est accordé à PUBLIC par défaut) : ro_35_other_databases.sql dans CHACUNE, une preuve RO35_PREUVE par base exigée par ro_40'
SELECT datname FROM pg_database
 WHERE datname <> current_database() AND datallowconn AND has_database_privilege('somafrik_audit_ro', oid, 'CONNECT') ORDER BY 1;
\echo '-- 4.12 bis Droits accordés AU RÔLE dans d''autres bases (pg_shdepend couvre tout le cluster) : aucune ligne attendue'
SELECT coalesce(d.datname, '(objet partagé)') AS base, s.classid::regclass AS catalogue, s.deptype
  FROM pg_shdepend s LEFT JOIN pg_database d ON d.oid = s.dbid
 WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = 'somafrik_audit_ro'::regrole
   AND ((s.dbid NOT IN (0, (SELECT oid FROM pg_database WHERE datname = current_database())))
        OR (s.dbid = 0 AND s.classid = 'pg_database'::regclass
            AND s.objid <> (SELECT oid FROM pg_database WHERE datname = current_database())));
