/**
 * PEDAGO-PROGRESSION-01 / PR 3 — notification de progression pédagogique dans l'inbox Web.
 *
 * Réception interne : la notification s'affiche. Ouverture : tant que l'écran de la PR 2 n'est pas
 * intégré, la cible `pedagogical_progress` n'est jamais ouvrable (aucune navigation, message
 * explicite). Cible vidée par le serveur (droits révoqués, autre établissement) : message générique.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { navigateSpy, listSpy, markReadSpy, archiveSpy, notifySpy, toastSpy } = vi.hoisted(() => ({
  navigateSpy: vi.fn(),
  listSpy: vi.fn(),
  markReadSpy: vi.fn(),
  archiveSpy: vi.fn(),
  notifySpy: vi.fn(),
  toastSpy: vi.fn(),
}));

vi.mock("react-router-dom", () => ({
  useNavigate: () => navigateSpy,
}));

vi.mock("../../context/ActiveSchoolContext", () => ({
  useActiveSchool: () => ({ activeSchoolCode: "SCH-001" }),
}));

vi.mock("../../lib/usePermissionContext", () => ({
  useFeaturePermissions: () => ({ canCreate: false }),
  usePermissionContext: () => ({ user: null, rolePermissions: {} }),
}));

vi.mock("../../lib/internalNotificationsApi", () => ({
  internalNotificationsApi: {
    list: (...args: unknown[]) => listSpy(...args),
    markRead: (...args: unknown[]) => markReadSpy(...args),
    archive: (...args: unknown[]) => archiveSpy(...args),
    downloadAttachment: vi.fn(),
    uploadAttachment: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock("../../lib/internalNotificationsRead", () => ({
  notifyInternalNotificationsChanged: () => notifySpy(),
}));

vi.mock("../ui/Toast", () => ({
  useToast: () => ({ showToast: toastSpy }),
}));

import { InternalNotificationsCenter } from "./InternalNotificationsCenter";

import {
  isPendingNotificationTarget,
  openableNotificationTargetTypes,
  PENDING_NOTIFICATION_DESTINATION_MESSAGE,
  pendingNotificationDestinationContract,
  resolveNotificationDestination,
} from "../../lib/notificationNavigation";

const CHAPTER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TARGET = {
  type: "pedagogical_progress",
  chapterId: CHAPTER_ID,
  programId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  schoolCourseId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  classId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
};

function pedagoNotification(navigationTarget: Record<string, unknown>) {
  return {
    type: "notification" as const,
    id: "note-pedago",
    schoolCode: "SCH-001",
    eventType: "pedagogy.chapter.started",
    sourceEntityType: "pedago_chapter",
    sourceEntityId: CHAPTER_ID,
    senderType: "system" as const,
    senderUserId: null,
    senderName: "Somafrik",
    title: "Nouveau chapitre commencé",
    body: "Mathématiques — 6e A : le chapitre « Fractions » a commencé le 16/12/2026.",
    createdAt: "2026-12-16T07:00:00.000Z",
    publishedAt: "2026-12-16T07:00:00.000Z",
    readAt: "2026-12-16T08:00:00.000Z",
    archivedAt: "",
    status: "Lu",
    attachments: [],
    navigationTarget,
    metadataSafe: {},
  };
}

async function openFirst() {
  await userEvent.click(await screen.findByRole("button", { name: /Afficher les détails/ }));
  await userEvent.click(await screen.findByRole("button", { name: /Ouvrir|Lire/ }));
}

describe("PR3-WEB — notifications de progression pédagogique", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    archiveSpy.mockResolvedValue({ id: "x", archivedAt: "2026-12-16T09:00:00.000Z" });
  });

  it("PR3-WEB-01 — cible en attente de la PR 2 : non ouvrable, jamais de route", () => {
    expect(resolveNotificationDestination(TARGET)).toBeNull();
    expect(isPendingNotificationTarget(TARGET)).toBe(true);
    expect(openableNotificationTargetTypes()).not.toContain("pedagogical_progress");
    expect(pendingNotificationDestinationContract()).toEqual([
      {
        type: "pedagogical_progress",
        requiredKey: "chapterId",
        contextKeys: ["programId", "schoolCourseId", "classId"],
        deliveredBy: "PEDAGO-PROGRESSION-01 / PR 2",
      },
    ]);
  });

  it("PR3-WEB-02 — réception interne puis ouverture : aucune navigation, message explicite", async () => {
    markReadSpy.mockResolvedValue(pedagoNotification(TARGET));
    listSpy.mockResolvedValue({ items: [pedagoNotification(TARGET)], nextCursor: null });
    render(<InternalNotificationsCenter />);
    expect(await screen.findByText(/Nouveau chapitre commencé/)).toBeTruthy();
    await openFirst();
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(PENDING_NOTIFICATION_DESTINATION_MESSAGE, "info"));
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it("PR3-WEB-03 — cible vidée par le serveur (droits révoqués) : destination indisponible", async () => {
    markReadSpy.mockResolvedValue(pedagoNotification({}));
    listSpy.mockResolvedValue({ items: [pedagoNotification({})], nextCursor: null });
    render(<InternalNotificationsCenter />);
    await openFirst();
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith("Cette notification ne renvoie vers aucune ressource consultable.", "info"),
    );
    expect(navigateSpy).not.toHaveBeenCalled();
  });
});
