/**
 * PEDAGO-PROGRESSION-01 / PR 3 — règles de notification pédagogiques (Mobile, parité Web).
 *   npx --yes tsx --test Mobile/src/lib/schoolNotificationSettingsMobile.pedago.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NOTIFICATION_EVENT_LABELS,
  notificationChannelAllowed,
  notificationChannelOf,
  notificationPatchFromDisplayedRules,
  notificationRowsFromSettings,
  type SchoolNotificationSettings,
} from "./schoolNotificationSettingsMobile";

const settings: SchoolNotificationSettings = {
  schoolCode: "S1",
  configured: false,
  events: {
    PEDAGO_CHAPTER_STARTED: {
      allowedRecipients: ["PARENT", "STUDENT"],
      allowedChannels: ["IN_APP", "PUSH"],
      PARENT: { IN_APP: true, PUSH: true, EMAIL: true },
      STUDENT: { IN_APP: true, PUSH: true },
    },
    PEDAGO_PROGRESS_VALIDATED: {
      allowedRecipients: ["PARENT", "STUDENT", "TEACHER", "SCHOOL_ADMIN"],
      allowedChannels: ["IN_APP", "PUSH"],
      PARENT: { IN_APP: false, PUSH: false, EMAIL: false },
      STUDENT: { IN_APP: false, PUSH: false, EMAIL: false },
      TEACHER: { IN_APP: true, PUSH: true, EMAIL: false },
      SCHOOL_ADMIN: { IN_APP: true, PUSH: true, EMAIL: false },
    },
  },
};

test("PEDAGO-SET-01 — libellés et lignes des événements pédagogiques", () => {
  assert.equal(NOTIFICATION_EVENT_LABELS.PEDAGO_CHAPTER_COMPLETED, "Chapitre terminé (déclaré)");
  const rows = notificationRowsFromSettings(settings).map((row) => row.id);
  assert.deepEqual(rows, [
    "PEDAGO_CHAPTER_STARTED:PARENT",
    "PEDAGO_CHAPTER_STARTED:STUDENT",
    "PEDAGO_PROGRESS_VALIDATED:PARENT",
    "PEDAGO_PROGRESS_VALIDATED:STUDENT",
    "PEDAGO_PROGRESS_VALIDATED:TEACHER",
    "PEDAGO_PROGRESS_VALIDATED:SCHOOL_ADMIN",
  ]);
});

test("PEDAGO-SET-02 — e-mail hors périmètre : jamais affiché activé ni enregistré activé", () => {
  const rule = settings.events.PEDAGO_CHAPTER_STARTED;
  assert.equal(notificationChannelAllowed(rule, "EMAIL"), false);
  assert.equal(notificationChannelOf(rule, "PARENT", "EMAIL"), false);
  const patch = notificationPatchFromDisplayedRules(settings);
  assert.deepEqual(patch.events.PEDAGO_CHAPTER_STARTED?.PARENT, { IN_APP: true, PUSH: true, EMAIL: false });
  assert.deepEqual(patch.events.PEDAGO_PROGRESS_VALIDATED?.PARENT, { IN_APP: false, PUSH: false, EMAIL: false });
});
