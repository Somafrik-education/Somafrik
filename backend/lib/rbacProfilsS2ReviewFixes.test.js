"use strict";

/**
 * RBAC-PROFILS-01 / S2 — revue CTO indépendante (S2-FIX-01 à S2-FIX-04).
 *
 * S2-FIX-01 : le parcours d'écriture d'une note dépend de l'action réelle (CREATE / UPDATE),
 *             jamais de l'autre action détenue par un autre rôle.
 * S2-FIX-02 : pièces d'élève — aucun porteur du jeton documentaire avec une portée valide ⇒ refus.
 * S2-FIX-03 / S2-FIX-04 : mode mémoire — même règle qu'en PostgreSQL (action réelle, gardes
 *             d'affectation, identifiant client désignant une autre note refusé, sans écriture).
 *
 * Le banc HTTP PostgreSQL (rbacProfilsMultiroleScope.http.pg.test.js, E8) rejoue FIX-01,
 * FIX-02 et FIX-03 de bout en bout.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { documentTokenHoldersCoverStudent } = require("./classStudentsAuthz");
const { FallbackRepository } = require("../db/fallbackRepository");

const TEACHER_TOKENS = ["Notes:CREATE", "Notes:UPDATE", "Notes:READ", "Documents:READ", "Élèves:READ"];

/** Portée d'opération telle que requirePermission l'attache (forme de resolveOperationScope). */
function opScope(roles, { classCodes = ["A1"], classIds = ["c-a1"] } = {}) {
  const has = (kind) => roles.some((role) => role.scope === kind);
  return Object.freeze({
    routeKey: "POST /api/notes",
    resolved: true,
    reason: null,
    establishment: has("establishment"),
    teacher: has("assigned_classes"),
    family: has("family"),
    self: has("self"),
    classIds,
    classCodes,
    carriers: roles.map(({ roleKey, scope }) => ({ roleKey, scope })),
    roles: roles.map((role) => Object.freeze({ ...role, permissions: Object.freeze([...role.permissions]) })),
  });
}

function principalWith(roles, extra = {}) {
  return {
    sub: "u-1",
    schoolId: "school-a",
    schoolCode: "S2-A",
    role: roles[0]?.label ?? "Enseignant",
    permissions: [...new Set(roles.flatMap((role) => role.permissions))],
    operationScope: opScope(roles),
    ...extra,
  };
}

const teacherRole = { roleKey: "TEACHER", label: "Enseignant", scope: "assigned_classes", permissions: TEACHER_TOKENS };
const adminUpdateOnly = {
  roleKey: "SCHOOL_ADMIN",
  label: "Admin School",
  scope: "establishment",
  permissions: ["Notes:UPDATE", "Notes:READ", "Élèves:READ", "Élèves:UPDATE"],
};

// ───────────────────────────── S2-FIX-02 ─────────────────────────────

test("S2-FIX-02 : jeton documentaire porté par un seul rôle sans portée résolue ⇒ refus", () => {
  const prefetWithoutDocs = {
    roleKey: "PREFET_ETUDES", label: "Préfet", scope: "establishment", permissions: ["Élèves:READ"],
  };
  const unresolvedCustom = { roleKey: "ARCHIVISTE", label: "Archiviste", scope: null, permissions: ["Documents:READ"] };
  const principal = principalWith([prefetWithoutDocs, unresolvedCustom], { role: "Préfet" });
  assert.equal(principal.permissions.includes("Documents:READ"), true, "pré-requis : jeton présent dans l'union");
  assert.equal(
    documentTokenHoldersCoverStudent(principal, { classCode: "A2", classId: "c-a2" }, "Documents:READ"),
    false,
  );
});

test("S2-FIX-02 : aucun détenteur du jeton ⇒ refus (plus de délégation implicite)", () => {
  const principal = principalWith([adminUpdateOnly]);
  assert.equal(documentTokenHoldersCoverStudent(principal, { classCode: "A1" }, "Documents:READ"), false);
});

test("S2-FIX-02 : contrôles positifs — porteur Enseignant sur sa classe, porteur établissement", () => {
  const teacher = principalWith([teacherRole]);
  assert.equal(documentTokenHoldersCoverStudent(teacher, { classCode: "A1", classId: "c-a1" }, "Documents:READ"), true);
  assert.equal(documentTokenHoldersCoverStudent(teacher, { classCode: "A2", classId: "c-a2" }, "Documents:READ"), false);
  const secretary = principalWith([{
    roleKey: "SECRETARY", label: "Secrétaire", scope: "establishment", permissions: ["Documents:READ"],
  }]);
  assert.equal(documentTokenHoldersCoverStudent(secretary, { classCode: "A2" }, "Documents:READ"), true);
  // Sans portée d'opération (appelant interne) : contrat existant inchangé.
  assert.equal(documentTokenHoldersCoverStudent({ permissions: [] }, { classCode: "A2" }, "Documents:READ"), true);
});

// ───────────────────────────── S2-FIX-01 ─────────────────────────────

test("S2-FIX-01 : parcours décidé par l'action réelle (Enseignant CREATE A1 + Admin UPDATE établissement)", () => {
  const { gradeActionPath } = require("./evaluationGradeEntry");
  const principal = principalWith([teacherRole, adminUpdateOnly]);
  // Première saisie : seul l'Enseignant détient CREATE ⇒ gardes d'affectation.
  assert.equal(gradeActionPath(principal, null), "assigned");
  // Modification : l'Admin School détient UPDATE avec la portée établissement.
  assert.equal(gradeActionPath(principal, { id: "g-1" }), "establishment");
  // Ordre des rôles indifférent.
  assert.equal(gradeActionPath(principalWith([adminUpdateOnly, teacherRole]), { id: "g-1" }), "establishment");
});

test("S2-FIX-01 : permutation inverse — CREATE établissement, UPDATE enseignant", () => {
  const { gradeActionPath } = require("./evaluationGradeEntry");
  const schoolCreate = { roleKey: "PREFET_ETUDES", label: "Préfet", scope: "establishment", permissions: ["Notes:CREATE"] };
  for (const roles of [[teacherRole, schoolCreate], [schoolCreate, teacherRole]]) {
    const principal = principalWith(roles);
    assert.equal(gradeActionPath(principal, null), "establishment");
    assert.equal(gradeActionPath(principal, { id: "g-1" }), "assigned");
  }
});

test("S2-FIX-01 : action non détenue ⇒ refus explicite, jamais un parcours emprunté à l'autre action", () => {
  const { gradeActionPath } = require("./evaluationGradeEntry");
  const admin = principalWith([adminUpdateOnly], { role: "Admin School" });
  assert.throws(() => gradeActionPath(admin, null), (error) => error.statusCode === 403 && error.code === "OPERATION_SCOPE_DENY");
  // Variante sans exception (PostgreSQL : refus prononcé sous verrou par assertGradeActionScope).
  const { gradeActionAuthority, assertGradeActionScope } = require("./evaluationGradeEntry");
  assert.equal(gradeActionAuthority(admin, null), "denied");
  assert.throws(() => assertGradeActionScope(admin, null, { teacherGatesPassed: false }), (error) => error.code === "OPERATION_SCOPE_DENY");
  assert.equal(gradeActionPath(admin, { id: "g-1" }), "establishment");
  const updateOnlyTeacher = principalWith([{ ...teacherRole, permissions: ["Notes:UPDATE"] }]);
  assert.throws(() => gradeActionPath(updateOnlyTeacher, null), (error) => error.code === "OPERATION_SCOPE_DENY");
  assert.equal(gradeActionPath(updateOnlyTeacher, { id: "g-1" }), "assigned");
  // Portée non résolue : refus.
  assert.throws(
    () => gradeActionPath({ role: "Admin School", operationScope: { resolved: false } }, { id: "g-1" }),
    (error) => error.code === "OPERATION_SCOPE_DENY",
  );
  // Sans portée (appelants internes hors HTTP) : contrat historique par libellé.
  assert.equal(gradeActionPath({ role: "Enseignant" }, null), "assigned");
  assert.equal(gradeActionPath({ role: "Préfet" }, null), "establishment");
});

// ───────────────────────────── S2-FIX-03 / S2-FIX-04 (mode mémoire) ─────────────────────────────

function memoryRepo() {
  const repo = new FallbackRepository();
  const state = {
    evaluations: [
      { id: "EV-A1", schoolCode: "S2-A", classCode: "A1", classId: "c-a1", status: "open", active: true },
      { id: "EV-A2", schoolCode: "S2-A", classCode: "A2", classId: "c-a2", status: "open", active: true },
    ],
    students: [
      { id: "st-a1", studentCode: "EL-A1", classCode: "A1", classId: "c-a1" },
      { id: "st-a2", studentCode: "EL-A2", classCode: "A2", classId: "c-a2" },
    ],
  };
  repo.getBackOfficeState = async () => state;
  repo.notes = [
    { id: "NOTE-A2", studentId: "EL-A2", subject: "Maths", value: 12, evaluationId: "EV-A2", scale: 20, audit: [] },
  ];
  return repo;
}
const noteOf = (repo, id) => repo.notes.find((note) => note.id === id);
const body = (extra) => ({ subject: "Maths", value: 15, scale: 20, ...extra });

test("S2-FIX-04 : mode mémoire — Admin School sans Notes:CREATE refusé à la première saisie, sans écriture", async () => {
  const repo = memoryRepo();
  const before = repo.notes.length;
  await assert.rejects(
    repo.upsertGrade(body({ studentId: "EL-A1", evaluationId: "EV-A1" }), principalWith([adminUpdateOnly], { role: "Admin School" })),
    (error) => error.statusCode === 403 && error.code === "OPERATION_SCOPE_DENY",
  );
  assert.equal(repo.notes.length, before);
});

test("S2-FIX-04 : mode mémoire — Enseignant limité à ses classes affectées, contrôle positif en A1", async () => {
  const repo = memoryRepo();
  const teacher = principalWith([teacherRole]);
  await assert.rejects(
    repo.upsertGrade(body({ studentId: "EL-A2", evaluationId: "EV-A2" }), teacher),
    (error) => error.statusCode === 403 && error.code === "OPERATION_SCOPE_DENY",
  );
  assert.equal(noteOf(repo, "NOTE-A2").value, 12, "note de A2 inchangée");
  const saved = await repo.upsertGrade(body({ studentId: "EL-A1", evaluationId: "EV-A1" }), teacher);
  assert.equal(saved.value, 15);
  // Seconde écriture sur la même cible : modification (Notes:UPDATE), pas un doublon.
  await repo.upsertGrade(body({ studentId: "EL-A1", evaluationId: "EV-A1", value: 16 }), teacher);
  assert.equal(repo.notes.filter((note) => note.studentId === "EL-A1").length, 1);
});

test("S2-FIX-01 / S2-FIX-04 : mode mémoire — Enseignant + Admin School modifie une note de A2 (UPDATE établissement)", async () => {
  const repo = memoryRepo();
  const saved = await repo.upsertGrade(
    body({ studentId: "EL-A2", evaluationId: "EV-A2", value: 9 }),
    principalWith([teacherRole, adminUpdateOnly]),
  );
  assert.equal(saved.id, "NOTE-A2");
  assert.equal(noteOf(repo, "NOTE-A2").value, 9);
});

test("S2-FIX-03 / S2-FIX-04 : mode mémoire — identifiant client désignant la note d'un autre élève refusé, sans écriture", async () => {
  const repo = memoryRepo();
  await assert.rejects(
    repo.upsertGrade(body({ id: "NOTE-A2", studentId: "EL-A1", evaluationId: "EV-A1" }), principalWith([teacherRole])),
    (error) => error.statusCode === 409 && error.code === "GRADE_TARGET_MISMATCH",
  );
  const target = noteOf(repo, "NOTE-A2");
  assert.equal(target.value, 12);
  assert.equal(target.studentId, "EL-A2");
});

test("S2-FIX-04 : mode mémoire — sans portée vivante, un Enseignant ne peut pas écrire (affectations invérifiables)", async () => {
  const repo = memoryRepo();
  await assert.rejects(
    repo.upsertGrade(body({ studentId: "EL-A1", evaluationId: "EV-A1" }), { sub: "u-1", schoolCode: "S2-A", role: "Enseignant" }),
    (error) => error.statusCode === 403 && error.code === "OPERATION_SCOPE_DENY",
  );
});
