/**
 * PEDAGO-PROGRESSION-01 / PR 2 — transitions hors ligne Mobile (LOT 0 §14, cas 14).
 *   npx --yes tsx Mobile/src/lib/pedagogicalProgressOffline.test.ts
 */
import assert from "node:assert/strict";
import { listOutbox, processOutbox, setOutboxStorageForTests, type OutboxEntry } from "./outbox";
import { setMutationDelayForTests } from "./networkResilience";
import {
  OFFLINE_ELIGIBLE_ACTIONS,
  describePedagoSyncRows,
  isOfflineEligibleAction,
  parsePedagoOutboxEntry,
  pendingPedagoIntention,
  serverBodyOf,
  submitPedagoTransition,
} from "./pedagogicalProgressOffline";

const memory: { entries: unknown[] } = { entries: [] };
setOutboxStorageForTests({
  async read() {
    return JSON.parse(JSON.stringify(memory.entries));
  },
  async write(entries) {
    memory.entries = JSON.parse(JSON.stringify(entries));
  },
});
setMutationDelayForTests(async () => undefined);

const session = { userId: "11111111-1111-4111-8111-111111111111", schoolScope: "CD-2026-0001" };
const chapterA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const chapterB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const display = { chapterTitle: "Fractions", subjectName: "Maths", className: "6e A", schoolCourseId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" };

/** Serveur simulé : déduplication par Idempotency-Key (= clientMutationId), comme withIdempotency. */
function fakeServer() {
  const processed = new Map<string, string>();
  const events: string[] = [];
  return {
    events,
    async handle(entry: OutboxEntry, opts: { loseResponse?: boolean; conflict?: boolean; unavailable?: boolean } = {}) {
      const parsed = parsePedagoOutboxEntry(entry);
      assert.ok(parsed, "intention valide avant rejeu");
      if (opts.unavailable) throw Object.assign(new Error("Service indisponible"), { status: 503 });
      if (opts.conflict) throw Object.assign(new Error("Version"), { status: 409, code: "PEDAGO_VERSION_CONFLICT" });
      const fingerprint = JSON.stringify(parsed.body);
      if (!processed.has(entry.idempotencyKey)) {
        processed.set(entry.idempotencyKey, fingerprint);
        events.push(`${parsed.action}:${parsed.chapterId}`);
      } else {
        assert.equal(processed.get(entry.idempotencyKey), fingerprint, "rejeu même clé = même corps");
      }
      if (opts.loseResponse) throw Object.assign(new Error("Network request failed"), { code: "NETWORK_UNAVAILABLE" });
      return { ok: true };
    },
  };
}

async function run() {
  // Éligibilité : déclarations uniquement ; réouverture et décisions en ligne.
  assert.deepEqual([...OFFLINE_ELIGIBLE_ACTIONS], ["start", "progress", "complete", "submit"]);
  for (const action of ["reopen", "validate", "request-correction"] as const) assert.equal(isOfflineEligibleAction(action), false, action);

  // 1. Hors ligne : mise en file persistée, clientMutationId = Idempotency-Key, métadonnées jamais envoyées.
  memory.entries = [];
  let sends = 0;
  const queued = await submitPedagoTransition({
    chapterId: chapterA,
    action: "progress",
    body: { expectedRowVersion: 4, percent: 40, coveredTopics: "Addition", publicNote: null, reason: "ignoré" } as never,
    display,
    session,
    knownOffline: true,
    send: async () => {
      sends += 1;
    },
  });
  assert.equal(queued.outcome, "queued");
  assert.equal(sends, 0, "aucun envoi hors ligne");
  let entries = await listOutbox();
  assert.equal(entries.length, 1);
  const parsed = parsePedagoOutboxEntry(entries[0]);
  assert.ok(parsed);
  assert.equal(parsed.action, "progress");
  assert.equal(parsed.body.clientMutationId, entries[0].idempotencyKey);
  assert.equal(parsed.body.percent, 40);
  assert.equal("reason" in parsed.body, false, "allowlist stricte du corps");
  assert.equal("display" in serverBodyOf(entries[0].payload), false, "contexte local jamais envoyé");
  assert.equal(pendingPedagoIntention(entries, chapterA, session)?.action, "progress");

  // 2. Même action re-saisie hors ligne : même clé, corps remplacé ; action différente refusée.
  const firstKey = entries[0].idempotencyKey;
  await submitPedagoTransition({ chapterId: chapterA, action: "progress", body: { expectedRowVersion: 4, percent: 45 }, display, session, knownOffline: true, send: async () => undefined });
  entries = await listOutbox();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].idempotencyKey, firstKey);
  assert.equal(serverBodyOf(entries[0].payload).percent, 45);
  const blocked = await submitPedagoTransition({ chapterId: chapterA, action: "submit", body: { expectedRowVersion: 4 }, display, session, knownOffline: true, send: async () => undefined });
  assert.equal(blocked.outcome, "blocked_pending");

  // 3. Rejeu idempotent : réponse perdue puis rejeu → un seul événement serveur.
  const server = fakeServer();
  await processOutbox(session, (entry) => server.handle(entry, { loseResponse: true }));
  entries = await listOutbox();
  assert.equal(entries[0].status, "pending", "réponse perdue : intention conservée");
  await processOutbox(session, (entry) => server.handle(entry));
  entries = await listOutbox();
  assert.equal(entries[0].status, "sent");
  assert.deepEqual(server.events, [`progress:${chapterA}`], "rejoué une seule fois côté serveur");
  assert.equal(pendingPedagoIntention(entries, chapterA, session), null);

  // 4. Rejeu tardif sur un état modifié → 409 affiché comme conflit, retirable.
  await submitPedagoTransition({ chapterId: chapterB, action: "complete", body: { expectedRowVersion: 2 }, display: { ...display, chapterTitle: "Géométrie" }, session, knownOffline: true, send: async () => undefined });
  await processOutbox(session, (entry) => server.handle(entry, { conflict: true }));
  entries = await listOutbox();
  const conflictEntry = entries.find((entry) => serverBodyOf(entry.payload).expectedRowVersion === 2)!;
  assert.equal(conflictEntry.status, "failed");
  assert.equal(conflictEntry.lastErrorKind, "conflict");
  assert.equal(conflictEntry.lastErrorCode, "PEDAGO_VERSION_CONFLICT");
  const rows = describePedagoSyncRows(entries, session);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "conflict");
  assert.equal(rows[0].title, "Géométrie");
  assert.equal(rows[0].dismissible, true);
  assert.match(rows[0].message, /Conflit/);

  // 5. Autre compte / établissement : aucune ligne, aucun rejeu (blocked_scope_mismatch).
  assert.equal(describePedagoSyncRows(entries, { userId: "other", schoolScope: session.schoolScope }).length, 0);

  // 6. En ligne : envoi direct confirmé, sans file résiduelle.
  memory.entries = [];
  let online = 0;
  const confirmed = await submitPedagoTransition({
    chapterId: chapterA,
    action: "start",
    body: { expectedRowVersion: 1, percent: 10 },
    display,
    session,
    knownOffline: false,
    send: async (_id, action, body) => {
      online += 1;
      assert.equal(action, "start");
      assert.ok(body.clientMutationId);
      return { ok: true };
    },
  });
  assert.equal(confirmed.outcome, "confirmed");
  assert.equal(online, 1);
  assert.equal((await listOutbox())[0].status, "sent");

  // 7. Intention altérée (chemin, verbe ou clé) : jamais rejouée.
  const base = { domain: "pedagogical_progress" as const, method: "POST" as const, idempotencyKey: "k", payload: { clientMutationId: "k" } };
  assert.equal(parsePedagoOutboxEntry({ ...base, path: `/v2/pedagogical-progress/chapters/${chapterA}/validate` }), null);
  assert.equal(parsePedagoOutboxEntry({ ...base, path: `/v2/backoffice/users/${chapterA}/start` }), null);
  assert.equal(parsePedagoOutboxEntry({ ...base, method: "DELETE" as never, path: `/v2/pedagogical-progress/chapters/${chapterA}/start` }), null);
  assert.equal(parsePedagoOutboxEntry({ ...base, payload: { clientMutationId: "autre" }, path: `/v2/pedagogical-progress/chapters/${chapterA}/start` }), null);

  console.log("OK pedagogicalProgressOffline: file, rejeu unique, conflit 409, périmètre, allowlist");
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
