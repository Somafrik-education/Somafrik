-- SECURITY-TENANT-01 — Précontrôle d'intégrité multi-tenant (LECTURE SEULE).
--
-- STATUT : GATE OBLIGATOIRE avant toute application de contrainte. Verdict STOP = arrêt, rapport, aucune réparation.
-- AUTORISATION : préproduction uniquement, sur GO CTO (#1178, 2026-12-08). Production : NO-GO sans autorisation spécifique.
--
-- Garanties du script :
--   * ON_ERROR_STOP ; transaction REPEATABLE READ READ ONLY ; aucun objet créé ;
--     statement_timeout, lock_timeout, idle_in_transaction_session_timeout ;
--   * search_path fixé (pg_catalog, <expected_schema>, pg_temp en dernier) ; les 8 tables doivent exister
--     dans <expected_schema> (défaut : public) ;
--   * row_security = off : si une politique RLS filtrerait les lignes visibles par ce compte, PostgreSQL lève une
--     erreur au lieu de renvoyer une visibilité partielle (comptages faussement nuls) ;
--   * identité d'environnement en DEUX TEMPS, au-delà du nom de base :
--       1) -v expected_fingerprint=identify : affiche les signaux d'identité (nom de base, version majeure,
--          nombre d'établissements, date du premier établissement, empreinte) puis s'arrête AVANT tout comptage ;
--          l'opérateur et le CTO confirment ces signaux par un canal indépendant (ex. nombre d'établissements
--          visible dans le Superadmin de https://preprod.somafrik.app) ;
--       2) -v expected_fingerprint=<empreinte confirmée> : exécution du gate ; refus si l'empreinte diffère ;
--   * refus si le compte est superuser, bypassrls, ou possède un droit INSERT / UPDATE / DELETE / TRUNCATE
--     sur l'une des tables auditées (exigence « compte lecture seule ») ;
--   * sorties anonymisées : comptages agrégés et définitions de schéma uniquement ; aucun identifiant de ligne,
--     aucun nom de rôle, de propriétaire ni contenu de commentaire (seulement des booléens), aucun hôte,
--     aucune URL, aucun secret.
--
-- Limites (à lire avant d'interpréter un GO) :
--   * photographie à l'instant T : une écriture postérieure peut créer un écart ; le gate doit être
--     rejoué immédiatement avant l'application, dans la même fenêtre de maintenance ;
--   * READ ONLY n'empêche pas les écritures concurrentes d'autres sessions ; les comptages ne prennent
--     aucun verrou de table (pas de LOCK) et ne bloquent donc pas l'application ;
--   * les orphelins ne peuvent exister que si une FK simple a été désactivée ou contournée
--     (session_replication_role = replica, triggers RI désactivés) : leur comptage le détecte ;
--   * BLOQUANT : triggers RI non actifs en mode origin (tgenabled R ou D, pas seulement D), FK sans
--     exactement 4 triggers RI, session_replication_role différent de origin (session, base ou rôle) ;
--   * l'empreinte lie l'étape 2 à la base vue à l'étape 1 ; elle ne prouve pas seule qu'il s'agit de la
--     préproduction : c'est la confirmation indépendante de l'étape 1 qui le fait ;
--   * le script ne vérifie que teacher_assignments, enrollments et leurs parents directs (H5 hors périmètre) ;
--   * les compteurs INFO (H3, H4, class_id NULL) ne bloquent pas le gate LOT 2/3 mais doivent être reportés.
--
-- Usage (le mot de passe vient de PGPASSWORD / .pgpass, jamais de la ligne de commande ni des logs) :
--   psql "host=<hôte> dbname=<base> user=<compte_lecture_seule> sslmode=require" -X -v ON_ERROR_STOP=1 \
--        -v expected_db=<base> [-v expected_schema=public] -v expected_fingerprint=identify -f preflight_cross_tenant_readonly.sql
--   puis la même commande avec -v expected_fingerprint=<empreinte confirmée>.
\set ON_ERROR_STOP on
\pset pager off
\set QUIET on

\if :{?expected_db}
\else
  \echo 'T01_PREFLIGHT : -v expected_db=<nom de la base> est obligatoire.'
  DO $e$ BEGIN RAISE EXCEPTION 'T01_PREFLIGHT : expected_db manquant.'; END $e$;
\endif
\if :{?expected_fingerprint}
\else
  \echo 'T01_PREFLIGHT : -v expected_fingerprint=identify (étape 1) ou =<empreinte> (étape 2) est obligatoire.'
  DO $e$ BEGIN RAISE EXCEPTION 'T01_PREFLIGHT : expected_fingerprint manquant.'; END $e$;
\endif
\if :{?expected_schema}
\else
  \set expected_schema public
\endif

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '2s';
SET LOCAL idle_in_transaction_session_timeout = '120s';
SET LOCAL application_name = 'security-tenant-01-preflight';
SET LOCAL row_security = off;
SELECT set_config('search_path', format('pg_catalog, %I, pg_temp', :'expected_schema'), true) AS search_path_set \gset
\set QUIET off

-- 1. Identité d'environnement, schéma et compte.
SELECT current_database() = :'expected_db' AS env_ok,
       (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = :'expected_schema' AND c.relkind IN ('r', 'p')
           AND c.relname IN ('teacher_assignments', 'enrollments', 'classes', 'subjects', 'teachers', 'students', 'academic_years', 'schools')) = 8
         AS schema_ok \gset
\if :env_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'T01_PREFLIGHT : base courante différente de expected_db. STOP.'; END $e$;
\endif
\if :schema_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'T01_PREFLIGHT : les 8 tables attendues ne sont pas toutes dans expected_schema. STOP.'; END $e$;
\endif

SELECT NOT (r.rolsuper OR r.rolbypassrls)
       AND NOT EXISTS (
         SELECT 1
           FROM unnest(ARRAY['teacher_assignments', 'enrollments', 'classes', 'subjects', 'teachers', 'students', 'academic_years', 'schools']) AS t(name)
          CROSS JOIN unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p(priv)
          WHERE has_table_privilege(current_user, format('%I.%I', :'expected_schema', t.name), p.priv))
       AS role_read_only
  FROM pg_roles r WHERE r.rolname = current_user \gset
\echo 'role_read_only =' :role_read_only
\if :role_read_only
\else
  DO $e$ BEGIN RAISE EXCEPTION 'T01_PREFLIGHT : le compte n''est pas en lecture seule (superuser, bypassrls ou droit d''écriture). STOP.'; END $e$;
\endif

-- Signaux d'identité (anonymes). L'empreinte agrège des hachages, jamais de code en clair.
SELECT current_database()                                         AS database,
       current_setting('server_version_num')::int / 10000         AS server_major,
       pg_is_in_recovery()                                        AS in_recovery,
       current_setting('transaction_read_only')                   AS tx_read_only,
       current_setting('row_security')                            AS row_security,
       (SELECT count(*) FROM schools)                             AS schools_count,
       (SELECT min(created_at)::date FROM schools)                AS first_school_created_on,
       md5(concat_ws('|', current_database(),
                     current_setting('server_version_num')::int / 10000,
                     (SELECT count(*) FROM schools),
                     (SELECT min(created_at)::date FROM schools),
                     (SELECT string_agg(md5(id::text), ',' ORDER BY id) FROM schools)))
                                                                  AS fingerprint,
       now()                                                      AS snapshot_at
\gset id_
\echo 'IDENTITÉ : database=' :id_database ' server_major=' :id_server_major ' in_recovery=' :id_in_recovery ' tx_read_only=' :id_tx_read_only ' row_security=' :id_row_security
\echo 'IDENTITÉ : schools_count=' :id_schools_count ' first_school_created_on=' :id_first_school_created_on ' snapshot_at=' :id_snapshot_at
\echo 'IDENTITÉ : fingerprint=' :id_fingerprint
SELECT (:'expected_fingerprint' = 'identify') AS identify_only, (:'expected_fingerprint' = :'id_fingerprint') AS fingerprint_ok \gset
\if :identify_only
  DO $e$ BEGIN RAISE EXCEPTION 'T01_PREFLIGHT : étape 1 (identify) terminée — confirmer les signaux d''identité par un canal indépendant, puis relancer avec -v expected_fingerprint=<empreinte>. Aucun comptage exécuté.'; END $e$;
\endif
\if :fingerprint_ok
\else
  DO $e$ BEGIN RAISE EXCEPTION 'T01_PREFLIGHT : empreinte différente de expected_fingerprint (mauvaise base ou données modifiées depuis l''étape 1). STOP.'; END $e$;
\endif

-- RLS : état par table (booléens). row_security = off ferait échouer toute lecture filtrée par une politique.
SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS rls_forced,
       (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = :'expected_schema'
   AND c.relname IN ('teacher_assignments', 'enrollments', 'classes', 'subjects', 'teachers', 'students', 'academic_years', 'schools')
 ORDER BY 1;

-- 2. Comptages agrégés. kind = BLOQUANT (gate LOT 2/3) ou INFO (à reporter, non bloquant).
-- Aucun objet n'est créé (READ ONLY interdit CREATE, y compris TEMP) : la même CTE est évaluée
-- pour l'affichage puis pour le verdict, dans le même instantané REPEATABLE READ.
WITH t01_checks (check_id, kind, rows) AS (
-- teacher_assignments : NULL
SELECT 'TA_null_school_id',  'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE school_id IS NULL UNION ALL
SELECT 'TA_null_teacher_id', 'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE teacher_id IS NULL UNION ALL
SELECT 'TA_null_class_id',   'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE class_id IS NULL UNION ALL
SELECT 'TA_null_subject_id', 'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE subject_id IS NULL UNION ALL
SELECT 'TA_null_year_id',    'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE academic_year_id IS NULL UNION ALL
-- teacher_assignments : orphelins (parent absent)
SELECT 'TA_orphan_school',  'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM schools x WHERE x.id = ta.school_id) UNION ALL
SELECT 'TA_orphan_teacher', 'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM teachers x WHERE x.id = ta.teacher_id) UNION ALL
SELECT 'TA_orphan_class',   'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM classes x WHERE x.id = ta.class_id) UNION ALL
SELECT 'TA_orphan_subject', 'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM subjects x WHERE x.id = ta.subject_id) UNION ALL
SELECT 'TA_orphan_year',    'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM academic_years x WHERE x.id = ta.academic_year_id) UNION ALL
-- teacher_assignments : inter-établissements
SELECT 'TA_class_other_school',   'BLOQUANT', COUNT(*) FROM teacher_assignments ta JOIN classes c        ON c.id = ta.class_id         WHERE c.school_id IS DISTINCT FROM ta.school_id UNION ALL
SELECT 'TA_subject_other_school', 'BLOQUANT', COUNT(*) FROM teacher_assignments ta JOIN subjects s       ON s.id = ta.subject_id       WHERE s.school_id IS DISTINCT FROM ta.school_id UNION ALL
SELECT 'TA_teacher_other_school', 'BLOQUANT', COUNT(*) FROM teacher_assignments ta JOIN teachers t       ON t.id = ta.teacher_id       WHERE t.school_id IS DISTINCT FROM ta.school_id UNION ALL
SELECT 'TA_year_other_school',    'BLOQUANT', COUNT(*) FROM teacher_assignments ta JOIN academic_years y ON y.id = ta.academic_year_id WHERE y.school_id IS DISTINCT FROM ta.school_id UNION ALL
-- teacher_assignments : information
SELECT 'TA_info_year_differs_from_class_year_H3', 'INFO', COUNT(*) FROM teacher_assignments ta JOIN classes c ON c.id = ta.class_id WHERE c.academic_year_id IS DISTINCT FROM ta.academic_year_id UNION ALL
SELECT 'TA_info_total', 'INFO', COUNT(*) FROM teacher_assignments UNION ALL
SELECT 'TA_info_active', 'INFO', COUNT(*) FROM teacher_assignments WHERE COALESCE(status, 'active') = 'active' UNION ALL
-- enrollments : NULL
SELECT 'EN_null_school_id',  'BLOQUANT', COUNT(*) FROM enrollments WHERE school_id IS NULL UNION ALL
SELECT 'EN_null_student_id', 'BLOQUANT', COUNT(*) FROM enrollments WHERE student_id IS NULL UNION ALL
SELECT 'EN_null_year_id',    'BLOQUANT', COUNT(*) FROM enrollments WHERE academic_year_id IS NULL UNION ALL
SELECT 'EN_info_null_class_id', 'INFO', COUNT(*) FROM enrollments WHERE class_id IS NULL UNION ALL
-- enrollments : orphelins
SELECT 'EN_orphan_school',  'BLOQUANT', COUNT(*) FROM enrollments e WHERE NOT EXISTS (SELECT 1 FROM schools x WHERE x.id = e.school_id) UNION ALL
SELECT 'EN_orphan_student', 'BLOQUANT', COUNT(*) FROM enrollments e WHERE NOT EXISTS (SELECT 1 FROM students x WHERE x.id = e.student_id) UNION ALL
SELECT 'EN_orphan_class',   'BLOQUANT', COUNT(*) FROM enrollments e WHERE e.class_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM classes x WHERE x.id = e.class_id) UNION ALL
SELECT 'EN_orphan_year',    'BLOQUANT', COUNT(*) FROM enrollments e WHERE NOT EXISTS (SELECT 1 FROM academic_years x WHERE x.id = e.academic_year_id) UNION ALL
-- enrollments : inter-établissements
SELECT 'EN_class_other_school',   'BLOQUANT', COUNT(*) FROM enrollments e JOIN classes c        ON c.id = e.class_id         WHERE c.school_id IS DISTINCT FROM e.school_id UNION ALL
SELECT 'EN_student_other_school', 'BLOQUANT', COUNT(*) FROM enrollments e JOIN students s       ON s.id = e.student_id       WHERE s.school_id IS DISTINCT FROM e.school_id UNION ALL
SELECT 'EN_year_other_school',    'BLOQUANT', COUNT(*) FROM enrollments e JOIN academic_years y ON y.id = e.academic_year_id WHERE y.school_id IS DISTINCT FROM e.school_id UNION ALL
-- enrollments : information
SELECT 'EN_info_year_differs_from_class_year_H3', 'INFO', COUNT(*) FROM enrollments e JOIN classes c ON c.id = e.class_id WHERE c.academic_year_id IS DISTINCT FROM e.academic_year_id UNION ALL
SELECT 'EN_info_total', 'INFO', COUNT(*) FROM enrollments UNION ALL
-- parents : NULL school_id (cible des FK composites)
SELECT 'PARENT_null_school_classes',        'BLOQUANT', COUNT(*) FROM classes        WHERE school_id IS NULL UNION ALL
SELECT 'PARENT_null_school_subjects',       'BLOQUANT', COUNT(*) FROM subjects       WHERE school_id IS NULL UNION ALL
SELECT 'PARENT_null_school_teachers',       'BLOQUANT', COUNT(*) FROM teachers       WHERE school_id IS NULL UNION ALL
SELECT 'PARENT_null_school_students',       'BLOQUANT', COUNT(*) FROM students       WHERE school_id IS NULL UNION ALL
SELECT 'PARENT_null_school_academic_years', 'BLOQUANT', COUNT(*) FROM academic_years WHERE school_id IS NULL UNION ALL
-- classes → année (H4, lot distinct)
SELECT 'CLS_info_year_other_school_H4', 'INFO', COUNT(*) FROM classes c JOIN academic_years y ON y.id = c.academic_year_id WHERE y.school_id IS DISTINCT FROM c.school_id UNION ALL
SELECT 'CLS_info_orphan_year_H4',       'INFO', COUNT(*) FROM classes c WHERE NOT EXISTS (SELECT 1 FROM academic_years y WHERE y.id = c.academic_year_id) UNION ALL
-- intégrité des FK simples existantes (orphelins possibles si désactivées)
SELECT 'FK_existing_not_validated', 'BLOQUANT', COUNT(*) FROM pg_constraint
  WHERE contype = 'f' AND NOT convalidated
    AND conrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass) UNION ALL
-- Triggers RI : actifs en mode origin uniquement si tgenabled IN ('O','A') ; 'R' (replica seul) ou 'D' => FK non appliquée.
SELECT 'FK_ri_triggers_not_origin', 'BLOQUANT', COUNT(*) FROM pg_trigger t JOIN pg_constraint c ON c.oid = t.tgconstraint
  WHERE c.contype = 'f' AND t.tgenabled NOT IN ('O', 'A')
    AND t.tgrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass, 'classes'::regclass, 'subjects'::regclass,
                      'teachers'::regclass, 'students'::regclass, 'academic_years'::regclass) UNION ALL
-- Chaque FK touchant ces tables doit porter exactement 4 triggers RI (2 enfant, 2 parent).
SELECT 'FK_ri_triggers_count_mismatch', 'BLOQUANT', COUNT(*) FROM pg_constraint c
  WHERE c.contype = 'f'
    AND (c.conrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass)
         OR c.confrelid IN ('classes'::regclass, 'subjects'::regclass, 'teachers'::regclass, 'students'::regclass, 'academic_years'::regclass))
    AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint = c.oid) <> 4 UNION ALL
-- session_replication_role : origin dans la session ET aucun forçage ALTER DATABASE/ROLE ... SET.
SELECT 'ENV_session_replication_role_not_origin', 'BLOQUANT',
       (current_setting('session_replication_role') <> 'origin')::int
       + (SELECT count(*) FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS cfg(v)
           WHERE s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
             AND cfg.v LIKE 'session\_replication\_role=%' ESCAPE '\' AND cfg.v <> 'session_replication_role=origin')
)
SELECT kind, check_id, rows FROM t01_checks ORDER BY kind, check_id;


-- 3. Définitions exactes des objets (schéma seulement).
SELECT c.conrelid::regclass::text AS table_name, c.conname, c.contype, c.convalidated, c.condeferrable, c.condeferred,
       c.confmatchtype, c.confupdtype, c.confdeltype,
       obj_description(c.oid, 'pg_constraint') IS NOT NULL AS has_comment,
       COALESCE(obj_description(c.oid, 'pg_constraint') LIKE 'security-tenant-01:%', FALSE) AS t01_marker,
       pg_get_constraintdef(c.oid) AS definition
  FROM pg_constraint c
 WHERE c.conrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass, 'classes'::regclass, 'subjects'::regclass,
                      'teachers'::regclass, 'students'::regclass, 'academic_years'::regclass)
   AND c.contype IN ('p', 'u', 'f', 'x')
 ORDER BY 1, 2;

SELECT i.indrelid::regclass::text AS table_name, ic.relname AS index_name, i.indisunique, i.indisprimary,
       i.indisvalid, i.indisready, i.indislive,
       obj_description(i.indexrelid, 'pg_class') IS NOT NULL AS has_comment,
       COALESCE(obj_description(i.indexrelid, 'pg_class') LIKE 'security-tenant-01:%', FALSE) AS t01_marker,
       pg_get_indexdef(i.indexrelid) AS definition
  FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
 WHERE i.indrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass, 'classes'::regclass, 'subjects'::regclass,
                      'teachers'::regclass, 'students'::regclass, 'academic_years'::regclass)
 ORDER BY 1, 2;

SELECT tgrelid::regclass::text AS table_name, tgname, tgenabled, pg_get_triggerdef(oid) AS definition
  FROM pg_trigger
 WHERE NOT tgisinternal
   AND tgrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass, 'classes'::regclass, 'subjects'::regclass,
                   'teachers'::regclass, 'students'::regclass, 'academic_years'::regclass)
 ORDER BY 1, 2;

-- 4. Homonymes : noms réservés pour la conception LOT 1 (tout objet existant portant ce nom doit être analysé).
SELECT n.name AS reserved_name,
       (SELECT string_agg(format('relkind=%s, même schéma=%s', cl.relkind, ns.nspname = :'expected_schema'), '; ')
          FROM pg_class cl JOIN pg_namespace ns ON ns.oid = cl.relnamespace WHERE cl.relname = n.name) AS existing_relation,
       (SELECT string_agg(format('%s : %s', co.conrelid::regclass, pg_get_constraintdef(co.oid)), ', ')
          FROM pg_constraint co WHERE co.conname = n.name) AS existing_constraint
  FROM unnest(ARRAY[
    'uq_classes_school_id_id', 'uq_teachers_school_id_id', 'uq_academic_years_school_id_id',
    'uq_subjects_school_id_id', 'students_school_id_id_uidx',
    'teacher_assignments_class_tenant_fk', 'teacher_assignments_subject_tenant_fk',
    'teacher_assignments_teacher_tenant_fk', 'teacher_assignments_academic_year_tenant_fk',
    'enrollments_class_tenant_fk', 'enrollments_student_tenant_fk', 'enrollments_academic_year_tenant_fk'
  ]) AS n(name)
 ORDER BY 1;

-- 5. Volumes (estimation de durée des verrous ; agrégats).
SELECT c.relname AS table_name, c.reltuples::BIGINT AS estimated_rows,
       pg_size_pretty(pg_total_relation_size(c.oid)) AS total_size
  FROM pg_class c
 WHERE c.oid IN ('teacher_assignments'::regclass, 'enrollments'::regclass, 'classes'::regclass, 'subjects'::regclass,
                 'teachers'::regclass, 'students'::regclass, 'academic_years'::regclass)
 ORDER BY 1;

-- 6. Verdict du gate.
WITH t01_checks (check_id, kind, rows) AS (
-- teacher_assignments : NULL
SELECT 'TA_null_school_id',  'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE school_id IS NULL UNION ALL
SELECT 'TA_null_teacher_id', 'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE teacher_id IS NULL UNION ALL
SELECT 'TA_null_class_id',   'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE class_id IS NULL UNION ALL
SELECT 'TA_null_subject_id', 'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE subject_id IS NULL UNION ALL
SELECT 'TA_null_year_id',    'BLOQUANT', COUNT(*) FROM teacher_assignments WHERE academic_year_id IS NULL UNION ALL
-- teacher_assignments : orphelins (parent absent)
SELECT 'TA_orphan_school',  'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM schools x WHERE x.id = ta.school_id) UNION ALL
SELECT 'TA_orphan_teacher', 'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM teachers x WHERE x.id = ta.teacher_id) UNION ALL
SELECT 'TA_orphan_class',   'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM classes x WHERE x.id = ta.class_id) UNION ALL
SELECT 'TA_orphan_subject', 'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM subjects x WHERE x.id = ta.subject_id) UNION ALL
SELECT 'TA_orphan_year',    'BLOQUANT', COUNT(*) FROM teacher_assignments ta WHERE NOT EXISTS (SELECT 1 FROM academic_years x WHERE x.id = ta.academic_year_id) UNION ALL
-- teacher_assignments : inter-établissements
SELECT 'TA_class_other_school',   'BLOQUANT', COUNT(*) FROM teacher_assignments ta JOIN classes c        ON c.id = ta.class_id         WHERE c.school_id IS DISTINCT FROM ta.school_id UNION ALL
SELECT 'TA_subject_other_school', 'BLOQUANT', COUNT(*) FROM teacher_assignments ta JOIN subjects s       ON s.id = ta.subject_id       WHERE s.school_id IS DISTINCT FROM ta.school_id UNION ALL
SELECT 'TA_teacher_other_school', 'BLOQUANT', COUNT(*) FROM teacher_assignments ta JOIN teachers t       ON t.id = ta.teacher_id       WHERE t.school_id IS DISTINCT FROM ta.school_id UNION ALL
SELECT 'TA_year_other_school',    'BLOQUANT', COUNT(*) FROM teacher_assignments ta JOIN academic_years y ON y.id = ta.academic_year_id WHERE y.school_id IS DISTINCT FROM ta.school_id UNION ALL
-- teacher_assignments : information
SELECT 'TA_info_year_differs_from_class_year_H3', 'INFO', COUNT(*) FROM teacher_assignments ta JOIN classes c ON c.id = ta.class_id WHERE c.academic_year_id IS DISTINCT FROM ta.academic_year_id UNION ALL
SELECT 'TA_info_total', 'INFO', COUNT(*) FROM teacher_assignments UNION ALL
SELECT 'TA_info_active', 'INFO', COUNT(*) FROM teacher_assignments WHERE COALESCE(status, 'active') = 'active' UNION ALL
-- enrollments : NULL
SELECT 'EN_null_school_id',  'BLOQUANT', COUNT(*) FROM enrollments WHERE school_id IS NULL UNION ALL
SELECT 'EN_null_student_id', 'BLOQUANT', COUNT(*) FROM enrollments WHERE student_id IS NULL UNION ALL
SELECT 'EN_null_year_id',    'BLOQUANT', COUNT(*) FROM enrollments WHERE academic_year_id IS NULL UNION ALL
SELECT 'EN_info_null_class_id', 'INFO', COUNT(*) FROM enrollments WHERE class_id IS NULL UNION ALL
-- enrollments : orphelins
SELECT 'EN_orphan_school',  'BLOQUANT', COUNT(*) FROM enrollments e WHERE NOT EXISTS (SELECT 1 FROM schools x WHERE x.id = e.school_id) UNION ALL
SELECT 'EN_orphan_student', 'BLOQUANT', COUNT(*) FROM enrollments e WHERE NOT EXISTS (SELECT 1 FROM students x WHERE x.id = e.student_id) UNION ALL
SELECT 'EN_orphan_class',   'BLOQUANT', COUNT(*) FROM enrollments e WHERE e.class_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM classes x WHERE x.id = e.class_id) UNION ALL
SELECT 'EN_orphan_year',    'BLOQUANT', COUNT(*) FROM enrollments e WHERE NOT EXISTS (SELECT 1 FROM academic_years x WHERE x.id = e.academic_year_id) UNION ALL
-- enrollments : inter-établissements
SELECT 'EN_class_other_school',   'BLOQUANT', COUNT(*) FROM enrollments e JOIN classes c        ON c.id = e.class_id         WHERE c.school_id IS DISTINCT FROM e.school_id UNION ALL
SELECT 'EN_student_other_school', 'BLOQUANT', COUNT(*) FROM enrollments e JOIN students s       ON s.id = e.student_id       WHERE s.school_id IS DISTINCT FROM e.school_id UNION ALL
SELECT 'EN_year_other_school',    'BLOQUANT', COUNT(*) FROM enrollments e JOIN academic_years y ON y.id = e.academic_year_id WHERE y.school_id IS DISTINCT FROM e.school_id UNION ALL
-- enrollments : information
SELECT 'EN_info_year_differs_from_class_year_H3', 'INFO', COUNT(*) FROM enrollments e JOIN classes c ON c.id = e.class_id WHERE c.academic_year_id IS DISTINCT FROM e.academic_year_id UNION ALL
SELECT 'EN_info_total', 'INFO', COUNT(*) FROM enrollments UNION ALL
-- parents : NULL school_id (cible des FK composites)
SELECT 'PARENT_null_school_classes',        'BLOQUANT', COUNT(*) FROM classes        WHERE school_id IS NULL UNION ALL
SELECT 'PARENT_null_school_subjects',       'BLOQUANT', COUNT(*) FROM subjects       WHERE school_id IS NULL UNION ALL
SELECT 'PARENT_null_school_teachers',       'BLOQUANT', COUNT(*) FROM teachers       WHERE school_id IS NULL UNION ALL
SELECT 'PARENT_null_school_students',       'BLOQUANT', COUNT(*) FROM students       WHERE school_id IS NULL UNION ALL
SELECT 'PARENT_null_school_academic_years', 'BLOQUANT', COUNT(*) FROM academic_years WHERE school_id IS NULL UNION ALL
-- classes → année (H4, lot distinct)
SELECT 'CLS_info_year_other_school_H4', 'INFO', COUNT(*) FROM classes c JOIN academic_years y ON y.id = c.academic_year_id WHERE y.school_id IS DISTINCT FROM c.school_id UNION ALL
SELECT 'CLS_info_orphan_year_H4',       'INFO', COUNT(*) FROM classes c WHERE NOT EXISTS (SELECT 1 FROM academic_years y WHERE y.id = c.academic_year_id) UNION ALL
-- intégrité des FK simples existantes (orphelins possibles si désactivées)
SELECT 'FK_existing_not_validated', 'BLOQUANT', COUNT(*) FROM pg_constraint
  WHERE contype = 'f' AND NOT convalidated
    AND conrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass) UNION ALL
-- Triggers RI : actifs en mode origin uniquement si tgenabled IN ('O','A') ; 'R' (replica seul) ou 'D' => FK non appliquée.
SELECT 'FK_ri_triggers_not_origin', 'BLOQUANT', COUNT(*) FROM pg_trigger t JOIN pg_constraint c ON c.oid = t.tgconstraint
  WHERE c.contype = 'f' AND t.tgenabled NOT IN ('O', 'A')
    AND t.tgrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass, 'classes'::regclass, 'subjects'::regclass,
                      'teachers'::regclass, 'students'::regclass, 'academic_years'::regclass) UNION ALL
-- Chaque FK touchant ces tables doit porter exactement 4 triggers RI (2 enfant, 2 parent).
SELECT 'FK_ri_triggers_count_mismatch', 'BLOQUANT', COUNT(*) FROM pg_constraint c
  WHERE c.contype = 'f'
    AND (c.conrelid IN ('teacher_assignments'::regclass, 'enrollments'::regclass)
         OR c.confrelid IN ('classes'::regclass, 'subjects'::regclass, 'teachers'::regclass, 'students'::regclass, 'academic_years'::regclass))
    AND (SELECT count(*) FROM pg_trigger t WHERE t.tgconstraint = c.oid) <> 4 UNION ALL
-- session_replication_role : origin dans la session ET aucun forçage ALTER DATABASE/ROLE ... SET.
SELECT 'ENV_session_replication_role_not_origin', 'BLOQUANT',
       (current_setting('session_replication_role') <> 'origin')::int
       + (SELECT count(*) FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) AS cfg(v)
           WHERE s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
             AND cfg.v LIKE 'session\_replication\_role=%' ESCAPE '\' AND cfg.v <> 'session_replication_role=origin')
)
SELECT COALESCE(SUM(rows) FILTER (WHERE kind = 'BLOQUANT'), 0) AS blocking_rows,
       COALESCE(SUM(rows) FILTER (WHERE kind = 'INFO' AND check_id IN (
         -- Liste EXPLICITE des compteurs d'anomalie H3/H4 (aucun motif LIKE dépendant de standard_conforming_strings).
         'TA_info_year_differs_from_class_year_H3', 'EN_info_year_differs_from_class_year_H3',
         'CLS_info_year_other_school_H4', 'CLS_info_orphan_year_H4')), 0) AS info_anomaly_rows
  FROM t01_checks \gset
SELECT CASE WHEN :blocking_rows = 0 THEN 'GO' ELSE 'STOP' END AS t01_verdict \gset
\echo 'SECURITY-TENANT-01 PREFLIGHT VERDICT =' :t01_verdict ' (blocking_rows =' :blocking_rows ', info_anomaly_rows =' :info_anomaly_rows ')'
SELECT (:'t01_verdict' = 'GO') AS t01_go \gset
\if :t01_go
\else
  -- STOP : code de sortie non nul, aucune réparation, rapport au CTO.
  DO $e$ BEGIN RAISE EXCEPTION 'T01_PREFLIGHT : VERDICT STOP — écart bloquant non nul. Aucune réparation automatique.'; END $e$;
\endif

ROLLBACK;
