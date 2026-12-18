/**
 * PEDAGO-PROGRESSION-01 / PR 2 — correctifs CTO P1-01 et P1-02 (Mobile, journal famille).
 *   npx --yes tsx Mobile/src/lib/pedagogicalProgressFamily.selection.test.ts
 *
 * P1-01 : le `studentId` de route (notification) initialise seulement l'enfant suivi ; ensuite le
 *         StudentSwitcher est la source de vérité. Un identifiant non rattaché est refusé.
 * P1-02 : réponses HTTP différées / dans le désordre : jamais de page d'un enfant dans le journal
 *         d'un autre ; données, curseur et erreur réinitialisés au changement d'enfant.
 */
import assert from "node:assert/strict";
import * as family from "./pedagogicalProgressFamily";
import * as shared from "./pedagogicalProgress";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const B = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
const C = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
const X = "ffffffff-ffff-4fff-8fff-ffffffffffff"; // élève d'une autre famille
const parent = {
  role: "parent_student",
  user: {
    id: "parent-1",
    children: [
      { studentUuid: A, matricule: "EL-0001", name: "Awa" },
      { studentUuid: B, matricule: "EL-0002", name: "Bintou" },
      { studentUuid: C, matricule: "EL-0003", name: "Chris" },
    ],
  },
};

const failures: string[] = [];
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    console.log(`OK ${name}`);
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
}

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** API simulée : chaque appel est journalisé et reste en vol jusqu'à résolution explicite. */
function fakeHttp() {
  const calls: string[] = [];
  const pending = new Map<string, Deferred<any>>();
  const open = (key: string) => {
    calls.push(key);
    const d = deferred<any>();
    pending.set(key, d);
    return d.promise;
  };
  return {
    calls,
    pending,
    api: {
      getStudentOverview: (studentId: string) => open(`overview:${studentId}`),
      getStudentJournal: (studentId: string, params: { cursor?: string } = {}) => open(`journal:${studentId}:${params.cursor ?? ""}`),
    },
    async answer(studentId: string, events: string[], nextCursor: string | null) {
      pending.get(`overview:${studentId}`)!.resolve({ studentId, className: `classe-${studentId.slice(-1)}`, validatedOnly: false, courses: [] });
      pending.get(`journal:${studentId}:`)!.resolve({ events: events.map((id) => ({ id })), nextCursor });
      await tick();
    },
  };
}

async function main() {
  await check("P1-01 la sélection du StudentSwitcher l'emporte sur le studentId de route", () => {
    // Appel tel que le faisait l'écran : (session, sélection, route). Après initialisation, B choisi.
    assert.equal(family.resolvePedagoFamilyStudent(parent as never, B, A)?.studentId, B, "sélection B ≠ route A");
    assert.equal(family.resolvePedagoFamilyStudent(parent as never, C, A)?.studentId, C, "sélection C ≠ route A");
    assert.equal(family.resolvePedagoFamilyStudent(parent as never, null, A)?.studentId, A, "route utilisée sans sélection");
  });

  await check("P1-01 parcours notification A → B → C, appels HTTP limités aux enfants rattachés", async () => {
    assert.equal(typeof family.stepFamilyRoute, "function", "machine d'état de route absente");
    const http = fakeHttp();
    const shown: string[] = [];
    const journal = shared.createFamilyJournalController(http.api as never, () => undefined);
    let state = family.FAMILY_ROUTE_IDLE;
    let lastTarget = "";
    // Simule un rendu de l'écran : cible calculée, chargement déclenché au changement de cible.
    const render = (selected: string | null, route: string | null) => {
      state = family.stepFamilyRoute(state, { session: parent as never, routeStudentId: route, selectedStudentId: selected });
      const target = family.pedagoFamilyTarget(parent as never, selected, state);
      const id = target?.studentId ?? "";
      if (id !== lastTarget) {
        lastTarget = id;
        void journal.select("parent-1|CD-2026-0001", id);
      }
      shown.push(id);
      return id;
    };

    // Ouverture depuis la notification de A alors que C était sélectionné auparavant.
    assert.equal(render(C, A), A, "notification : A affiché immédiatement");
    // Le hook de route applique A au sélecteur global.
    assert.equal(render(A, A), A);
    // Choix de B puis de C dans le StudentSwitcher (la route reste A dans les paramètres).
    assert.equal(render(B, A), B, "B choisi dans le sélecteur");
    assert.equal(render(B, A), B, "re-rendu : B conservé");
    assert.equal(render(C, A), C, "C choisi dans le sélecteur");
    assert.equal(render(C, A), C);
    assert.ok(!shown.includes(C) || shown.indexOf(C) > shown.indexOf(B), "C jamais affiché avant l'initialisation");
    assert.deepEqual(
      http.calls,
      [`overview:${A}`, `journal:${A}:`, `overview:${B}`, `journal:${B}:`, `overview:${C}`, `journal:${C}:`],
      "un seul chargement par enfant, dans l'ordre de sélection",
    );
    // Réponses dans le désordre : seul C (sélection courante) est retenu.
    await http.answer(C, ["c1"], null);
    await http.answer(A, ["a1"], "cursor-A");
    await http.answer(B, ["b1"], "cursor-B");
    const current = journal.getState();
    assert.equal(current.studentId, C);
    assert.deepEqual(current.events.map((event) => event.id), ["c1"]);
    assert.equal(current.cursor, null, "curseur de C, jamais celui de A ou B");
  });

  await check("P1-01 identifiant d'élève non rattaché refusé (route et détail)", async () => {
    const http = fakeHttp();
    const journal = shared.createFamilyJournalController(http.api as never, () => undefined);
    let state = family.FAMILY_ROUTE_IDLE;
    state = family.stepFamilyRoute(state, { session: parent as never, routeStudentId: X, selectedStudentId: B });
    const target = family.pedagoFamilyTarget(parent as never, B, state);
    assert.equal(target?.studentId, B, "route non rattachée ignorée : sélection conservée");
    void journal.select("parent-1|CD-2026-0001", target!.studentId);
    assert.ok(!http.calls.some((call) => call.includes(X)), "aucun appel HTTP pour un élève non rattaché");
    assert.equal(family.linkedFamilyStudentId(parent as never, X), null, "détail : élève non rattaché refusé");
    assert.equal(family.linkedFamilyStudentId(parent as never, "EL-0002"), B, "détail : alias résolu vers l'UUID");
    assert.equal(family.linkedFamilyStudentId({ role: "student", user: { linkedStudent: { studentUuid: C } } } as never, A), null);
    assert.equal(family.linkedFamilyStudentId({ role: "student", user: { linkedStudent: { studentUuid: C } } } as never, C), C);
  });

  await check("P1-02 page tardive de A jamais ajoutée au journal de B ; erreur tardive ignorée", async () => {
    const http = fakeHttp();
    const journal = shared.createFamilyJournalController(http.api as never, () => undefined);
    void journal.select("s", A);
    await http.answer(A, ["a1"], "cursor-A");
    void journal.more();
    void journal.select("s", B);
    assert.deepEqual(journal.getState().events, [], "données réinitialisées au changement d'enfant");
    assert.equal(journal.getState().cursor, null, "curseur réinitialisé");
    await http.answer(B, ["b1"], "cursor-B");
    http.pending.get(`journal:${A}:cursor-A`)!.resolve({ events: [{ id: "a2" }], nextCursor: "cursor-A2" });
    await tick();
    assert.deepEqual(journal.getState().events.map((event) => event.id), ["b1"]);
    assert.equal(journal.getState().cursor, "cursor-B");
    void journal.more();
    void journal.select("s", C);
    http.pending.get(`journal:${B}:cursor-B`)!.reject(Object.assign(new Error("refus"), { status: 403 }));
    await http.answer(C, ["c1"], null);
    assert.equal(journal.getState().error, null, "erreur de B jamais affichée sur C");
    // Changement de session (déconnexion / autre compte) : même élève, nouveau périmètre.
    void journal.select("s2", C);
    http.pending.get(`journal:${C}:`)!.resolve({ events: [{ id: "stale" }], nextCursor: null });
    await tick();
    assert.ok(!journal.getState().events.some((event) => event.id === "stale"), "réponse de l'ancienne session ignorée");
  });

  await check("P1-02 détail matière : changement de cible et révocation sans donnée obsolète", async () => {
    assert.equal(typeof family.createFamilyOverviewLoader, "function", "chargeur isolé absent");
    const calls: string[] = [];
    const pending = new Map<string, Deferred<any>>();
    const loader = family.createFamilyOverviewLoader<any>((id) => {
      calls.push(id);
      const d = deferred<any>();
      pending.set(id, d);
      return d.promise;
    }, () => undefined);
    void loader.load("s", A);
    pending.get(A)!.resolve({ studentId: A });
    await tick();
    assert.equal(loader.getState().overview?.studentId, A);
    // Nouvelle cible B : la vue de A disparaît immédiatement ; la réponse tardive de A est ignorée.
    void loader.load("s", A);
    const lateA = pending.get(A)!;
    void loader.load("s", B);
    assert.equal(loader.getState().overview, null, "vue précédente effacée au changement de cible");
    lateA.resolve({ studentId: A });
    await tick();
    assert.equal(loader.getState().overview, null);
    // Révocation : 403 sur B → aucune donnée conservée.
    pending.get(B)!.reject(Object.assign(new Error("refus"), { status: 403 }));
    await tick();
    assert.equal(loader.getState().overview, null);
    assert.ok(loader.getState().error, "erreur de révocation affichée");
    // Élève non rattaché : aucune requête.
    void loader.load("s", family.linkedFamilyStudentId(parent as never, X));
    assert.ok(!calls.includes(X), "aucun appel pour un élève non rattaché");
    assert.equal(loader.getState().overview, null);
  });

  if (failures.length) {
    for (const failure of failures) console.error(`FAIL ${failure}`);
    process.exit(1);
  }
  console.log("pedagogicalProgressFamily.selection.test.ts OK");
}

void main();
