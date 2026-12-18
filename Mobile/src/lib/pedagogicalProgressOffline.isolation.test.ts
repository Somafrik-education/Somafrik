/**
 * PEDAGO-PROGRESSION-01 / PR 2 — correctifs CTO P1-03 et P1-04 (outbox pédagogique).
 *   npx --yes tsx Mobile/src/lib/pedagogicalProgressOffline.isolation.test.ts
 *
 * P1-03 : une intention est liée à l'acteur, à l'établissement et au chapitre. Deux enseignants
 *         habilités sur le même cours, sur le même appareil, ne partagent ni intention, ni
 *         pourcentage, ni clé d'idempotence. Les autres domaines de l'outbox gardent leur comportement.
 * P1-04 : une intention dont un envoi a été tenté (résultat incertain) garde son corps et sa clé ;
 *         elle est rejouée telle quelle (empreinte SHA-256 de #1228) et l'état canonique est
 *         rechargé avant toute nouvelle déclaration.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  enqueueOutbox,
  findActiveOutboxIntention,
  listOutbox,
  processOutbox,
  resolveOutboxIntentionKey,
  setOutboxStorageForTests,
  type OutboxEntry,
} from "./outbox";
import { setMutationDelayForTests } from "./networkResilience";
import {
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

const SCHOOL = "CD-2026-0001";
const OTHER_SCHOOL = "CD-2026-0002";
const teacherA = { userId: "aaaa1111-1111-4111-8111-111111111111", schoolScope: SCHOOL };
const teacherB = { userId: "bbbb2222-2222-4222-8222-222222222222", schoolScope: SCHOOL };
const teacherAOtherSchool = { userId: teacherA.userId, schoolScope: OTHER_SCHOOL };
const chapter = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const display = { chapterTitle: "Fractions", subjectName: "Maths", className: "6e A", schoolCourseId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" };

/** Empreinte identique à `mutationFingerprint` du service (#1228) : clés triées, clientMutationId exclu. */
function fingerprint(operation: string, target: string, body: Record<string, unknown>) {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .filter((key) => key !== "clientMutationId" && (value as Record<string, unknown>)[key] !== undefined)
          .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
      );
    }
    return value;
  };
  return createHash("sha256").update(JSON.stringify({ operation, target, body: canonical(body) })).digest("hex");
}

/**
 * Serveur simulé fidèle à #1228 : un clientMutationId connu n'est accepté qu'avec la même empreinte
 * et le même acteur ; sinon 409 PEDAGO_MUTATION_REPLAY_MISMATCH.
 */
function fakeServer() {
  const known = new Map<string, { fingerprint: string; actor: string }>();
  const events: Array<{ actor: string; key: string; percent: unknown }> = [];
  const received: Array<{ actor: string; key: string; body: Record<string, unknown> }> = [];
  return {
    events,
    received,
    accept(actor: string, chapterId: string, action: string, body: Record<string, unknown>, opts: { loseResponse?: boolean } = {}) {
      const key = String(body.clientMutationId ?? "");
      received.push({ actor, key, body: { ...body } });
      const print = fingerprint(action, chapterId, body);
      const previous = known.get(key);
      if (previous) {
        if (previous.fingerprint !== print || previous.actor !== actor) {
          throw Object.assign(new Error("clientMutationId déjà utilisé pour une autre opération."), {
            status: 409,
            code: "PEDAGO_MUTATION_REPLAY_MISMATCH",
          });
        }
      } else {
        known.set(key, { fingerprint: print, actor });
        events.push({ actor, key, percent: body.percent });
      }
      if (opts.loseResponse) throw Object.assign(new Error("Network request failed"), { code: "NETWORK_UNAVAILABLE" });
      return { ok: true };
    },
  };
}

function entriesOf(userId: string, entries: OutboxEntry[]) {
  return entries.filter((entry) => entry.userId === userId && entry.domain === "pedagogical_progress");
}

async function p1_03() {
  memory.entries = [];
  // Enseignant A, hors ligne : 40 %.
  const a = await submitPedagoTransition({
    chapterId: chapter,
    action: "progress",
    body: { expectedRowVersion: 4, percent: 40 },
    display,
    session: teacherA,
    knownOffline: true,
    send: async () => undefined,
  });
  assert.equal(a.outcome, "queued");
  let entries = await listOutbox();
  const keyA = entriesOf(teacherA.userId, entries)[0]?.idempotencyKey;
  assert.ok(keyA, "intention de A en file");

  // L'enseignant B ouvre le même chapitre sur le même appareil : aucune intention de A visible.
  assert.equal(pendingPedagoIntention(entries, chapter, teacherB), null, "P1-03 : intention de A invisible pour B");
  assert.equal(pendingPedagoIntention(entries, chapter, teacherA)?.body.percent, 40, "A voit sa propre intention");

  // B déclare 55 % hors ligne sur le même chapitre.
  const b = await submitPedagoTransition({
    chapterId: chapter,
    action: "progress",
    body: { expectedRowVersion: 4, percent: 55 },
    display,
    session: teacherB,
    knownOffline: true,
    send: async () => undefined,
  });
  assert.equal(b.outcome, "queued");
  entries = await listOutbox();
  const ownA = entriesOf(teacherA.userId, entries);
  const ownB = entriesOf(teacherB.userId, entries);
  assert.equal(ownA.length, 1, "P1-03 : l'intention de A est conservée telle quelle");
  assert.equal(ownB.length, 1, "P1-03 : B obtient sa propre intention");
  assert.equal(serverBodyOf(ownA[0].payload).percent, 40, "P1-03 : pourcentage de A jamais remplacé par B");
  assert.equal(serverBodyOf(ownB[0].payload).percent, 55);
  assert.notEqual(ownB[0].idempotencyKey, keyA, "P1-03 : clé d'idempotence jamais partagée entre comptes");
  assert.notEqual(ownB[0].intentionId, ownA[0].intentionId, "P1-03 : intention liée à l'acteur");
  assert.equal(pendingPedagoIntention(entries, chapter, teacherB)?.body.percent, 55);

  // Même enseignant, autre établissement : intention distincte.
  await submitPedagoTransition({
    chapterId: chapter,
    action: "progress",
    body: { expectedRowVersion: 4, percent: 60 },
    display,
    session: teacherAOtherSchool,
    knownOffline: true,
    send: async () => undefined,
  });
  entries = await listOutbox();
  const keys = new Set(entries.map((entry) => entry.idempotencyKey));
  assert.equal(keys.size, 3, "P1-03 : établissement inclus dans le périmètre de l'intention");
  assert.equal(pendingPedagoIntention(entries, chapter, teacherA)?.body.percent, 40, "A (établissement 1) inchangé");

  // Synchronisation sous la session de B : seule l'intention de B part, avec la clé de B.
  const server = fakeServer();
  await processOutbox(teacherB, async (entry) => {
    const parsed = parsePedagoOutboxEntry(entry)!;
    return server.accept(entry.userId, parsed.chapterId, parsed.action, parsed.body);
  });
  assert.deepEqual(server.received.map((row) => row.key), [ownB[0].idempotencyKey], "P1-03 : seule la clé de B est envoyée");
  entries = await listOutbox();
  const afterA = entriesOf(teacherA.userId, entries).find((entry) => entry.schoolScope === SCHOOL)!;
  assert.equal(afterA.status, "blocked_scope_mismatch", "intention de A jamais rejouée sous la session de B");
  assert.equal(serverBodyOf(afterA.payload).percent, 40);

  // Les primitives génériques acceptent le périmètre ; sans périmètre, comportement historique inchangé.
  const intentionA = afterA.intentionId!;
  assert.equal(await findActiveOutboxIntention(intentionA, teacherB), undefined);
  assert.notEqual(await resolveOutboxIntentionKey(intentionA, teacherB), afterA.idempotencyKey);

  // Autres domaines (présences) : réutilisation par intention et remplacement inchangés.
  memory.entries = [];
  const first = await enqueueOutbox({
    idempotencyKey: "presences-key-1",
    intentionId: "presences:6A:2026-10-12",
    domain: "presences",
    method: "POST",
    path: "/presences",
    payload: { items: [{ id: "s1", status: "present" }] },
    userId: teacherA.userId,
    schoolScope: SCHOOL,
    replacePendingPayload: true,
  });
  assert.equal(await resolveOutboxIntentionKey("presences:6A:2026-10-12"), first.idempotencyKey, "présences : clé réutilisée par intention");
  const replaced = await enqueueOutbox({
    idempotencyKey: "presences-key-2",
    intentionId: "presences:6A:2026-10-12",
    domain: "presences",
    method: "POST",
    path: "/presences",
    payload: { items: [{ id: "s1", status: "absent" }] },
    userId: teacherA.userId,
    schoolScope: SCHOOL,
    replacePendingPayload: true,
  });
  assert.equal(replaced.idempotencyKey, "presences-key-1", "présences : remplacement de l'intention en attente inchangé");
  assert.equal((await listOutbox()).length, 1);
  console.log("OK P1-03 : intentions isolées par acteur, établissement et chapitre ; autres domaines inchangés");
}

async function p1_04() {
  memory.entries = [];
  const server = fakeServer();
  const send = (opts: { loseResponse?: boolean } = {}) =>
    async (chapterId: string, action: string, body: Record<string, unknown>) =>
      server.accept(teacherA.userId, chapterId, action, body, opts);

  // 1. Déclaration de 40 % en ligne : le serveur l'enregistre, la réponse réseau est perdue.
  const first = await submitPedagoTransition({
    chapterId: chapter,
    action: "progress",
    body: { expectedRowVersion: 4, percent: 40, coveredTopics: "Addition" },
    display,
    session: teacherA,
    knownOffline: false,
    send: send({ loseResponse: true }),
  });
  assert.equal(first.outcome, "queued", "résultat incertain : intention conservée");
  let entries = await listOutbox();
  assert.equal(entries.length, 1);
  const original = entries[0];
  const originalBody = serverBodyOf(original.payload);
  assert.equal(server.events.length, 1, "mutation enregistrée côté serveur");

  // 2. Nouvelle déclaration à 45 % avant toute confirmation : le corps original et la clé sont conservés.
  const second = await submitPedagoTransition({
    chapterId: chapter,
    action: "progress",
    body: { expectedRowVersion: 4, percent: 45, coveredTopics: "Addition et soustraction" },
    display,
    session: teacherA,
    knownOffline: false,
    send: send(),
  });
  entries = await listOutbox();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].idempotencyKey, original.idempotencyKey, "P1-04 : clé d'idempotence conservée");
  assert.deepEqual(serverBodyOf(entries[0].payload), originalBody, "P1-04 : corps original jamais modifié");
  assert.ok(
    !server.received.some((row) => row.body.percent === 45),
    "P1-04 : la déclaration à 45 % n'est jamais envoyée sous la clé de 40 %",
  );
  assert.ok(
    !server.received.some((row) => row.key === original.idempotencyKey && row.body.percent !== 40),
    "P1-04 : aucun rejeu modifié (empreinte SHA-256 inchangée)",
  );

  // 3. Rejeu de l'intention originale, à l'identique : confirmé sans second événement.
  assert.equal(second.outcome, "original_replayed", "P1-04 : la saisie déclenche le rejeu de l'original");
  if (second.outcome === "original_replayed") {
    assert.equal(second.replay, "confirmed");
    assert.equal(second.percent, 40);
    assert.equal(second.requiresReload, true, "P1-04 : rechargement canonique exigé avant une nouvelle déclaration");
  }
  const replays = server.received.filter((row) => row.key === original.idempotencyKey);
  // Envoi initial (avec ses nouvelles tentatives réseau internes) puis rejeu : tous identiques.
  assert.ok(replays.length >= 2, "envoi initial + rejeu");
  assert.equal(replays.length, server.received.length, "aucune autre clé envoyée");
  for (const replay of replays) {
    assert.deepEqual(replay.body, replays[0].body, "rejeu octet pour octet");
    assert.equal(
      fingerprint("progress", chapter, replay.body),
      fingerprint("progress", chapter, replays[0].body),
      "empreinte SHA-256 identique au premier envoi",
    );
  }
  assert.equal(server.events.length, 1, "un seul événement serveur");
  entries = await listOutbox();
  assert.equal(entries[0].status, "sent");

  // 4. Après rechargement de l'état canonique (rowVersion 5), la nouvelle déclaration a sa propre clé.
  const third = await submitPedagoTransition({
    chapterId: chapter,
    action: "progress",
    body: { expectedRowVersion: 5, percent: 45 },
    display,
    session: teacherA,
    knownOffline: false,
    send: send(),
  });
  assert.equal(third.outcome, "confirmed");
  const last = server.received[server.received.length - 1];
  assert.notEqual(last.key, original.idempotencyKey, "nouvelle intention, nouvelle clé");
  assert.equal(last.body.percent, 45);
  assert.equal(last.body.expectedRowVersion, 5);
  assert.equal(server.events.length, 2);

  // 5. Rejeu différé par l'outbox (hors ligne) : corps et clé figés également.
  memory.entries = [];
  const offlineServer = fakeServer();
  await submitPedagoTransition({
    chapterId: chapter,
    action: "progress",
    body: { expectedRowVersion: 7, percent: 20 },
    display,
    session: teacherA,
    knownOffline: true,
    send: async () => undefined,
  });
  await processOutbox(teacherA, async (entry) => {
    const parsed = parsePedagoOutboxEntry(entry)!;
    return offlineServer.accept(entry.userId, parsed.chapterId, parsed.action, parsed.body, { loseResponse: true });
  });
  entries = await listOutbox();
  assert.equal(entries[0].status, "pending");
  assert.ok(entries[0].attemptCount >= 1);
  const frozen = await submitPedagoTransition({
    chapterId: chapter,
    action: "progress",
    body: { expectedRowVersion: 7, percent: 25 },
    display,
    session: teacherA,
    knownOffline: true,
    send: async () => undefined,
  });
  assert.equal(frozen.outcome, "original_pending", "hors ligne : l'original attend son rejeu");
  entries = await listOutbox();
  assert.equal(serverBodyOf(entries[0].payload).percent, 20, "P1-04 : corps figé après tentative d'envoi");
  await processOutbox(teacherA, async (entry) => {
    const parsed = parsePedagoOutboxEntry(entry)!;
    return offlineServer.accept(entry.userId, parsed.chapterId, parsed.action, parsed.body);
  });
  entries = await listOutbox();
  assert.equal(entries[0].status, "sent", "rejeu identique accepté (aucun 409 d'empreinte)");
  assert.equal(offlineServer.events.length, 1);

  // 6. Avant toute tentative, la re-saisie hors ligne remplace encore le corps (comportement V1 conservé).
  memory.entries = [];
  await submitPedagoTransition({ chapterId: chapter, action: "progress", body: { expectedRowVersion: 8, percent: 30 }, display, session: teacherA, knownOffline: true, send: async () => undefined });
  await submitPedagoTransition({ chapterId: chapter, action: "progress", body: { expectedRowVersion: 8, percent: 35 }, display, session: teacherA, knownOffline: true, send: async () => undefined });
  entries = await listOutbox();
  assert.equal(entries.length, 1);
  assert.equal(serverBodyOf(entries[0].payload).percent, 35);
  console.log("OK P1-04 : intention tentée figée, rejouée à l'identique, rechargement exigé");
}

async function run() {
  const failures: string[] = [];
  for (const [name, test] of [["P1-03", p1_03], ["P1-04", p1_04]] as const) {
    try {
      await test();
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL ${failure}`);
    process.exit(1);
  }
  console.log("pedagogicalProgressOffline.isolation.test.ts OK");
}

void run();
