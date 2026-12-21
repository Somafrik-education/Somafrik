/**
 * C2 — résolveur unique des destinations de notification.
 *
 * Ouvrir une notification doit conduire à LA ressource concernée. Chaque type de
 * cible produit par le backend est donc traduit ici en une route applicative
 * existante, à laquelle sont joints les identifiants portés par la cible.
 *
 * Deux règles :
 *  - l'identifiant principal est obligatoire ; sans lui, la notification n'est
 *    pas ouvrable et on ne retombe pas sur une liste générique ;
 *  - les paramètres reprennent le nom de l'identifiant métier, comme le fait
 *    déjà `/planning/remplacements` avec `weeklySlotId` et `occurrenceDate`.
 */

export type NotificationNavigationTarget = Record<string, unknown> | null | undefined;

type DestinationSpec = {
  /** Route applicative déclarée dans `App.tsx`. */
  path: string;
  /** Identifiant sans lequel la cible n'est pas ouvrable. */
  requiredKey: string;
  /** Identifiants de contexte joints s'ils sont présents. */
  contextKeys?: readonly string[];
};

const DESTINATIONS: Readonly<Record<string, DestinationSpec>> = {
  conversation: { path: "/messages", requiredKey: "conversationId" },
  announcement: { path: "/annonces", requiredKey: "announcementId" },
  payment: { path: "/finances/paiements", requiredKey: "paymentId", contextKeys: ["studentId"] },
  attendance: { path: "/presences", requiredKey: "attendanceId", contextKeys: ["studentId"] },
  grade: { path: "/notes", requiredKey: "gradeId", contextKeys: ["studentId"] },
  report_card: {
    path: "/bulletins",
    requiredKey: "reportCardId",
    contextKeys: ["studentId", "termId", "academicYearId"],
  },
  finance_obligation: {
    path: "/finances/impayes",
    requiredKey: "obligationId",
    contextKeys: ["studentId"],
  },
  timetable: {
    path: "/planning/emploi-du-temps/calendrier",
    requiredKey: "weeklySlotId",
    contextKeys: ["classId"],
  },
  teacher_replacement: {
    path: "/planning/remplacements",
    requiredKey: "replacementId",
    contextKeys: ["weeklySlotId", "occurrenceDate", "classId"],
  },
};

function readParam(target: Record<string, unknown>, key: string): string {
  const value = target[key];
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

/**
 * Destination applicative d'une cible de navigation, identifiants inclus.
 * Renvoie `null` quand la cible est vide, hors contrat, ou privée de son
 * identifiant principal — notamment après un refus fail-closed côté serveur.
 */
export function resolveNotificationDestination(target: NotificationNavigationTarget): string | null {
  if (!target || typeof target !== "object") return null;
  const record = target as Record<string, unknown>;
  if (record.type === "pedagogical_progress") return resolvePedagoDestination(record);
  const spec = DESTINATIONS[String(record.type ?? "")];
  if (!spec) return null;

  const requiredValue = readParam(record, spec.requiredKey);
  if (!requiredValue) return null;

  const params = new URLSearchParams();
  params.set(spec.requiredKey, requiredValue);
  for (const key of spec.contextKeys ?? []) {
    const value = readParam(record, key);
    if (value) params.set(key, value);
  }
  return `${spec.path}?${params.toString()}`;
}

/** Types de cible que l'interface sait ouvrir. */
export function openableNotificationTargetTypes(): string[] {
  return [...Object.keys(DESTINATIONS), "pedagogical_progress"];
}

export type NotificationDestinationContract = {
  type: string;
  path: string;
  requiredKey: string;
  contextKeys: readonly string[];
};

/**
 * Contrat destination par destination : route servie et nom exact du paramètre
 * que la page d'arrivée doit consommer pour ouvrir la ressource.
 */
export function notificationDestinationContract(): NotificationDestinationContract[] {
  return Object.entries(DESTINATIONS).map(([type, spec]) => ({
    type,
    path: spec.path,
    requiredKey: spec.requiredKey,
    contextKeys: spec.contextKeys ?? [],
  }));
}

/**
 * PEDAGO-PROGRESSION-01 / PR 3 — cible `pedagogical_progress` → écran de la PR 2 (#1232), selon
 * la vue calculée par le serveur pour CE destinataire (`view`) :
 *  - `validation` → file de validation, élément soumis sélectionné ;
 *  - `course` → programme du cours, chapitre sélectionné ;
 *  - `family` → journal de classe de l'enfant concerné (initialise la sélection) ;
 *  - `student` → journal de classe de l'élève.
 * Une cible désigne une ressource ; elle ne vaut jamais autorisation : `pedagoNotificationAccess`
 * revérifie les droits effectifs avant l'ouverture, la route est gardée par `PermissionRoute` et
 * l'écran recharge par l'API `/api/v2/pedagogical-progress`.
 */
export const PEDAGO_NOTIFICATION_VIEWS = ["validation", "course", "family", "student"] as const;
export type PedagoNotificationView = (typeof PEDAGO_NOTIFICATION_VIEWS)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readUuid(target: Record<string, unknown>, key: string): string {
  const value = readParam(target, key);
  return UUID.test(value) ? value.toLowerCase() : "";
}

export function pedagoNotificationView(target: NotificationNavigationTarget): PedagoNotificationView | null {
  if (!target || typeof target !== "object") return null;
  const record = target as Record<string, unknown>;
  if (record.type !== "pedagogical_progress") return null;
  const view = readParam(record, "view");
  return (PEDAGO_NOTIFICATION_VIEWS as readonly string[]).includes(view) ? (view as PedagoNotificationView) : null;
}

function resolvePedagoDestination(record: Record<string, unknown>): string | null {
  const view = pedagoNotificationView(record);
  const chapterId = readUuid(record, "chapterId");
  if (!view || !chapterId) return null;
  if (view === "validation") return `/progression-pedagogique/validation?${new URLSearchParams({ chapterId })}`;
  if (view === "course") {
    const schoolCourseId = readUuid(record, "schoolCourseId");
    if (!schoolCourseId) return null;
    return `/progression-pedagogique/cours/${schoolCourseId}?${new URLSearchParams({ chapterId })}`;
  }
  const studentId = readUuid(record, "studentId");
  if (!studentId) return null;
  return `/journal-de-classe?${new URLSearchParams({ studentId, chapterId })}`;
}

/** Vue de permission (`canReadView`) exigée par la destination pédagogique. */
const PEDAGO_PERMISSION_VIEW: Readonly<Record<PedagoNotificationView, string>> = {
  validation: "pedagogicalValidation",
  course: "pedagogicalProgress",
  family: "classJournal",
  student: "classJournal",
};

export type PedagoNotificationAccessInput = {
  canReadView: (view: string) => boolean;
  /**
   * Famille : identifiants canoniques des élèves rattachés à la session, s'ils sont connus.
   * Absent : le journal de classe refuse lui-même un élève non rattaché (aucun repli).
   */
  linkedStudentIds?: readonly string[];
};

/**
 * Notification pédagogique (type d'événement ou cible) : son ouverture exige une relecture
 * serveur réautorisée — la ligne locale (ou un Push) n'est qu'un pointeur, jamais un droit.
 */
const PEDAGO_PROGRESS_EVENT_TYPES = new Set([
  "pedagogy.chapter.started",
  "pedagogy.chapter.completed",
  "pedagogy.progress.submitted",
  "pedagogy.progress.validated",
  "pedagogy.progress.correction_requested",
  "pedagogy.chapter.reopened",
]);

export function isPedagoNotificationRecord(record: { eventType?: unknown; navigationTarget?: unknown }): boolean {
  // Six événements de progression uniquement (les notes / bulletins `pedagogy.grade.*` sont hors module).
  if (PEDAGO_PROGRESS_EVENT_TYPES.has(String(record?.eventType ?? ""))) return true;
  const target = record?.navigationTarget;
  return Boolean(target && typeof target === "object" && (target as { type?: unknown }).type === "pedagogical_progress");
}

export const PEDAGO_NOTIFICATION_ACCESS_REVOKED_MESSAGE =
  "Cette ressource n'est plus accessible avec vos droits actuels.";

/**
 * Droits effectifs à l'ouverture (après révocation éventuelle depuis la distribution) :
 * vue de permission du module (rôle + jeton explicite), et, pour le journal, élève encore
 * rattaché à la session quand la liste est fournie.
 * Hors pédagogie : `true` (les autres types gardent leur contrôle existant).
 */
export function pedagoNotificationAccess(target: NotificationNavigationTarget, input: PedagoNotificationAccessInput): boolean {
  const view = pedagoNotificationView(target);
  if (!view) return !(target && typeof target === "object" && (target as Record<string, unknown>).type === "pedagogical_progress");
  if (!input.canReadView(PEDAGO_PERMISSION_VIEW[view])) return false;
  if ((view === "family" || view === "student") && input.linkedStudentIds) {
    const studentId = readUuid(target as Record<string, unknown>, "studentId");
    return Boolean(studentId) && input.linkedStudentIds.some((id) => String(id).toLowerCase() === studentId);
  }
  return true;
}

