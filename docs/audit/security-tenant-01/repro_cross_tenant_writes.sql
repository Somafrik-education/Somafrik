-- SECURITY-TENANT-01 / LOT 0 — Reproduction des écritures inter-établissements.
-- À exécuter UNIQUEMENT sur une base jetable locale initialisée par repository.init().
-- Tout se déroule dans une seule transaction terminée par ROLLBACK : aucune donnée n'est conservée.
-- Usage : psql -X -v ON_ERROR_STOP=0 -v ON_ERROR_ROLLBACK=on -f repro_cross_tenant_writes.sql <base_jetable>
\set ON_ERROR_ROLLBACK on
\pset pager off
BEGIN;

-- Fixtures : établissement A = un établissement existant, B = un autre établissement.
SELECT s.id AS school_a FROM schools s WHERE EXISTS (SELECT 1 FROM students st WHERE st.school_id = s.id) ORDER BY s.school_code LIMIT 1 \gset
SELECT id AS school_b FROM schools WHERE id <> :'school_a' ORDER BY school_code LIMIT 1 \gset

INSERT INTO academic_years (school_id, name, status) VALUES (:'school_a', 'T01-AUDIT-A', 'open') RETURNING id AS ay_a \gset
INSERT INTO academic_years (school_id, name, status) VALUES (:'school_b', 'T01-AUDIT-B', 'open') RETURNING id AS ay_b \gset
INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES (:'school_a', :'ay_a', 'T01-CLS-A', 'T01 classe A') RETURNING id AS class_a \gset
INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES (:'school_b', :'ay_b', 'T01-CLS-B', 'T01 classe B') RETURNING id AS class_b \gset
INSERT INTO subjects (school_id, subject_code, name) VALUES (:'school_a', 'T01-SUB-A', 'T01 matière A') RETURNING id AS subject_a \gset
INSERT INTO subjects (school_id, subject_code, name) VALUES (:'school_b', 'T01-SUB-B', 'T01 matière B') RETURNING id AS subject_b \gset
INSERT INTO teachers (school_id, teacher_code) VALUES (:'school_a', 'T01-TEA-A') RETURNING id AS teacher_a \gset
INSERT INTO teachers (school_id, teacher_code) VALUES (:'school_b', 'T01-TEA-B') RETURNING id AS teacher_b \gset
SELECT id AS student_a FROM students WHERE school_id = :'school_a' ORDER BY id LIMIT 1 \gset

CREATE TEMP TABLE t01_results (case_id TEXT PRIMARY KEY, description TEXT, accepted BOOLEAN);

-- Témoin : écriture cohérente (doit être acceptée).
INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id)
VALUES (:'school_a', :'teacher_a', :'class_a', :'subject_a', :'ay_a') RETURNING id AS ta_ok \gset
INSERT INTO t01_results SELECT 'TA-OK', 'affectation cohérente A/A/A/A', EXISTS (SELECT 1 FROM teacher_assignments WHERE id = :'ta_ok');

-- C03a : classe d'un autre établissement.
INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id)
VALUES (:'school_a', :'teacher_a', :'class_b', :'subject_a', :'ay_a');
INSERT INTO t01_results SELECT 'C03a', 'teacher_assignments.class_id = classe de B', EXISTS (SELECT 1 FROM teacher_assignments WHERE school_id = :'school_a' AND class_id = :'class_b');

-- C03b : matière d'un autre établissement.
INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id)
VALUES (:'school_a', :'teacher_a', :'class_a', :'subject_b', :'ay_a');
INSERT INTO t01_results SELECT 'C03b', 'teacher_assignments.subject_id = matière de B', EXISTS (SELECT 1 FROM teacher_assignments WHERE school_id = :'school_a' AND subject_id = :'subject_b');

-- C03c : enseignant d'un autre établissement.
INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id)
VALUES (:'school_a', :'teacher_b', :'class_a', :'subject_a', :'ay_a');
INSERT INTO t01_results SELECT 'C03c', 'teacher_assignments.teacher_id = enseignant de B', EXISTS (SELECT 1 FROM teacher_assignments WHERE school_id = :'school_a' AND teacher_id = :'teacher_b');

-- C03d : année scolaire d'un autre établissement.
INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id)
VALUES (:'school_a', :'teacher_a', :'class_a', :'subject_a', :'ay_b');
INSERT INTO t01_results SELECT 'C03d', 'teacher_assignments.academic_year_id = année de B', EXISTS (SELECT 1 FROM teacher_assignments WHERE school_id = :'school_a' AND academic_year_id = :'ay_b');

-- C03e : année incohérente avec la classe (même établissement) — hors périmètre tenant, mesuré pour information.
INSERT INTO academic_years (school_id, name, status) VALUES (:'school_a', 'T01-AUDIT-A2', 'open') RETURNING id AS ay_a2 \gset
INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id)
VALUES (:'school_a', :'teacher_a', :'class_a', :'subject_a', :'ay_a2');
INSERT INTO t01_results SELECT 'C03e', 'teacher_assignments.academic_year_id ≠ classes.academic_year_id (même établissement)', EXISTS (SELECT 1 FROM teacher_assignments WHERE class_id = :'class_a' AND academic_year_id = :'ay_a2');

-- C03u : UPDATE d'une affectation légitime vers une classe de B (chemin teacherAssignmentsRepository.update contourné).
UPDATE teacher_assignments SET class_id = :'class_b', assignment_role = 'secondary' WHERE id = :'ta_ok';
INSERT INTO t01_results SELECT 'C03u', 'UPDATE teacher_assignments SET class_id = classe de B', EXISTS (SELECT 1 FROM teacher_assignments WHERE id = :'ta_ok' AND class_id = :'class_b');

-- C03x : UPSERT de materializeBackOfficeAssignment (ON CONFLICT sur colonnes, index unique partiel).
DO $c03x$
BEGIN
  INSERT INTO teacher_assignments (school_id, teacher_id, class_id, subject_id, academic_year_id, assignment_role, status)
  SELECT t.school_id, t.id, c.id, s.id, c.academic_year_id, 'primary', 'active'
    FROM teachers t, classes c, subjects s
   WHERE t.teacher_code = 'T01-TEA-A' AND c.class_code = 'T01-CLS-A' AND s.subject_code = 'T01-SUB-A'
  ON CONFLICT (teacher_id, class_id, subject_id, academic_year_id, assignment_role)
  DO UPDATE SET status = 'active', updated_at = NOW();
  INSERT INTO t01_results VALUES ('C03x', 'UPSERT materializeBackOfficeAssignment exécutable', TRUE);
EXCEPTION WHEN OTHERS THEN
  INSERT INTO t01_results VALUES ('C03x', 'UPSERT materializeBackOfficeAssignment rejeté : ' || SQLERRM, FALSE);
END
$c03x$;

-- Témoin inscription cohérente.
INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status)
VALUES (:'school_a', :'student_a', :'class_a', :'ay_a', 'ENROLLED') RETURNING id AS en_ok \gset
INSERT INTO t01_results SELECT 'EN-OK', 'inscription cohérente A/A/A', EXISTS (SELECT 1 FROM enrollments WHERE id = :'en_ok');

-- C06 : classe d'un autre établissement.
INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status)
VALUES (:'school_a', :'student_a', :'class_b', :'ay_a2', 'ENROLLED');
INSERT INTO t01_results SELECT 'C06', 'enrollments.class_id = classe de B', EXISTS (SELECT 1 FROM enrollments WHERE school_id = :'school_a' AND class_id = :'class_b');

-- C06b : élève d'un autre établissement (school_id = B, élève de A).
INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status)
VALUES (:'school_b', :'student_a', :'class_b', :'ay_b', 'ENROLLED');
INSERT INTO t01_results SELECT 'C06b', 'enrollments.student_id = élève de A sous school_id = B', EXISTS (SELECT 1 FROM enrollments WHERE school_id = :'school_b' AND student_id = :'student_a');

-- C06c : année scolaire d'un autre établissement.
DELETE FROM enrollments WHERE school_id = :'school_b' AND student_id = :'student_a';
INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, status)
VALUES (:'school_a', :'student_a', NULL, :'ay_b', 'ENROLLED');
INSERT INTO t01_results SELECT 'C06c', 'enrollments.academic_year_id = année de B', EXISTS (SELECT 1 FROM enrollments WHERE school_id = :'school_a' AND academic_year_id = :'ay_b');

-- C06u : UPDATE d'une inscription légitime vers une classe de B (forme de ensureActiveEnrollment).
UPDATE enrollments SET class_id = :'class_b' WHERE id = :'en_ok';
INSERT INTO t01_results SELECT 'C06u', 'UPDATE enrollments SET class_id = classe de B', EXISTS (SELECT 1 FROM enrollments WHERE id = :'en_ok' AND class_id = :'class_b');

-- C06x : UPSERT seedAcademicData (ON CONFLICT … DO UPDATE SET class_id).
INSERT INTO enrollments (school_id, student_id, class_id, academic_year_id, enrollment_date, status)
VALUES (:'school_a', :'student_a', :'class_a', :'ay_a', '2025-09-01', 'active')
ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id = :'class_b';
INSERT INTO t01_results SELECT 'C06x', 'ON CONFLICT (student_id, academic_year_id) DO UPDATE SET class_id = classe de B', EXISTS (SELECT 1 FROM enrollments WHERE id = :'en_ok' AND class_id = :'class_b');

-- C07 : classes.academic_year_id d'un autre établissement (racine des FK de classe).
INSERT INTO classes (school_id, academic_year_id, class_code, name) VALUES (:'school_a', :'ay_b', 'T01-CLS-X', 'T01 classe X');
INSERT INTO t01_results SELECT 'C07', 'classes.academic_year_id = année de B', EXISTS (SELECT 1 FROM classes WHERE class_code = 'T01-CLS-X');

SELECT case_id, accepted, description FROM t01_results ORDER BY case_id;
ROLLBACK;
