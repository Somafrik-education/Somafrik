-- SECURITY-TENANT-01 / LOT 0 — Précontrôle des incohérences historiques (LECTURE SEULE).
-- Comptages agrégés uniquement : aucun identifiant, aucun nom, aucune donnée personnelle.
-- Exécution sur préproduction / production : uniquement après GO CTO explicite.
-- Transaction READ ONLY : toute écriture accidentelle échoue.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';

SELECT 'TA_class_other_school'      AS check_id, COUNT(*) AS rows FROM teacher_assignments ta JOIN classes c        ON c.id = ta.class_id         WHERE c.school_id <> ta.school_id
UNION ALL
SELECT 'TA_subject_other_school',               COUNT(*)         FROM teacher_assignments ta JOIN subjects s       ON s.id = ta.subject_id       WHERE s.school_id <> ta.school_id
UNION ALL
SELECT 'TA_teacher_other_school',               COUNT(*)         FROM teacher_assignments ta JOIN teachers t       ON t.id = ta.teacher_id       WHERE t.school_id <> ta.school_id
UNION ALL
SELECT 'TA_year_other_school',                  COUNT(*)         FROM teacher_assignments ta JOIN academic_years y ON y.id = ta.academic_year_id WHERE y.school_id <> ta.school_id
UNION ALL
SELECT 'TA_year_differs_from_class_year',       COUNT(*)         FROM teacher_assignments ta JOIN classes c        ON c.id = ta.class_id         WHERE c.academic_year_id <> ta.academic_year_id
UNION ALL
SELECT 'TA_active_cross_tenant_any',            COUNT(*)         FROM teacher_assignments ta
  JOIN classes c ON c.id = ta.class_id JOIN subjects s ON s.id = ta.subject_id JOIN teachers t ON t.id = ta.teacher_id JOIN academic_years y ON y.id = ta.academic_year_id
  WHERE COALESCE(ta.status, 'active') = 'active'
    AND (c.school_id <> ta.school_id OR s.school_id <> ta.school_id OR t.school_id <> ta.school_id OR y.school_id <> ta.school_id)
UNION ALL
SELECT 'EN_class_other_school',                 COUNT(*)         FROM enrollments e JOIN classes c        ON c.id = e.class_id         WHERE c.school_id <> e.school_id
UNION ALL
SELECT 'EN_student_other_school',               COUNT(*)         FROM enrollments e JOIN students s       ON s.id = e.student_id       WHERE s.school_id <> e.school_id
UNION ALL
SELECT 'EN_year_other_school',                  COUNT(*)         FROM enrollments e JOIN academic_years y ON y.id = e.academic_year_id WHERE y.school_id <> e.school_id
UNION ALL
SELECT 'EN_year_differs_from_class_year',       COUNT(*)         FROM enrollments e JOIN classes c        ON c.id = e.class_id         WHERE c.academic_year_id <> e.academic_year_id
UNION ALL
SELECT 'EN_class_null',                         COUNT(*)         FROM enrollments e WHERE e.class_id IS NULL
UNION ALL
SELECT 'CLS_year_other_school',                 COUNT(*)         FROM classes c JOIN academic_years y ON y.id = c.academic_year_id WHERE y.school_id <> c.school_id
UNION ALL
SELECT 'TOTAL_teacher_assignments',             COUNT(*)         FROM teacher_assignments
UNION ALL
SELECT 'TOTAL_enrollments',                     COUNT(*)         FROM enrollments
ORDER BY 1;

-- Objets cibles déjà présents (pour choisir CREATE vs réutilisation).
SELECT conrelid::regclass::text AS table_name, conname, contype, convalidated
  FROM pg_constraint
 WHERE conrelid::regclass::text IN ('classes', 'subjects', 'teachers', 'students', 'academic_years', 'teacher_assignments', 'enrollments')
   AND contype IN ('u', 'f')
 ORDER BY 1, 2;
SELECT tablename, indexname FROM pg_indexes
 WHERE tablename IN ('classes', 'subjects', 'teachers', 'students', 'academic_years') AND indexdef ILIKE '%UNIQUE%'
 ORDER BY 1, 2;

ROLLBACK;
