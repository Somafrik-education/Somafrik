/**
 * PEDAGO-PROGRESSION-01 / PR 3 — notifications de progression pédagogique dans l'inbox Web.
 *
 * Réception interne puis ouverture vers l'écran de la PR 2 (#1232) choisi par la vue du
 * destinataire (calculée par le serveur) : validation, cours / chapitre, journal familial, journal
 * élève. Droits effectifs relus à l'ouverture : une vue devenue inaccessible n'est jamais ouverte.
 * Cible vidée par le serveur (autre établissement, contexte invalide) : non ouvrable.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { navigateSpy, listSpy, getSpy, markReadSpy, archiveSpy, notifySpy, toastSpy, allowedViews } = vi.hoisted(() => ({
  navigateSpy: vi.fn(),
  listSpy: vi.fn(),
  getSpy: vi.fn(),
  markReadSpy: vi.fn(),
  archiveSpy: vi.fn(),
  notifySpy: vi.fn(),
  toastSpy: vi.fn(),
  allowedViews: { current: new Set<string>() },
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

vi.mock("../../lib/permissions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  canReadView: (_ctx: unknown, view: string) => allowedViews.current.has(view),
}));

vi.mock("../../lib/internalNotificationsApi", () => ({
  internalNotificationsApi: {
    list: (...args: unknown[]) => listSpy(...args),
    get: (...args: unknown[]) => getSpy(...args),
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
  openableNotificationTargetTypes,
  PEDAGO_NOTIFICATION_ACCESS_REVOKED_MESSAGE,
  pedagoNotificationAccess,
  resolveNotificationDestination,
} from "../../lib/notificationNavigation";

const CHAPTER_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const COURSE_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const STUDENT_ID = "abababab-abab-4bab-8bab-abababababab";
const BASE = {
  type: "pedagogical_progress",
  chapterId: CHAPTER_ID,
  programId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  schoolCourseId: COURSE_ID,
  classId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
};
const TARGETS = {
  validation: { ...BASE, view: "validation" },
  course: { ...BASE, view: "course" },
  family: { ...BASE, view: "family", studentId: STUDENT_ID },
  student: { ...BASE, view: "student", studentId: STUDENT_ID },
} as const;
const PATHS = {
  validation: `/progression-pedagogique/validation?chapterId=${CHAPTER_ID}`,
  course: `/progression-pedagogique/cours/${COURSE_ID}?chapterId=${CHAPTER_ID}`,
  family: `/journal-de-classe?studentId=${STUDENT_ID}&chapterId=${CHAPTER_ID}`,
  student: `/journal-de-classe?studentId=${STUDENT_ID}&chapterId=${CHAPTER_ID}`,
} as const;
const PERMISSION_VIEW = {
  validation: "pedagogicalValidation",
  course: "pedagogicalProgress",
  family: "classJournal",
  student: "classJournal",
} as const;

function pedagoNotification(navigationTarget: Record<string, unknown>, eventType = "pedagogy.chapter.started") {
  return {
    type: "notification" as const,
    id: "note-pedago",
    schoolCode: "SCH-001",
    eventType,
    sourceEntityType: "pedago_chapter",
    sourceEntityId: CHAPTER_ID,
    senderType: "system" as const,
    senderUserId: null,
    senderName: "Somafrik",
    title: "Progression pédagogique",
    body: "Mathématiques — 6e A : le chapitre « Fractions » a évolué.",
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

/** Les six événements et la vue de chaque catégorie de destinataire (spécification serveur). */
const EVENT_VIEWS: Array<[string, keyof typeof TARGETS]> = [
  ["pedagogy.chapter.started", "family"],
  ["pedagogy.chapter.started", "student"],
  ["pedagogy.chapter.completed", "family"],
  ["pedagogy.progress.submitted", "validation"],
  ["pedagogy.progress.validated", "course"],
  ["pedagogy.progress.validated", "family"],
  ["pedagogy.progress.correction_requested", "course"],
  ["pedagogy.chapter.reopened", "course"],
  ["pedagogy.chapter.reopened", "validation"],
];

describe("PR3-WEB — notifications de progression pédagogique", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    allowedViews.current = new Set();
    archiveSpy.mockResolvedValue({ id: "x", archivedAt: "2026-12-16T09:00:00.000Z" });
  });

  it("PR3-WEB-01 — destination par vue ; vue, chapitre, cours ou élève invalides ⇒ non ouvrable", () => {
    for (const view of Object.keys(TARGETS) as Array<keyof typeof TARGETS>) {
      expect(resolveNotificationDestination(TARGETS[view])).toBe(PATHS[view]);
    }
    expect(openableNotificationTargetTypes()).toContain("pedagogical_progress");
    expect(resolveNotificationDestination(BASE)).toBeNull();
    expect(resolveNotificationDestination({ ...BASE, view: "admin" })).toBeNull();
    expect(resolveNotificationDestination({ ...TARGETS.course, schoolCourseId: "" })).toBeNull();
    expect(resolveNotificationDestination({ ...TARGETS.family, studentId: "EL-0001" })).toBeNull();
    expect(resolveNotificationDestination({ ...TARGETS.validation, chapterId: "../../admin" })).toBeNull();
  });

  it.each(EVENT_VIEWS)("PR3-WEB-02 — %s (vue %s) : réception interne puis ouverture de l'écran PR 2", async (eventType, view) => {
    allowedViews.current = new Set([PERMISSION_VIEW[view]]);
    markReadSpy.mockResolvedValue(pedagoNotification(TARGETS[view], eventType));
    getSpy.mockResolvedValue(pedagoNotification(TARGETS[view], eventType));
    listSpy.mockResolvedValue({ items: [pedagoNotification(TARGETS[view], eventType)], nextCursor: null });
    render(<InternalNotificationsCenter />);
    expect(await screen.findByText(/Progression pédagogique/)).toBeTruthy();
    await openFirst();
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith(PATHS[view]));
    // Notification déjà lue : destination relue sur le serveur (réautorisée), jamais la ligne locale.
    expect(getSpy).toHaveBeenCalledWith("note-pedago", "SCH-001");
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it.each(Object.keys(TARGETS) as Array<keyof typeof TARGETS>)(
    "PR3-WEB-03 — droits révoqués depuis la distribution (vue %s) : aucune navigation, message explicite",
    async (view) => {
      // Autre vue encore autorisée, mais pas celle de la destination.
      allowedViews.current = new Set(["dashboard"]);
      markReadSpy.mockResolvedValue(pedagoNotification(TARGETS[view]));
    getSpy.mockResolvedValue(pedagoNotification(TARGETS[view]));
      listSpy.mockResolvedValue({ items: [pedagoNotification(TARGETS[view])], nextCursor: null });
      render(<InternalNotificationsCenter />);
      await openFirst();
      await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(PEDAGO_NOTIFICATION_ACCESS_REVOKED_MESSAGE, "info"));
      expect(navigateSpy).not.toHaveBeenCalled();
    },
  );

  it("PR3-WEB-04 — cible vidée par le serveur (autre établissement, contexte invalide) : non ouvrable", async () => {
    allowedViews.current = new Set(Object.values(PERMISSION_VIEW));
    markReadSpy.mockResolvedValue(pedagoNotification({}));
    getSpy.mockResolvedValue(pedagoNotification({}));
    listSpy.mockResolvedValue({ items: [pedagoNotification({})], nextCursor: null });
    render(<InternalNotificationsCenter />);
    await openFirst();
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith("Cette notification ne renvoie vers aucune ressource consultable.", "info"),
    );
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it.each(Object.keys(TARGETS) as Array<keyof typeof TARGETS>)(
    "PR3-WEB-06 — session obsolète (vue %s) : droits locaux présents, accès retiré côté serveur ⇒ aucune navigation",
    async (view) => {
      allowedViews.current = new Set(Object.values(PERMISSION_VIEW));
      listSpy.mockResolvedValue({ items: [pedagoNotification(TARGETS[view])], nextCursor: null });
      getSpy.mockResolvedValue({
        ...pedagoNotification({}),
        title: "Notification indisponible",
        body: "Cette information n'est plus accessible avec vos droits actuels.",
        sourceEntityId: null,
        accessRevoked: true,
      });
      render(<InternalNotificationsCenter />);
      await openFirst();
      await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(PEDAGO_NOTIFICATION_ACCESS_REVOKED_MESSAGE, "info"));
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(navigateSpy).not.toHaveBeenCalled();
      // La ligne locale est remplacée par la version masquée servie par le serveur.
      expect(await screen.findByText("Notification indisponible")).toBeTruthy();
      expect(screen.queryByText(/Fractions/)).toBeNull();
    },
  );

  it.each([404, 403, 0])("PR3-WEB-07 — relecture serveur en échec (%s) : aucune navigation", async (status) => {
    allowedViews.current = new Set(Object.values(PERMISSION_VIEW));
    listSpy.mockResolvedValue({ items: [pedagoNotification(TARGETS.course)], nextCursor: null });
    getSpy.mockRejectedValue(Object.assign(new Error("Introuvable"), { status }));
    render(<InternalNotificationsCenter />);
    await openFirst();
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(PEDAGO_NOTIFICATION_ACCESS_REVOKED_MESSAGE, "info"));
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it("PR3-WEB-08 — non lue : le marquage lu serveur fait foi ; la destination servie prime sur la ligne locale", async () => {
    allowedViews.current = new Set(Object.values(PERMISSION_VIEW));
    const OTHER_CHILD = "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd";
    listSpy.mockResolvedValue({ items: [{ ...pedagoNotification(TARGETS.family), readAt: "", status: "Non lu" }], nextCursor: null });
    getSpy.mockResolvedValue({ ...pedagoNotification(TARGETS.family), readAt: "", status: "Non lu" });
    markReadSpy.mockResolvedValue(pedagoNotification({ ...TARGETS.family, studentId: OTHER_CHILD }));
    render(<InternalNotificationsCenter />);
    await openFirst();
    await waitFor(() =>
      expect(navigateSpy).toHaveBeenCalledWith(`/journal-de-classe?studentId=${OTHER_CHILD}&chapterId=${CHAPTER_ID}`),
    );
    expect(getSpy).toHaveBeenCalledWith("note-pedago", "SCH-001");
    expect(markReadSpy).toHaveBeenCalledWith("note-pedago", "SCH-001");
  });

  it("PR3-WEB-09 — une notification non lue révoquée ne déclenche aucun marquage", async () => {
    allowedViews.current = new Set(Object.values(PERMISSION_VIEW));
    listSpy.mockResolvedValue({ items: [{ ...pedagoNotification(TARGETS.course), readAt: "", status: "Non lu" }], nextCursor: null });
    getSpy.mockResolvedValue({ ...pedagoNotification({}), readAt: "", status: "Non lu", accessRevoked: true });
    render(<InternalNotificationsCenter />);
    await openFirst();
    await waitFor(() => expect(toastSpy).toHaveBeenCalledWith(PEDAGO_NOTIFICATION_ACCESS_REVOKED_MESSAGE, "info"));
    expect(markReadSpy).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();
  });

  it("PR3-WEB-05 — rattachement familial : élève non rattaché refusé quand la liste est connue", () => {
    const canReadView = (view: string) => view === "classJournal";
    expect(pedagoNotificationAccess(TARGETS.family, { canReadView, linkedStudentIds: [STUDENT_ID] })).toBe(true);
    expect(pedagoNotificationAccess(TARGETS.family, { canReadView, linkedStudentIds: ["12121212-1212-4212-8212-121212121212"] })).toBe(false);
    expect(pedagoNotificationAccess(TARGETS.family, { canReadView: () => false })).toBe(false);
    expect(pedagoNotificationAccess(TARGETS.course, { canReadView })).toBe(false);
    expect(pedagoNotificationAccess({ ...BASE, view: "inconnue" }, { canReadView: () => true })).toBe(false);
    // Hors pédagogie : contrôle existant inchangé.
    expect(pedagoNotificationAccess({ type: "conversation", conversationId: "x" }, { canReadView: () => false })).toBe(true);
  });
});
