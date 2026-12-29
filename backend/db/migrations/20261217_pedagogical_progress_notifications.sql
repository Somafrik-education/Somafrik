-- PEDAGO-PROGRESSION-01 / PR 3 — migration opérateur (copie exacte de backend/db/pedagogicalProgressNotificationsPolicy.sql).
-- Additive, idempotente, non destructive : élargit uniquement les listes CHECK ; aucune donnée modifiée.

-- PEDAGO-PROGRESSION-01 / PR 3 — notifications de progression pédagogique.
-- Élargissement strict des listes CHECK de la politique établissement (Lot I) aux six
-- événements pédagogiques. Additif et idempotent : les contraintes ne sont remplacées
-- que si elles ne connaissent pas encore ces événements (aucun verrou aux démarrages suivants).
-- Source unique : incluse dans COMMUNICATIONS_C4_SCHEMA_SQL (bootstrap) et recopiée dans
-- la migration 20261217_pedagogical_progress_notifications.sql.

DO $pedago_notification_policy$
BEGIN
  IF to_regclass('public.school_notification_settings') IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.school_notification_settings'::regclass
       AND conname = 'school_notification_settings_event_key_check'
       AND pg_get_constraintdef(oid) LIKE '%PEDAGO_CHAPTER_REOPENED%'
  ) THEN
    ALTER TABLE school_notification_settings
      DROP CONSTRAINT IF EXISTS school_notification_settings_event_key_check;
    ALTER TABLE school_notification_settings
      ADD CONSTRAINT school_notification_settings_event_key_check CHECK (event_key IN (
        'STUDENT_ABSENT', 'STUDENT_LATE', 'GRADE_PUBLISHED', 'REPORT_CARD_PUBLISHED',
        'PAYMENT_RECEIVED', 'PAYMENT_DUE', 'ANNOUNCEMENT_PUBLISHED', 'TIMETABLE_CHANGED',
        'TEACHER_REPLACEMENT',
        'PEDAGO_CHAPTER_STARTED', 'PEDAGO_CHAPTER_COMPLETED', 'PEDAGO_PROGRESS_SUBMITTED',
        'PEDAGO_PROGRESS_VALIDATED', 'PEDAGO_CORRECTION_REQUESTED', 'PEDAGO_CHAPTER_REOPENED'
      ));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.school_notification_settings'::regclass
       AND conname = 'school_notification_settings_event_recipient_chk'
       AND pg_get_constraintdef(oid) LIKE '%PEDAGO_CHAPTER_REOPENED%'
  ) THEN
    ALTER TABLE school_notification_settings
      DROP CONSTRAINT IF EXISTS school_notification_settings_event_recipient_chk;
    ALTER TABLE school_notification_settings
      ADD CONSTRAINT school_notification_settings_event_recipient_chk CHECK (
        (event_key = 'STUDENT_ABSENT' AND recipient_category = 'PARENT')
        OR (event_key = 'STUDENT_LATE' AND recipient_category = 'PARENT')
        OR (event_key = 'GRADE_PUBLISHED' AND recipient_category IN ('PARENT', 'STUDENT'))
        OR (event_key = 'REPORT_CARD_PUBLISHED' AND recipient_category IN ('PARENT', 'STUDENT'))
        OR (event_key = 'PAYMENT_RECEIVED' AND recipient_category = 'PARENT')
        OR (event_key = 'PAYMENT_DUE' AND recipient_category IN ('PARENT', 'SCHOOL_ADMIN'))
        OR (event_key = 'ANNOUNCEMENT_PUBLISHED' AND recipient_category IN ('PARENT', 'STUDENT', 'TEACHER', 'SCHOOL_ADMIN'))
        OR (event_key = 'TIMETABLE_CHANGED' AND recipient_category IN ('TEACHER', 'SCHOOL_ADMIN'))
        OR (event_key = 'TEACHER_REPLACEMENT' AND recipient_category IN ('PARENT', 'TEACHER', 'SCHOOL_ADMIN'))
        OR (event_key = 'PEDAGO_CHAPTER_STARTED' AND recipient_category IN ('PARENT', 'STUDENT'))
        OR (event_key = 'PEDAGO_CHAPTER_COMPLETED' AND recipient_category IN ('PARENT', 'STUDENT'))
        OR (event_key = 'PEDAGO_PROGRESS_SUBMITTED' AND recipient_category IN ('TEACHER', 'SCHOOL_ADMIN'))
        OR (event_key = 'PEDAGO_PROGRESS_VALIDATED' AND recipient_category IN ('PARENT', 'STUDENT', 'TEACHER', 'SCHOOL_ADMIN'))
        OR (event_key = 'PEDAGO_CORRECTION_REQUESTED' AND recipient_category IN ('TEACHER', 'SCHOOL_ADMIN'))
        OR (event_key = 'PEDAGO_CHAPTER_REOPENED' AND recipient_category IN ('TEACHER', 'SCHOOL_ADMIN'))
      );
  END IF;

  -- Progression pédagogique : IN_APP et PUSH uniquement. Un canal EMAIL ne peut jamais être activé.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.school_notification_settings'::regclass
       AND conname = 'school_notification_settings_pedago_channel_chk'
  ) THEN
    ALTER TABLE school_notification_settings
      ADD CONSTRAINT school_notification_settings_pedago_channel_chk CHECK (
        NOT (event_key LIKE 'PEDAGO\_%' AND channel = 'EMAIL' AND enabled)
      );
  END IF;
END
$pedago_notification_policy$;
