/**
 * File d'intentions de mutation allowlistée.
 * PostgreSQL reste la source de vérité — ceci n'est pas une réplique locale.
 * Persist disque fail-closed : jamais de queue RAM silencieusement « queued ».
 */
import { getConnectivityState, isOfflineContext } from "./connectivity";
import { classifyMutationFailure, createIdempotencyKey, executeMutation, type MutationFailureKind } from "./networkResilience";
import { safeLogger } from "../services/safeLogger";

export const OUTBOX_ALLOWED_DOMAINS = ["messages", "presences", "notes", "pedagogical_progress"] as const;
export type OutboxDomain = (typeof OUTBOX_ALLOWED_DOMAINS)[number];

export const OUTBOX_PERSIST_FAILED = "OUTBOX_PERSIST_FAILED";
export const OUTBOX_READ_FAILED = "OUTBOX_READ_FAILED";
export const OUTBOX_INTENTION_SENDING = "OUTBOX_INTENTION_SENDING";
/** Intention dont un envoi a déjà été tenté (résultat incertain) : corps et clé figés. */
export const OUTBOX_INTENTION_FROZEN = "OUTBOX_INTENTION_FROZEN";

export type OutboxStatus =
  | "pending"
  | "sending"
  | "sent"
  | "failed"
  | "blocked_scope_mismatch"
  | "blocked_logout";

export type OutboxEntry = {
  id: string;
  idempotencyKey: string;
  intentionId?: string;
  domain: OutboxDomain;
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  payload: unknown;
  createdAt: string;
  attemptCount: number;
  status: OutboxStatus;
  lastError: string | null;
  /** Nature du dernier échec (ex. `conflict` = 409) : la liste de synchronisation distingue les conflits. */
  lastErrorKind?: MutationFailureKind | null;
  /** Code métier stable du dernier échec (ex. PEDAGO_VERSION_CONFLICT), jamais un message brut. */
  lastErrorCode?: string | null;
  userId: string;
  schoolScope: string;
  /**
   * Un envoi a été tenté (immédiat ou rejeu) sans confirmation : le serveur a peut-être enregistré
   * la mutation. Renseigné uniquement pour les domaines qui l'activent (`freezeAfterAttempt`).
   */
  sendAttempted?: boolean;
};

export type OutboxSession = {
  userId: string;
  schoolScope: string;
};

export type OutboxStorage = {
  read(): Promise<OutboxEntry[]>;
  write(entries: OutboxEntry[]): Promise<void>;
};

export type OutboxListener = (entries: OutboxEntry[]) => void;

const SENSITIVE_KEY = /accessToken|refreshToken|password|pin|secret|authorization/i;
const OUTBOX_FILE = "somafrik-mutation-outbox.json";

const memoryStore: { entries: OutboxEntry[] } = { entries: [] };
const listeners = new Set<OutboxListener>();

function codedError(code: string, cause?: unknown, message?: string) {
  const error = new Error(message ?? code);
  (error as Error & { code?: string }).code = code;
  if (!message && cause instanceof Error && cause.message) {
    error.message = `${code}: ${cause.message}`;
  }
  return error;
}

function persistFailedError(cause?: unknown) {
  return codedError(OUTBOX_PERSIST_FAILED, cause);
}

function readFailedError(cause?: unknown) {
  return codedError(OUTBOX_READ_FAILED, cause);
}

function sendingLockError() {
  return codedError(
    OUTBOX_INTENTION_SENDING,
    undefined,
    "Cet envoi est déjà en cours de synchronisation. Attendez la confirmation avant d'enregistrer une nouvelle modification.",
  );
}

function hasErrorCode(error: unknown, code: string) {
  if (!error || typeof error !== "object") {
    return error instanceof Error && error.message.includes(code);
  }
  const tagged = String((error as { code?: string }).code ?? "");
  const message = error instanceof Error ? error.message : String(error);
  return tagged === code || message.includes(code);
}

export function isOutboxReadFailure(error: unknown) {
  return hasErrorCode(error, OUTBOX_READ_FAILED);
}

export function isOutboxSendingLock(error: unknown) {
  return hasErrorCode(error, OUTBOX_INTENTION_SENDING);
}

export function isOutboxIntentionFrozen(error: unknown) {
  return hasErrorCode(error, OUTBOX_INTENTION_FROZEN);
}

function frozenIntentionError() {
  return codedError(
    OUTBOX_INTENTION_FROZEN,
    undefined,
    "Un envoi de cette saisie a déjà été tenté. Elle sera rejouée à l'identique ; rechargez l'état avant une nouvelle déclaration.",
  );
}

/** Un envoi a été tenté : le corps et la clé de l'intention ne doivent plus changer. */
export function outboxEntryAttempted(entry: Pick<OutboxEntry, "attemptCount" | "sendAttempted">): boolean {
  return entry.sendAttempted === true || Number(entry.attemptCount ?? 0) > 0;
}

function normalizedScope(scope?: OutboxSession | null): OutboxSession | null {
  if (!scope) return null;
  return {
    userId: String(scope.userId ?? "").trim(),
    schoolScope: String(scope.schoolScope ?? "").trim().toUpperCase(),
  };
}

function inScope(entry: OutboxEntry, scope: OutboxSession | null) {
  return !scope || (entry.userId === scope.userId && entry.schoolScope === scope.schoolScope);
}

const memoryStorage: OutboxStorage = {
  async read() {
    return memoryStore.entries.map((entry) => ({ ...entry }));
  },
  async write(entries) {
    memoryStore.entries = entries.map((entry) => ({ ...entry }));
  },
};

const fileStorage: OutboxStorage = {
  async read() {
    try {
      const FileSystem = require("expo-file-system/legacy") as typeof import("expo-file-system/legacy");
      const directory = FileSystem.documentDirectory;
      if (!directory) throw readFailedError();
      const path = `${directory}${OUTBOX_FILE}`;
      const info = await FileSystem.getInfoAsync(path);
      if (!info.exists) return [];
      const raw = await FileSystem.readAsStringAsync(path);
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw readFailedError();
      return parsed as OutboxEntry[];
    } catch (error) {
      if (isOutboxReadFailure(error)) throw error;
      throw readFailedError(error);
    }
  },
  async write(entries) {
    try {
      const FileSystem = require("expo-file-system/legacy") as typeof import("expo-file-system/legacy");
      const directory = FileSystem.documentDirectory;
      if (!directory) throw persistFailedError();
      const path = `${directory}${OUTBOX_FILE}`;
      await FileSystem.writeAsStringAsync(path, JSON.stringify(entries));
    } catch (error) {
      if (error instanceof Error && (error as Error & { code?: string }).code === OUTBOX_PERSIST_FAILED) {
        throw error;
      }
      throw persistFailedError(error);
    }
  },
};

let storage: OutboxStorage = fileStorage;

export function setOutboxStorageForTests(next: OutboxStorage | null) {
  storage = next ?? memoryStorage;
  if (!next) memoryStore.entries = [];
}

export function subscribeOutbox(listener: OutboxListener): () => void {
  listeners.add(listener);
  void loadEntries()
    .then((entries) => {
      if (!listeners.has(listener)) return;
      listener(entries.map((entry) => ({ ...entry })));
    })
    .catch(() => {
      /* fail-closed : une lecture KO n'est jamais une file vide */
    });
  return () => {
    listeners.delete(listener);
  };
}

function notifyOutbox(entries: OutboxEntry[]) {
  const snapshot = entries.map((entry) => ({ ...entry }));
  for (const listener of listeners) listener(snapshot);
}

export function isOutboxDomain(value: string): value is OutboxDomain {
  return (OUTBOX_ALLOWED_DOMAINS as readonly string[]).includes(value);
}

export function freezePayload(payload: unknown): unknown {
  return JSON.parse(JSON.stringify(payload ?? null));
}

export function payloadsEquivalent(left: unknown, right: unknown) {
  return JSON.stringify(freezePayload(left)) === JSON.stringify(freezePayload(right));
}

function assertNoSecrets(payload: unknown, path = "payload") {
  if (!payload || typeof payload !== "object") return;
  if (Array.isArray(payload)) {
    payload.forEach((item, index) => assertNoSecrets(item, `${path}[${index}]`));
    return;
  }
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) {
      throw new Error(`OUTBOX_SECRET_FORBIDDEN:${path}.${key}`);
    }
    assertNoSecrets(value, `${path}.${key}`);
  }
}

async function loadEntries(): Promise<OutboxEntry[]> {
  try {
    return await storage.read();
  } catch (error) {
    if (isOutboxReadFailure(error)) throw error;
    throw readFailedError(error);
  }
}

async function saveEntries(entries: OutboxEntry[]): Promise<void> {
  await storage.write(entries);
  notifyOutbox(entries);
}

export async function listOutbox(): Promise<OutboxEntry[]> {
  return loadEntries();
}

export function countPendingIn(entries: OutboxEntry[], session?: OutboxSession): number {
  return entries.filter((entry) => {
    if (entry.status !== "pending" && entry.status !== "sending") return false;
    if (!session) return true;
    return entry.userId === session.userId && entry.schoolScope === session.schoolScope;
  }).length;
}

export async function countPendingOutbox(session?: OutboxSession): Promise<number> {
  return countPendingIn(await loadEntries(), session);
}

/**
 * Entrée réutilisable pour une saisie. Sans `scope` : comportement historique (tous comptes).
 * Avec `scope` : seules les entrées du même acteur et du même établissement sont réutilisées
 * (par intention comme par clé) — aucune intention ni clé n'est partagée entre deux comptes.
 */
function findReusableEntry(
  entries: OutboxEntry[],
  input: { idempotencyKey: string; intentionId?: string },
  scope: OutboxSession | null = null,
) {
  const intentionId = String(input.intentionId ?? "").trim();
  if (intentionId) {
    const byIntention = entries.find(
      (entry) =>
        entry.intentionId === intentionId &&
        (entry.status === "pending" || entry.status === "sending") &&
        inScope(entry, scope),
    );
    if (byIntention) return byIntention;
  }
  return entries.find((entry) => entry.idempotencyKey === input.idempotencyKey && inScope(entry, scope));
}

export async function resolveOutboxIntentionKey(intentionId: string, scope?: OutboxSession | null): Promise<string> {
  const id = String(intentionId ?? "").trim();
  if (!id) return createIdempotencyKey();
  const existing = await findActiveOutboxIntention(id, scope);
  return existing?.idempotencyKey ?? createIdempotencyKey();
}

export async function findActiveOutboxIntention(
  intentionId: string,
  scope?: OutboxSession | null,
): Promise<OutboxEntry | undefined> {
  const id = String(intentionId ?? "").trim();
  if (!id) return undefined;
  const wanted = normalizedScope(scope);
  const entries = await loadEntries();
  return entries.find(
    (entry) =>
      entry.intentionId === id &&
      (entry.status === "pending" || entry.status === "sending") &&
      inScope(entry, wanted),
  );
}

export async function enqueueOutbox(input: {
  idempotencyKey: string;
  intentionId?: string;
  domain: OutboxDomain;
  method: OutboxEntry["method"];
  path: string;
  payload: unknown;
  userId: string;
  schoolScope: string;
  replacePendingPayload?: boolean;
  /** Réutilisation limitée au même acteur et au même établissement (opt-in, domaine pédagogique). */
  scopeIntentionToSession?: boolean;
  /** Après une tentative d'envoi, le corps n'est plus remplaçable (opt-in, domaine pédagogique). */
  freezeAfterAttempt?: boolean;
}): Promise<OutboxEntry> {
  if (!isOutboxDomain(input.domain)) {
    throw new Error("OUTBOX_DOMAIN_FORBIDDEN");
  }
  const payload = freezePayload(input.payload);
  assertNoSecrets(payload);
  const entries = await loadEntries();
  const scope = input.scopeIntentionToSession ? normalizedScope(input) : null;
  const existing = findReusableEntry(entries, input, scope);
  if (existing) {
    if (existing.status === "sending") {
      if (payloadsEquivalent(existing.payload, payload)) return existing;
      throw sendingLockError();
    }
    if (input.freezeAfterAttempt && outboxEntryAttempted(existing) && existing.status !== "sent") {
      if (payloadsEquivalent(existing.payload, payload)) return existing;
      throw frozenIntentionError();
    }
    if (
      input.replacePendingPayload &&
      (existing.status === "pending" || existing.status === "blocked_logout")
    ) {
      const updated: OutboxEntry = {
        ...existing,
        payload,
        status: "pending",
        lastError: null,
        intentionId: existing.intentionId || String(input.intentionId ?? "").trim() || undefined,
      };
      const next = entries.map((entry) =>
        entry.idempotencyKey === existing.idempotencyKey ? updated : entry,
      );
      await saveEntries(next);
      return updated;
    }
    return existing;
  }
  const entry: OutboxEntry = {
    id: input.idempotencyKey,
    idempotencyKey: input.idempotencyKey,
    intentionId: String(input.intentionId ?? "").trim() || undefined,
    domain: input.domain,
    method: input.method,
    path: input.path,
    payload,
    createdAt: new Date().toISOString(),
    attemptCount: 0,
    status: "pending",
    lastError: null,
    userId: String(input.userId ?? "").trim(),
    schoolScope: String(input.schoolScope ?? "").trim().toUpperCase(),
  };
  entries.push(entry);
  try {
    await saveEntries(entries);
  } catch (error) {
    throw persistFailedError(error);
  }
  return entry;
}

export async function patchOutbox(idempotencyKey: string, patch: Partial<OutboxEntry>): Promise<void> {
  const entries = await loadEntries();
  const next = entries.map((entry) =>
    entry.idempotencyKey === idempotencyKey ? { ...entry, ...patch, payload: entry.payload } : entry,
  );
  await saveEntries(next);
}

/**
 * Retire une intention définitivement en échec (conflit 409, refus) après lecture par l'utilisateur.
 * Jamais une intention en attente ou en cours d'envoi : celles-ci restent rejouables.
 */
export async function dismissFailedOutboxEntry(idempotencyKey: string): Promise<boolean> {
  const entries = await loadEntries();
  const target = entries.find((entry) => entry.idempotencyKey === idempotencyKey);
  if (!target || target.status !== "failed") return false;
  await saveEntries(entries.filter((entry) => entry.idempotencyKey !== idempotencyKey));
  return true;
}

export async function blockOutboxOnLogout(): Promise<void> {
  const entries = await loadEntries();
  await saveEntries(
    entries.map((entry) =>
      entry.status === "pending" || entry.status === "sending"
        ? { ...entry, status: "blocked_logout" as const, lastError: "session_ended" }
        : entry,
    ),
  );
}

export async function bindOutboxToSession(session: OutboxSession): Promise<void> {
  const userId = String(session.userId ?? "").trim();
  const schoolScope = String(session.schoolScope ?? "").trim().toUpperCase();
  const entries = await loadEntries();
  await saveEntries(
    entries.map((entry) => {
      if (entry.status === "sent") return entry;
      if (entry.userId !== userId || entry.schoolScope !== schoolScope) {
        return { ...entry, status: "blocked_scope_mismatch" as const, lastError: "blocked_scope_mismatch" };
      }
      if (entry.status === "blocked_logout") {
        return { ...entry, status: "pending" as const, lastError: null };
      }
      return entry;
    }),
  );
}

export type ProtectedMutationOutcome<T> =
  | { outcome: "confirmed"; result: T }
  | {
      outcome: "queued";
      error: unknown;
      failureKind?: MutationFailureKind;
      queuedReason: "offline_skip" | "retryable" | "unknown";
    }
  | { outcome: "in_flight"; entry: OutboxEntry; error?: unknown }
  /**
   * `reason: "frozen"` (domaines avec `freezeAfterAttempt` uniquement) : intention déjà tentée au
   * résultat incertain ; la nouvelle saisie n'a rien modifié ni envoyé.
   */
  | { outcome: "blocked_sending"; error: unknown; reason?: "sending" | "frozen" }
  | { outcome: "failed"; error: unknown; persistFailed?: boolean; failureKind?: MutationFailureKind };

function failureCodeOf(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  const code = String((error as { code?: unknown }).code ?? "").trim();
  return /^[A-Z0-9_]{2,80}$/.test(code) ? code : null;
}

function isPersistFailure(error: unknown) {
  return hasErrorCode(error, OUTBOX_PERSIST_FAILED);
}

function auditProtectedMutation(input: {
  path: string;
  method: string;
  outcome: string;
  error?: unknown;
  failureKind?: MutationFailureKind | null;
  connectivity: string;
  outbox: boolean;
  idempotencyKeyPresent: boolean;
  retry: boolean;
  queuedReason?: string;
}) {
  const status =
    input.error && typeof input.error === "object" && "status" in input.error
      ? Number((input.error as { status?: number }).status)
      : null;
  const errorCode =
    input.error && typeof input.error === "object" && "code" in input.error
      ? String((input.error as { code?: string }).code ?? "") || null
      : null;
  const errorName = input.error instanceof Error ? input.error.name : null;
  safeLogger.info("mutation_audit", {
    endpoint: (input.path.split("?")[0] ?? input.path).trim(),
    method: input.method,
    status: Number.isFinite(status as number) ? status : null,
    errorCode,
    errorName,
    failureKind: input.failureKind ?? null,
    classification: input.connectivity,
    outbox: input.outbox,
    idempotencyKeyPresent: input.idempotencyKeyPresent,
    retry: input.retry,
    outcome: input.outcome,
    queuedReason: input.queuedReason ?? null,
  });
}

async function resolveOfflineFlag(knownOffline?: boolean): Promise<boolean> {
  if (knownOffline === true || isOfflineContext()) return true;
  if (knownOffline === false) return false;
  if (getConnectivityState() === "offline") return true;
  if (getConnectivityState() === "online") return false;
  return false;
}

export async function submitProtectedMutation<T>(input: {
  domain: OutboxDomain;
  method: OutboxEntry["method"];
  path: string;
  payload: unknown;
  idempotencyKey: string;
  intentionId?: string;
  replacePendingPayload?: boolean;
  scopeIntentionToSession?: boolean;
  freezeAfterAttempt?: boolean;
  userId: string;
  schoolScope: string;
  request: () => Promise<T>;
  persistOutbox: boolean;
  knownOffline?: boolean;
}): Promise<ProtectedMutationOutcome<T>> {
  const offline = await resolveOfflineFlag(input.knownOffline);
  let queued = false;
  let enqueued: OutboxEntry | null = null;
  const connectivity = getConnectivityState();
  const auditBase = {
    path: input.path,
    method: input.method,
    connectivity,
    idempotencyKeyPresent: Boolean(String(input.idempotencyKey ?? "").trim()),
  };

  if (input.persistOutbox) {
    try {
      enqueued = await enqueueOutbox({
        idempotencyKey: input.idempotencyKey,
        intentionId: input.intentionId,
        domain: input.domain,
        method: input.method,
        path: input.path,
        payload: input.payload,
        userId: input.userId,
        schoolScope: input.schoolScope,
        replacePendingPayload: input.replacePendingPayload,
        scopeIntentionToSession: input.scopeIntentionToSession,
        freezeAfterAttempt: input.freezeAfterAttempt,
      });
      queued = true;
    } catch (error) {
      if (isOutboxIntentionFrozen(error)) {
        auditProtectedMutation({
          ...auditBase,
          outcome: "blocked_frozen",
          error,
          outbox: false,
          retry: false,
        });
        return { outcome: "blocked_sending", error, reason: "frozen" };
      }
      if (isOutboxSendingLock(error)) {
        auditProtectedMutation({
          ...auditBase,
          outcome: "blocked_sending",
          error,
          outbox: false,
          retry: false,
        });
        return { outcome: "blocked_sending", error };
      }
      if (offline || isPersistFailure(error) || isOutboxReadFailure(error)) {
        auditProtectedMutation({
          ...auditBase,
          outcome: "failed",
          error,
          failureKind: "non_retryable",
          outbox: false,
          retry: false,
        });
        return { outcome: "failed", error, persistFailed: isPersistFailure(error) || isOutboxReadFailure(error) };
      }
    }
  }

  if (enqueued?.status === "sending") {
    auditProtectedMutation({
      ...auditBase,
      outcome: "in_flight",
      outbox: true,
      retry: false,
    });
    return { outcome: "in_flight", entry: enqueued, error: null };
  }

  if (offline) {
    if (queued) {
      auditProtectedMutation({
        ...auditBase,
        outcome: "queued",
        outbox: true,
        retry: false,
        queuedReason: "offline_skip",
      });
      return { outcome: "queued", error: null, queuedReason: "offline_skip" };
    }
    auditProtectedMutation({
      ...auditBase,
      outcome: "failed",
      failureKind: "non_retryable",
      outbox: false,
      retry: false,
    });
    return {
      outcome: "failed",
      error: persistFailedError(),
      persistFailed: true,
      failureKind: "non_retryable",
    };
  }

  if (queued && input.freezeAfterAttempt && enqueued && !enqueued.sendAttempted) {
    // Marqué AVANT l'envoi : si la réponse se perd, l'intention est figée (corps + clé).
    await patchOutbox(enqueued.idempotencyKey, { sendAttempted: true });
  }

  try {
    const result = await executeMutation({ request: input.request });
    if (queued) {
      await patchOutbox(input.idempotencyKey, { status: "sent", lastError: null });
    }
    auditProtectedMutation({
      ...auditBase,
      outcome: "confirmed",
      outbox: false,
      retry: false,
    });
    return { outcome: "confirmed", result };
  } catch (error) {
    const kind = classifyMutationFailure(error);
    const message = error instanceof Error ? error.message : String(error ?? "échec");
    const retryableQueued = kind === "retryable" || kind === "unknown";
    if (queued && retryableQueued) {
      await patchOutbox(input.idempotencyKey, { status: "pending", lastError: message });
      const queuedReason = kind === "unknown" ? "unknown" : "retryable";
      auditProtectedMutation({
        ...auditBase,
        outcome: "queued",
        error,
        failureKind: kind,
        outbox: true,
        retry: kind === "retryable",
        queuedReason,
      });
      return { outcome: "queued", error, failureKind: kind, queuedReason };
    }
    if (queued) {
      await patchOutbox(input.idempotencyKey, {
        status: "failed",
        lastError: message,
        lastErrorKind: kind,
        lastErrorCode: failureCodeOf(error),
      });
    }
    auditProtectedMutation({
      ...auditBase,
      outcome: "failed",
      error,
      failureKind: kind,
      outbox: false,
      retry: false,
    });
    return { outcome: "failed", error, failureKind: kind };
  }
}

export async function processOutbox(
  session: OutboxSession,
  dispatch: (entry: OutboxEntry) => Promise<unknown>,
): Promise<{ sent: number; blocked: number; failed: number }> {
  const userId = String(session.userId ?? "").trim();
  const schoolScope = String(session.schoolScope ?? "").trim().toUpperCase();
  const entries = await loadEntries();
  let sent = 0;
  let blocked = 0;
  let failed = 0;

  for (const entry of entries) {
    if (entry.status === "sent" || entry.status === "failed") continue;
    if (entry.status === "blocked_scope_mismatch" || entry.status === "blocked_logout") {
      blocked += 1;
      continue;
    }
    if (entry.userId !== userId || entry.schoolScope !== schoolScope) {
      await patchOutbox(entry.idempotencyKey, {
        status: "blocked_scope_mismatch",
        lastError: "blocked_scope_mismatch",
      });
      blocked += 1;
      continue;
    }
    if (!isOutboxDomain(entry.domain)) {
      await patchOutbox(entry.idempotencyKey, { status: "failed", lastError: "OUTBOX_DOMAIN_FORBIDDEN" });
      failed += 1;
      continue;
    }
    await patchOutbox(entry.idempotencyKey, { status: "sending", attemptCount: entry.attemptCount + 1 });
    try {
      await dispatch(entry);
      await patchOutbox(entry.idempotencyKey, { status: "sent", lastError: null, lastErrorKind: null, lastErrorCode: null });
      sent += 1;
    } catch (error) {
      const kind = classifyMutationFailure(error);
      const message = error instanceof Error ? error.message : String(error ?? "échec");
      if (kind === "auth_required") {
        await patchOutbox(entry.idempotencyKey, { status: "pending", lastError: message });
        break;
      }
      if (kind === "retryable" && entry.attemptCount + 1 < 3) {
        await patchOutbox(entry.idempotencyKey, { status: "pending", lastError: message });
      } else if (kind === "retryable" || kind === "unknown") {
        await patchOutbox(entry.idempotencyKey, { status: "pending", lastError: message });
      } else {
        await patchOutbox(entry.idempotencyKey, {
          status: "failed",
          lastError: message,
          lastErrorKind: kind,
          lastErrorCode: failureCodeOf(error),
        });
        failed += 1;
      }
    }
  }

  return { sent, blocked, failed };
}
