"use strict";

/**
 * PEDAGO-PROGRESSION-01 / PR 3 — contrat unitaire des notifications pédagogiques
 * (politique Lot I, canaux, textes, liaison SQL du dispatcher). Le parcours complet est couvert
 * sur PostgreSQL réel par pedagogicalProgressNotifications.pg.test.js.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const policy = require("./schoolNotificationPolicy");
const notifications = require("./pedagogicalProgressNotifications");
const { EVENT_EXTERNAL_CHANNEL_POLICY } = require("./communicationsDispatcher");

const PEDAGO_LOT_I = [
  "PEDAGO_CHAPTER_STARTED",
  "PEDAGO_CHAPTER_COMPLETED",
  "PEDAGO_PROGRESS_SUBMITTED",
  "PEDAGO_PROGRESS_VALIDATED",
  "PEDAGO_CORRECTION_REQUESTED",
  "PEDAGO_CHAPTER_REOPENED",
];

test("PR3-U-01 : six événements pédagogiques mappés C4 → Lot I, IN_APP + PUSH uniquement", () => {
  assert.equal(notifications.PEDAGO_OUTBOX_EVENT_TYPES.length, 6);
  const mapped = notifications.PEDAGO_OUTBOX_EVENT_TYPES.map((type) => policy.mapDispatcherEventToLotI(type)).sort();
  assert.deepEqual(mapped, [...PEDAGO_LOT_I].sort());
  for (const type of notifications.PEDAGO_OUTBOX_EVENT_TYPES) {
    assert.deepEqual(EVENT_EXTERNAL_CHANNEL_POLICY[type], ["PUSH"], `${type} : aucun EMAIL / SMS / WhatsApp`);
  }
  for (const event of PEDAGO_LOT_I) assert.deepEqual(policy.CANONICAL_ALLOWED_CHANNELS[event], ["IN_APP", "PUSH"]);
});

test("PR3-U-02 : destinataires canoniques — familles pour début/fin, personnel pour le workflow", () => {
  const R = policy.CANONICAL_ALLOWED_RECIPIENTS;
  assert.deepEqual(R.PEDAGO_CHAPTER_STARTED, ["PARENT", "STUDENT"]);
  assert.deepEqual(R.PEDAGO_CHAPTER_COMPLETED, ["PARENT", "STUDENT"]);
  assert.deepEqual(R.PEDAGO_PROGRESS_SUBMITTED, ["TEACHER", "SCHOOL_ADMIN"]);
  assert.deepEqual(R.PEDAGO_CORRECTION_REQUESTED, ["TEACHER", "SCHOOL_ADMIN"]);
  assert.deepEqual(R.PEDAGO_CHAPTER_REOPENED, ["TEACHER", "SCHOOL_ADMIN"]);
  assert.deepEqual([...R.PEDAGO_PROGRESS_VALIDATED].sort(), ["PARENT", "SCHOOL_ADMIN", "STUDENT", "TEACHER"]);
});

test("PR3-U-03 : validation aux familles désactivée par défaut ; personnel IN_APP + PUSH ; jamais EMAIL", () => {
  const resolve = (eventType, recipient, userPreferences) => policy.resolveAllowedChannels({ eventType, recipient, userPreferences });
  assert.deepEqual(resolve("pedagogy.progress.validated", "parent"), []);
  assert.deepEqual(resolve("pedagogy.progress.validated", "student"), []);
  assert.deepEqual(resolve("pedagogy.progress.validated", "teacher"), ["IN_APP", "PUSH"]);
  assert.deepEqual(resolve("pedagogy.chapter.started", "parent"), ["IN_APP", "PUSH"]);
  assert.deepEqual(resolve("pedagogy.chapter.started", "parent", ["IN_APP"]), ["IN_APP"], "préférence utilisateur");
  assert.deepEqual(resolve("pedagogy.progress.submitted", "parent"), [], "famille jamais destinataire d'une soumission");
  // Événement existant inchangé.
  assert.deepEqual(resolve("attendance.student.absent", "parent"), ["IN_APP", "PUSH", "EMAIL"]);
  const defaults = policy.getDefaultSchoolNotificationSettings().events;
  assert.equal(defaults.PEDAGO_PROGRESS_VALIDATED.PARENT.IN_APP, false);
  assert.equal(defaults.PEDAGO_PROGRESS_VALIDATED.PARENT.PUSH, false);
  for (const event of PEDAGO_LOT_I) {
    for (const category of policy.CANONICAL_ALLOWED_RECIPIENTS[event]) {
      assert.equal(defaults[event][category].EMAIL, false, `${event}/${category} EMAIL fermé`);
    }
  }
});

test("PR3-U-04 : écriture de politique — activer l'EMAIL pédagogique est refusé, l'enregistrer désactivé est accepté", async () => {
  const SCHOOL = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
  const store = policy.createMemorySchoolNotificationStore({ schools: [{ id: SCHOOL, school_code: "SCH-A" }] });
  const admin = {
    sub: "aaaaaaaa-aaaa-4aaa-8aaa-000000000002",
    schoolCode: "SCH-A",
    role: "Admin School",
    permissions: ["Paramètres Établissement:UPDATE", "Paramètres Établissement:READ"],
  };
  await assert.rejects(
    () => policy.patchSchoolNotificationSettings(store, admin, "SCH-A", {
      events: { PEDAGO_CHAPTER_STARTED: { PARENT: { EMAIL: true } } },
    }),
    (error) => (error.statusCode ?? error.status) === 400,
  );
  const saved = await policy.patchSchoolNotificationSettings(store, admin, "SCH-A", {
    events: { PEDAGO_PROGRESS_VALIDATED: { PARENT: { IN_APP: true, PUSH: true, EMAIL: false } } },
  });
  const rule = saved.events.PEDAGO_PROGRESS_VALIDATED.PARENT;
  assert.equal(rule.IN_APP, true);
  assert.equal(rule.EMAIL, false);
  // Canal hors périmètre jamais renvoyé, même si une règle l'active.
  const forced = policy.resolveAllowedChannels({
    eventType: "pedagogy.chapter.started",
    recipient: "parent",
    schoolPolicy: { PEDAGO_CHAPTER_STARTED: { PARENT: { IN_APP: true, PUSH: true, EMAIL: true } } },
  });
  assert.deepEqual(forced, ["IN_APP", "PUSH"]);
});

test("PR3-U-05 : textes courts, clé de traduction, aucune note interne, « déclaration distincte d'une validation »", () => {
  const params = { subjectName: "Mathématiques", className: "6e A", chapterTitle: "Fractions", date: "16/12/2026", percent: 80 };
  for (const [type, message] of Object.entries(notifications.MESSAGES)) {
    assert.match(message.key, /^pedago\.notification\.[a-zA-Z]+$/, type);
    const title = message.title(params);
    const body = message.body(params);
    assert.ok(title.length <= 40, `${type} : titre court`);
    assert.ok(body.length <= 200, `${type} : texte court`);
    assert.equal(/note|motif|raison|internal/i.test(`${title} ${body}`), false, `${type} : aucune note interne`);
  }
  assert.match(notifications.MESSAGES["pedagogy.chapter.completed"].body(params), /100 % \(déclaration, distincte d'une validation\)/);
  assert.match(notifications.MESSAGES["pedagogy.chapter.started"].body(params), /a commencé le 16\/12\/2026\.$/);
  assert.match(notifications.MESSAGES["pedagogy.progress.validated"].body(params), /\(80 %\)\.$/);
});

test("PR3-U-06 : production — clé stable obligatoire, événements non notifiables ignorés", async () => {
  const calls = [];
  const tx = { one: async (sql, params) => { calls.push(params); return { id: "x" }; } };
  const base = {
    schoolId: "s", actorUserId: "u",
    chapter: { id: "c", cycle: 1, title: "T" }, program: { id: "p" },
    course: { id: "sc", class_id: "k", subject_id: "m", academic_year_id: "y", subject_name: "Maths", class_name: "6e A" },
  };
  assert.equal(await notifications.enqueuePedagoNotification(tx, { ...base, pedagoEvent: { id: "e", eventType: "progress_declared" } }), false);
  assert.equal(await notifications.enqueuePedagoNotification(tx, { ...base, pedagoEvent: { id: "e", eventType: "chapter_started" } }), false, "sans clé");
  assert.equal(calls.length, 0);
  assert.equal(await notifications.enqueuePedagoNotification(tx, {
    ...base,
    pedagoEvent: { id: "e", eventType: "chapter_started", notificationKey: "pedagogy.chapter.started:c:1", occurredOn: "2026-12-16" },
    extra: {},
  }), true);
  const [eventKey, eventType, , , sourceType, sourceId, payloadJson] = calls[0];
  assert.equal(eventKey, "pedagogy.chapter.started:c:1");
  assert.equal(eventType, "pedagogy.chapter.started");
  assert.equal(sourceType, "pedago_chapter");
  assert.equal(sourceId, "c");
  const payload = JSON.parse(payloadJson);
  assert.equal(payload.subjectName, "Maths");
  assert.equal("internalNote" in payload, false);
});
