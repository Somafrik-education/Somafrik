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
  /** Dernière promesse par clé (raccourci) ; `all` conserve TOUTES les promesses, anciennes comprises. */
  const pending = new Map<string, Deferred<any>>();
  const all = new Map<string, Deferred<any>[]>();
  const open = (key: string) => {
    calls.push(key);
    const d = deferred<any>();
    pending.set(key, d);
    all.set(key, [...(all.get(key) ?? []), d]);
    return d.promise;
  };
  return {
    calls,
    pending,
    all,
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
  });

  await check("P1-02 changement de compte : réponses tardives de l'ancienne session conservées puis ignorées", async () => {
    const http = fakeHttp();
    const journal = shared.createFamilyJournalController(http.api as never, () => undefined);
    // Compte 1 : chargement initial A + pagination en vol.
    void journal.select("parent-1|CD-1", A);
    const s1Overview = http.all.get(`overview:${A}`)![0];
    const s1Journal = http.all.get(`journal:${A}:`)![0];
    s1Overview.resolve({ studentId: A, className: "6e" });
    s1Journal.resolve({ events: [{ id: "s1-a1" }], nextCursor: "s1-cursor" });
    await tick();
    void journal.more();
    const s1Page2 = http.all.get(`journal:${A}:s1-cursor`)![0];
    // Second chargement du compte 1 laissé en vol (rechargement), puis changement de compte.
    void journal.select("parent-1|CD-1", A);
    const s1OverviewLate = http.all.get(`overview:${A}`)![1];
    const s1JournalLate = http.all.get(`journal:${A}:`)![1];
    void journal.select("parent-2|CD-1", A);
    const s2Overview = http.all.get(`overview:${A}`)![2];
    const s2Journal = http.all.get(`journal:${A}:`)![2];
    assert.notEqual(s1OverviewLate, s2Overview, "promesses distinctes conservées");
    assert.deepEqual(journal.getState().events, [], "aucune donnée du compte 1 après le changement");
    assert.equal(journal.getState().overview, null);
    // Réponses tardives du compte 1, dans le désordre.
    s1Page2.resolve({ events: [{ id: "s1-a2" }], nextCursor: "s1-cursor-2" });
    s1JournalLate.resolve({ events: [{ id: "s1-late" }], nextCursor: "s1-late-cursor" });
    s1OverviewLate.resolve({ studentId: A, className: "compte-1" });
    await tick();
    let state = journal.getState();
    assert.equal(state.overview, null, "vue tardive du compte 1 ignorée");
    assert.deepEqual(state.events, [], "événements tardifs du compte 1 ignorés");
    assert.equal(state.cursor, null, "curseur du compte 1 jamais repris");
    // Réponse du compte 2 : seule retenue.
    s2Overview.resolve({ studentId: A, className: "compte-2" });
    s2Journal.resolve({ events: [{ id: "s2-a1" }], nextCursor: null });
    await tick();
    state = journal.getState();
    assert.equal(state.overview?.className, "compte-2");
    assert.deepEqual(state.events.map((event) => event.id), ["s2-a1"]);
    assert.equal(state.scopeKey, shared.familyJournalScopeKey("parent-2|CD-1", A));
    // Vue protégée par périmètre : affichage refusé si la session ou l'élève actifs diffèrent.
    assert.equal(typeof shared.familyJournalView, "function", "garde d'affichage par scopeKey absente");
    assert.deepEqual(shared.familyJournalView(state, "parent-2|CD-1", A).events.map((event) => event.id), ["s2-a1"]);
    assert.deepEqual(shared.familyJournalView(state, "parent-1|CD-1", A).events, [], "autre compte : rien affiché");
    assert.equal(shared.familyJournalView(state, "parent-2|CD-1", A).overview?.className, "compte-2");
    assert.equal(shared.familyJournalView(state, "parent-2|CD-1", B).overview, null, "autre élève : rien affiché");
    assert.equal(shared.familyJournalView(state, "parent-2|CD-1", B).cursor, null);
  });

  for (const status of [401, 403, 404]) {
    await check(`P1-02 perte d'accès ${status} en cours de pagination : données, événements et curseur effacés`, async () => {
      const http = fakeHttp();
      const journal = shared.createFamilyJournalController(http.api as never, () => undefined);
      void journal.select("s", A);
      await http.answer(A, ["a1", "a2"], "cursor-A");
      void journal.more();
      http.pending.get(`journal:${A}:cursor-A`)!.reject(Object.assign(new Error("accès"), { status }));
      await tick();
      const state = journal.getState();
      assert.equal(state.overview, null, "vue effacée");
      assert.deepEqual(state.events, [], "événements effacés");
      assert.equal(state.cursor, null, "curseur effacé");
      assert.ok(state.error, "erreur d'accès affichée");
      assert.equal(state.loadingMore, false);
    });
  }

  await check("P1-02 erreur transitoire (500) en pagination : données conservées, erreur affichée", async () => {
    const http = fakeHttp();
    const journal = shared.createFamilyJournalController(http.api as never, () => undefined);
    void journal.select("s", A);
    await http.answer(A, ["a1"], "cursor-A");
    void journal.more();
    http.pending.get(`journal:${A}:cursor-A`)!.reject(Object.assign(new Error("panne"), { status: 500 }));
    await tick();
    const state = journal.getState();
    assert.deepEqual(state.events.map((event) => event.id), ["a1"]);
    assert.equal(state.cursor, "cursor-A", "nouvelle tentative possible");
    assert.ok(state.error);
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
    // Perte de focus : la vue est effectivement effacée (pas seulement les requêtes invalidées).
    void loader.load("s", C);
    pending.get(C)!.resolve({ studentId: C });
    await tick();
    assert.equal(loader.getState().overview?.studentId, C);
    loader.dispose();
    assert.equal(loader.getState().overview, null, "vue effacée à la perte de focus");
    assert.equal(loader.getState().error, null);
    // Révocation d'une vue déjà chargée : aucune donnée conservée.
    void loader.load("s", A);
    const reloadA = pending.get(A)!;
    reloadA.resolve({ studentId: A });
    await tick();
    void loader.load("s", A);
    pending.get(A)!.reject(Object.assign(new Error("révoqué"), { status: 401 }));
    await tick();
    assert.equal(loader.getState().overview, null, "révocation : vue effacée");
    // Garde d'affichage : une vue d'une autre session ou d'un autre élève n'est jamais rendue.
    assert.equal(typeof family.familyOverviewFor, "function", "garde d'affichage du détail absente");
    const shownState = { scopeKey: "s::" + B, overview: { studentId: B }, error: null, loading: false };
    assert.equal(family.familyOverviewFor(shownState, "s", B)?.studentId, B);
    assert.equal(family.familyOverviewFor(shownState, "s2", B), null, "autre compte");
    assert.equal(family.familyOverviewFor(shownState, "s", C), null, "autre élève");
    assert.equal(family.familyOverviewFor(shownState, "s", null), null, "élève non rattaché");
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
