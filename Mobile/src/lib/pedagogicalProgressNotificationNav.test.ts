/**
 * PEDAGO-PROGRESSION-01 / PR 3 — notification de progression pédagogique sur Mobile (Expo RN).
 * Exécution : npx tsx src/lib/pedagogicalProgressNotificationNav.test.ts
 *
 * Contrat : Push (`canonicalPushData`) et centre in-app résolvent la cible `pedagogical_progress`
 * vers l'écran `PedagogicalProgress` (livré par la PR 2). Tant que cet écran n'est pas enregistré,
 * l'ouverture est refusée (`route_unavailable`) sans navigation ni marquage lu ; jamais de
 * contournement par l'accueil vers une autre ressource. Établissement différent ⇒ refus.
 * Aucun Push réel : seules les données de tap sont simulées.
 */
import assert from "node:assert/strict";
import {
  isAllowlistedPushDestination,
  resolveNotificationPushData,
  resolveNotificationRecord,
} from "./pushNotificationDestinations";
import {
  decideNotificationOpen,
  openResolvedNotification,
  resetNotificationOpenStateForTests,
} from "./notificationNavigationOpen";

const NOTIF = "11111111-1111-4111-8111-111111111111";
const CHAPTER = "22222222-2222-4222-8222-222222222222";
const PROGRAM = "33333333-3333-4333-8333-333333333333";
const COURSE = "44444444-4444-4444-8444-444444444444";
const CLASS = "55555555-5555-4555-8555-555555555555";
const STUDENT = "66666666-6666-4666-8666-666666666666";

const TARGET = { type: "pedagogical_progress", chapterId: CHAPTER, programId: PROGRAM, schoolCourseId: COURSE, classId: CLASS };

/** Données Push telles que produites par `canonicalPushData` (texte générique côté serveur). */
const PUSH = {
  somafrikDestination: "Home",
  eventKey: `pedagogy.chapter.started:${CHAPTER}:1`,
  notificationId: NOTIF,
  schoolCode: "S1",
  type: "pedagogical_progress",
  resourceType: "pedagogical_progress",
  resourceId: CHAPTER,
  chapterId: CHAPTER,
  programId: PROGRAM,
  schoolCourseId: COURSE,
  classId: CLASS,
};

const ROUTES_WITHOUT_PR2 = ["Home", "Messages", "Announcements", "StudentPresences", "StudentNotes", "StudentPayments", "ReportCards", "Timetable", "InternalNotifications"];
const ROUTES_WITH_PR2 = [...ROUTES_WITHOUT_PR2, "PedagogicalProgress"];
const parentSession = { role: "parent_student", user: { schoolCode: "S1", children: [{ id: STUDENT }] }, school: { code: "S1" } };
const staffSession = { role: "school_admin", user: { schoolCode: "S1" }, school: { code: "S1" } };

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

const cases: Array<{ id: string; run: () => void | Promise<void> }> = [
  {
    id: "PEDAGO-NAV-01 Push et centre in-app : même destination, sans paramètre écran",
    run() {
      assert.equal(isAllowlistedPushDestination("PedagogicalProgress"), true);
      const push = resolveNotificationPushData(PUSH);
      assert.equal(push.resolved, true);
      assert.equal(push.destination, "PedagogicalProgress");
      assert.equal(push.params, undefined);
      assert.deepEqual(push.meta, { notificationId: NOTIF, schoolCode: "S1" });
      const inApp = resolveNotificationRecord({ type: "notification", id: NOTIF, schoolCode: "S1", navigationTarget: TARGET });
      assert.equal(inApp.destination, "PedagogicalProgress");
      assert.equal(inApp.resolved, true);
    },
  },
  {
    id: "PEDAGO-NAV-02 resourceId incohérent ou cible vidée par le serveur ⇒ fail-closed",
    run() {
      assert.equal(resolveNotificationPushData({ ...PUSH, resourceId: PROGRAM }).resolved, false);
      assert.equal(resolveNotificationPushData({ ...PUSH, resourceType: "grade" }).resolved, false);
      // Droits révoqués / autre établissement : `sanitizeNavigationTargets` renvoie une cible vide.
      assert.equal(resolveNotificationRecord({ type: "notification", id: NOTIF, schoolCode: "S1", navigationTarget: {} }).resolved, false);
    },
  },
  {
    id: "PEDAGO-NAV-03 écran PR 2 non enregistré ⇒ route_unavailable, ni navigation ni marquage lu",
    async run() {
      resetNotificationOpenStateForTests();
      const resolved = resolveNotificationPushData(PUSH);
      assert.deepEqual(decideNotificationOpen(resolved, parentSession, ROUTES_WITHOUT_PR2), { ok: false, reason: "route_unavailable" });
      assert.deepEqual(decideNotificationOpen(resolved, staffSession, ROUTES_WITHOUT_PR2), { ok: false, reason: "route_unavailable" });
      const { ref, calls } = makeRef(ROUTES_WITHOUT_PR2);
      const marked: string[] = [];
      await openResolvedNotification(resolved, parentSession as never, {
        navigation: ref,
        markRead: async (id: string) => { marked.push(id); },
      } as never);
      assert.equal(calls.some(([name]) => name === "PedagogicalProgress"), false);
      assert.deepEqual(marked, []);
    },
  },
  {
    id: "PEDAGO-NAV-04 écran PR 2 enregistré ⇒ ouverture et marquage lu dans l'établissement de la session",
    run() {
      const decision = decideNotificationOpen(resolveNotificationPushData(PUSH), parentSession, ROUTES_WITH_PR2);
      assert.deepEqual(decision, {
        ok: true,
        destination: "PedagogicalProgress",
        markRead: { notificationId: NOTIF, schoolCode: "S1" },
      });
    },
  },
  {
    id: "PEDAGO-NAV-05 Push d'un autre établissement ⇒ refusé",
    run() {
      const decision = decideNotificationOpen(resolveNotificationPushData({ ...PUSH, schoolCode: "S2" }), parentSession, ROUTES_WITH_PR2);
      assert.deepEqual(decision, { ok: false, reason: "school_mismatch" });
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
