"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { computeProgramProgress, buildChapterTree, NOT_PROVIDED_LABEL, validatedProgramStatus } = require("./pedagogicalProgressCalculation");

let seq = 0;
function chapter(overrides = {}) {
  seq += 1;
  return {
    id: overrides.id ?? `c${seq}`,
    parentChapterId: null,
    archivedAt: null,
    displayOrder: seq,
    createdAt: `2026-01-01T00:00:${String(seq).padStart(2, "0")}Z`,
    declaredPercent: 0,
    validatedPercent: null,
    weight: 1,
    plannedHours: null,
    teachingStatus: "not_started",
    validationStatus: "none",
    plannedEndDate: null,
    ...overrides,
  };
}

test("programme vide : « Non renseigné », jamais 0 %", () => {
  const result = computeProgramProgress({ chapters: [] });
  assert.equal(result.status, "not_provided");
  assert.equal(result.statusLabel, NOT_PROVIDED_LABEL);
  assert.equal(result.declaredPercent, null);
  assert.equal(result.validatedPercent, null);
  assert.equal(result.remainingPercent, null);
});

test("programme dont tous les chapitres sont archivés : « Non renseigné »", () => {
  const result = computeProgramProgress({ chapters: [chapter({ archivedAt: "2026-02-01T00:00:00Z", declaredPercent: 50, teachingStatus: "in_progress" })] });
  assert.equal(result.status, "not_provided");
});

test("méthode par défaut : moyenne simple des chapitres de premier niveau ; déclarée / validée / reste distincts", () => {
  const result = computeProgramProgress({
    chapters: [
      chapter({ id: "a", declaredPercent: 100, teachingStatus: "completed", validatedPercent: 100, validationStatus: "validated" }),
      chapter({ id: "b", declaredPercent: 50, teachingStatus: "in_progress", validatedPercent: 20 }),
      chapter({ id: "c" }),
      chapter({ id: "d", declaredPercent: 30, teachingStatus: "in_progress", validationStatus: "pending" }),
    ],
  });
  assert.equal(result.effectiveMethod, "equal");
  assert.equal(result.declaredPercent, 45); // (100+50+0+30)/4
  assert.equal(result.validatedPercent, 30); // (100+20+0+0)/4 : non validé compté 0
  assert.equal(result.remainingPercent, 55);
  assert.equal(result.counts.pendingValidation, 1);
  assert.equal(result.counts.validated, 1);
});

test("pondération par poids", () => {
  const result = computeProgramProgress({
    weightingMethod: "weight",
    chapters: [
      chapter({ id: "a", weight: 3, declaredPercent: 100, teachingStatus: "completed" }),
      chapter({ id: "b", weight: 1, declaredPercent: 0 }),
    ],
  });
  assert.equal(result.declaredPercent, 75);
});

test("pondération par heures ; heures manquantes → repli moyenne simple signalé", () => {
  const ok = computeProgramProgress({
    weightingMethod: "hours",
    chapters: [
      chapter({ id: "a", plannedHours: 9, declaredPercent: 100, teachingStatus: "completed" }),
      chapter({ id: "b", plannedHours: 1, declaredPercent: 0 }),
    ],
  });
  assert.equal(ok.effectiveMethod, "hours");
  assert.equal(ok.declaredPercent, 90);
  const fallback = computeProgramProgress({
    weightingMethod: "hours",
    chapters: [
      chapter({ id: "a", plannedHours: 9, declaredPercent: 100, teachingStatus: "completed" }),
      chapter({ id: "b", plannedHours: null, declaredPercent: 0 }),
    ],
  });
  assert.equal(fallback.effectiveMethod, "equal");
  assert.equal(fallback.weightingIssue, "missing_planned_hours");
  assert.equal(fallback.declaredPercent, 50);
});

test("sous-chapitres : le parent est calculé, sans double comptage ni saisie propre", () => {
  const result = computeProgramProgress({
    chapters: [
      chapter({ id: "p" }),
      chapter({ id: "p1", parentChapterId: "p", declaredPercent: 100, teachingStatus: "completed", validatedPercent: 100 }),
      chapter({ id: "p2", parentChapterId: "p", declaredPercent: 0 }),
      chapter({ id: "q", declaredPercent: 50, teachingStatus: "in_progress" }),
    ],
  });
  assert.equal(result.chapters.p.declaredPercent, 50);
  assert.equal(result.chapters.p.validatedPercent, 50);
  assert.equal(result.chapters.p.derived, true);
  assert.equal(result.chapters.p.teachingStatus, "in_progress");
  // Programme = moyenne de p (50) et q (50) — les sous-chapitres ne sont pas recomptés.
  assert.equal(result.declaredPercent, 50);
  assert.equal(result.counts.leaves, 3);
});

test("sous-chapitre archivé exclu du calcul du parent", () => {
  const result = computeProgramProgress({
    chapters: [
      chapter({ id: "p" }),
      chapter({ id: "p1", parentChapterId: "p", declaredPercent: 100, teachingStatus: "completed" }),
      chapter({ id: "p2", parentChapterId: "p", archivedAt: "2026-03-01T00:00:00Z" }),
    ],
  });
  assert.equal(result.chapters.p.declaredPercent, 100);
  assert.equal(result.chapters.p.teachingStatus, "completed");
});

test("arbre : un seul niveau, ordre d'affichage respecté", () => {
  const tree = buildChapterTree([
    chapter({ id: "b", displayOrder: 2 }),
    chapter({ id: "a", displayOrder: 1 }),
    chapter({ id: "a2", parentChapterId: "a", displayOrder: 2 }),
    chapter({ id: "a1", parentChapterId: "a", displayOrder: 1 }),
  ]);
  assert.deepEqual(tree.map((node) => node.chapter?.id ?? node.id), ["a", "b"]);
});

test("retard : fin prévue dépassée et chapitre non terminé", () => {
  const result = computeProgramProgress({
    today: "2026-05-01",
    chapters: [
      chapter({ id: "late", plannedEndDate: "2026-04-01", declaredPercent: 40, teachingStatus: "in_progress" }),
      chapter({ id: "done", plannedEndDate: "2026-04-01", declaredPercent: 100, teachingStatus: "completed" }),
    ],
  });
  assert.equal(result.chapters.late.late, true);
  assert.equal(result.chapters.done.late, false);
  assert.equal(result.counts.late, 1);
});


test("statut familial validé : indépendant de la déclaration et des arrondis du programme", () => {
  assert.equal(validatedProgramStatus(computeProgramProgress({ chapters: [] })), "not_provided");
  const done = chapter({ declaredPercent: 100, teachingStatus: "completed" });
  const calculate = (chapters, weightingMethod) => validatedProgramStatus(computeProgramProgress({ chapters, weightingMethod }));
  assert.equal(calculate([done]), "not_started");
  assert.equal(calculate([{ ...done, validatedPercent: 50 }]), "in_progress");
  assert.equal(calculate([{ ...done, validatedPercent: 100 }]), "completed");
  const root = chapter({ id: "parent" });
  const child = chapter({ parentChapterId: root.id, declaredPercent: 100, teachingStatus: "completed", validatedPercent: 100 });
  assert.equal(calculate([root, child]), "completed");
  assert.equal(calculate([root, child, chapter({ parentChapterId: root.id })]), "in_progress");
  assert.equal(calculate([{ ...done, weight: 100000, validatedPercent: 100 }, chapter({ weight: 1 })], "weight"), "in_progress");
});
