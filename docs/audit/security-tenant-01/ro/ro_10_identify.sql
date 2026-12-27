-- SECURITY-TENANT-01 / rôle RO préproduction — étape 1 : identification formelle de la base (LECTURE SEULE).
-- Exécuté par le propriétaire de la base de préproduction, AVANT toute création.
--
-- Usage, depuis un shell (aucun secret en argument : mot de passe dans ~/.pgpass, connexion par ~/.pg_service.conf) :
--   psql -X -v ON_ERROR_STOP=1 -v expected_db="$EXPECTED_DB" -v expected_host="$EXPECTED_HOST" \
--        -v expected_fingerprint=identify -f ro_10_identify.sql
--   1) mode identify : affiche les signaux d'identité puis s'arrête (exit 3), sans rien créer ;
--   2) l'opérateur confirme base, hôte et nombre d'établissements par un canal indépendant (tableau de bord Render
--      du service de PRÉPRODUCTION, Superadmin de preprod.somafrik.app) et le CTO confirme l'empreinte dans #1178 ;
--   3) les étapes suivantes chargent ce fichier en premier avec -v expected_fingerprint=<empreinte confirmée>
--      (psql -f ro_10_identify.sql -f ro_20_create.sql …, même session) : identity_ok = t ou arrêt.
-- L'empreinte reprend la formule du gate LOT 0 (#1211) : le preflight LOT 0 exécuté plus tard par le rôle RO
-- doit afficher exactement la même empreinte (contre-vérification « même base »).
-- cluster_id (pg_control_system().system_identifier) identifie le cluster : il est inscrit dans le marqueur de
-- provenance du rôle (ro_20) et exigé par la révocation (ro_90). S'il est illisible (droit EXECUTE retiré), ce
-- fichier échoue : STOP, retour CTO.
\set ON_ERROR_STOP on
\set QUIET on
\pset pager off
\set identity_ok f
\if :{?expected_db}
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : -v expected_db=<nom de base> obligatoire.'; END $e$;
\endif
\if :{?expected_host}
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : -v expected_host=<hôte du tableau de bord Render> obligatoire.'; END $e$;
\endif
\if :{?expected_fingerprint}
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : -v expected_fingerprint=identify (étape 1) ou =<empreinte confirmée> obligatoire.'; END $e$;
\endif

SELECT current_database()                                              AS database,
       :'HOST'                                                         AS host,
       current_setting('server_version_num')::int / 10000              AS server_major,
       pg_is_in_recovery()                                             AS in_recovery,
       (SELECT count(*) FROM public.schools)                           AS schools_count,
       (SELECT min(created_at)::date FROM public.schools)              AS first_school_created_on,
       md5(concat_ws('|', current_database(),
                     current_setting('server_version_num')::int / 10000,
                     (SELECT count(*) FROM public.schools),
                     (SELECT min(created_at)::date FROM public.schools),
                     (SELECT string_agg(md5(id::text), ',' ORDER BY id) FROM public.schools))) AS fingerprint,
       (SELECT system_identifier::text FROM pg_control_system())     AS cluster_id,
       (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid,
       (SELECT rolcreaterole FROM pg_roles WHERE rolname = current_user) AS can_createrole,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)      AS is_superuser
\gset id_
\echo 'IDENTITÉ : database=' :id_database ' host=' :id_host ' server_major=' :id_server_major ' in_recovery=' :id_in_recovery
\echo 'IDENTITÉ : schools_count=' :id_schools_count ' first_school_created_on=' :id_first_school_created_on
\echo 'IDENTITÉ : fingerprint=' :id_fingerprint
\echo 'IDENTITÉ : cluster_id=' :id_cluster_id ' database_oid=' :id_database_oid
\echo 'OPÉRATEUR : createrole=' :id_can_createrole ' superuser=' :id_is_superuser

SELECT (:'id_database' = :'expected_db')                              AS db_ok,
       (lower(:'id_host') = lower(:'expected_host'))                  AS host_ok,
       (:'expected_fingerprint' = 'identify')                         AS identify_only,
       (:'expected_fingerprint' = :'id_fingerprint')                  AS fingerprint_ok,
       (:'id_in_recovery' = 'f')                                      AS primary_ok,
       (:'id_can_createrole' = 't' OR :'id_is_superuser' = 't')       AS createrole_ok
\gset chk_
\if :chk_db_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : base connectée différente de expected_db. STOP.'; END $e$;
\endif
\if :chk_host_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : hôte connecté différent de expected_host (mauvais endpoint ou URL interne/externe). STOP.'; END $e$;
\endif
\if :chk_primary_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : serveur en recovery (réplique) : la création doit viser la base primaire. STOP.'; END $e$;
\endif
\if :chk_createrole_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : l''utilisateur connecté n''a pas CREATEROLE. STOP, retour CTO (jamais le tableau de bord ni l''API Render).'; END $e$;
\endif
\if :chk_identify_only
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : étape 1 terminée, rien créé. Confirmer base, hôte et empreinte par un canal indépendant, puis relancer avec -v expected_fingerprint=<empreinte>.'; END $e$;
\endif
\if :chk_fingerprint_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'RO_IDENTIFY : empreinte différente de expected_fingerprint (mauvaise base, ou données modifiées depuis l''étape 1). STOP.'; END $e$;
\endif
\set identity_ok t
\echo 'RO_IDENTIFY_OK'
