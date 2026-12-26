/**
 * PEDAGO-PROGRESSION-01 / PR 2 — parité Web / Mobile, accès par rôle, navigation.
 *   npx --yes tsx Mobile/src/lib/pedagogicalProgress.parity.test.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canAccessPedagoRoute, canReadRoute, enrichSessionPermissions, isPedagoRoute } from "../domain/security/permissions";
import { getRoleDrawerCatalog } from "../navigation/roleDrawerPreferences";
import { MAX_FLOATING_ROLE_TABS, getRoleTabCatalog } from "../navigation/roleTabCatalog";
import { chapterActions, familyStudentId } from "./pedagogicalProgress";
import { resolvePedagoFamilyStudent } from "./pedagogicalProgressFamily";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const read = (relative: string) => fs.readFileSync(path.join(repo, relative), "utf8");

// 1. Règles d'affichage identiques (seul le chemin d'import des types diffère).
const strip = (source: string) =>
  source
    .replace(/from "\.\/pedagogicalProgress(Api|Types)";/g, "")
    .replace(/^ \* PEDAGO-PROGRESSION-01 \/ PR 2 — règles d'affichage.*$/m, "");
assert.equal(
  strip(read("Mobile/src/lib/pedagogicalProgress.ts")),
  strip(read("web/src/lib/pedagogicalProgress.ts")),
  "lib/pedagogicalProgress.ts doit rester identique entre Web et Mobile",
);

// 2. Contrat de types identique.
const webApi = read("web/src/lib/pedagogicalProgressApi.ts");
const webTypes = webApi.slice(webApi.indexOf("export type WeightingMethod"), webApi.indexOf("export function newMutationId"));
const mobileTypes = read("Mobile/src/lib/pedagogicalProgressTypes.ts");
assert.equal(mobileTypes.slice(mobileTypes.indexOf("export type WeightingMethod")), webTypes, "types API identiques Web / Mobile");

// 3. Mêmes routes serveur appelées des deux côtés.
const mobileApi = read("Mobile/src/services/pedagogicalProgressApi.ts");
for (const fragment of [
  "/settings",
  "/settings/school",
  "/settings/classes/",
  "/courses",
  "/program",
  "/programs/",
  "/chapters",
  "/reorder",
  "/archive",
  "/history",
  "/journal",
  "/validations",
  "/students/",
  "/overview",
]) {
  assert.ok(webApi.includes(fragment), `Web appelle ${fragment}`);
  assert.ok(mobileApi.includes(fragment), `Mobile appelle ${fragment}`);
}

// 4. Gardes d'action (miroir serveur).
assert.deepEqual(
  chapterActions({ teachingStatus: "in_progress", validationStatus: "none", declaredPercent: 30, validatedPercent: null, archivedAt: null, derived: false }),
  ["progress", "complete", "submit"],
);

for (const validationStatus of ["none", "pending", "correction_requested", "validated"] as const) {
  assert.ok(chapterActions({ teachingStatus: "in_progress", validationStatus, declaredPercent: 60, validatedPercent: 50, archivedAt: null, derived: false }).includes("reopen"));
}
assert.ok(chapterActions({ teachingStatus: "in_progress", validationStatus: "none", declaredPercent: 10, validatedPercent: 0, archivedAt: null, derived: false }).includes("reopen"));
assert.deepEqual(chapterActions({ teachingStatus: "in_progress", validationStatus: "none", declaredPercent: 60, validatedPercent: 50, archivedAt: "2026-01-01", derived: false }), []);
assert.deepEqual(chapterActions({ teachingStatus: "in_progress", validationStatus: "none", declaredPercent: 60, validatedPercent: 50, archivedAt: null, derived: true }), []);

// 5. Accès par rôle : jeton explicite, plateforme refusée, familles en lecture.
const PEDAGO_READ = "Progression pédagogique:READ";
function session(role: string, permissions: string[], extra: Record<string, unknown> = {}) {
  return enrichSessionPermissions({
    role,
    permissions,
    user: { id: `u-${role}`, schoolCode: "CD-IN-26-001", permissions, ...(extra.user as object) },
    school: { code: "CD-IN-26-001" },
    ...extra,
  });
}
const teacher = session("teacher", [PEDAGO_READ, "Progression pédagogique:CREATE"]);
assert.equal(canReadRoute(teacher, "TeacherCoursesProgress"), true);
assert.equal(canReadRoute(teacher, "ChapterProgress"), true);
assert.equal(canReadRoute(teacher, "ValidationQueue"), false);
assert.equal(canReadRoute(teacher, "ClassJournal"), false);
assert.equal(canReadRoute(teacher, "PedagogicalProgressSettings"), false);

const validator = session("principal", [PEDAGO_READ, "Progression pédagogique — Valider:READ", "Progression pédagogique — Valider:CREATE"]);
assert.equal(canReadRoute(validator, "ValidationQueue"), true);
assert.equal(canReadRoute(validator, "ValidationDetail"), true);

const parent = session("parent_student", [PEDAGO_READ], {
  roleKeys: ["PARENT"],
  user: { children: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", name: "Awa" }, { id: "EL-0002", studentUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", name: "Bintou" }] },
});
assert.equal(canReadRoute(parent, "ClassJournal"), true);
assert.equal(canReadRoute(parent, "CourseProgressDetail"), true);
assert.equal(canReadRoute(parent, "TeacherCoursesProgress"), false, "jamais d'écran personnel pour une famille");
assert.equal(canReadRoute(session("parent_student", ["ALL_PRIVILEGES"], { roleKeys: ["PARENT"] }), "ClassJournal"), false, "aucun alias ALL_PRIVILEGES");

for (const role of ["super_admin", "country_admin"]) {
  const platform = session(role, [PEDAGO_READ, "ALL_PRIVILEGES", "COUNTRY_PRIVILEGES"]);
  for (const route of ["TeacherCoursesProgress", "ValidationQueue", "ClassJournal", "PedagogicalProgressSettings"]) {
    assert.equal(canAccessPedagoRoute(platform, route), false, `${role} refusé sur ${route}`);
  }
}
assert.equal(isPedagoRoute("Students"), false);

// 6. Élève suivi : UUID uniquement ; studentId de notification appliqué s'il désigne un enfant lié.
assert.equal(familyStudentId({ id: "EL-0002" }), null);
assert.equal(resolvePedagoFamilyStudent(parent as never, null, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2")?.studentId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2");
assert.equal(resolvePedagoFamilyStudent(parent as never, "EL-0002", null)?.label, "Bintou");
assert.equal(resolvePedagoFamilyStudent(parent as never, null, "ffffffff-ffff-4fff-8fff-ffffffffffff")?.label, "Awa", "enfant non lié ignoré");
assert.equal(
  resolvePedagoFamilyStudent({ role: "student", user: { linkedStudent: { studentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1" } } }, null, null)?.studentId,
  "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
);

// 7. Navigation : écrans enregistrés, tiroir + carte d'accueil, aucun nouvel onglet.
const navigator = read("Mobile/src/navigation/AppNavigator.tsx");
for (const screen of [
  "TeacherCoursesProgress",
  "CourseProgram",
  "ChapterProgress",
  "ValidationQueue",
  "ValidationDetail",
  "PedagogicalSupervision",
  "PedagogicalProgressSettings",
  "ClassJournal",
  "CourseProgressDetail",
]) {
  assert.match(navigator, new RegExp(`canReadRoute\\(session, "${screen}"\\)`), `${screen} gardé par canReadRoute`);
  assert.match(navigator, new RegExp(`name="${screen}"`), `${screen} enregistré`);
}
assert.ok(getRoleDrawerCatalog("teacher").some((item) => item.route === "TeacherCoursesProgress"));
assert.ok(getRoleDrawerCatalog("principal").some((item) => item.route === "ValidationQueue"));
assert.ok(getRoleDrawerCatalog("parent_student").some((item) => item.route === "ClassJournal"));
assert.ok(getRoleDrawerCatalog("student").some((item) => item.route === "ClassJournal"));
assert.equal(MAX_FLOATING_ROLE_TABS, 4);
for (const role of ["teacher", "principal", "school_admin", "parent_student", "student"]) {
  const tabs = getRoleTabCatalog(role).map((tab) => JSON.stringify(tab));
  assert.ok(!tabs.some((tab) => /Pedago|ClassJournal|CourseProgram|Validation/.test(tab)), `aucun onglet pédagogique pour ${role}`);
}
assert.match(read("Mobile/src/screens/HomeScreen.tsx"), /"TeacherCoursesProgress"/);
assert.match(read("Mobile/src/screens/HomeScreen.tsx"), /"ClassJournal"/);

// 8. Libellé imposé présent sur chaque écran.
for (const file of fs.readdirSync(path.join(repo, "Mobile/src/screens/pedagogicalProgress"))) {
  assert.match(read(`Mobile/src/screens/pedagogicalProgress/${file}`), /<CoverageDisclaimer \/>/, `${file} affiche le libellé de couverture`);
}

console.log("OK pedagogicalProgress parity: règles, contrat, accès, famille, navigation");
