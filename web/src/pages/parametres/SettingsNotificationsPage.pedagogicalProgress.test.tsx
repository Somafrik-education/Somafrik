/**
 * PEDAGO-PROGRESSION-01 / PR 3 — règles de notification de la progression pédagogique.
 * Six événements affichés ; l'e-mail est verrouillé (canal hors `allowedChannels`) ; la validation
 * aux familles reste désactivée par défaut et activable par l'établissement.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { getSettings, patchSettings, school } = vi.hoisted(() => ({
  school: { code: "SCH-001", name: "Lycée Test" },
  getSettings: vi.fn(),
  patchSettings: vi.fn(),
}));

vi.mock("../../context/ActiveSchoolContext", () => ({
  useActiveSchool: () => ({ activeSchool: school }),
}));
vi.mock("../../lib/usePermissionContext", () => ({
  usePermissionContext: () => ({ user: { role: "Admin School" } }),
}));
vi.mock("../../lib/permissions", () => ({
  canManageEstablishmentSettings: () => true,
}));
vi.mock("../../lib/schoolNotificationSettingsApi", () => ({
  getSchoolNotificationSettings: (...args: unknown[]) => getSettings(...args),
  patchSchoolNotificationSettings: (...args: unknown[]) => patchSettings(...args),
}));

import { SettingsNotificationsPage } from "./SettingsPlaceholders";

const PEDAGO_CHANNELS = ["IN_APP", "PUSH"];
const on = { IN_APP: true, PUSH: true, EMAIL: false };
const off = { IN_APP: false, PUSH: false, EMAIL: false };
const FIXTURE = {
  schoolCode: "SCH-001",
  configured: true,
  events: {
    PEDAGO_CHAPTER_STARTED: { allowedRecipients: ["PARENT", "STUDENT"], allowedChannels: PEDAGO_CHANNELS, PARENT: on, STUDENT: on },
    PEDAGO_CHAPTER_COMPLETED: { allowedRecipients: ["PARENT", "STUDENT"], allowedChannels: PEDAGO_CHANNELS, PARENT: on, STUDENT: on },
    PEDAGO_PROGRESS_SUBMITTED: { allowedRecipients: ["TEACHER", "SCHOOL_ADMIN"], allowedChannels: PEDAGO_CHANNELS, TEACHER: on, SCHOOL_ADMIN: on },
    PEDAGO_PROGRESS_VALIDATED: {
      allowedRecipients: ["PARENT", "STUDENT", "TEACHER", "SCHOOL_ADMIN"],
      allowedChannels: PEDAGO_CHANNELS,
      PARENT: off, STUDENT: off, TEACHER: on, SCHOOL_ADMIN: on,
    },
    PEDAGO_CORRECTION_REQUESTED: { allowedRecipients: ["TEACHER", "SCHOOL_ADMIN"], allowedChannels: PEDAGO_CHANNELS, TEACHER: on, SCHOOL_ADMIN: on },
    PEDAGO_CHAPTER_REOPENED: { allowedRecipients: ["TEACHER", "SCHOOL_ADMIN"], allowedChannels: PEDAGO_CHANNELS, TEACHER: on, SCHOOL_ADMIN: on },
  },
};

describe("PR3-WEB-SETTINGS — progression pédagogique", () => {
  beforeEach(() => {
    getSettings.mockReset();
    patchSettings.mockReset();
    getSettings.mockResolvedValue(structuredClone(FIXTURE));
    patchSettings.mockImplementation(async () => structuredClone(FIXTURE));
  });

  it("affiche les six événements avec des libellés français", async () => {
    render(<SettingsNotificationsPage />);
    for (const label of [
      "Chapitre commencé",
      "Chapitre terminé (déclaré)",
      "Progression soumise pour validation",
      "Progression validée",
      "Correction de progression demandée",
      "Chapitre rouvert",
    ]) {
      expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
    }
  });

  it("l'e-mail est verrouillé et jamais envoyé ; la validation aux familles est désactivée par défaut", async () => {
    const user = userEvent.setup();
    render(<SettingsNotificationsPage />);
    const email = await screen.findByRole("switch", { name: /Chapitre commencé — Parents — E-mail/ });
    expect(email).toBeDisabled();
    expect(email).toHaveAttribute("aria-checked", "false");
    await user.click(email);
    expect(patchSettings).not.toHaveBeenCalled();

    const validatedParentApp = screen.getByRole("switch", { name: /Progression validée — Parents — Application/ });
    expect(validatedParentApp).toHaveAttribute("aria-checked", "false");
    await user.click(validatedParentApp);
    await waitFor(() => expect(patchSettings).toHaveBeenCalledWith("SCH-001", {
      events: { PEDAGO_PROGRESS_VALIDATED: { PARENT: { IN_APP: true } } },
    }));
  });
});

describe("PR3-WEB-SETTINGS — enregistrement des règles affichées", () => {
  it("un canal hors allowedChannels est toujours enregistré désactivé", async () => {
    const actual = await vi.importActual<typeof import("../../lib/schoolNotificationSettingsApi")>(
      "../../lib/schoolNotificationSettingsApi",
    );
    const patch = actual.patchFromDisplayedRules({
      schoolCode: "SCH-001",
      events: {
        PEDAGO_CHAPTER_STARTED: { allowedRecipients: ["PARENT"], allowedChannels: ["IN_APP", "PUSH"], PARENT: { IN_APP: true, PUSH: true } as never },
      } as never,
    });
    expect(patch.events.PEDAGO_CHAPTER_STARTED?.PARENT).toEqual({ IN_APP: true, PUSH: true, EMAIL: false });
  });
});
