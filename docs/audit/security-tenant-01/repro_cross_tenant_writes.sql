-- SECURITY-TENANT-01 / LOT 0 — Reproduction des écritures inter-établissements.
--
-- PORTÉE : base JETABLE locale uniquement, initialisée par repository.init().
-- GARDE  : le script refuse de s'exécuter si la base ne s'appelle pas somafrik_tenant01_*
--          ou si le serveur n'est pas joint en loopback / socket Unix.
-- EFFET  : une seule transaction terminée par ROLLBACK. Chaque cas négatif est en plus exécuté
--          dans un sous-bloc systématiquement annulé : les cas sont indépendants et rien n'est conservé.
-- SORTIE : pour chaque cas, accepted / SQLSTATE / contrainte / message.
--
-- Usage :
--   psql -X -v ON_ERROR_STOP=1 -v expect=baseline -f repro_cross_tenant_writes.sql somafrik_tenant01_<suffixe>
--   expect = baseline (develop sans contrainte) | fk (avec FK composites) | none (pas d'assertion)
\set ON_ERROR_STOP on
\pset pager off
\if :{?expect}
\else
  \set expect none
\endif

-- Garde locale explicite.
SELECT (current_database() ~ '^somafrik_tenant01_[a-z0-9_]+$'
        AND (inet_server_addr() IS NULL OR host(inet_server_addr()) IN ('127.0.0.1', '::1'))) AS t01_local_ok \gset
\if :t01_local_ok
\else
  DO $guard$ BEGIN RAISE EXCEPTION 'T01_GUARD : refus, base non jetable (somafrik_tenant01_*) ou serveur non local.'; END $guard$;
\endif

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Fixtures : A = premier établissement qui possède au moins un élève ; B = un autre établissement.
SELECT s.id AS school_a FROM schools s
 WHERE EXISTS (SELECT 1 FROM students st WHERE st.school_id = s.id)
 ORDER BY s.school_code LIMIT 1 \gset
SELECT id AS school_b FROM schools WHERE id <> :'school_a' ORDER BY school_code LIMIT 1 \gset
SELECT id AS student_a FROM students WHERE school_id = :'school_a' ORDER BY id LIMIT 1 \gset

INSERT INTO academic_years (school_id, name, status) VALUES (:'school_a', 'T01-AUDIT-A',  'open') RETURNING id AS ay_a  \gset
INSERT INTO academic_years (school_id, name, status) VALUES (:'school_a', 'T01-AUDIT-A2', 'open') RETURNING id AS ay_a2 \gset
INSERT INTO academic_years (school_id, name, status) VALUES (:'school_b', 'T01-AUDIT-B',  'open') RETURNING id AS ay_b  \gset
INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES (:'school_a', :'ay_a', 'T01-CLS-A', 'T01 classe A') RETURNING id AS class_a \gset
INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES (:'school_b', :'ay_b', 'T01-CLS-B', 'T01 classe B') RETURNING id AS class_b \gset
INSERT INTO subjects (school_id, subject_code, name) VALUES (:'school_a', 'T01-SUB-A', 'T01 matière A') RETURNING id AS subject_a \gset
INSERT INTO subjects (school_id, subject_code, name) VALUES (:'school_b', 'T01-SUB-B', 'T01 matière B') RETURNING id AS subject_b \gset
INSERT INTO teachers (school_id, teacher_code) VALUES (:'school_a', 'T01-TEA-A') RETURNING id AS teacher_a \gset
INSERT INTO teachers (school_id, teacher_code) VALUES (:'school_b', 'T01-TEA-B') RETURNING id AS teacher_b \gset

CREATE TEMP TABLE t01_results (
  ord SERIAL, case_id TEXT PRIMARY KEY, description TEXT,
  accepted BOOLEAN, row_count INTEGER, sqlstate TEXT, constraint_name TEXT, message TEXT
) ON COMMIT DROP;

-- Exécute stmt ; keep = FALSE → l'effet est toujours annulé (SQLSTATE interne ZT001).
CREATE FUNCTION pg_temp.t01_try(p_case TEXT, p_descr TEXT, p_stmt TEXT, p_keep BOOLEAN DEFAULT FALSE)
RETURNS VOID LANGUAGE plpgsql AS $fn$
DECLARE
  n INTEGER;
  st TEXT; msg TEXT; con TEXT;
BEGIN
  BEGIN
    EXECUTE p_stmt;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF p_keep THEN
      INSERT INTO t01_results (case_id, description, accepted, row_count, sqlstate)
      VALUES (p_case, p_descr, n > 0, n, '00000');
      RETURN;
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'ZT001', MESSAGE = n::TEXT;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, msg = MESSAGE_TEXT, con = CONSTRAINT_NAME;
    IF st = 'ZT001' THEN
      INSERT INTO t01_results (case_id, description, accepted, row_count, sqlstate)
      VALUES (p_case, p_descr, msg::INTEGER > 0, msg::INTEGER, '00000');
    ELSE
      INSERT INTO t01_results (case_id, description, accepted, row_count, sqlstate, constraint_name, message)
      VALUES (p_case, p_descr, FALSE, 0, st, NULLIF(con, ''), left(msg, 140));
    END IF;
  END;
END
$fn$;

-- Témoins légitimes, conservés dans la transaction (base des cas UPDATE / UPSERT).
SELECT pg_temp.t01_try('TA-OK', 'affectation cohérente A/A/A/A',
  format('INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id) VALUES (%L, %L, %L, %L, %L)',
         :'school_a', :'teacher_a', :'class_a', :'subject_a', :'ay_a'), TRUE);
SELECT pg_temp.t01_try('EN-OK', 'inscription cohérente A/A/A',
  format('INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES (%L, %L, %L, %L, %L)',
         :'school_a', :'student_a', :'class_a', :'ay_a', 'ENROLLED'), TRUE);

-- teacher_assignments
SELECT pg_temp.t01_try('C03a', 'INSERT teacher_assignments.class_id = classe de B',
  format('INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role) VALUES (%L, %L, %L, %L, %L, %L)',
         :'school_a', :'teacher_a', :'class_b', :'subject_a', :'ay_a', 'c03a'));
SELECT pg_temp.t01_try('C03b', 'INSERT teacher_assignments.subject_id = matière de B',
  format('INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role) VALUES (%L, %L, %L, %L, %L, %L)',
         :'school_a', :'teacher_a', :'class_a', :'subject_b', :'ay_a', 'c03b'));
SELECT pg_temp.t01_try('C03c', 'INSERT teacher_assignments.teacher_id = enseignant de B',
  format('INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role) VALUES (%L, %L, %L, %L, %L, %L)',
         :'school_a', :'teacher_b', :'class_a', :'subject_a', :'ay_a', 'c03c'));
SELECT pg_temp.t01_try('C03d', 'INSERT teacher_assignments.academic_year_id = année de B',
  format('INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role) VALUES (%L, %L, %L, %L, %L, %L)',
         :'school_a', :'teacher_a', :'class_a', :'subject_a', :'ay_b', 'c03d'));
SELECT pg_temp.t01_try('C03e', 'INFO H3 : teacher_assignments.academic_year_id <> année de la classe (même établissement)',
  format('INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role) VALUES (%L, %L, %L, %L, %L, %L)',
         :'school_a', :'teacher_a', :'class_a', :'subject_a', :'ay_a2', 'c03e'));
SELECT pg_temp.t01_try('C03u', 'UPDATE teacher_assignments SET class_id = classe de B',
  format('UPDATE teacher_assignments SET class_id = %L WHERE school_id = %L AND teacher_id = %L AND class_id = %L',
         :'class_b', :'school_a', :'teacher_a', :'class_a'));
SELECT pg_temp.t01_try('C03x', 'INFO H1 : UPSERT de materializeBackOfficeAssignment (code mort)',
  format('INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role, status) VALUES (%L, %L, %L, %L, %L, %L, %L) ON CONFLICT (teacher_id, class_id, subject_id, academic_year_id, assignment_role) DO UPDATE SET status = %L, updated_at = NOW()',
         :'school_a', :'teacher_a', :'class_a', :'subject_a', :'ay_a', 'primary', 'active', 'active'));

-- enrollments
SELECT pg_temp.t01_try('C06', 'INSERT enrollments.class_id = classe de B',
  format('INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES (%L, %L, %L, %L, %L)',
         :'school_a', :'student_a', :'class_b', :'ay_a2', 'ENROLLED'));
SELECT pg_temp.t01_try('C06b', 'INSERT enrollments.student_id = élève de A sous school_id = B',
  format('INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES (%L, %L, %L, %L, %L)',
         :'school_b', :'student_a', :'class_b', :'ay_b', 'ENROLLED'));
SELECT pg_temp.t01_try('C06c', 'INSERT enrollments.academic_year_id = année de B (classe NULL)',
  format('INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES (%L, %L, NULL, %L, %L)',
         :'school_a', :'student_a', :'ay_b', 'ENROLLED'));
SELECT pg_temp.t01_try('C06n', 'INSERT enrollments cohérente sans classe (class_id NULL) — doit rester acceptée',
  format('INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES (%L, %L, NULL, %L, %L)',
         :'school_a', :'student_a', :'ay_a2', 'ENROLLED'));
SELECT pg_temp.t01_try('C06u', 'UPDATE enrollments SET class_id = classe de B',
  format('UPDATE enrollments SET class_id = %L WHERE student_id = %L AND academic_year_id = %L',
         :'class_b', :'student_a', :'ay_a'));
SELECT pg_temp.t01_try('C06x', 'UPSERT enrollments ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id = classe de B',
  format('INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status) VALUES (%L, %L, %L, %L, %L) ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id = %L',
         :'school_a', :'student_a', :'class_a', :'ay_a', 'active', :'class_b'));

-- classes
SELECT pg_temp.t01_try('C07', 'INFO H4 : classes.academic_year_id = année de B',
  format('INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES (%L, %L, %L, %L)',
         :'school_a', :'ay_b', 'T01-CLS-X', 'T01 classe X'));

SELECT case_id, accepted, row_count AS n, sqlstate, constraint_name, message, description
  FROM t01_results ORDER BY ord;

-- Assertion optionnelle de l'état attendu (échec = code de sortie non nul).
-- Un cas attendu accepté doit avoir écrit au moins une ligne (row_count > 0) ; un cas attendu rejeté en 23503
-- doit nommer la contrainte composite attendue.
CREATE TEMP TABLE t01_expect (case_id TEXT PRIMARY KEY, baseline TEXT, fk TEXT, fk_constraint TEXT) ON COMMIT DROP;
INSERT INTO t01_expect VALUES
  ('TA-OK', '00000', '00000', NULL), ('EN-OK', '00000', '00000', NULL), ('C06n', '00000', '00000', NULL),
  ('C03a',  '00000', '23503', 't01p_ta_class_tenant_fk'),
  ('C03b',  '00000', '23503', 't01p_ta_subject_tenant_fk'),
  ('C03c',  '00000', '23503', 't01p_ta_teacher_tenant_fk'),
  ('C03d',  '00000', '23503', 't01p_ta_year_tenant_fk'),
  ('C03u',  '00000', '23503', 't01p_ta_class_tenant_fk'),
  ('C06',   '00000', '23503', 't01p_en_class_tenant_fk'),
  ('C06b',  '00000', '23503', 't01p_en_student_tenant_fk'),
  ('C06c',  '00000', '23503', 't01p_en_year_tenant_fk'),
  ('C06u',  '00000', '23503', 't01p_en_class_tenant_fk'),
  ('C06x',  '00000', '23503', 't01p_en_class_tenant_fk'),
  ('C03e',  '00000', '00000', NULL), ('C07', '00000', '00000', NULL),
  ('C03x',  '42P10', '42P10', NULL);
SELECT :'expect' AS expect_mode,
       COUNT(*) FILTER (WHERE
             r.case_id IS NULL
          OR r.sqlstate IS DISTINCT FROM x.state
          OR (x.state = '00000' AND COALESCE(r.row_count, 0) <= 0)
          OR (x.state = '23503' AND r.constraint_name IS DISTINCT FROM x.con)) AS mismatches
  FROM (SELECT case_id,
               CASE :'expect' WHEN 'baseline' THEN baseline WHEN 'fk' THEN fk END AS state,
               CASE :'expect' WHEN 'fk' THEN fk_constraint END AS con
          FROM t01_expect) x
  LEFT JOIN t01_results r USING (case_id) \gset
\echo 'expect=' :expect_mode ' mismatches=' :mismatches
SELECT (:'expect_mode' = 'none' OR :mismatches = 0) AS t01_expect_ok \gset
\if :t01_expect_ok
\else
  DO $chk$ BEGIN RAISE EXCEPTION 'T01_EXPECT : résultats différents de l''état attendu.'; END $chk$;
\endif

ROLLBACK;
