/**
 * PEDAGO-PROGRESSION-01 / PR 3 — notification de progression pédagogique sur Mobile (Expo RN).
 * Exécution : npx tsx src/lib/pedagogicalProgressNotificationNav.test.ts
 *
 * Contrat : Push (`canonicalPushData`, texte générique) et centre in-app résolvent la cible
 * `pedagogical_progress` vers l'écran de la PR 2 (#1232) choisi par la vue du destinataire :
 * `validation` → ValidationDetail, `course` → ChapterProgress, `family` / `student` → ClassJournal.
 * À l'ouverture : établissement de la session, droits effectifs du module (révocation), enfant
 * encore rattaché, écran enregistré. Un refus ne navigue jamais vers la ressource ni ne marque lu.
 * Aucun Push réel : seules les données de tap sont simulées.
 */
import assert from "node:assert/strict";
import { enrichSessionPermissions } from "../domain/security/permissions";
import {
  isAllowlistedPushDestination,
  pedagoNotificationView,
  resolveNotificationPushData,
  resolveNotificationRecord,
} from "./pushNotificationDestinations";
import {
  decideNotificationOpen,
  openNotificationWithServerCheck,
  openResolvedNotification,
  resetNotificationOpenStateForTests,
} from "./notificationNavigationOpen";

const NOTIF = "11111111-1111-4111-8111-111111111111";
const CHAPTER = "22222222-2222-4222-8222-222222222222";
const PROGRAM = "33333333-3333-4333-8333-333333333333";
const COURSE = "44444444-4444-4444-8444-444444444444";
const CLASS = "55555555-5555-4555-8555-555555555555";
const CHILD_A = "66666666-6666-4666-8666-666666666666";
const CHILD_B = "77777777-7777-4777-8777-777777777777";
const OTHER = "88888888-8888-4888-8888-888888888888";
const SCHOOL = "CD-IN-26-001";

const BASE = { type: "pedagogical_progress", chapterId: CHAPTER, programId: PROGRAM, schoolCourseId: COURSE, classId: CLASS };

/** Données Push telles que produites par `canonicalPushData` pour un destinataire donné. */
function push(view: string, extra: Record<string, unknown> = {}) {
  return {
    somafrikDestination: "Home",
    eventKey: `pedagogy.chapter.started:${CHAPTER}:1`,
    notificationId: NOTIF,
    schoolCode: SCHOOL,
    type: "pedagogical_progress",
    resourceType: "pedagogical_progress",
    resourceId: CHAPTER,
    chapterId: CHAPTER,
    programId: PROGRAM,
    schoolCourseId: COURSE,
    classId: CLASS,
    view,
    ...extra,
  };
}

const PEDAGO_READ = "Progression pédagogique:READ";
const VALIDATE_READ = "Progression pédagogique — Valider:READ";
function session(role: string, permissions: string[], extra: Record<string, unknown> = {}) {
  return enrichSessionPermissions({
    role,
    permissions,
    user: { id: `u-${role}`, schoolCode: SCHOOL, permissions, ...(extra.user as object) },
    school: { code: SCHOOL },
    ...extra,
  }) as never;
}
const teacher = session("teacher", [PEDAGO_READ, "Progression pédagogique:CREATE"]);
const validator = session("principal", [PEDAGO_READ, VALIDATE_READ, "Progression pédagogique — Valider:CREATE"]);
const parent = session("parent_student", [PEDAGO_READ], {
  roleKeys: ["PARENT"],
  user: { children: [{ studentUuid: CHILD_A, name: "Awa" }, { studentUuid: CHILD_B, name: "Bintou" }] },
});
const student = session("student", [PEDAGO_READ], { roleKeys: ["STUDENT"], user: { linkedStudent: { studentUuid: CHILD_A } } });

const ROUTES = ["Home", "InternalNotifications", "ValidationDetail", "ChapterProgress", "ClassJournal"];

function makeRef(routeNames: string[]) {
  const calls: Array<[string, unknown]> = [];
  return {
    calls,
    ref: {
      isReady: () => true,
      getRootState: () => ({ routeNames, routes: [{ name: "Home" }] }),
      navigate: (...args: never[]) => {
        calls.push([args[0] as unknown as string, args[1] as unknown]);
      },
    },
  };
}

/** Notification relue sur le serveur (`GET /internal-notifications/:id`), réautorisée. */
function serverRecord(view: string, extra: Record<string, unknown> = {}) {
  return { id: NOTIF, schoolCode: SCHOOL, eventType: "pedagogy.chapter.started", navigationTarget: { ...BASE, view, ...extra } };
}
const REVOKED_RECORD = { id: NOTIF, schoolCode: SCHOOL, eventType: "pedagogy.chapter.started", navigationTarget: {}, metadataSafe: {}, accessRevoked: true };

const cases: Array<{ id: string; run: () => void | Promise<void> }> = [
  {
    id: "PEDAGO-NAV-01 Push et centre in-app : même écran PR 2 par vue",
    run() {
      for (const name of ["ValidationDetail", "ChapterProgress", "ClassJournal"]) assert.equal(isAllowlistedPushDestination(name), true);
      assert.equal(isAllowlistedPushDestination("PedagogicalProgress"), false, "ancien écran fictif retiré");
      const expected = [
        ["validation", {}, "ValidationDetail", { chapterId: CHAPTER }],
        ["course", {}, "ChapterProgress", { chapterId: CHAPTER, schoolCourseId: COURSE }],
        ["family", { studentId: CHILD_B }, "ClassJournal", { studentId: CHILD_B, chapterId: CHAPTER }],
        ["student", { studentId: CHILD_A }, "ClassJournal", { studentId: CHILD_A, chapterId: CHAPTER }],
      ] as const;
      for (const [view, extra, destination, params] of expected) {
        const fromPush = resolveNotificationPushData(push(view, extra));
        assert.equal(fromPush.resolved, true, view);
        assert.equal(fromPush.destination, destination);
        assert.deepEqual(fromPush.params, params);
        assert.deepEqual(fromPush.meta, { notificationId: NOTIF, schoolCode: SCHOOL });
        const inApp = resolveNotificationRecord({ id: NOTIF, schoolCode: SCHOOL, navigationTarget: { ...BASE, view, ...extra } });
        assert.equal(inApp.destination, destination);
        assert.deepEqual(inApp.params, params);
        assert.equal(pedagoNotificationView({ ...BASE, view }), view);
      }
    },
  },
  {
    id: "PEDAGO-NAV-02 vue absente ou inconnue, identifiants invalides, cible vidée ⇒ fail-closed",
    run() {
      assert.equal(resolveNotificationPushData(push("")).resolved, false);
      assert.equal(resolveNotificationPushData(push("admin")).resolved, false);
      assert.equal(resolveNotificationPushData(push("family")).resolved, false, "famille sans élève");
      assert.equal(resolveNotificationPushData(push("family", { studentId: "EL-0001" })).resolved, false);
      assert.equal(resolveNotificationPushData(push("course", { schoolCourseId: "x" })).resolved, false);
      assert.equal(resolveNotificationPushData({ ...push("validation"), resourceId: PROGRAM }).resolved, false);
      assert.equal(resolveNotificationPushData({ ...push("validation"), resourceType: "grade" }).resolved, false);
      assert.equal(resolveNotificationRecord({ id: NOTIF, schoolCode: SCHOOL, navigationTarget: {} }).resolved, false);
    },
  },
  {
    id: "PEDAGO-NAV-03 ouverture par rôle : écran PR 2, paramètres et marquage lu",
    run() {
      const pairs = [
        [validator, push("validation"), "ValidationDetail"],
        [teacher, push("course"), "ChapterProgress"],
        [parent, push("family", { studentId: CHILD_B }), "ClassJournal"],
        [student, push("student", { studentId: CHILD_A }), "ClassJournal"],
      ] as const;
      for (const [who, data, destination] of pairs) {
        const decision = decideNotificationOpen(resolveNotificationPushData(data), who, ROUTES);
        assert.equal(decision.ok, true, destination);
        if (decision.ok) {
          assert.equal(decision.destination, destination);
          assert.deepEqual(decision.markRead, { notificationId: NOTIF, schoolCode: SCHOOL });
        }
      }
    },
  },
  {
    id: "PEDAGO-NAV-04 droits révoqués après distribution ⇒ access_revoked, ni navigation ni marquage lu",
    async run() {
      resetNotificationOpenStateForTests();
      const revokedValidator = session("principal", [PEDAGO_READ]);
      const revokedTeacher = session("teacher", []);
      const revokedParent = session("parent_student", [], { roleKeys: ["PARENT"], user: { children: [{ studentUuid: CHILD_B }] } });
      assert.deepEqual(decideNotificationOpen(resolveNotificationPushData(push("validation")), revokedValidator, ROUTES), { ok: false, reason: "access_revoked" });
      assert.deepEqual(decideNotificationOpen(resolveNotificationPushData(push("course")), revokedTeacher, ROUTES), { ok: false, reason: "access_revoked" });
      assert.deepEqual(
        decideNotificationOpen(resolveNotificationPushData(push("family", { studentId: CHILD_B })), revokedParent, ROUTES),
        { ok: false, reason: "access_revoked" },
      );
      // Une vue personnel ouverte par une famille (ou l'inverse) : refus.
      assert.deepEqual(decideNotificationOpen(resolveNotificationPushData(push("course")), parent, ROUTES), { ok: false, reason: "access_revoked" });
      assert.deepEqual(
        decideNotificationOpen(resolveNotificationPushData(push("family", { studentId: CHILD_B })), teacher, ROUTES),
        { ok: false, reason: "access_revoked" },
      );
      const { ref, calls } = makeRef(ROUTES);
      const marked: string[] = [];
      await openResolvedNotification(resolveNotificationPushData(push("validation")), revokedValidator, {
        navigation: ref,
        markRead: async (id: string) => { marked.push(id); },
      } as never);
      assert.deepEqual(calls.map(([name]) => name), ["Home"], "refus : accueil uniquement");
      assert.deepEqual(marked, []);
    },
  },
  {
    id: "PEDAGO-NAV-05 rattachement familial : enfant détaché ou autre élève ⇒ refusé",
    run() {
      assert.deepEqual(
        decideNotificationOpen(resolveNotificationPushData(push("family", { studentId: OTHER })), parent, ROUTES),
        { ok: false, reason: "parent_scope" },
      );
      assert.deepEqual(
        decideNotificationOpen(resolveNotificationPushData(push("student", { studentId: CHILD_B })), student, ROUTES),
        { ok: false, reason: "parent_scope" },
        "un élève n'ouvre que son propre journal",
      );
    },
  },
  {
    id: "PEDAGO-NAV-06 sélection de l'enfant : le Push initialise ClassJournal avec l'enfant concerné",
    async run() {
      resetNotificationOpenStateForTests();
      const { ref, calls } = makeRef(ROUTES);
      const selected: string[] = [];
      const decision = await openNotificationWithServerCheck(resolveNotificationPushData(push("family", { studentId: CHILD_B })), parent, {
        navigation: ref,
        selectStudent: (id: string) => selected.push(id),
        verifyNotification: async () => serverRecord("family", { studentId: CHILD_B }),
      });
      assert.equal(decision.ok, true);
      assert.deepEqual(calls, [["ClassJournal", { studentId: CHILD_B, chapterId: CHAPTER }]]);
      // Aucune présélection globale imposée : le paramètre de route initialise une seule fois le
      // sélecteur (P1-01, `usePedagoFamilyTarget`), qui reste ensuite seul maître.
      assert.deepEqual(selected, []);
    },
  },
  {
    id: "PEDAGO-NAV-07 autre établissement ou écran non enregistré ⇒ refusé",
    run() {
      assert.deepEqual(
        decideNotificationOpen(resolveNotificationPushData(push("validation", { schoolCode: "CD-IN-26-002" })), validator, ROUTES),
        { ok: false, reason: "school_mismatch" },
      );
      assert.deepEqual(
        decideNotificationOpen(resolveNotificationPushData(push("validation")), validator, ["Home", "InternalNotifications"]),
        { ok: false, reason: "route_unavailable" },
      );
    },
  },
  {
    id: "PEDAGO-NAV-08 aucune ouverture pédagogique sans relecture serveur (le pointeur n'est pas un droit)",
    async run() {
      resetNotificationOpenStateForTests();
      const { ref, calls } = makeRef(ROUTES);
      const marked: string[] = [];
      const decision = await openResolvedNotification(resolveNotificationPushData(push("validation")), validator, {
        navigation: ref,
        markRead: async (id: string) => { marked.push(id); },
      } as never);
      assert.deepEqual(decision, { ok: false, reason: "access_revoked" });
      assert.deepEqual(calls.map(([name]) => name), ["Home"]);
      assert.deepEqual(marked, []);
      // Sans vérificateur ni identifiant de notification : refus.
      const noVerifier = await openNotificationWithServerCheck(resolveNotificationPushData(push("validation")), validator, { navigation: makeRef(ROUTES).ref });
      assert.deepEqual(noVerifier, { ok: false, reason: "access_revoked" });
      const noId = await openNotificationWithServerCheck(
        resolveNotificationPushData({ ...push("validation"), notificationId: undefined }),
        validator,
        { navigation: makeRef(ROUTES).ref, verifyNotification: async () => serverRecord("validation") },
      );
      assert.deepEqual(noId, { ok: false, reason: "access_revoked" });
    },
  },
  {
    id: "PEDAGO-NAV-09 session obsolète : droits encore présents localement, accès retiré côté serveur ⇒ refus",
    async run() {
      for (const [who, data] of [
        [validator, push("validation")],
        [teacher, push("course")],
        [parent, push("family", { studentId: CHILD_B })],
        [student, push("student", { studentId: CHILD_A })],
      ] as const) {
        resetNotificationOpenStateForTests();
        const { ref, calls } = makeRef(ROUTES);
        const marked: string[] = [];
        const asked: Array<[string, string]> = [];
        const decision = await openNotificationWithServerCheck(resolveNotificationPushData(data), who, {
          navigation: ref,
          markRead: async (id: string) => { marked.push(id); },
          verifyNotification: async (id: string, schoolCode: string) => { asked.push([id, schoolCode]); return REVOKED_RECORD; },
        });
        assert.deepEqual(decision, { ok: false, reason: "access_revoked" }, String(data.view));
        assert.deepEqual(asked, [[NOTIF, SCHOOL]], "relecture serveur de la notification");
        assert.deepEqual(calls.map(([name]) => name), ["Home"], "refus : accueil uniquement");
        assert.deepEqual(marked, [], "jamais marquée lue");
      }
    },
  },
  {
    id: "PEDAGO-NAV-10 serveur en refus (404 / 403 / réseau) ⇒ refus, rien n'est ouvert",
    async run() {
      for (const failure of [Object.assign(new Error("Introuvable"), { status: 404 }), Object.assign(new Error("Refusé"), { status: 403 }), new Error("réseau")]) {
        resetNotificationOpenStateForTests();
        const { ref, calls } = makeRef(ROUTES);
        const decision = await openNotificationWithServerCheck(resolveNotificationPushData(push("course")), teacher, {
          navigation: ref,
          verifyNotification: async () => { throw failure; },
        }, { onRefused: "stay" });
        assert.deepEqual(decision, { ok: false, reason: "access_revoked" });
        assert.deepEqual(calls, [], "centre in-app : on reste sur place");
      }
    },
  },
  {
    id: "PEDAGO-NAV-11 la destination servie par le serveur prime sur le Push (enfant encore rattaché, vue)",
    async run() {
      resetNotificationOpenStateForTests();
      const { ref, calls } = makeRef(ROUTES);
      const marked: string[] = [];
      // Le Push désignait l'enfant B ; le serveur ne sert plus que l'enfant A (B détaché).
      const decision = await openNotificationWithServerCheck(resolveNotificationPushData(push("family", { studentId: CHILD_B })), parent, {
        navigation: ref,
        markRead: async (id: string) => { marked.push(id); },
        verifyNotification: async () => serverRecord("family", { studentId: CHILD_A }),
      });
      assert.equal(decision.ok, true);
      assert.deepEqual(calls, [["ClassJournal", { studentId: CHILD_A, chapterId: CHAPTER }]]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(marked, [NOTIF], "marquée lue après ouverture effective");
      // Le serveur sert une autre vue que le Push : refus (aucune escalade par le Push).
      resetNotificationOpenStateForTests();
      const other = makeRef(ROUTES);
      const mismatch = await openNotificationWithServerCheck(resolveNotificationPushData(push("validation")), validator, {
        navigation: other.ref,
        verifyNotification: async () => serverRecord("course"),
      });
      assert.deepEqual(mismatch, { ok: false, reason: "access_revoked" });
    },
  },
  {
    id: "PEDAGO-NAV-12 changement de compte pendant la relecture : aucun effet de l'ancienne session",
    async run() {
      resetNotificationOpenStateForTests();
      const { ref, calls } = makeRef(ROUTES);
      const marked: string[] = [];
      let active = teacher;
      let release!: (record: unknown) => void;
      const pending = openNotificationWithServerCheck(resolveNotificationPushData(push("course")), teacher, {
        navigation: ref,
        getCurrentSession: () => active,
        markRead: async (id: string) => { marked.push(id); },
        verifyNotification: () => new Promise((resolve) => { release = resolve; }),
      });
      active = validator;
      release(serverRecord("course"));
      assert.deepEqual(await pending, { ok: false, reason: "access_revoked" });
      assert.deepEqual(calls, []);
      assert.deepEqual(marked, []);
    },
  },
  {
    id: "PEDAGO-NAV-13 réponse Push minimale sans contenu IN_APP",
    async run() {
      resetNotificationOpenStateForTests();
      const { ref, calls } = makeRef(ROUTES);
      const marked: string[] = [];
      const record = serverRecord("course");
      const decision = await openNotificationWithServerCheck(resolveNotificationPushData(push("course")), teacher, {
        navigation: ref,
        getCurrentSession: () => teacher,
        markRead: async (id: string) => { marked.push(id); },
        verifyNotification: async () => ({ id: record.id, schoolCode: record.schoolCode, navigationTarget: record.navigationTarget }),
      });
      assert.equal(decision.ok, true);
      assert.deepEqual(calls, [["ChapterProgress", { schoolCourseId: COURSE, chapterId: CHAPTER }]]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(marked, [NOTIF]);
    },
  },
];

async function main() {
  for (const testCase of cases) {
    await testCase.run();
    console.log(`ok - ${testCase.id}`);
  }
  console.log(`OK Mobile pedagogicalProgressNotificationNav.test.ts (${cases.length} cas)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
