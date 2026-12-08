-- SECURITY-TENANT-01 / LOT 0 — PROTOTYPE DE FAISABILITÉ (ce n'est PAS la migration LOT 1).
-- À appliquer uniquement sur un CLONE jetable local, puis rejouer repro_cross_tenant_writes.sql.
-- Objectif : mesurer quelles anomalies une FK composite (x_id, school_id) bloque, et vérifier
-- que les écritures légitimes et les données existantes restent acceptées.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Cibles composites (aucune réécriture de table : index unique sur colonnes existantes).
-- subjects (school_id, id) et students (school_id, id) existent déjà (uq_subjects_school_id_id, students_school_id_id_uidx).
CREATE UNIQUE INDEX IF NOT EXISTS t01p_classes_school_id_id_uidx        ON classes (school_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS t01p_teachers_school_id_id_uidx       ON teachers (school_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS t01p_academic_years_school_id_id_uidx ON academic_years (school_id, id);

-- teacher_assignments : NOT VALID = contrôle des nouvelles écritures sans relire l'existant.
ALTER TABLE teacher_assignments ADD CONSTRAINT t01p_ta_class_tenant_fk   FOREIGN KEY (school_id, class_id)         REFERENCES classes (school_id, id)        NOT VALID;
ALTER TABLE teacher_assignments ADD CONSTRAINT t01p_ta_subject_tenant_fk FOREIGN KEY (school_id, subject_id)       REFERENCES subjects (school_id, id)       NOT VALID;
ALTER TABLE teacher_assignments ADD CONSTRAINT t01p_ta_teacher_tenant_fk FOREIGN KEY (school_id, teacher_id)       REFERENCES teachers (school_id, id)       NOT VALID;
ALTER TABLE teacher_assignments ADD CONSTRAINT t01p_ta_year_tenant_fk    FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years (school_id, id) NOT VALID;

-- enrollments : class_id nullable → MATCH SIMPLE ignore la ligne si class_id IS NULL (inscription sans classe conservée).
ALTER TABLE enrollments ADD CONSTRAINT t01p_en_class_tenant_fk   FOREIGN KEY (school_id, class_id)         REFERENCES classes (school_id, id)        NOT VALID;
ALTER TABLE enrollments ADD CONSTRAINT t01p_en_student_tenant_fk FOREIGN KEY (school_id, student_id)       REFERENCES students (school_id, id)       NOT VALID;
ALTER TABLE enrollments ADD CONSTRAINT t01p_en_year_tenant_fk    FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years (school_id, id) NOT VALID;

-- Validation sur les données existantes (échoue si une incohérence historique existe).
ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01p_ta_class_tenant_fk;
ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01p_ta_subject_tenant_fk;
ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01p_ta_teacher_tenant_fk;
ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01p_ta_year_tenant_fk;
ALTER TABLE enrollments VALIDATE CONSTRAINT t01p_en_class_tenant_fk;
ALTER TABLE enrollments VALIDATE CONSTRAINT t01p_en_student_tenant_fk;
ALTER TABLE enrollments VALIDATE CONSTRAINT t01p_en_year_tenant_fk;
COMMIT;
