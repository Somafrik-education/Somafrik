-- SECURITY-TENANT-01 / rôle RO — étape 3 bis : à exécuter CONNECTÉ À CHAQUE base listée par le contrôle 4.12
-- (propriétaire ou tout rôle pouvant s'y connecter ; lecture seule). Le rôle est global au cluster : ses droits
-- dans une autre base ne sont visibles qu'en s'y connectant.
-- Attendu : toutes les valeurs à 0. Sinon : STOP. La seule correction possible (REVOKE CONNECT … FROM PUBLIC
-- ou retrait du droit en cause) est une modification de la préproduction soumise à GO CTO distinct.
\set ON_ERROR_STOP on
\pset pager off
SELECT current_database() AS base,
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(priv)
    WHERE c.relkind IN ('r','p','v','m','f','S') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND (CASE WHEN c.relkind = 'S' THEN p.priv = 'SELECT' AND has_sequence_privilege('somafrik_audit_ro', c.oid, 'SELECT')
                ELSE has_table_privilege('somafrik_audit_ro', c.oid, p.priv) END))        AS droits_table,
  (SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p(priv)
    WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema')
      AND n.nspname NOT LIKE 'pg_toast%' AND has_column_privilege('somafrik_audit_ro', c.oid, a.attnum, p.priv)) AS droits_colonne,
  (SELECT count(*) FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
      AND has_schema_privilege('somafrik_audit_ro', oid, 'CREATE'))                           AS create_schema,
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog','information_schema')
      AND has_function_privilege('somafrik_audit_ro', p.oid, 'EXECUTE'))                       AS security_definer,
  (SELECT count(*) FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
    WHERE a.grantee = 0 OR pg_has_role('somafrik_audit_ro', a.grantee, 'MEMBER'))              AS droits_par_defaut,
  has_database_privilege('somafrik_audit_ro', current_database(), 'CREATE')::int              AS create_base;
