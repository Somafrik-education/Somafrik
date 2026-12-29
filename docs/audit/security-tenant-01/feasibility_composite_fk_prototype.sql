-- SECURITY-TENANT-01 / LOT 0 — PROTOTYPE DE FAISABILITÉ. Ce n'est PAS la migration LOT 1.
-- À appliquer uniquement sur un CLONE jetable local, puis rejouer repro_cross_tenant_writes.sql (-v expect=fk).
-- Retour arrière : feasibility_composite_fk_prototype.rollback.sql.
--
-- Limites connues (traitées par la conception LOT 1, pas ici) :
--  * ADD ... NOT VALID puis VALIDATE dans la MÊME transaction : le ShareRowExclusiveLock pris par ADD
--    sur l'enfant ET sur le parent (écritures bloquées, lectures libres) est conservé jusqu'au COMMIT,
--    y compris pendant le scan de VALIDATE ; le découpage NOT VALID / VALIDATE n'a d'intérêt qu'en
--    transactions séparées (mesures : evidence/05-lock-modes.txt, L2 à L7).
--  * CREATE UNIQUE INDEX (non CONCURRENTLY) prend un ShareLock sur le parent (écritures bloquées).
--  * Pas de CREATE INDEX CONCURRENTLY, pas de gestion d'objets homonymes incompatibles.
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
SET LOCAL statement_timeout = '120s';

-- Cibles composites (subjects et students les possèdent déjà).
CREATE UNIQUE INDEX t01p_classes_school_id_id_uidx        ON classes (school_id, id);
CREATE UNIQUE INDEX t01p_teachers_school_id_id_uidx       ON teachers (school_id, id);
CREATE UNIQUE INDEX t01p_academic_years_school_id_id_uidx ON academic_years (school_id, id);

ALTER TABLE teacher_assignments ADD CONSTRAINT t01p_ta_class_tenant_fk   FOREIGN KEY (school_id, class_id)         REFERENCES classes (school_id, id)        NOT VALID;
ALTER TABLE teacher_assignments ADD CONSTRAINT t01p_ta_subject_tenant_fk FOREIGN KEY (school_id, subject_id)       REFERENCES subjects (school_id, id)       NOT VALID;
ALTER TABLE teacher_assignments ADD CONSTRAINT t01p_ta_teacher_tenant_fk FOREIGN KEY (school_id, teacher_id)       REFERENCES teachers (school_id, id)       NOT VALID;
ALTER TABLE teacher_assignments ADD CONSTRAINT t01p_ta_year_tenant_fk    FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years (school_id, id) NOT VALID;
-- enrollments.class_id est nullable : MATCH SIMPLE ignore la FK quand class_id IS NULL.
ALTER TABLE enrollments ADD CONSTRAINT t01p_en_class_tenant_fk   FOREIGN KEY (school_id, class_id)         REFERENCES classes (school_id, id)        NOT VALID;
ALTER TABLE enrollments ADD CONSTRAINT t01p_en_student_tenant_fk FOREIGN KEY (school_id, student_id)       REFERENCES students (school_id, id)       NOT VALID;
ALTER TABLE enrollments ADD CONSTRAINT t01p_en_year_tenant_fk    FOREIGN KEY (school_id, academic_year_id) REFERENCES academic_years (school_id, id) NOT VALID;

ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01p_ta_class_tenant_fk;
ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01p_ta_subject_tenant_fk;
ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01p_ta_teacher_tenant_fk;
ALTER TABLE teacher_assignments VALIDATE CONSTRAINT t01p_ta_year_tenant_fk;
ALTER TABLE enrollments VALIDATE CONSTRAINT t01p_en_class_tenant_fk;
ALTER TABLE enrollments VALIDATE CONSTRAINT t01p_en_student_tenant_fk;
ALTER TABLE enrollments VALIDATE CONSTRAINT t01p_en_year_tenant_fk;

-- Marqueur de propriété : le rollback ne supprime que les objets portant ce marqueur.
COMMENT ON INDEX t01p_classes_school_id_id_uidx        IS 'security-tenant-01:lot0-prototype';
COMMENT ON INDEX t01p_teachers_school_id_id_uidx       IS 'security-tenant-01:lot0-prototype';
COMMENT ON INDEX t01p_academic_years_school_id_id_uidx IS 'security-tenant-01:lot0-prototype';
COMMENT ON CONSTRAINT t01p_ta_class_tenant_fk   ON teacher_assignments IS 'security-tenant-01:lot0-prototype';
COMMENT ON CONSTRAINT t01p_ta_subject_tenant_fk ON teacher_assignments IS 'security-tenant-01:lot0-prototype';
COMMENT ON CONSTRAINT t01p_ta_teacher_tenant_fk ON teacher_assignments IS 'security-tenant-01:lot0-prototype';
COMMENT ON CONSTRAINT t01p_ta_year_tenant_fk    ON teacher_assignments IS 'security-tenant-01:lot0-prototype';
COMMENT ON CONSTRAINT t01p_en_class_tenant_fk   ON enrollments IS 'security-tenant-01:lot0-prototype';
COMMENT ON CONSTRAINT t01p_en_student_tenant_fk ON enrollments IS 'security-tenant-01:lot0-prototype';
COMMENT ON CONSTRAINT t01p_en_year_tenant_fk    ON enrollments IS 'security-tenant-01:lot0-prototype';
COMMIT;
