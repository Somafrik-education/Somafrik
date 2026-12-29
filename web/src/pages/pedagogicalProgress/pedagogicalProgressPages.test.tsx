import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const { api, auth, perms } = vi.hoisted(() => ({
  api: {
    getSettings: vi.fn(),
    updateSchoolSettings: vi.fn(),
    updateClassSettings: vi.fn(),
    listCourses: vi.fn(),
    getCourseProgram: vi.fn(),
    createProgram: vi.fn(),
    updateProgram: vi.fn(),
    addChapter: vi.fn(),
    updateChapter: vi.fn(),
    reorderChapters: vi.fn(),
    archiveChapter: vi.fn(),
    transition: vi.fn(),
    getChapterHistory: vi.fn(),
    getJournal: vi.fn(),
    listValidations: vi.fn(),
    getStudentOverview: vi.fn(),
    getStudentJournal: vi.fn(),
  },
  auth: { user: { role: "Parent", children: [] as Record<string, unknown>[], linkedStudent: null as null | Record<string, unknown> } },
  perms: { tokens: new Set<string>() },
}));

vi.mock("../../lib/pedagogicalProgressApi", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pedagogicalProgressApi: api,
}));
vi.mock("../../context/AuthContext", () => ({ useAuth: () => ({ session: { user: auth.user } }) }));
vi.mock("../../context/DataContext", () => ({ useData: () => ({ state: { students: [] } }) }));
vi.mock("../../lib/usePermissionContext", () => ({ usePermissionContext: () => ({ user: { role: "Enseignant" }, rolePermissions: {} }) }));
vi.mock("../../lib/parentNotes", () => ({
  parentLinkedStudents: () => auth.user.children,
  parentStudentLabel: (row: { firstName?: string }) => row?.firstName ?? "",
}));
vi.mock("../../lib/permissions", () => ({
  canReadView: () => true,
  hasPedagoPermission: (_ctx: unknown, feature: string, action: string) => perms.tokens.has(`${feature}:${action}`),
}));

import { ClassJournalPage } from "./ClassJournalPage";
import { ValidationQueuePage } from "./ValidationQueuePage";
import { PedagogicalProgressSettingsPage } from "./PedagogicalProgressSettingsPage";
import { CourseProgramPage } from "./CourseProgramPage";

const CHILD_A = "11111111-1111-4111-8111-111111111111";
const CHILD_B = "22222222-2222-4222-8222-222222222222";

function renderAt(path: string, routePath: string, element: JSX.Element) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path={routePath} element={element} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  perms.tokens = new Set();
  api.getChapterHistory.mockResolvedValue({ chapter: {}, events: [], decisions: [] });
});

describe("Journal de classe — Parent / Élève", () => {
  const overview = (validatedOnly: boolean) => ({
    studentId: CHILD_B,
    academicYearId: "y",
    classId: "k",
    className: "6e A",
    validatedOnly,
    courses: [
      {
        schoolCourseId: "sc1",
        subjectName: "Mathématiques",
        status: "in_progress",
        statusLabel: null,
        validatedPercent: 30,
        remainingPercent: 70,
        ...(validatedOnly ? {} : { declaredPercent: 55, declaredStatus: "pending_validation" }),
        chapters: [
          { id: "ch1", parentChapterId: null, title: "Fractions", displayOrder: 1, validatedPercent: 100, ...(validatedOnly ? {} : { declaredPercent: 100, teachingStatus: "completed", validationStatus: "validated" }) },
          { id: "ch2", parentChapterId: null, title: "Géométrie", displayOrder: 2, validatedPercent: 0, ...(validatedOnly ? {} : { declaredPercent: 40, teachingStatus: "in_progress", validationStatus: "pending_validation" }) },
          { id: "ch3", parentChapterId: null, title: "Statistiques", displayOrder: 3, validatedPercent: null, ...(validatedOnly ? {} : { declaredPercent: 0, teachingStatus: "not_started", validationStatus: null }) },
        ],
      },
    ],
  });

  it("sélecteur d'enfant, chapitres groupés, déclaré libellé en secondaire, studentId de la notification respecté", async () => {
    auth.user = { role: "Parent", children: [{ id: CHILD_A, firstName: "Awa" }, { id: CHILD_B, firstName: "Bintou" }], linkedStudent: null };
    api.getStudentOverview.mockResolvedValue(overview(false));
    api.getStudentJournal.mockResolvedValue({ events: [{ id: "e1", eventType: "progress_validated", occurredOn: "2026-11-02", subjectName: "Mathématiques", chapterTitle: "Fractions", validatedPercent: 100 }], nextCursor: null });
    renderAt(`/journal-de-classe?studentId=${CHILD_B}&chapterId=ch2`, "/journal-de-classe", <ClassJournalPage />);
    await screen.findByText("Mathématiques");
    expect(api.getStudentOverview).toHaveBeenCalledWith(CHILD_B);
    expect(screen.getByLabelText("Enfant")).toHaveValue(CHILD_B);
    expect(screen.getByText(/Terminés \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/En cours \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/À venir \(1\)/)).toBeInTheDocument();
    expect(screen.getAllByText("Déclarée par l'enseignant").length).toBeGreaterThan(0);
    expect(screen.getByTestId("family-chapter-ch2").className).toMatch(/ring-brand/);
    expect(screen.getByTestId("coverage-disclaimer")).toHaveTextContent("ne mesure ni les résultats ni la maîtrise");
    expect(within(screen.getByTestId("family-journal")).getByText(/Fractions/)).toBeInTheDocument();
  });

  it("mode « validée uniquement » : aucune donnée déclarée affichée", async () => {
    auth.user = { role: "Élève", children: [], linkedStudent: { studentId: CHILD_A } };
    api.getStudentOverview.mockResolvedValue(overview(true));
    api.getStudentJournal.mockResolvedValue({ events: [], nextCursor: null });
    renderAt("/journal-de-classe", "/journal-de-classe", <ClassJournalPage />);
    await screen.findByText("Mathématiques");
    expect(api.getStudentOverview).toHaveBeenCalledWith(CHILD_A);
    expect(screen.queryByText("Déclarée par l'enseignant")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Enfant")).not.toBeInTheDocument();
  });
});

describe("Validation pédagogique", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "ch9",
    title: "Équations",
    parentTitle: null,
    schoolCourseId: "sc1",
    classId: "k",
    className: "6e A",
    subjectName: "Maths",
    validatedPercent: 20,
    submittedPercent: 60,
    submittedProgressVersion: 7,
    submittedAt: "2026-11-03",
    canDecide: true,
    selfDecision: false,
    coveredTopics: "Équations du premier degré",
    publicNote: null,
    ...over,
  });

  it("avant / après puis validation avec la version soumise", async () => {
    perms.tokens.add("Progression pédagogique — Valider:CREATE");
    api.listValidations.mockResolvedValueOnce({ pending: [row({})] }).mockResolvedValueOnce({ pending: [] });
    api.transition.mockResolvedValue({});
    renderAt("/v?chapterId=ch9", "/v", <ValidationQueuePage />);
    const detail = await screen.findByTestId("validation-detail");
    expect(within(detail).getByText("20 %")).toBeInTheDocument();
    expect(within(detail).getByText("60 %")).toBeInTheDocument();
    await userEvent.click(within(detail).getByRole("button", { name: "Valider" }));
    await waitFor(() => expect(api.transition).toHaveBeenCalledWith("ch9", "validate", { expectedProgressVersion: 7, comment: undefined }));
    expect(await screen.findByText("Progression validée.")).toBeInTheDocument();
  });

  it("auto-validation interdite : aucune décision proposée", async () => {
    perms.tokens.add("Progression pédagogique — Valider:CREATE");
    api.listValidations.mockResolvedValue({ pending: [row({ canDecide: false, selfDecision: true })] });
    renderAt("/v?chapterId=ch9", "/v", <ValidationQueuePage />);
    const detail = await screen.findByTestId("validation-detail");
    expect(within(detail).queryByRole("button", { name: "Valider" })).not.toBeInTheDocument();
    expect(within(detail).getByText(/une autre personne autorisée doit valider/)).toBeInTheDocument();
  });
});

describe("Paramétrage", () => {
  it("activation verrouillée : interrupteurs d'activation bloqués", async () => {
    perms.tokens.add("Paramètres Établissement:UPDATE");
    api.getSettings.mockResolvedValue({
      school: { enabled: false, familiesValidatedOnly: false, configured: false },
      activationAllowed: false,
      academicYearId: "y",
      classes: [{ classId: "k1", className: "6e A", classCode: "6A", classStatus: "active", configured: false, enabled: false, selfValidationAllowed: false, rowVersion: null, enabledAt: null, disabledAt: null }],
    });
    renderAt("/p", "/p", <PedagogicalProgressSettingsPage />);
    expect(await screen.findByText("Activation verrouillée")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /Activer la progression pédagogique/ })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Activer pour 6e A" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: /n'afficher que la progression validée/ })).not.toBeDisabled();
  });
});

describe("Table des matières et déclaration", () => {
  const program = {
    course: { schoolCourseId: "sc1", subjectName: "Maths", className: "6e A" },
    authority: "teacher",
    moduleActive: true,
    selfValidationAllowed: false,
    program: { id: "p1", weightingMethod: "equal", structureVersion: 3, rowVersion: 2 },
    progress: { status: "in_progress", statusLabel: null, declaredPercent: 20, validatedPercent: 0, remainingPercent: 80, weightingMethod: "equal", counts: {} },
    chapters: [
      { id: "a", parentChapterId: null, title: "Nombres", displayOrder: 1, teachingStatus: "in_progress", validationStatus: "none", declaredPercent: 40, validatedPercent: null, derived: false, archivedAt: null, rowVersion: 5, weight: 1, plannedHours: 4 },
      { id: "b", parentChapterId: null, title: "Géométrie", displayOrder: 2, teachingStatus: "not_started", validationStatus: "none", declaredPercent: 0, validatedPercent: null, derived: false, archivedAt: null, rowVersion: 1, weight: 1, plannedHours: 4 },
    ],
  };

  it("fiche chapitre ouverte depuis chapterId, déclaration par pas de 5, réordonnancement ↑", async () => {
    perms.tokens = new Set(["Progression pédagogique:CREATE", "Progression pédagogique:UPDATE"]);
    api.getCourseProgram.mockResolvedValue(program);
    api.transition.mockResolvedValue({});
    api.reorderChapters.mockResolvedValue({});
    renderAt("/c/sc1?chapterId=a", "/c/:schoolCourseId", <CourseProgramPage />);
    const panel = await screen.findByTestId("chapter-panel");
    await userEvent.click(within(panel).getByRole("button", { name: "Augmenter de 5 %" }));
    await userEvent.click(within(panel).getByRole("button", { name: "Déclarer la progression" }));
    await waitFor(() =>
      expect(api.transition).toHaveBeenCalledWith("a", "progress", expect.objectContaining({ expectedRowVersion: 5, percent: 45 })),
    );
    await userEvent.click(screen.getByRole("button", { name: "Monter Géométrie" }));
    await waitFor(() =>
      expect(api.reorderChapters).toHaveBeenCalledWith("p1", { chapterIds: ["b", "a"], parentChapterId: null, expectedStructureVersion: 3 }),
    );
  });

  it("lecture seule sans jeton d'écriture", async () => {
    api.getCourseProgram.mockResolvedValue(program);
    renderAt("/c/sc1?chapterId=a", "/c/:schoolCourseId", <CourseProgramPage />);
    const panel = await screen.findByTestId("chapter-panel");
    expect(within(panel).queryByRole("button", { name: "Déclarer la progression" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ajouter un chapitre" })).not.toBeInTheDocument();
  });
});
