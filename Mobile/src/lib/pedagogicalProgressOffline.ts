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
  outboxEntryAttempted,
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

export type PedagoOutboxScope = { userId: string; schoolScope: string };

/**
 * Intention = acteur + établissement + chapitre (P1-03) : deux comptes sur le même appareil
 * ne partagent jamais une intention, un pourcentage ni une clé d'idempotence.
 */
export function pedagoIntentionId(chapterId: string, session: PedagoOutboxScope): string {
  const school = String(session?.schoolScope ?? "").trim().toUpperCase();
  const user = String(session?.userId ?? "").trim().toLowerCase();
  return `pedago:${school}:${user}:${String(chapterId).toLowerCase()}`;
}

function sameScope(entry: Pick<OutboxEntry, "userId" | "schoolScope">, session: PedagoOutboxScope) {
  return (
    String(entry.userId ?? "").trim().toLowerCase() === String(session?.userId ?? "").trim().toLowerCase() &&
    String(entry.schoolScope ?? "").trim().toUpperCase() === String(session?.schoolScope ?? "").trim().toUpperCase()
  );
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
  | { outcome: "blocked_pending"; pendingAction: OfflineEligibleAction }
  /**
   * P1-04 : une intention déjà tentée (résultat incertain) a été rejouée à l'identique au lieu de
   * la nouvelle saisie, qui n'a été ni enregistrée ni envoyée. L'état canonique doit être rechargé
   * avant toute nouvelle déclaration (nouvelle `expectedRowVersion`, nouvelle clé).
   */
  | {
      outcome: "original_replayed";
      replay: "confirmed" | "queued" | "in_flight" | "failed";
      action: OfflineEligibleAction;
      percent: number | null;
      requiresReload: true;
      error?: unknown;
    }
  /** P1-04 hors ligne : l'intention tentée attend son rejeu ; la nouvelle saisie n'a rien modifié. */
  | { outcome: "original_pending"; action: OfflineEligibleAction; percent: number | null; requiresReload: true };

/**
 * Soumet une transition éligible : envoi immédiat si possible, sinon mise en file persistée.
 * - Intention liée à l'acteur, à l'établissement et au chapitre (P1-03).
 * - Avant toute tentative d'envoi, une seconde saisie de la même action remplace la précédente
 *   (même clé) ; une action différente est refusée tant que la première n'est pas envoyée.
 * - Après une tentative d'envoi au résultat incertain, l'intention est figée (corps + clé) : elle
 *   est rejouée telle quelle — même empreinte SHA-256 côté serveur (#1228) — et la nouvelle
 *   saisie est écartée jusqu'au rechargement de l'état canonique (P1-04).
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
  const scope = { userId: input.session.userId, schoolScope: input.session.schoolScope };
  const intentionId = pedagoIntentionId(input.chapterId, scope);
  const pending = await findActiveOutboxIntention(intentionId, scope);
  const pendingParsed = pending ? parsePedagoOutboxEntry(pending) : null;
  if (pending && pendingParsed && outboxEntryAttempted(pending)) {
    return replayFrozenIntention(pending, pendingParsed, input);
  }
  if (pendingParsed && pendingParsed.action !== input.action) {
    return { outcome: "blocked_pending", pendingAction: pendingParsed.action };
  }
  const key = await resolveOutboxIntentionKey(intentionId, scope);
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
    scopeIntentionToSession: true,
    freezeAfterAttempt: true,
    userId: scope.userId,
    schoolScope: scope.schoolScope,
    persistOutbox: true,
    knownOffline: input.knownOffline,
    request: () => input.send(input.chapterId, input.action, body),
  });
}

/** Rejoue l'intention figée telle qu'enregistrée (chemin, corps et clé d'origine). */
async function replayFrozenIntention(
  entry: OutboxEntry,
  parsed: ParsedPedagoEntry,
  input: {
    session: PedagoOutboxScope;
    send: (chapterId: string, action: OfflineEligibleAction, body: TransitionBody & { clientMutationId: string }) => Promise<unknown>;
    knownOffline?: boolean;
  },
): Promise<PedagoTransitionOutcome> {
  const percent = typeof parsed.body.percent === "number" ? parsed.body.percent : null;
  const originalBody = parsed.body as TransitionBody & { clientMutationId: string };
  const result = await submitProtectedMutation({
    domain: PEDAGO_OUTBOX_DOMAIN,
    method: "POST",
    path: entry.path,
    payload: entry.payload,
    idempotencyKey: entry.idempotencyKey,
    intentionId: entry.intentionId,
    replacePendingPayload: false,
    scopeIntentionToSession: true,
    freezeAfterAttempt: true,
    userId: input.session.userId,
    schoolScope: input.session.schoolScope,
    persistOutbox: true,
    knownOffline: input.knownOffline,
    request: () => input.send(parsed.chapterId, parsed.action, originalBody),
  });
  const base = { action: parsed.action, percent, requiresReload: true as const };
  switch (result.outcome) {
    case "confirmed":
      return { outcome: "original_replayed", replay: "confirmed", ...base };
    case "queued":
      return result.queuedReason === "offline_skip"
        ? { outcome: "original_pending", ...base }
        : { outcome: "original_replayed", replay: "queued", ...base, error: result.error };
    case "in_flight":
    case "blocked_sending":
      return { outcome: "original_replayed", replay: "in_flight", ...base };
    default:
      return { outcome: "original_replayed", replay: "failed", ...base, error: "error" in result ? result.error : null };
  }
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

/** Intention encore à envoyer pour un chapitre, du compte courant uniquement (P1-03). */
export function pendingPedagoIntention(
  entries: OutboxEntry[],
  chapterId: string,
  session: PedagoOutboxScope,
): ParsedPedagoEntry | null {
  const intentionId = pedagoIntentionId(chapterId, session);
  const entry = entries.find(
    (row) =>
      row.intentionId === intentionId &&
      sameScope(row, session) &&
      (row.status === "pending" || row.status === "sending"),
  );
  return entry ? parsePedagoOutboxEntry(entry) : null;
}
