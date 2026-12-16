/**
 * PEDAGO-PROGRESSION-01 / PR 2 — transitions de progression hors ligne (LOT 0 §14, cas 14).
 *
 * - Seules les transitions de déclaration (démarrer, déclarer, terminer, soumettre) passent par
 *   l'outbox existante (`lib/outbox.ts`, domaine `pedagogical_progress`). Réouverture, décisions de
 *   validation, structure du programme et paramétrage : en ligne uniquement (V1).
 * - `clientMutationId` = `Idempotency-Key` = clé de l'intention : un rejeu ne crée qu'un événement.
 * - Une intention par chapitre : `expectedRowVersion` figé au moment de la saisie ; un rejeu tardif
 *   sur un état modifié (ou validé) est refusé par le serveur en 409 et affiché comme conflit.
 */
import {
  findActiveOutboxIntention,
  resolveOutboxIntentionKey,
  submitProtectedMutation,
  type OutboxEntry,
  type ProtectedMutationOutcome,
} from "./outbox";
import type { TransitionAction, TransitionBody } from "./pedagogicalProgressTypes";

export const PEDAGO_OUTBOX_DOMAIN = "pedagogical_progress" as const;
export const OFFLINE_ELIGIBLE_ACTIONS = ["start", "progress", "complete", "submit"] as const;
export type OfflineEligibleAction = (typeof OFFLINE_ELIGIBLE_ACTIONS)[number];

const PATH_RE = /^\/v2\/pedagogical-progress\/chapters\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(start|progress|complete|submit)$/i;
const BODY_KEYS = new Set(["expectedRowVersion", "percent", "coveredTopics", "publicNote", "occurredOn", "clientMutationId"]);

/** Contexte d'affichage conservé avec l'intention (jamais envoyé au serveur). */
export type PedagoOfflineDisplay = {
  chapterTitle: string;
  subjectName?: string | null;
  className?: string | null;
  schoolCourseId?: string | null;
  percent?: number | null;
};

export type PedagoOfflinePayload = TransitionBody & { clientMutationId: string; display?: PedagoOfflineDisplay };

export function isOfflineEligibleAction(action: TransitionAction): action is OfflineEligibleAction {
  return (OFFLINE_ELIGIBLE_ACTIONS as readonly string[]).includes(action);
}

export function pedagoIntentionId(chapterId: string): string {
  return `pedago:${String(chapterId).toLowerCase()}`;
}

export function pedagoTransitionPath(chapterId: string, action: OfflineEligibleAction): string {
  return `/v2/pedagogical-progress/chapters/${encodeURIComponent(chapterId)}/${action}`;
}

/** Corps réellement envoyé : allowlist stricte (aucune métadonnée locale ne part au serveur). */
export function serverBodyOf(payload: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!payload || typeof payload !== "object") return out;
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (BODY_KEYS.has(key) && value !== undefined) out[key] = value;
  }
  return out;
}

export type ParsedPedagoEntry = {
  chapterId: string;
  action: OfflineEligibleAction;
  body: Record<string, unknown>;
  display: PedagoOfflineDisplay | null;
};

/** Valide une intention avant rejeu : verbe, chemin et clé d'idempotence cohérents, sinon rejet. */
export function parsePedagoOutboxEntry(entry: Pick<OutboxEntry, "domain" | "method" | "path" | "payload" | "idempotencyKey">): ParsedPedagoEntry | null {
  if (entry.domain !== PEDAGO_OUTBOX_DOMAIN || entry.method !== "POST") return null;
  const match = PATH_RE.exec(String(entry.path ?? ""));
  if (!match) return null;
  const body = serverBodyOf(entry.payload);
  if (body.clientMutationId !== entry.idempotencyKey) return null;
  const display = (entry.payload as { display?: PedagoOfflineDisplay } | null)?.display ?? null;
  return { chapterId: match[1].toLowerCase(), action: match[2].toLowerCase() as OfflineEligibleAction, body, display };
}

export type PedagoTransitionOutcome =
  | ProtectedMutationOutcome<unknown>
  | { outcome: "blocked_pending"; pendingAction: OfflineEligibleAction };

/**
 * Soumet une transition éligible : envoi immédiat si possible, sinon mise en file persistée.
 * Une seconde saisie hors ligne sur le même chapitre remplace la précédente si c'est la même
 * action (même clé) ; une action différente est refusée tant que la première n'est pas envoyée.
 */
export async function submitPedagoTransition(input: {
  chapterId: string;
  action: OfflineEligibleAction;
  body: TransitionBody;
  display: PedagoOfflineDisplay;
  session: { userId: string; schoolScope: string };
  send: (chapterId: string, action: OfflineEligibleAction, body: TransitionBody & { clientMutationId: string }) => Promise<unknown>;
  knownOffline?: boolean;
}): Promise<PedagoTransitionOutcome> {
  const intentionId = pedagoIntentionId(input.chapterId);
  const pending = await findActiveOutboxIntention(intentionId);
  const pendingParsed = pending ? parsePedagoOutboxEntry(pending) : null;
  if (pendingParsed && pendingParsed.action !== input.action) {
    return { outcome: "blocked_pending", pendingAction: pendingParsed.action };
  }
  const key = await resolveOutboxIntentionKey(intentionId);
  const body = { ...serverBodyOf(input.body), clientMutationId: key } as TransitionBody & { clientMutationId: string };
  const payload: PedagoOfflinePayload = { ...body, display: input.display };
  return submitProtectedMutation({
    domain: PEDAGO_OUTBOX_DOMAIN,
    method: "POST",
    path: pedagoTransitionPath(input.chapterId, input.action),
    payload,
    idempotencyKey: key,
    intentionId,
    replacePendingPayload: true,
    userId: input.session.userId,
    schoolScope: input.session.schoolScope,
    persistOutbox: true,
    knownOffline: input.knownOffline,
    request: () => input.send(input.chapterId, input.action, body),
  });
}

export type PedagoSyncRow = {
  key: string;
  chapterId: string;
  schoolCourseId: string | null;
  title: string;
  context: string;
  actionLabel: string;
  state: "pending" | "sending" | "conflict" | "rejected" | "blocked";
  message: string;
  dismissible: boolean;
};

const ACTION_COPY: Record<OfflineEligibleAction, string> = {
  start: "Démarrage",
  progress: "Déclaration",
  complete: "Fin du chapitre",
  submit: "Soumission pour validation",
};

export const PEDAGO_SYNC_COPY = {
  pending: "En attente de synchronisation",
  sending: "Envoi en cours…",
  conflict: "Conflit : le chapitre a changé entre-temps (autre appareil ou validation). Rechargez-le puis recommencez.",
  rejected: "Refusée par le serveur. Rechargez le chapitre pour vérifier son état.",
  blocked: "Bloquée : saisie faite avec une autre session. Reconnectez-vous avec le bon compte.",
};

/** Lignes de la liste de synchronisation (patron OfflineRollCallSyncList), compte courant uniquement. */
export function describePedagoSyncRows(entries: OutboxEntry[], session: { userId: string; schoolScope: string }): PedagoSyncRow[] {
  const scope = String(session.schoolScope ?? "").trim().toUpperCase();
  const rows: PedagoSyncRow[] = [];
  for (const entry of entries) {
    if (entry.domain !== PEDAGO_OUTBOX_DOMAIN || entry.status === "sent") continue;
    if (entry.userId !== session.userId || entry.schoolScope !== scope) continue;
    const parsed = parsePedagoOutboxEntry(entry);
    if (!parsed) continue;
    const display = parsed.display;
    const state: PedagoSyncRow["state"] =
      entry.status === "pending"
        ? "pending"
        : entry.status === "sending"
          ? "sending"
          : entry.status === "failed"
            ? entry.lastErrorKind === "conflict"
              ? "conflict"
              : "rejected"
            : "blocked";
    const percent = typeof parsed.body.percent === "number" ? ` (${parsed.body.percent} %)` : "";
    rows.push({
      key: entry.idempotencyKey,
      chapterId: parsed.chapterId,
      schoolCourseId: display?.schoolCourseId ?? null,
      title: display?.chapterTitle ?? "Chapitre",
      context: [display?.subjectName, display?.className].filter(Boolean).join(" — "),
      actionLabel: `${ACTION_COPY[parsed.action]}${percent}`,
      state,
      message: PEDAGO_SYNC_COPY[state],
      dismissible: entry.status === "failed",
    });
  }
  return rows;
}

/** Intention encore à envoyer pour un chapitre (affichage « en attente » dans la fiche). */
export function pendingPedagoIntention(entries: OutboxEntry[], chapterId: string): ParsedPedagoEntry | null {
  const intentionId = pedagoIntentionId(chapterId);
  const entry = entries.find(
    (row) => row.intentionId === intentionId && (row.status === "pending" || row.status === "sending"),
  );
  return entry ? parsePedagoOutboxEntry(entry) : null;
}
