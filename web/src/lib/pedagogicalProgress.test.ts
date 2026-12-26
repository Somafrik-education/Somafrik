import { describe, expect, it } from "vitest";
import {
  weightingIssueMessage,
  buildDashboard,
  chapterActions,
  familyChapterGroup,
  familyStudentId,
  formatPercent,
  moveWithinLevel,
  orderChapters,
  pedagoErrorMessage,
} from "./pedagogicalProgress";
import type { Chapter, CourseRow } from "./pedagogicalProgressApi";
import { canReadView, type PermissionContext } from "./permissions";
import { NAV_ITEMS, PARENT_NAV_ITEMS, VIEW_PERMISSION_FEATURES } from "./constants";

function chapter(over: Partial<Chapter>): Chapter {
  return {
    id: "c1",
    programId: "p1",
    parentChapterId: null,
    title: "Chapitre",
    description: null,
    objectives: null,
    displayOrder: 1,
    plannedHours: null,
    weight: 1,
    plannedStartDate: null,
    plannedEndDate: null,
    actualStartDate: null,
    actualEndDate: null,
    teachingStatus: "not_started",
    validationStatus: "none",
    declaredPercent: 0,
    validatedPercent: null,
    remainingPercent: 100,
    derived: false,
    late: false,
    cycle: 1,
    progressVersion: 1,
    submittedProgressVersion: null,
    submittedPercent: null,
    submittedAt: null,
    submittedBy: null,
    validatedAt: null,
    validatedBy: null,
    coveredTopics: null,
    publicNote: null,
    rowVersion: 1,
    archivedAt: null,
    archiveReason: null,
    ...over,
  };
}

describe("PEDAGO PR2 — gardes d'actions (miroir du workflow serveur)", () => {
  it("non commencé : seul Démarrer", () => {
    expect(chapterActions(chapter({}))).toEqual(["start"]);
  });
  it("en cours avec déclaration > validé : déclarer, terminer, soumettre et rouvrir", () => {
    expect(chapterActions(chapter({ teachingStatus: "in_progress", declaredPercent: 40, validatedPercent: 20 }))).toEqual(["progress", "complete", "submit", "reopen"]);
  });
  it("réouverture sur validation conservée, y compris zéro et soumission en attente", () => {
    for (const validationStatus of ["none", "pending", "correction_requested", "validated"] as const) {
      expect(chapterActions(chapter({ teachingStatus: "in_progress", declaredPercent: 60, validatedPercent: 50, validationStatus }))).toContain("reopen");
    }
    expect(chapterActions(chapter({ teachingStatus: "in_progress", declaredPercent: 10, validatedPercent: 0 }))).toContain("reopen");
    expect(chapterActions(chapter({ teachingStatus: "in_progress", declaredPercent: 10, validatedPercent: null }))).not.toContain("reopen");
    expect(chapterActions(chapter({ teachingStatus: "in_progress", validatedPercent: 50, archivedAt: "2026-01-01" }))).toEqual([]);
    expect(chapterActions(chapter({ teachingStatus: "in_progress", validatedPercent: 50, derived: true }))).toEqual([]);
  });
  it("soumission en attente : pas de nouvelle soumission", () => {
    expect(chapterActions(chapter({ teachingStatus: "in_progress", declaredPercent: 40, validationStatus: "pending" }))).toEqual(["progress", "complete"]);
  });
  it("terminé validé : soumettre interdit, rouvrir possible", () => {
    expect(chapterActions(chapter({ teachingStatus: "completed", declaredPercent: 100, validatedPercent: 100, validationStatus: "validated" }))).toEqual(["reopen"]);
  });
  it("chapitre calculé ou archivé : aucune action", () => {
    expect(chapterActions(chapter({ derived: true, teachingStatus: "in_progress" }))).toEqual([]);
    expect(chapterActions(chapter({ archivedAt: "2026-01-01" }))).toEqual([]);
  });
});

describe("PEDAGO PR2 — table des matières", () => {
  const list = [
    chapter({ id: "a", displayOrder: 2 }),
    chapter({ id: "b", displayOrder: 1 }),
    chapter({ id: "a1", parentChapterId: "a", displayOrder: 1 }),
    chapter({ id: "x", displayOrder: 3, archivedAt: "2026-01-01" }),
  ];
  it("ordonne en arbre avec profondeur", () => {
    expect(orderChapters(list).map((row) => `${row.id}:${row.depth}`)).toEqual(["b:0", "a:0", "a1:1", "x:0"]);
  });
  it("déplacement ↑/↓ : tous les chapitres actifs du niveau, archivés exclus", () => {
    expect(moveWithinLevel(list, "a", -1)).toEqual({ ids: ["a", "b"], parentChapterId: null });
    expect(moveWithinLevel(list, "a", 1)).toBeNull();
    expect(moveWithinLevel(list, "a1", -1)).toBeNull();
  });
});

describe("PEDAGO PR2 — tableau de bord (agrégation client, aucune donnée inventée)", () => {
  const course = (over: Partial<CourseRow> & { declared?: number; validated?: number; pending?: number; late?: number }): CourseRow => ({
    schoolCourseId: over.schoolCourseId ?? "sc",
    courseCode: "C",
    classId: over.classId ?? "k1",
    className: over.className ?? "6e A",
    subjectId: "s",
    subjectName: "Maths",
    academicYearId: "y",
    status: "active",
    classStatus: "active",
    moduleActive: over.moduleActive ?? true,
    programId: "p",
    progress: {
      status: over.progress?.status ?? "in_progress",
      statusLabel: null,
      declaredPercent: over.declared ?? 0,
      validatedPercent: over.validated ?? 0,
      remainingPercent: 0,
      weightingMethod: "equal",
      counts: { chapters: 1, leaves: 1, notStarted: 0, inProgress: 1, completed: 0, pendingValidation: over.pending ?? 0, validated: 0, correctionRequested: 0, late: over.late ?? 0 },
    },
  });
  it("moyennes et compteurs par classe ; cours inactifs exclus des moyennes", () => {
    const summary = buildDashboard([
      course({ schoolCourseId: "1", declared: 60, validated: 40, pending: 1 }),
      course({ schoolCourseId: "2", declared: 20, validated: 0, late: 2 }),
      course({ schoolCourseId: "3", classId: "k2", className: "5e B", moduleActive: false, declared: 90, validated: 90 }),
      course({ schoolCourseId: "4", progress: { status: "not_provided" } as CourseRow["progress"] }),
    ]);
    expect(summary.courses).toBe(4);
    expect(summary.activeCourses).toBe(3);
    expect(summary.withoutProgram).toBe(1);
    expect(summary.declaredPercent).toBe(40);
    expect(summary.validatedPercent).toBe(20);
    expect(summary.pendingValidation).toBe(1);
    expect(summary.late).toBe(2);
    expect(summary.byClass.map((group) => group.label)).toEqual(["5e B", "6e A"]);
    expect(summary.byClass[0].validatedPercent).toBeNull();
  });
});

describe("PEDAGO PR2 — familles", () => {
  it("identifiant élève : UUID uniquement", () => {
    expect(familyStudentId({ id: "EL-001", studentId: "8C2B5E7A-1111-4222-8333-944455556666" })).toBe("8c2b5e7a-1111-4222-8333-944455556666");
    expect(familyStudentId({ id: "EL-001" })).toBeNull();
    expect(familyStudentId(null)).toBeNull();
  });
  it("regroupement terminé / en cours / à venir, y compris en mode validée uniquement", () => {
    expect(familyChapterGroup({ validatedPercent: 100 })).toBe("done");
    expect(familyChapterGroup({ validatedPercent: 30 })).toBe("in_progress");
    expect(familyChapterGroup({ validatedPercent: null })).toBe("upcoming");
    expect(familyChapterGroup({ validatedPercent: 0, teachingStatus: "in_progress" })).toBe("in_progress");
  });
  it("format et erreurs", () => {
    expect(formatPercent(42.25)).toBe("42,3 %");
    expect(pedagoErrorMessage({ code: "PEDAGO_SELF_VALIDATION_FORBIDDEN" })).toMatch(/Auto-validation interdite/);
    expect(pedagoErrorMessage({ code: "PEDAGO_VERSION_CONFLICT" })).toMatch(/Rechargez/);
    expect(pedagoErrorMessage({ status: 404 })).toMatch(/introuvable/);
  });
});

describe("PEDAGO PR2 — vues Web et rôles", () => {
  const ctx = (role: string, permissions: string[]): PermissionContext => ({
    user: { role, permissions, schoolCode: "SCH-1" } as PermissionContext["user"],
    rolePermissions: { [role]: permissions },
    permissionsReady: true,
  });
  const all = [
    "Progression pédagogique:READ",
    "Progression pédagogique:CREATE",
    "Progression pédagogique — Valider:READ",
    "Paramètres Établissement:READ",
  ];

  it("les vues sont mappées aux modules RBAC du socle", () => {
    expect(VIEW_PERMISSION_FEATURES.pedagogicalProgress).toBe("Progression pédagogique");
    expect(VIEW_PERMISSION_FEATURES.pedagogicalValidation).toBe("Progression pédagogique — Valider");
    expect(NAV_ITEMS.some((item) => item.path === "/progression-pedagogique" && item.schoolOnly)).toBe(true);
    expect(PARENT_NAV_ITEMS.some((item) => item.path === "/journal-de-classe")).toBe(true);
  });
  it("Superadmin et Admin Pays : aucune vue du module", () => {
    for (const role of ["Super Admin", "Admin Pays"]) {
      for (const view of ["pedagogicalProgress", "pedagogicalValidation", "classJournal", "pedagogicalProgressSettings"]) {
        expect(canReadView(ctx(role, [...all, "ALL_PRIVILEGES"]), view)).toBe(false);
      }
    }
  });
  it("Enseignant : progression, sans paramétrage ni journal familial", () => {
    const teacher = ctx("Enseignant", ["Progression pédagogique:READ", "Progression pédagogique:CREATE"]);
    expect(canReadView(teacher, "pedagogicalProgress")).toBe(true);
    expect(canReadView(teacher, "pedagogicalValidation")).toBe(false);
    expect(canReadView(teacher, "pedagogicalProgressSettings")).toBe(false);
    expect(canReadView(teacher, "classJournal")).toBe(false);
  });
  it("Admin School : paramétrage et validation selon ses jetons", () => {
    const admin = ctx("Admin School", all);
    expect(canReadView(admin, "pedagogicalProgressSettings")).toBe(true);
    expect(canReadView(admin, "pedagogicalValidation")).toBe(true);
  });
  it("Parent : journal de classe uniquement, et seulement avec le jeton de lecture", () => {
    expect(canReadView(ctx("Parent", ["Progression pédagogique:READ"]), "classJournal")).toBe(true);
    expect(canReadView(ctx("Parent", ["Progression pédagogique:READ"]), "pedagogicalProgress")).toBe(false);
    expect(canReadView(ctx("Parent", []), "classJournal")).toBe(false);
    // Aucun alias : ALL_PRIVILEGES n'ouvre pas le module (miroir de la politique RBAC serveur).
    expect(canReadView(ctx("Parent", ["ALL_PRIVILEGES"]), "classJournal")).toBe(false);
    expect(canReadView(ctx("Admin School", ["ALL_PRIVILEGES"]), "pedagogicalProgress")).toBe(false);
  });
});

describe("weightingIssueMessage", () => {
  it("ne montre jamais un code brut et explique le repli", () => {
    expect(weightingIssueMessage(null)).toBeNull();
    expect(weightingIssueMessage("missing_planned_hours")).toMatch(/heures prévues/);
    expect(weightingIssueMessage("missing_planned_hours")).not.toMatch(/missing_planned_hours/);
  });
});
