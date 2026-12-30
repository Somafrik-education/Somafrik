/**
 * HOLD — un seul assistant sur la page configuration + Terminer → dashboard.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const { getStatus, getGuided, completeStep, finalize } = vi.hoisted(() => ({
  getStatus: vi.fn(),
  getGuided: vi.fn(),
  completeStep: vi.fn(),
  finalize: vi.fn(),
}));

vi.mock("../../lib/schoolSetupStatusApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/schoolSetupStatusApi")>();
  return {
    ...actual,
    schoolSetupStatusApi: {
      get: (...args: unknown[]) => getStatus(...args),
    },
  };
});

vi.mock("../../lib/schoolSetupGuidedApi", () => ({
    schoolSetupGuidedApi: {
      get: (...args: unknown[]) => getGuided(...args),
      completeStep: (...args: unknown[]) => completeStep(...args),
      finalize: (...args: unknown[]) => finalize(...args),
    },
}));

import { SchoolSetupSettingsPage } from "./SchoolSetupSettingsPage";

const guided40 = {
  schoolId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
  status: "configuration_required" as const,
  percent: 40,
  currentStep: 5,
  lastValidStep: 4,
  nextStepKey: "teachers",
  nextStepLabel: "Enseignants",
  completedSteps: ["establishment", "academicYear", "structure", "subjects"],
  steps: [
    { key: "establishment", index: 1, label: "Informations établissement", done: true, unlocked: true },
    { key: "academicYear", index: 2, label: "Année scolaire", done: true, unlocked: true },
    { key: "structure", index: 3, label: "Structure pédagogique", done: true, unlocked: true },
    { key: "subjects", index: 4, label: "Matières", done: true, unlocked: true },
    { key: "teachers", index: 5, label: "Enseignants", done: false, unlocked: true },
    { key: "students", index: 6, label: "Élèves", done: false, unlocked: false },
    { key: "finance", index: 7, label: "Finance", done: false, unlocked: false },
    { key: "pedagogy", index: 8, label: "Paramètres pédagogiques", done: false, unlocked: false },
    { key: "communication", index: 9, label: "Communication", done: false, unlocked: false },
    { key: "users", index: 10, label: "Utilisateurs et droits", done: false, unlocked: false },
  ],
  updatedAt: "2026-09-20T00:00:00.000Z",
};

const guided100 = {
  ...guided40,
  status: "operational" as const,
  percent: 100,
  currentStep: 10,
  lastValidStep: 10,
  nextStepKey: null,
  nextStepLabel: null,
  completedSteps: [
    "establishment",
    "academicYear",
    "structure",
    "subjects",
    "teachers",
    "students",
    "finance",
    "pedagogy",
    "communication",
    "users",
  ],
  steps: guided40.steps.map((step) => ({ ...step, done: true, unlocked: true })),
};

const lot1Payload = {
  status: "READY" as const,
  core: { academicYear: true, structure: true, classes: true },
  optional: {
    periods: true,
    subjects: false,
    teachers: false,
    students: true,
    feeGrids: false,
    notifications: false,
  },
  progress: { coreDone: 3, coreTotal: 3 },
};

describe("HOLD — SchoolSetupSettingsPage wizard exclusif", () => {
  beforeEach(() => {
    getStatus.mockReset();
    getGuided.mockReset();
    completeStep.mockReset();
    finalize.mockReset();
    getStatus.mockResolvedValue(lot1Payload);
    getGuided.mockResolvedValue(guided40);
  });

  it("n'affiche pas l'ancien assistant quand le guidé est disponible", async () => {
    render(
      <MemoryRouter>
        <SchoolSetupSettingsPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Configuration de votre établissement")).toBeInTheDocument();
    expect(screen.getByText("Étape 5 sur 10")).toBeInTheDocument();
    expect(screen.queryByText("Ces actions ouvrent les écrans existants")).not.toBeInTheDocument();
    expect(screen.queryByText("Assistant de configuration")).not.toBeInTheDocument();
    expect(screen.getByText(/Progression : 3 \/ 3/)).toBeInTheDocument();
  });

  it("affiche une erreur guidée explicite et ne présente le 3/3 qu'après cet échec", async () => {
    getGuided.mockRejectedValueOnce(new Error("réseau assistant indisponible"));
    render(
      <MemoryRouter>
        <SchoolSetupSettingsPage />
      </MemoryRouter>,
    );
    expect(screen.queryByText("Assistant de configuration")).not.toBeInTheDocument();
    expect(await screen.findByText(/réseau assistant indisponible/)).toBeInTheDocument();
    expect(screen.getByText(/parcours simplifié en 3 étapes/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Réessayer le chargement" })).toBeInTheDocument();
  });

  it("réessaie le guidé et remplace le parcours 3/3 après récupération", async () => {
    const user = userEvent.setup();
    let resolveGuided!: (payload: typeof guided40) => void;
    const retry = new Promise<typeof guided40>((resolve) => { resolveGuided = resolve; });
    getGuided.mockRejectedValueOnce(new Error("réseau guidé interrompu")).mockReturnValueOnce(retry);
    render(
      <MemoryRouter>
        <SchoolSetupSettingsPage />
      </MemoryRouter>,
    );
    await screen.findByText(/réseau guidé interrompu/);
    await user.click(screen.getByRole("button", { name: "Réessayer le chargement" }));
    expect(screen.getByText("Chargement de la configuration…")).toBeInTheDocument();
    expect(screen.queryByText("Assistant de configuration")).not.toBeInTheDocument();
    expect(screen.queryByText(/Progression : 3 \/ 3/)).not.toBeInTheDocument();
    resolveGuided(guided40);
    expect(await screen.findByText("Étape 5 sur 10")).toBeInTheDocument();
    expect(screen.queryByText("Assistant de configuration")).not.toBeInTheDocument();
    expect(screen.queryByText(/parcours simplifié en 3 étapes/)).not.toBeInTheDocument();
  });

  it("à 100 % Terminer confirme puis propose le Tableau de bord", async () => {
    const user = userEvent.setup();
    getGuided.mockResolvedValue(guided100);
    finalize.mockResolvedValue({ ...guided100, finalized: true, finalizedAt: "2026-09-21T00:00:00.000Z" });
    render(
      <MemoryRouter initialEntries={["/parametres/configuration-etablissement"]}>
        <Routes>
          <Route path="/parametres/configuration-etablissement" element={<SchoolSetupSettingsPage />} />
          <Route path="/tableau-de-bord" element={<h1>Tableau de bord</h1>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText("Étape 10 sur 10")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Terminer la configuration" }));
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(completeStep).not.toHaveBeenCalled();
    expect(await screen.findByText("Configuration de votre établissement terminée")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Tableau de bord" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Accéder au tableau de bord" }));
    expect(await screen.findByRole("heading", { name: "Tableau de bord" })).toBeInTheDocument();
  });

  it("à 100 % Vérifier puis Terminer confirme encore la finalisation", async () => {
    const user = userEvent.setup();
    getGuided.mockResolvedValue(guided100);
    finalize.mockResolvedValue({ ...guided100, finalized: true, finalizedAt: "2026-09-21T00:00:00.000Z" });
    render(
      <MemoryRouter initialEntries={["/parametres/configuration-etablissement"]}>
        <Routes>
          <Route path="/parametres/configuration-etablissement" element={<SchoolSetupSettingsPage />} />
          <Route path="/tableau-de-bord" element={<h1>Tableau de bord</h1>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText("Étape 10 sur 10")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Vérifier la configuration" }));
    expect(screen.getByText("Étape 1 sur 10")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Terminer la configuration" }));
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Configuration de votre établissement terminée")).toBeInTheDocument();
  });

  it("un rechargement conserve l'état terminé", async () => {
    getGuided.mockResolvedValue({ ...guided100, finalized: true, finalizedAt: "2026-09-21T00:00:00.000Z" });
    render(
      <MemoryRouter>
        <SchoolSetupSettingsPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Configuration de votre établissement terminée")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Terminer la configuration" })).not.toBeInTheDocument();
    expect(screen.getByText(/Progression : 3 \/ 3/)).toBeInTheDocument();
  });
});
