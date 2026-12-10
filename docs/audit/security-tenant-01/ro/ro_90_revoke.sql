-- SECURITY-TENANT-01 / rôle RO — révocation (fin de fenêtre, échec partiel, doute). Propriétaire de la base.
-- Idempotent : sans rôle, ne fait rien. Ordre fail-closed :
--   1. NOLOGIN (plus aucune nouvelle connexion) ;
--   2. coupure des sessions ouvertes AVANT suppression : une session déjà ouverte survit à DROP ROLE
--      (constaté sur PostgreSQL 16) ;
--      un propriétaire non superuser (cas Render probable) ne peut couper les sessions qu'avec les privilèges du
--      rôle : il se les accorde (ADMIN OPTION du créateur, PostgreSQL 16) via GRANT … WITH INHERIT TRUE, SET FALSE ;
--   3. retrait des droits de cette base, puis DROP ROLE. Si DROP ROLE échoue (droits dans une autre base),
--      le rôle reste NOLOGIN et sans session : exécuter ce fichier dans la base indiquée par l'erreur, puis le relancer ici.
-- Usage : psql -X -v ON_ERROR_STOP=1 -f ro_90_revoke.sql   (aucune identité requise : révoquer est toujours permis)
\set ON_ERROR_STOP on
\set QUIET on
SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'somafrik_audit_ro') AS role_exists,
       current_database() AS db, current_user AS me \gset
\if :role_exists
  ALTER ROLE somafrik_audit_ro NOLOGIN;
  SELECT pg_has_role(current_user, 'somafrik_audit_ro', 'USAGE') AS has_role_privs \gset
  \if :has_role_privs
  \else
    GRANT somafrik_audit_ro TO :"me" WITH INHERIT TRUE, SET FALSE;
  \endif
  SELECT count(*) FILTER (WHERE pg_terminate_backend(pid, 5000)) AS terminated
    FROM pg_stat_activity WHERE usename = 'somafrik_audit_ro' \gset
  SELECT count(*) > 0 AS still_connected FROM pg_stat_activity WHERE usename = 'somafrik_audit_ro' \gset
  \if :still_connected
    DO $e$ BEGIN RAISE EXCEPTION 'RO_REVOKE : des sessions du rôle restent ouvertes. Rôle NOLOGIN conservé. Relancer. STOP.'; END $e$;
  \endif
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM somafrik_audit_ro;
  REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM somafrik_audit_ro;
  REVOKE ALL ON SCHEMA public FROM somafrik_audit_ro;
  REVOKE ALL ON DATABASE :"db" FROM somafrik_audit_ro;
  -- Droits de niveau base accordés sur les AUTRES bases du cluster (révocables d'ici). Les droits sur des objets
  -- d'une autre base ne le sont pas : DROP ROLE échoue alors en nommant la base (voir l'en-tête).
  DO $e$ DECLARE r record; BEGIN
    FOR r IN SELECT d.datname FROM pg_database d
              WHERE d.datname <> current_database()
                AND EXISTS (SELECT 1 FROM aclexplode(d.datacl) a WHERE a.grantee = 'somafrik_audit_ro'::regrole) LOOP
      EXECUTE format('REVOKE ALL ON DATABASE %I FROM somafrik_audit_ro', r.datname);
      RAISE NOTICE 'RO_REVOKE : droits de base retirés sur %', r.datname;
    END LOOP;
  END $e$;
  \echo 'RO_REVOKE : sessions coupées =' :terminated
  DROP ROLE somafrik_audit_ro;
  \echo 'RO_REVOKED : rôle supprimé.'
\else
  \echo 'RO_ABSENT : aucun rôle somafrik_audit_ro, rien à révoquer.'
\endif
