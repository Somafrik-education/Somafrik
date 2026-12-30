import { useEffect } from "react";
import { useAuth } from "../context/AuthContext";
import { useAdminData } from "../context/AdminDataContext";
import { isMetierRenderable } from "../lib/livePermissionsRefresh";
import {
  CONNECTIVITY_POLL_MS,
  CONNECTIVITY_PROBE_TIMEOUT_MS,
  canReplayOutboxNow,
  probeConnectivity,
  setConnectivityProbe,
  subscribeConnectivity,
} from "../lib/connectivity";
import {
  bindOutboxToSession,
  countPendingOutbox,
  processOutbox,
  type OutboxEntry,
} from "../lib/outbox";
import {
  saveNote,
  savePresences,
  sendClientsMessage,
} from "../services/api";
import { httpRequest } from "../services/httpClient";
import { parsePedagoOutboxEntry } from "../lib/pedagogicalProgressOffline";

setConnectivityProbe(async () => {
  await httpRequest("/health", { skipAuth: true, timeoutMs: CONNECTIVITY_PROBE_TIMEOUT_MS });
  return true;
});

async function dispatchOutboxEntry(entry: OutboxEntry) {
  const options = { idempotencyKey: entry.idempotencyKey };
  const payload = entry.payload as Record<string, unknown>;
  switch (entry.domain) {
    case "messages":
      return sendClientsMessage(payload, options);
    case "presences":
      return savePresences(payload, options);
    case "notes":
      return saveNote(payload, options);
    case "pedagogical_progress": {
      // Rejeu strictement borné : chemin de transition éligible + clé = clientMutationId.
      const parsed = parsePedagoOutboxEntry(entry);
      if (!parsed) throw new Error("OUTBOX_PEDAGO_ENTRY_INVALID");
      return httpRequest(entry.path, { method: "POST", body: JSON.stringify(parsed.body), idempotencyKey: entry.idempotencyKey });
    }
    default:
      throw new Error("OUTBOX_DOMAIN_FORBIDDEN");
  }
}

export default function OutboxRuntime() {
  const { session, permissionsBootstrap } = useAuth();
  const { loadPresences, loadNotes, loadPayments, loadStudentFees, applyConfirmedPresences } = useAdminData();

  useEffect(() => {
    // L8 : replay HTTP seulement si métier rendable (ready live ou ready_offline).
    // processOutbox reste gardé par canReplayOutboxNow (réseau réel).
    if (!session) {
      return undefined;
    }
    if (!isMetierRenderable(session, permissionsBootstrap)) {
      return undefined;
    }
    const fingerprint = {
      userId: String(session.user?.id ?? ""),
      schoolScope: String(session.school?.code ?? session.user?.schoolCode ?? "").toUpperCase(),
    };
    if (!fingerprint.userId || !fingerprint.schoolScope) return undefined;

    let cancelled = false;
    let inFlight = false;
    const run = async () => {
      if (cancelled || inFlight) return;
      if (!(await canReplayOutboxNow()) || cancelled) return;
      inFlight = true;
      try {
        await bindOutboxToSession(fingerprint);
        if (cancelled) return;
        const result = await processOutbox(fingerprint, async (entry) => {
          const saved = await dispatchOutboxEntry(entry);
          if (entry.domain === "presences" && Array.isArray(saved) && saved.length) {
            applyConfirmedPresences(saved);
          }
          return saved;
        });
        if (cancelled || !result.sent) return;
        await Promise.all([loadPresences(), loadNotes(), loadPayments(), loadStudentFees()]);
      } catch {
        /* lecture outbox KO : ne pas traiter comme une file vide */
      } finally {
        inFlight = false;
      }
    };

    void run();
    const unsubscribe = subscribeConnectivity((state) => {
      if (state === "online") void run();
    });
    const timer = setInterval(() => {
      void (async () => {
        let pending: number;
        try {
          pending = await countPendingOutbox(fingerprint);
        } catch {
          return;
        }
        if (cancelled || pending <= 0) return;
        const online = await probeConnectivity();
        if (online && !cancelled) void run();
      })();
    }, CONNECTIVITY_POLL_MS);

    return () => {
      cancelled = true;
      unsubscribe();
      clearInterval(timer);
    };
  }, [
    applyConfirmedPresences,
    loadNotes,
    loadPayments,
    loadStudentFees,
    loadPresences,
    permissionsBootstrap,
    session?.school?.code,
    session?.user?.id,
    session?.user?.schoolCode,
  ]);

  return null;
}
