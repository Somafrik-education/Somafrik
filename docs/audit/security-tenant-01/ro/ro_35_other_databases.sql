-- SECURITY-TENANT-01 / rôle RO — étape 3 bis : à exécuter CONNECTÉ À CHAQUE autre base accessible au rôle
-- (liste : contrôle 4.12 de ro_30_checks.sql) par le propriétaire ou tout rôle pouvant s'y connecter ; lecture seule.
-- Le rôle est global au cluster : ses droits dans une autre base ne sont visibles qu'en s'y connectant.
-- Usage : psql -X -v ON_ERROR_STOP=1 -d <autre base> -f ro_35_other_databases.sql
-- Attendu : toutes les valeurs à 0, puis une ligne « RO35_PREUVE <base>=<preuve> » à reporter, pour CHAQUE base,
-- dans -v other_dbs_proofs de ro_40_activate.sql. Une valeur non nulle : aucune preuve, STOP (exit 3). La seule
-- correction possible (REVOKE … FROM PUBLIC ou retrait du droit en cause) est une modification de la préproduction
-- soumise à GO CTO distinct.
-- La preuve lie : identifiant du cluster, oid et nom de la base contrôlée, oid du rôle contrôlé, verdict « tout à 0 ».
-- ro_40 la recalcule pour chaque base accessible : base oubliée, base d'un autre cluster, preuve d'un rôle antérieur
-- (oid différent) ou verdict non nul ⇒ activation refusée.
\set ON_ERROR_STOP on
\set QUIET on
\pset pager off
SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_audit_ro') AS role_exists \gset
\if :role_exists
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO35 : rôle somafrik_audit_ro absent du cluster. STOP.'; END $e$;
\endif
SELECT current_database() AS base,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(priv)
    WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND has_table_privilege('somafrik_audit_ro', c.oid, p.priv))                             AS droits_table,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY['SELECT','USAGE','UPDATE']) p(priv)
    WHERE c.relkind = 'S' AND n.nspname NOT IN ('pg_catalog','information_schema')
      AND has_sequence_privilege('somafrik_audit_ro', c.oid, p.priv))                          AS droits_sequence,
  (SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p(priv)
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
      AND n.nspname NOT LIKE 'pg_toast%' AND has_column_privilege('somafrik_audit_ro', c.oid, a.attnum, p.priv)) AS droits_colonne,
  (SELECT count(*) FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
      AND has_schema_privilege('somafrik_audit_ro', oid, 'CREATE'))                           AS create_schema,
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema')
      AND has_function_privilege('somafrik_audit_ro', p.oid, 'EXECUTE'))                       AS security_definer,
  -- Privilèges futurs (ALTER DEFAULT PRIVILEGES) au profit de PUBLIC ou du rôle, par type d'objet. Strict, comme
  -- la porte 4.11 de la base principale : toute entrée, y compris EXECUTE / USAGE à PUBLIC, est un STOP.
  (SELECT count(*) FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE d.defaclobjtype = 'r' AND (a.grantee = 0 OR pg_has_role('somafrik_audit_ro', a.grantee, 'MEMBER'))) AS defaut_tables,
  (SELECT count(*) FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE d.defaclobjtype = 'S' AND (a.grantee = 0 OR pg_has_role('somafrik_audit_ro', a.grantee, 'MEMBER'))) AS defaut_sequences,
  (SELECT count(*) FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE d.defaclobjtype = 'f' AND (a.grantee = 0 OR pg_has_role('somafrik_audit_ro', a.grantee, 'MEMBER'))) AS defaut_fonctions,
  (SELECT count(*) FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE d.defaclobjtype NOT IN ('r','S','f') AND (a.grantee = 0 OR pg_has_role('somafrik_audit_ro', a.grantee, 'MEMBER'))) AS defaut_autres,
  has_database_privilege('somafrik_audit_ro', current_database(), 'CREATE')::int              AS create_base
\gset r35_
\echo 'RO35 : base=' :r35_base ' droits_table=' :r35_droits_table ' droits_sequence=' :r35_droits_sequence ' droits_colonne=' :r35_droits_colonne ' create_schema=' :r35_create_schema
\echo 'RO35 : security_definer=' :r35_security_definer ' defaut_tables=' :r35_defaut_tables ' defaut_sequences=' :r35_defaut_sequences ' defaut_fonctions=' :r35_defaut_fonctions ' defaut_autres=' :r35_defaut_autres ' create_base=' :r35_create_base
SELECT (:r35_droits_table + :r35_droits_sequence + :r35_droits_colonne + :r35_create_schema + :r35_security_definer
        + :r35_defaut_tables + :r35_defaut_sequences + :r35_defaut_fonctions + :r35_defaut_autres
        + :r35_create_base) = 0 AS verdict_ok \gset
\if :verdict_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO35_STOP : droits non nuls dans cette base pour somafrik_audit_ro. Aucune preuve délivrée. STOP.'; END $e$;
\endif
SELECT md5(concat_ws('|', 'ro35-v1', (SELECT system_identifier FROM pg_control_system()),
                     (SELECT oid FROM pg_database WHERE datname = current_database()), current_database(),
                     'somafrik_audit_ro'::regrole::oid, 'verdict=0')) AS preuve \gset
\echo 'RO35_PREUVE ' :r35_base '=' :preuve
