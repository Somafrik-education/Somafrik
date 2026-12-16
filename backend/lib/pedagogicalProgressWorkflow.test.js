"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { planProgressTransition, PEDAGO_ERROR, assertExpectedVersion } = require("./pedagogicalProgressWorkflow");

const CTX = Object.freeze({
  today: "2026-03-10",
  now: "2026-03-10T08:00:00.000Z",
  eventId: "11111111-1111-4111-8111-111111111111",
  extraEventId: "22222222-2222-4222-8222-222222222222",
  actorUserId: "33333333-3333-4333-8333-333333333333",
  hasActiveChildren: false,
});

function chapter(overrides = {}) {
  return {
    id: "ch-1",
    archivedAt: null,
    teachingStatus: "not_started",
    validationStatus: "none",
    declaredPercent: 0,
    validatedPercent: null,
    cycle: 1,
    progressVersion: 0,
    submittedProgressVersion: null,
    submittedPercent: null,
    submittedAt: null,
    submittedBy: null,
    actualStartDate: null,
    ...overrides,
  };
}

function rejects(fn, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code, error.message);
    return true;
  });
}

test("démarrer : not_started → in_progress, identifiant stable chapitre + cycle", () => {
  const plan = planProgressTransition("start", chapter(), {}, CTX);
  assert.equal(plan.patch.teachingStatus, "in_progress");
  assert.equal(plan.patch.progressVersion, 1);
  assert.equal(plan.patch.actualStartDate, "2026-03-10");
  assert.equal(plan.events[0].eventType, "chapter_started");
  assert.equal(plan.events[0].visibility, "public");
  assert.equal(plan.events[0].notificationKey, "pedagogy.chapter.started:ch-1:1");
  rejects(() => planProgressTransition("start", chapter({ teachingStatus: "in_progress", declaredPercent: 10 }), {}, CTX), PEDAGO_ERROR.INVALID_TRANSITION);
});

test("chapitre à sous-chapitres : aucune saisie propre", () => {
  rejects(() => planProgressTransition("start", chapter(), {}, { ...CTX, hasActiveChildren: true }), PEDAGO_ERROR.HAS_SUBCHAPTERS);
});

test("déclarer : 0..99 en cours ; 100 exige « terminer » ; bornes validées", () => {
  const current = chapter({ teachingStatus: "in_progress", declaredPercent: 10, progressVersion: 1 });
  const plan = planProgressTransition("progress", current, { percent: 40, coveredTopics: "Fractions" }, CTX);
  assert.equal(plan.patch.declaredPercent, 40);
  assert.equal(plan.patch.progressVersion, 2);
  assert.equal(plan.events[0].previousDeclaredPercent, 10);
  rejects(() => planProgressTransition("progress", current, { percent: 100 }, CTX), PEDAGO_ERROR.INVALID_TRANSITION);
  rejects(() => planProgressTransition("progress", current, { percent: -1 }, CTX), PEDAGO_ERROR.INVALID_INPUT);
  rejects(() => planProgressTransition("progress", current, { percent: 12.5 }, CTX), PEDAGO_ERROR.INVALID_INPUT);
  rejects(() => planProgressTransition("progress", chapter(), { percent: 10 }, CTX), PEDAGO_ERROR.INVALID_TRANSITION);
  rejects(() => planProgressTransition("progress", current, { percent: 20, occurredOn: "2026-03-11" }, CTX), PEDAGO_ERROR.INVALID_INPUT);
});

test("une progression validée n'est jamais abaissée silencieusement", () => {
  const validated = chapter({ teachingStatus: "in_progress", declaredPercent: 60, validatedPercent: 60, validationStatus: "validated", progressVersion: 3 });
  rejects(() => planProgressTransition("progress", validated, { percent: 50 }, CTX), PEDAGO_ERROR.VALIDATED_PROTECTED);
  const plan = planProgressTransition("progress", validated, { percent: 70 }, CTX);
  assert.equal(plan.patch.validationStatus, "none");
  assert.equal(plan.patch.validatedPercent, undefined, "la valeur validée reste acquise");
});

test("modifier une progression soumise invalide la soumission (événement interne explicite)", () => {
  const pending = chapter({
    teachingStatus: "in_progress", declaredPercent: 40, progressVersion: 2,
    validationStatus: "pending", submittedProgressVersion: 2, submittedPercent: 40, submittedAt: CTX.now, submittedBy: CTX.actorUserId,
  });
  const plan = planProgressTransition("progress", pending, { percent: 50 }, CTX);
  assert.equal(plan.patch.validationStatus, "none");
  assert.equal(plan.patch.submittedProgressVersion, null);
  assert.deepEqual(plan.events.map((event) => event.eventType), ["progress_declared", "submission_invalidated"]);
  assert.equal(plan.events[1].visibility, "internal");
});

test("terminer : 100 %, identifiant stable chapitre + cycle", () => {
  const plan = planProgressTransition("complete", chapter({ teachingStatus: "in_progress", declaredPercent: 80, progressVersion: 4, cycle: 2, actualStartDate: "2026-02-01" }), {}, CTX);
  assert.equal(plan.patch.teachingStatus, "completed");
  assert.equal(plan.patch.declaredPercent, 100);
  assert.equal(plan.events[0].notificationKey, "pedagogy.chapter.completed:ch-1:2");
  rejects(() => planProgressTransition("complete", chapter({ teachingStatus: "completed", declaredPercent: 100 }), {}, CTX), PEDAGO_ERROR.INVALID_TRANSITION);
});

test("soumettre : version exacte figée ; rien à soumettre → refus", () => {
  const current = chapter({ teachingStatus: "in_progress", declaredPercent: 40, progressVersion: 5 });
  const plan = planProgressTransition("submit", current, {}, CTX);
  assert.equal(plan.patch.validationStatus, "pending");
  assert.equal(plan.patch.submittedProgressVersion, 5);
  assert.equal(plan.patch.submittedPercent, 40);
  assert.equal(plan.events[0].notificationKey, `pedagogy.progress.submitted:${CTX.eventId}`);
  assert.equal(plan.events[0].visibility, "internal");
  rejects(() => planProgressTransition("submit", chapter({ teachingStatus: "in_progress", declaredPercent: 40, validatedPercent: 40 }), {}, CTX), PEDAGO_ERROR.NOTHING_TO_SUBMIT);
  rejects(() => planProgressTransition("submit", chapter(), {}, CTX), PEDAGO_ERROR.INVALID_TRANSITION);
  rejects(() => planProgressTransition("submit", { ...current, validationStatus: "pending", submittedProgressVersion: 5, submittedPercent: 40 }, {}, CTX), PEDAGO_ERROR.INVALID_TRANSITION);
});

const PENDING = Object.freeze(chapter({
  teachingStatus: "completed", declaredPercent: 100, progressVersion: 6,
  validationStatus: "pending", submittedProgressVersion: 6, submittedPercent: 100,
  submittedAt: CTX.now, submittedBy: "44444444-4444-4444-8444-444444444444",
}));

test("valider : porte sur la version soumise exacte, décision et événement public", () => {
  const plan = planProgressTransition("validate", PENDING, { expectedProgressVersion: 6 }, CTX);
  assert.equal(plan.patch.validationStatus, "validated");
  assert.equal(plan.patch.validatedPercent, 100);
  assert.equal(plan.decision.decision, "validated");
  assert.equal(plan.events[0].visibility, "public");
  assert.equal(plan.events[0].notificationKey, `pedagogy.progress.validated:${CTX.eventId}`);
  rejects(() => planProgressTransition("validate", PENDING, { expectedProgressVersion: 5 }, CTX), PEDAGO_ERROR.SUBMISSION_OUTDATED);
  rejects(() => planProgressTransition("validate", PENDING, {}, CTX), PEDAGO_ERROR.VERSION_REQUIRED);
  rejects(() => planProgressTransition("validate", chapter({ teachingStatus: "in_progress", declaredPercent: 10 }), { expectedProgressVersion: 0 }, CTX), PEDAGO_ERROR.INVALID_TRANSITION);
});

test("auto-validation refusée par défaut", () => {
  rejects(() => planProgressTransition("validate", PENDING, { expectedProgressVersion: 6 }, { ...CTX, selfValidationBlocked: true }), PEDAGO_ERROR.SELF_VALIDATION);
  rejects(() => planProgressTransition("request_correction", PENDING, { expectedProgressVersion: 6, reason: "x" }, { ...CTX, selfValidationBlocked: true }), PEDAGO_ERROR.SELF_VALIDATION);
});

test("demande de correction : motif obligatoire, note interne seulement", () => {
  rejects(() => planProgressTransition("request_correction", PENDING, { expectedProgressVersion: 6 }, CTX), PEDAGO_ERROR.INVALID_INPUT);
  const plan = planProgressTransition("request_correction", PENDING, { expectedProgressVersion: 6, reason: "Chapitre 2 non couvert" }, CTX);
  assert.equal(plan.patch.validationStatus, "correction_requested");
  assert.equal(plan.events[0].visibility, "internal");
  assert.equal(plan.events[0].internalNote, "Chapitre 2 non couvert");
  assert.equal(plan.decision.reason, "Chapitre 2 non couvert");
});

test("rouvrir : motif obligatoire, nouveau cycle, validation révoquée par décision explicite", () => {
  const validated = chapter({ teachingStatus: "completed", declaredPercent: 100, validatedPercent: 100, validationStatus: "validated", progressVersion: 7, cycle: 1 });
  rejects(() => planProgressTransition("reopen", validated, { percent: 60 }, CTX), PEDAGO_ERROR.INVALID_INPUT);
  const plan = planProgressTransition("reopen", validated, { percent: 60, reason: "Révision demandée" }, CTX);
  assert.equal(plan.patch.cycle, 2);
  assert.equal(plan.patch.teachingStatus, "in_progress");
  assert.equal(plan.patch.validatedPercent, null);
  assert.equal(plan.decision.decision, "validation_revoked");
  assert.equal(plan.decision.validatedPercent, 100);
  assert.equal(plan.events[0].notificationKey, `pedagogy.chapter.reopened:${CTX.eventId}`);
  rejects(() => planProgressTransition("reopen", chapter({ teachingStatus: "in_progress", declaredPercent: 10 }), { percent: 5, reason: "x" }, CTX), PEDAGO_ERROR.INVALID_TRANSITION);
});

test("chapitre archivé : lecture seule", () => {
  rejects(() => planProgressTransition("progress", chapter({ archivedAt: CTX.now, teachingStatus: "in_progress", declaredPercent: 10 }), { percent: 20 }, CTX), PEDAGO_ERROR.READ_ONLY);
});

test("contrôle de version optimiste : 409 avec l'état courant", () => {
  assert.throws(() => assertExpectedVersion(3, 2, "expectedRowVersion", { rowVersion: 3 }), (error) => {
    assert.equal(error.statusCode, 409);
    assert.equal(error.code, PEDAGO_ERROR.VERSION_CONFLICT);
    assert.equal(error.details.current, 3);
    return true;
  });
});
