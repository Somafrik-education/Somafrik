-- SECURITY-TENANT-01 / rôle RO — étape 4 : porte d'activation. LOGIN n'est accordé que si TOUS les contrôles passent.
-- Usage : psql -X -v ON_ERROR_STOP=1 -v expected_db="$EXPECTED_DB" -v expected_host="$EXPECTED_HOST" \
--              -v expected_fingerprint="$EXPECTED_FINGERPRINT" -v other_dbs_reviewed="$OTHER_DBS_REVIEWED" \
--              -f ro_10_identify.sql -f ro_40_activate.sql
-- other_dbs_reviewed : nombre de bases listées par 4.12, chacune examinée avec ro_35_other_databases.sql
-- et trouvée entièrement à 0. Une valeur différente du nombre réel refuse l'activation.
\set ON_ERROR_STOP on
\set QUIET on
\ir ro_00_require_identity.sql
\if :{?other_dbs_reviewed}
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_ACTIVATE : -v other_dbs_reviewed=<nombre de bases 4.12 examinées> obligatoire.'; END $e$;
\endif
SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_audit_ro') AS role_exists \gset
\if :role_exists
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_ACTIVATE : rôle absent. STOP.'; END $e$;
\endif
SELECT
  (SELECT count(*) FROM pg_roles WHERE rolname = 'somafrik_audit_ro'
     AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolinherit OR rolreplication
          OR rolconnlimit NOT BETWEEN 1 AND 2 OR rolvaliduntil IS NULL OR rolvaliduntil > now() + interval '8 days')) AS g41,
  (SELECT count(*) FROM pg_roles r WHERE r.rolname <> 'somafrik_audit_ro' AND pg_has_role('somafrik_audit_ro', r.oid, 'MEMBER')) AS g42,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(priv)
    WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND has_table_privilege('somafrik_audit_ro', c.oid, p.priv)) AS g43,
  (SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     CROSS JOIN unnest(ARRAY['INSERT','UPDATE','REFERENCES']) p(priv)
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
      AND has_column_privilege('somafrik_audit_ro', c.oid, a.attnum, p.priv)) AS g43b,
  (WITH expected(relname, attname) AS (VALUES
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
   SELECT (SELECT count(*) FROM (SELECT * FROM effective EXCEPT SELECT * FROM expected) x)
        + (SELECT count(*) FROM (SELECT * FROM expected EXCEPT SELECT * FROM effective) y)) AS g44,
  (SELECT count(*) FROM pg_class c WHERE c.relkind = 'S'
      AND (has_sequence_privilege('somafrik_audit_ro', c.oid, 'USAGE') OR has_sequence_privilege('somafrik_audit_ro', c.oid, 'UPDATE'))) AS g45,
  (SELECT count(*) FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
      AND has_schema_privilege('somafrik_audit_ro', oid, 'CREATE'))
   + has_database_privilege('somafrik_audit_ro', current_database(), 'CREATE')::int AS g46,
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema') AND has_function_privilege('somafrik_audit_ro', p.oid, 'EXECUTE')) AS g47,
  (SELECT count(*) FROM pg_class
    WHERE oid IN ('public.schools'::regclass, 'public.academic_years'::regclass, 'public.classes'::regclass, 'public.subjects'::regclass,
                  'public.teachers'::regclass, 'public.students'::regclass, 'public.teacher_assignments'::regclass, 'public.enrollments'::regclass)
      AND (relrowsecurity OR relforcerowsecurity)) AS g48,
  (SELECT count(*) FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) cfg
    WHERE (s.setrole = 'somafrik_audit_ro'::regrole AND NOT (s.setdatabase = 0 AND cfg IN ('statement_timeout=120s','lock_timeout=2s','idle_in_transaction_session_timeout=60s')))
       OR (s.setrole = 0 AND cfg LIKE ANY (ARRAY['default_transaction_read_only=%', 'session_replication_role=%', 'row_security=%']))) AS g49,
  (SELECT count(*) FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) cfg
    WHERE s.setrole = 'somafrik_audit_ro'::regrole AND s.setdatabase = 0
      AND cfg IN ('statement_timeout=120s','lock_timeout=2s','idle_in_transaction_session_timeout=60s')) AS g49_timeouts,
  (SELECT count(*) FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE a.grantee = 0 OR pg_has_role('somafrik_audit_ro', a.grantee, 'MEMBER')) AS g411,
  (SELECT count(*) FROM pg_database
    WHERE datname <> current_database() AND datallowconn AND has_database_privilege('somafrik_audit_ro', oid, 'CONNECT')) AS g412,
  (SELECT count(*) FROM pg_shdepend s
    WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = 'somafrik_audit_ro'::regrole
      AND ((s.dbid NOT IN (0, (SELECT oid FROM pg_database WHERE datname = current_database())))
           OR (s.dbid = 0 AND s.classid = 'pg_database'::regclass
               AND s.objid <> (SELECT oid FROM pg_database WHERE datname = current_database())))) AS g412b
\gset
\echo 'PORTE : 4.1=' :g41 ' 4.2=' :g42 ' 4.3=' :g43 ' 4.3bis=' :g43b ' 4.4(écarts)=' :g44 ' 4.5=' :g45 ' 4.6=' :g46 ' 4.7=' :g47 ' 4.8=' :g48 ' 4.9(écarts)=' :g49 ' timeouts=' :g49_timeouts ' 4.11=' :g411 ' 4.12=' :g412 ' (examinées : ' :other_dbs_reviewed ') 4.12bis=' :g412b
SELECT (:g41 = 0 AND :g42 = 0 AND :g43 = 0 AND :g43b = 0 AND :g44 = 0 AND :g45 = 0 AND :g46 = 0 AND :g47 = 0 AND :g48 = 0
        AND :g49 = 0 AND :g49_timeouts = 3 AND :g411 = 0 AND :g412 = :'other_dbs_reviewed'::int AND :g412b = 0) AS gate_ok \gset
\if :gate_ok
  ALTER ROLE somafrik_audit_ro LOGIN;
  \echo 'RO_ACTIVATED : LOGIN accordé, aucun mot de passe encore posé. Étape suivante : \\password somafrik_audit_ro (interactif), puis contrôle TLS à la première connexion.'
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_ACTIVATION_REFUSED : au moins un contrôle n''est pas conforme (voir PORTE ci-dessus et ro_30_checks.sql). Le rôle reste NOLOGIN : révoquer (ro_90_revoke.sql). STOP.'; END $e$;
\endif
