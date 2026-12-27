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

const { pedagoRecipientNavigation, PEDAGO_NAVIGATION_VIEWS } = notifications;
const { canonicalPushData } = require("./communicationChannelFanout");

const CH = "11111111-1111-4111-8111-111111111111";
const PG = "22222222-2222-4222-8222-222222222222";
const SC = "33333333-3333-4333-8333-333333333333";
const CL = "44444444-4444-4444-8444-444444444444";
const ST_A = "55555555-5555-4555-8555-555555555555";
const ST_B = "66666666-6666-4666-8666-666666666666";
const TARGET = { type: "pedagogical_progress", chapterId: CH, programId: PG, schoolCourseId: SC, classId: CL };

test("PR3-U-07 : destination propre au destinataire — validation, cours, famille, élève", () => {
  assert.deepEqual([...PEDAGO_NAVIGATION_VIEWS], ["validation", "course", "family", "student"]);
  assert.deepEqual(pedagoRecipientNavigation(TARGET, { kinds: ["staff"], role: "validator" }), { ...TARGET, view: "validation" });
  assert.deepEqual(pedagoRecipientNavigation(TARGET, { kinds: ["teacher"], role: "teacher" }), { ...TARGET, view: "course" });
  assert.deepEqual(
    pedagoRecipientNavigation(TARGET, JSON.stringify({ kinds: ["parent"], studentIds: [ST_B, ST_A] })),
    { ...TARGET, view: "family", studentId: ST_A },
    "premier enfant concerné (ordre stable), jamais un enfant non rattaché",
  );
  assert.deepEqual(pedagoRecipientNavigation(TARGET, { kinds: ["student"], studentIds: [ST_B] }), { ...TARGET, view: "student", studentId: ST_B });
});

test("PR3-U-08 : fail-closed — type, identifiants ou contexte invalides ⇒ aucune destination", () => {
  assert.deepEqual(pedagoRecipientNavigation({ ...TARGET, type: "payment" }, { role: "validator" }), {});
  assert.deepEqual(pedagoRecipientNavigation({ ...TARGET, chapterId: "x" }, { role: "validator" }), {});
  assert.deepEqual(pedagoRecipientNavigation({ ...TARGET, schoolCourseId: null }, { role: "teacher" }), {});
  assert.deepEqual(pedagoRecipientNavigation(TARGET, { kinds: ["parent"], studentIds: ["not-a-uuid"] }), {});
  assert.deepEqual(pedagoRecipientNavigation(TARGET, { kinds: ["parent"] }), {});
  assert.deepEqual(pedagoRecipientNavigation(TARGET, {}), {});
  assert.deepEqual(pedagoRecipientNavigation(TARGET, "{corrompu"), {});
  assert.deepEqual(pedagoRecipientNavigation(null, { role: "validator" }), {});
});

test("PR3-U-09 : données Push — vue d'une liste fermée, identifiants UUID, aucun texte libre", () => {
  const row = { id: "d1", notification_id: "77777777-7777-4777-8777-777777777777", event_type: "pedagogy.chapter.started" };
  const family = canonicalPushData(row, { navigationTarget: { ...TARGET, view: "family", studentId: ST_A } });
  assert.equal(family.type, "pedagogical_progress");
  assert.equal(family.resourceId, CH);
  assert.equal(family.view, "family");
  assert.equal(family.studentId, ST_A);
  const forged = canonicalPushData(row, { navigationTarget: { ...TARGET, view: "<script>", studentId: "Sami Eleve" } });
  assert.equal("view" in forged, false, "vue inconnue jamais transmise");
  assert.equal("studentId" in forged, false, "identifiant non UUID jamais transmis");
  assert.equal(JSON.stringify(forged).includes("Sami"), false);
});

const { createPushTargetGuard } = require("./communicationChannelFanout");

test("PR3-U-10 : contrôle Push avant envoi — pédagogie fail-closed sans liaison SQL, autres types inchangés", async () => {
  const guard = createPushTargetGuard({});
  const row = { school_id: "88888888-8888-4888-8888-888888888888", user_id: "99999999-9999-4999-8999-999999999999", notification_id: "77777777-7777-4777-8777-777777777777" };
  assert.deepEqual(
    await guard(row, { eventType: "pedagogy.chapter.started", navigationTarget: { ...TARGET, view: "family", studentId: ST_A } }),
    { skipped: "access_unverified" },
  );
  const other = { eventType: "payment.recorded", navigationTarget: { type: "payment", paymentId: ST_A } };
  assert.deepEqual(await guard(row, other), { payload: other });
});

test("PR3-U-11 : contrôle Push avant envoi — identifiant d'un autre établissement ⇒ cible retirée (tous types)", async () => {
  const db = {
    async one() { return null; },
    async all(sql, [candidates]) {
      // Le paiement existe dans un autre établissement.
      return /FROM payments/.test(sql) ? candidates.map((id) => ({ id })) : [];
    },
  };
  const guard = createPushTargetGuard(db);
  const row = { school_id: "88888888-8888-4888-8888-888888888888", user_id: "99999999-9999-4999-8999-999999999999" };
  const guarded = await guard(row, { eventType: "payment.recorded", navigationTarget: { type: "payment", paymentId: ST_A } });
  assert.deepEqual(guarded.payload.navigationTarget, {});
  // Pédagogie : destinataire introuvable / non réautorisé ⇒ aucun Push.
  assert.deepEqual(
    await guard({ ...row, notification_id: "77777777-7777-4777-8777-777777777777" }, { eventType: "pedagogy.progress.submitted", navigationTarget: { ...TARGET, view: "validation" } }),
    { skipped: "access_revoked" },
  );
});
