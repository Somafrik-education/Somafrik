#!/usr/bin/env node
/**
 * PEDAGO-PROGRESSION-01 / PR 2 — captures de recette des écrans Web et Mobile.
 * - Web Vite (1440) : réponses /api simulées par Playwright, aucun backend ni donnée réelle.
 * - Expo / React Native (cible web de Mobile/, 390dp) : entrée Metro SOMAFRIK_PEDAGO_UX_SMOKE_ENTRY=1
 *   (App.pedagoUxSmoke.tsx) qui monte les écrans de production avec des réponses simulées.
 * Données fictives communes : Mobile/recette/pedagoUxFixtures.json. Aucune notification, aucune activation.
 *   node scripts/capture-pedago-progression-ux.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require(require.resolve("playwright", { paths: ["/tmp/pw", path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../node_modules")] }));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "docs/audits/evidence/pedago-pr2");
const FIX = JSON.parse(fs.readFileSync(path.join(ROOT, "Mobile/recette/pedagoUxFixtures.json"), "utf8"));
const WEB_PORT = Number(process.env.PEDAGO_WEB_PORT || 4178);
const EXPO_PORT = Number(process.env.PEDAGO_EXPO_PORT || 19018);
const SCHOOL = "CD-IN-26-001";
const ONLY = process.env.PEDAGO_CAPTURE_ONLY || ""; // "web" | "mobile" | ""

const PEDAGO = ["Progression pédagogique:READ", "Progression pédagogique:CREATE", "Progression pédagogique:UPDATE", "Progression pédagogique:DELETE"];
const VALIDATE = ["Progression pédagogique — Valider:READ", "Progression pédagogique — Valider:CREATE"];
const SETTINGS = ["Paramètres Établissement:READ", "Paramètres Établissement:UPDATE"];

function webSession(role) {
  const base = { schoolCode: SCHOOL, schoolPublicCode: SCHOOL, schoolId: "11111111-1111-4111-8111-111111111111" };
  if (role === "parent") {
    const permissions = ["Progression pédagogique:READ"];
    return {
      accessToken: "smoke-access", refreshToken: "smoke-refresh", permissions,
      user: { ...base, id: "u-parent-recette", firstName: "Parent", lastName: "Recette", identifier: "parent.recette", role: "Parent", permissions,
        children: [
          { id: FIX.ids.studentA, studentUuid: FIX.ids.studentA, firstName: "Marie", lastName: "Kalala", className: "6e A" },
          { id: FIX.ids.studentB, studentUuid: FIX.ids.studentB, firstName: "Paul", lastName: "Kalala", className: "4e C" },
        ] },
    };
  }
  const permissions = role === "director" ? [...PEDAGO, ...VALIDATE, ...SETTINGS] : PEDAGO;
  return {
    accessToken: "smoke-access", refreshToken: "smoke-refresh", permissions,
    user: { ...base, id: role === "director" ? "u-director-recette" : "u-teacher", firstName: role === "director" ? "Direction" : "Jean", lastName: role === "director" ? "Recette" : "Kabongo",
      identifier: `${role}.recette`, role: role === "director" ? "Admin School" : "Enseignant", permissions },
  };
}

function pedagoResponse(p, method, role) {
  if (method !== "GET") return { ...FIX.program, chapter: FIX.program.chapters[3] };
  if (p.startsWith("/settings")) return FIX.settings;
  if (p === "/courses") return { ...FIX.courses, authority: role === "teacher" ? "teacher" : "staff" };
  if (/^\/courses\/[^/]+\/program$/.test(p)) return { ...FIX.program, authority: role === "teacher" ? "teacher" : "staff" };
  if (/^\/chapters\/[^/]+\/history$/.test(p)) return FIX.history;
  if (p === "/journal") return FIX.journal;
  if (p === "/validations") return FIX.validations;
  if (/^\/students\/[^/]+\/overview$/.test(p)) return FIX.overview;
  if (/^\/students\/[^/]+\/journal$/.test(p)) return FIX.studentJournal;
  return {};
}

const json = (body) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

function apiHandler(role) {
  return async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method().toUpperCase();
    const p = url.pathname;
    if (p.includes("/v2/pedagogical-progress")) return route.fulfill(json(pedagoResponse(p.replace(/^.*\/v2\/pedagogical-progress/, ""), method, role)));
    if (p.endsWith("/auth/effective-permissions")) return route.fulfill(json({ permissions: webSession(role).permissions }));
    if (p.includes("/backoffice/establishments/")) return route.fulfill(json({ code: SCHOOL, name: "École recette", city: "Kinshasa", id: "11111111-1111-4111-8111-111111111111" }));
    if (p.includes("/backoffice/subscription-access")) return route.fulfill(json({ level: "full", plan: "Actif" }));
    if (p.includes("/unread-count")) return route.fulfill(json({ count: 0 }));
    return route.fulfill(json([]));
  };
}

function spawnLogged(command, args, options) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let output = "";
  const onData = (chunk) => {
    output += chunk.toString();
    if (process.env.PEDAGO_UX_LOG === "1") process.stdout.write(chunk);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.output = () => output;
  return child;
}

async function waitHttp(url, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status < 500) return;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timeout HTTP ${url}`);
}

async function shot(page, name, fullPage = true) {
  const file = path.join(OUT, name);
  await page.screenshot({ path: file, fullPage });
  console.log("wrote", path.relative(ROOT, file));
}

const WEB_SHOTS = [
  ["teacher", "/progression-pedagogique", "web_01_enseignant_mes_cours.png", "Mathématiques"],
  ["teacher", `/progression-pedagogique/cours/${FIX.ids.maths}?chapterId=${FIX.ids.chapterPending}`, "web_02_enseignant_table_des_matieres_declaration.png", "Additionner des fractions"],
  ["director", `/progression-pedagogique/validation?chapterId=${FIX.ids.chapterPending}`, "web_03_direction_validation.png", "Additionner des fractions"],
  ["director", "/progression-pedagogique/tableau-de-bord", "web_04_direction_tableau_de_bord.png", "6e A"],
  ["director", "/progression-pedagogique/journal", "web_05_direction_journal.png", "Mathématiques"],
  ["director", "/parametres/progression-pedagogique", "web_06_direction_parametrage.png", "6e A"],
  ["parent", `/journal-de-classe?studentId=${FIX.ids.studentA}`, "web_07_parent_journal_de_classe.png", "Mathématiques"],
];

async function captureWeb(browser) {
  for (const [role, url, file, marker] of WEB_SHOTS) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.route((url) => url.pathname.startsWith("/api/"), apiHandler(role));
    await page.addInitScript(([session, school]) => {
      sessionStorage.setItem("somafrik.web.session", JSON.stringify(session));
      sessionStorage.setItem("somafrik.activeSchoolCode", school);
    }, [webSession(role), SCHOOL]);
    await page.goto(`http://127.0.0.1:${WEB_PORT}${url}`, { waitUntil: "domcontentloaded" });
    try {
      await page.getByText(marker).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(600);
      await shot(page, file);
    } catch (error) {
      await shot(page, `debug_${file}`);
      throw error;
    }
    await context.close();
  }
}

const MOBILE_SHOTS = [
  ["teacher", "TeacherCoursesProgress", "mobile_01_enseignant_mes_cours.png", "Mathématiques"],
  ["teacher", "CourseProgram", "mobile_02_enseignant_table_des_matieres.png", "Additionner des fractions"],
  ["teacher", "ChapterProgress", "mobile_03_enseignant_declaration_chapitre.png", "Additionner des fractions"],
  ["director", "ValidationQueue", "mobile_04_direction_file_validation.png", "Additionner des fractions"],
  ["director", "ValidationDetail", "mobile_05_direction_validation_detail.png", "Additionner des fractions"],
  ["director", "PedagogicalSupervision", "mobile_06_direction_tableau_de_bord.png", "6e A"],
  ["director", "PedagogicalProgressSettings", "mobile_07_direction_parametrage.png", "6e A"],
  ["parent", "ClassJournal", "mobile_08_parent_journal_de_classe.png", "Mathématiques"],
  ["parent", "CourseProgressDetail", "mobile_09_parent_detail_matiere.png", "Fractions"],
];

async function captureMobile(browser) {
  for (const [role, screen, file, marker] of MOBILE_SHOTS) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${EXPO_PORT}/?role=${role}&screen=${screen}`, { waitUntil: "domcontentloaded" });
    try {
      await page.getByText("recette Progression pédagogique").first().waitFor({ timeout: 180_000 });
      await page.getByText(marker).first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(800);
      await shot(page, file);
    } catch (error) {
      await shot(page, `debug_${file}`);
      throw error;
    }
    await context.close();
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const children = [];
  try {
    if (ONLY !== "mobile") {
      children.push(spawnLogged("npm", ["--prefix", "web", "run", "dev", "--", "--host", "127.0.0.1", "--port", String(WEB_PORT), "--strictPort"], {
        cwd: ROOT, env: { ...process.env, VITE_API_URL: "http://127.0.0.1:5999" },
      }));
      await waitHttp(`http://127.0.0.1:${WEB_PORT}/`, 120_000);
    }
    if (ONLY !== "web") {
      children.push(spawnLogged("npx", ["expo", "start", "--web", "--port", String(EXPO_PORT)], {
        cwd: path.join(ROOT, "Mobile"),
        env: { ...process.env, SOMAFRIK_PEDAGO_UX_SMOKE_ENTRY: "1", EXPO_PUBLIC_API_URL: "http://127.0.0.1:5999", BROWSER: "none", CI: "1" },
      }));
      await waitHttp(`http://127.0.0.1:${EXPO_PORT}`, 240_000);
    }
    const browser = await chromium.launch({ headless: true });
    try {
      if (ONLY !== "mobile") await captureWeb(browser);
      if (ONLY !== "web") await captureMobile(browser);
    } finally {
      await browser.close();
    }
  } catch (error) {
    for (const child of children) console.error(child.output().slice(-3000));
    throw error;
  } finally {
    for (const child of children) {
      try { process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
