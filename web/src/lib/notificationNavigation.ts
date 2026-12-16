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
  const spec = DESTINATIONS[String((target as Record<string, unknown>).type ?? "")];
  if (!spec) return null;

  const record = target as Record<string, unknown>;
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
  return Object.keys(DESTINATIONS);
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
 * PEDAGO-PROGRESSION-01 / PR 3 — cibles produites par le backend dont l'écran d'arrivée est livré
 * par la PR 2 (écrans de progression pédagogique). Tant que ces écrans ne sont pas intégrés, la
 * cible n'est PAS ouvrable : `resolveNotificationDestination` renvoie `null` (aucune route, aucun
 * contournement de l'autorisation par un lien profond) et l'interface l'indique explicitement.
 *
 * Contrat partagé avec la PR 2 (branchement final après synchronisation avec develop) :
 *  - cible `pedagogical_progress` : `chapterId` (obligatoire), `programId`, `schoolCourseId`, `classId` ;
 *  - l'écran est choisi par rôle : Parent → journal de classe de l'enfant (`studentId` pris dans
 *    `concernedStudentIds` de la notification) ; Élève → son propre journal ; personnel → programme
 *    du cours (`schoolCourseId`, `chapterId`) ; valideur → élément soumis dans la file de validation ;
 *  - l'écran revérifie les droits par l'API `/api/v2/pedagogical-progress` (refus ⇒ ressource
 *    indisponible), jamais par la seule présence d'un identifiant dans l'URL.
 */
type PendingDestinationSpec = {
  requiredKey: string;
  contextKeys: readonly string[];
  /** Lot qui livre l'écran d'arrivée. */
  deliveredBy: string;
};

const PENDING_DESTINATIONS: Readonly<Record<string, PendingDestinationSpec>> = {
  pedagogical_progress: {
    requiredKey: "chapterId",
    contextKeys: ["programId", "schoolCourseId", "classId"],
    deliveredBy: "PEDAGO-PROGRESSION-01 / PR 2",
  },
};

export const PENDING_NOTIFICATION_DESTINATION_MESSAGE =
  "Cette notification sera consultable lorsque l'écran de progression pédagogique sera disponible.";

/** Cible connue dont l'écran d'arrivée n'est pas encore livré (jamais ouvrable). */
export function isPendingNotificationTarget(target: NotificationNavigationTarget): boolean {
  if (!target || typeof target !== "object") return false;
  return Object.prototype.hasOwnProperty.call(
    PENDING_DESTINATIONS,
    String((target as Record<string, unknown>).type ?? ""),
  );
}

export function pendingNotificationDestinationContract(): Array<{ type: string } & PendingDestinationSpec> {
  return Object.entries(PENDING_DESTINATIONS).map(([type, spec]) => ({ type, ...spec }));
}
