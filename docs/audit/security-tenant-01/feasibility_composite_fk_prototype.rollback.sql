-- SECURITY-TENANT-01 / LOT 0 — Retour arrière du PROTOTYPE (clone jetable local uniquement).
-- Supprime uniquement les contraintes et index portant le marqueur 'security-tenant-01:lot0-prototype'.
-- Aucune donnée n'est lue, modifiée ni supprimée.
\set ON_ERROR_STOP on
-- Garde locale explicite : base jetable somafrik_tenant01_* et serveur loopback / socket Unix uniquement.
SELECT (current_database() ~ '^somafrik_tenant01_[a-z0-9_]+$'
        AND (inet_server_addr() IS NULL OR host(inet_server_addr()) IN ('127.0.0.1', '::1'))) AS t01_local_ok \gset
\if :t01_local_ok
\else
  DO $guard$ BEGIN RAISE EXCEPTION 'T01_GUARD : refus, base non jetable (somafrik_tenant01_*) ou serveur non local.'; END $guard$;
\endif

BEGIN;
SET LOCAL lock_timeout = '5s';
DO $rb$
DECLARE
  rec RECORD;
  marker CONSTANT TEXT := 'security-tenant-01:lot0-prototype';
BEGIN
  FOR rec IN
    SELECT c.conrelid::regclass AS tbl, c.conname
      FROM pg_constraint c
     WHERE c.conname LIKE 't01p\_%' AND obj_description(c.oid, 'pg_constraint') = marker
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', rec.tbl, rec.conname);
    RAISE NOTICE 'supprimé : contrainte %.%', rec.tbl, rec.conname;
  END LOOP;
  FOR rec IN
    SELECT i.indexrelid::regclass AS idx
      FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
     WHERE ic.relname LIKE 't01p\_%' AND obj_description(i.indexrelid, 'pg_class') = marker
  LOOP
    EXECUTE format('DROP INDEX %s', rec.idx);
    RAISE NOTICE 'supprimé : index %', rec.idx;
  END LOOP;
END
$rb$;
COMMIT;
