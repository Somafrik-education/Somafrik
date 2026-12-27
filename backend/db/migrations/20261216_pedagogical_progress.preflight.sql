-- PEDAGO-PROGRESSION-01 / PR 1 — préflight NON DESTRUCTIF de 20261216_pedagogical_progress.sql.
--
-- Lecture seule : transaction READ ONLY terminée par ROLLBACK. Aucune écriture, aucun DDL.
--
--   psql "$PREPROD_DATABASE_URL" -X -v ON_ERROR_STOP=1 \
--        -f backend/db/migrations/20261216_pedagogical_progress.preflight.sql
--
-- Une ligne par contrôle (check, status, detail). GO : conforme ; NO-GO : bloquant.

\set QUIET on
\pset pager off
\set QUIET off

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';

WITH checks AS (
  SELECT 'P1 PostgreSQL >= 13 (gen_random_uuid natif)' AS check_name,
         CASE WHEN current_setting('server_version_num')::int >= 130000 THEN 'GO' ELSE 'NO-GO' END AS status,
         current_setting('server_version') AS detail
  UNION ALL
  SELECT 'P2 tables parentes présentes',
         CASE WHEN to_regclass('public.schools') IS NOT NULL
                AND to_regclass('public.classes') IS NOT NULL
                AND to_regclass('public.academic_years') IS NOT NULL
                AND to_regclass('public.subjects') IS NOT NULL
                AND to_regclass('public.school_courses') IS NOT NULL
                AND to_regclass('public.school_settings') IS NOT NULL
                AND to_regclass('public.users') IS NOT NULL
              THEN 'GO' ELSE 'NO-GO' END,
         'schools, classes, academic_years, subjects, school_courses, school_settings, users'
  UNION ALL
  SELECT 'P3 aucun objet homonyme étranger au module',
         CASE WHEN NOT EXISTS (
           SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname LIKE 'pedago\_%' AND c.relkind NOT IN ('r', 'i')
         ) THEN 'GO' ELSE 'NO-GO' END,
         'objets public.pedago_* qui ne sont ni tables ni index'
  UNION ALL
  SELECT 'P4 état du module (information)',
         'GO',
         CASE WHEN to_regclass('public.pedago_chapters') IS NULL THEN 'première application'
              ELSE 'tables présentes : la migration est idempotente' END
  UNION ALL
  SELECT 'P5 cours canoniques rattachés à une classe du même établissement',
         CASE WHEN NOT EXISTS (
           SELECT 1 FROM school_courses sc JOIN classes c ON c.id = sc.class_id
            WHERE sc.school_id <> c.school_id
         ) THEN 'GO' ELSE 'NO-GO' END,
         'school_courses.school_id = classes.school_id (sinon aucun programme créable pour ces cours)'
)
SELECT check_name, status, detail FROM checks
UNION ALL
SELECT 'VERDICT',
       CASE WHEN EXISTS (SELECT 1 FROM checks WHERE status = 'NO-GO') THEN 'NO-GO' ELSE 'GO' END,
       '';

ROLLBACK;
