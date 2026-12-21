/**
 * PEDAGO-PROGRESSION-01 / PR 2 — correctif CTO P1-02 (Web).
 * Les réponses tardives (chargement initial ou pagination) ne doivent jamais alimenter le journal
 * d'un autre enfant ; données, curseur et erreur sont réinitialisés au changement d'enfant.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const { api, auth } = vi.hoisted(() => ({
  api: { getStudentOverview: vi.fn(), getStudentJournal: vi.fn() },
  auth: { user: { id: "parent-1", schoolCode: "CD-2026-0001", role: "Parent", children: [] as Record<string, unknown>[], linkedStudent: null } },
}));

vi.mock("../../lib/pedagogicalProgressApi", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pedagogicalProgressApi: api,
}));
vi.mock("../../context/AuthContext", () => ({ useAuth: () => ({ session: { user: auth.user } }) }));
vi.mock("../../context/DataContext", () => ({ useData: () => ({ state: { students: [] } }) }));
vi.mock("../../lib/parentNotes", () => ({
  parentLinkedStudents: () => auth.user.children,
  parentStudentLabel: (row: { firstName?: string }) => row?.firstName ?? "",
}));

import { ClassJournalPage } from "./ClassJournalPage";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const overviewOf = (studentId: string, className: string) => ({
  studentId,
  academicYearId: "y",
  classId: `k-${studentId}`,
  className,
  validatedOnly: false,
  courses: [],
});
const eventOf = (id: string, chapterTitle: string) => ({
  id,
  eventType: "progress_validated",
  occurredOn: "2026-11-02",
  subjectName: "Mathématiques",
  chapterTitle,
  validatedPercent: 50,
});

/** Routeur HTTP simulé : une promesse différée par (élève, curseur), résolue dans l'ordre choisi. */
function httpLog() {
  const overview = new Map<string, Deferred<unknown>>();
  const journal = new Map<string, Deferred<unknown>>();
  /** Toutes les promesses, anciennes comprises (réponses tardives d'une session précédente). */
  const all: Array<{ key: string; d: Deferred<unknown> }> = [];
  const calls: string[] = [];
  api.getStudentOverview.mockImplementation((studentId: string) => {
    calls.push(`overview:${studentId}`);
    const d = deferred<unknown>();
    overview.set(studentId, d);
    all.push({ key: `overview:${studentId}`, d });
    return d.promise;
  });
  api.getStudentJournal.mockImplementation((studentId: string, params: { cursor?: string } = {}) => {
    const key = `${studentId}:${params.cursor ?? ""}`;
    calls.push(`journal:${key}`);
    const d = deferred<unknown>();
    journal.set(key, d);
    all.push({ key: `journal:${key}`, d });
    return d.promise;
  });
  return { overview, journal, calls, all };
}

function journalTree(path: string) {
  return (
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/journal-de-classe" element={<ClassJournalPage />} />
      </Routes>
    </MemoryRouter>
  );
}

function renderJournal(path: string) {
  return render(journalTree(path));
}

beforeEach(() => {
  auth.user.id = "parent-1";
  api.getStudentOverview.mockReset();
  api.getStudentJournal.mockReset();
  auth.user.children = [
    { studentUuid: A, firstName: "Awa" },
    { studentUuid: B, firstName: "Bintou" },
  ];
});

describe("P1-02 — isolation des réponses asynchrones (Web)", () => {
  it("une page tardive de A n'est jamais ajoutée au journal de B ; curseur réinitialisé", async () => {
    const http = httpLog();
    renderJournal(`/journal-de-classe?studentId=${A}`);
    await act(async () => {
      http.overview.get(A)!.resolve(overviewOf(A, "6e A"));
      http.journal.get(`${A}:`)!.resolve({ events: [eventOf("a1", "Chapitre-A1")], nextCursor: "cursor-A" });
    });
    await screen.findByText(/Chapitre-A1/);
    await userEvent.click(screen.getByRole("button", { name: "Afficher plus" }));
    expect(http.calls).toContain(`journal:${A}:cursor-A`);

    // Changement d'enfant pendant que la page 2 de A est en vol.
    await userEvent.selectOptions(screen.getByLabelText("Enfant"), B);
    await act(async () => {
      http.overview.get(B)!.resolve(overviewOf(B, "5e B"));
      http.journal.get(`${B}:`)!.resolve({ events: [eventOf("b1", "Chapitre-B1")], nextCursor: null });
    });
    await screen.findByText(/Chapitre-B1/);

    // La page 2 de A arrive en retard.
    await act(async () => {
      http.journal.get(`${A}:cursor-A`)!.resolve({ events: [eventOf("a2", "Chapitre-A2")], nextCursor: "cursor-A2" });
    });
    expect(screen.queryByText(/Chapitre-A2/)).toBeNull();
    expect(screen.queryByText(/Chapitre-A1/)).toBeNull();
    expect(screen.getByText(/Chapitre-B1/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Afficher plus" })).toBeNull();
    expect(screen.getByText("5e B")).toBeTruthy();
  });

  it("réponses initiales reçues dans le désordre : seul l'enfant affiché est rendu", async () => {
    const http = httpLog();
    renderJournal(`/journal-de-classe?studentId=${A}`);
    await waitFor(() => expect(http.overview.has(A)).toBe(true));
    await userEvent.selectOptions(screen.getByLabelText("Enfant"), B);
    await waitFor(() => expect(http.overview.has(B)).toBe(true));
    await act(async () => {
      http.overview.get(B)!.resolve(overviewOf(B, "5e B"));
      http.journal.get(`${B}:`)!.resolve({ events: [eventOf("b1", "Chapitre-B1")], nextCursor: null });
    });
    await screen.findByText(/Chapitre-B1/);
    await act(async () => {
      http.overview.get(A)!.resolve(overviewOf(A, "6e A"));
      http.journal.get(`${A}:`)!.resolve({ events: [eventOf("a1", "Chapitre-A1")], nextCursor: "cursor-A" });
    });
    expect(screen.queryByText(/Chapitre-A1/)).toBeNull();
    expect(screen.queryByText("6e A")).toBeNull();
    expect(screen.getByText("5e B")).toBeTruthy();
  });

  it("une erreur tardive de pagination de A n'apparaît pas sur B", async () => {
    const http = httpLog();
    renderJournal(`/journal-de-classe?studentId=${A}`);
    await act(async () => {
      http.overview.get(A)!.resolve(overviewOf(A, "6e A"));
      http.journal.get(`${A}:`)!.resolve({ events: [eventOf("a1", "Chapitre-A1")], nextCursor: "cursor-A" });
    });
    await userEvent.click(await screen.findByRole("button", { name: "Afficher plus" }));
    await userEvent.selectOptions(screen.getByLabelText("Enfant"), B);
    await act(async () => {
      http.overview.get(B)!.resolve(overviewOf(B, "5e B"));
      http.journal.get(`${B}:`)!.resolve({ events: [eventOf("b1", "Chapitre-B1")], nextCursor: "cursor-B" });
    });
    await screen.findByText(/Chapitre-B1/);
    await act(async () => {
      http.journal.get(`${A}:cursor-A`)!.reject(Object.assign(new Error("Accès refusé"), { status: 403, code: "PEDAGO_FORBIDDEN" }));
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/refus|Accès/i)).toBeNull();
    // La pagination de B utilise le curseur de B, jamais celui de A.
    await userEvent.click(screen.getByRole("button", { name: "Afficher plus" }));
    expect(http.calls).toContain(`journal:${B}:cursor-B`);
    expect(http.calls.filter((call) => call === `journal:${B}:cursor-A`)).toHaveLength(0);
  });

  it.each([401, 403, 404])("perte d'accès %i en cours de pagination : données, événements et curseur effacés", async (status) => {
    const http = httpLog();
    renderJournal(`/journal-de-classe?studentId=${A}`);
    await act(async () => {
      http.overview.get(A)!.resolve(overviewOf(A, "6e A"));
      http.journal.get(`${A}:`)!.resolve({ events: [eventOf("a1", "Chapitre-A1")], nextCursor: "cursor-A" });
    });
    await userEvent.click(await screen.findByRole("button", { name: "Afficher plus" }));
    await act(async () => {
      http.journal.get(`${A}:cursor-A`)!.reject(Object.assign(new Error("Accès retiré"), { status }));
    });
    expect(screen.queryByText(/Chapitre-A1/)).toBeNull();
    expect(screen.queryByText("6e A")).toBeNull();
    expect(screen.queryByRole("button", { name: "Afficher plus" })).toBeNull();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("changement de compte : anciennes données jamais affichées, réponses tardives de l'ancien compte ignorées", async () => {
    const http = httpLog();
    const view = renderJournal(`/journal-de-classe?studentId=${A}`);
    await act(async () => {
      http.overview.get(A)!.resolve(overviewOf(A, "compte-1"));
      http.journal.get(`${A}:`)!.resolve({ events: [eventOf("a1", "Chapitre-compte-1")], nextCursor: "cursor-1" });
    });
    await userEvent.click(await screen.findByRole("button", { name: "Afficher plus" }));
    const oldPage = http.all.find((row) => row.key === `journal:${A}:cursor-1`)!.d;

    // Autre compte (même enfant rattaché) sur le même navigateur.
    auth.user.id = "parent-2";
    view.rerender(journalTree(`/journal-de-classe?studentId=${A}`));
    expect(screen.queryByText(/Chapitre-compte-1/)).toBeNull();
    expect(screen.queryByText("compte-1")).toBeNull();
    await waitFor(() => expect(http.all.filter((row) => row.key === `overview:${A}`)).toHaveLength(2));
    const [newOverview] = http.all.filter((row) => row.key === `overview:${A}`).slice(1);
    const [newJournal] = http.all.filter((row) => row.key === `journal:${A}:`).slice(1);

    // Réponse tardive de l'ancien compte.
    await act(async () => {
      oldPage.resolve({ events: [eventOf("a2", "Chapitre-compte-1-page-2")], nextCursor: "cursor-1b" });
    });
    expect(screen.queryByText(/Chapitre-compte-1/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Afficher plus" })).toBeNull();

    await act(async () => {
      newOverview.d.resolve(overviewOf(A, "compte-2"));
      newJournal.d.resolve({ events: [eventOf("b1", "Chapitre-compte-2")], nextCursor: null });
    });
    expect(await screen.findByText(/Chapitre-compte-2/)).toBeTruthy();
    expect(screen.queryByText(/Chapitre-compte-1/)).toBeNull();
  });

  it("PR3 — ouverture depuis une notification : élève non rattaché refusé, aucun repli ni appel", async () => {
    const http = httpLog();
    renderJournal(`/journal-de-classe?studentId=99999999-9999-4999-8999-999999999999&chapterId=${A}`);
    expect(await screen.findByText("Élève non rattaché")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(http.calls).toEqual([]);
  });

  it("PR3 — ouverture depuis une notification : enfant de la notification présélectionné, sélecteur ensuite maître", async () => {
    const http = httpLog();
    renderJournal(`/journal-de-classe?studentId=${B}&chapterId=${A}`);
    await waitFor(() => expect(http.calls).toContain(`overview:${B}`));
    expect((screen.getByLabelText("Enfant") as HTMLSelectElement).value).toBe(B);
    await act(async () => {
      http.overview.get(B)!.resolve(overviewOf(B, "5e B"));
      http.journal.get(`${B}:`)!.resolve({ events: [eventOf("b1", "Chapitre-B1")], nextCursor: null });
    });
    await screen.findByText(/Chapitre-B1/);
    await userEvent.selectOptions(screen.getByLabelText("Enfant"), A);
    await waitFor(() => expect(http.calls).toContain(`overview:${A}`));
    expect((screen.getByLabelText("Enfant") as HTMLSelectElement).value).toBe(A);
    expect(http.calls.filter((call) => call.startsWith("overview:"))).toEqual([`overview:${B}`, `overview:${A}`]);
  });
});

