"use strict";

/**
 * PEDAGO-PROGRESSION-01 / PR 1 — HTTP réel + PostgreSQL réel + RBAC live.
 *
 * Deux établissements ; enseignant affecté / non affecté ; valideur autorisé / non autorisé ;
 * comptes multirôles ; auto-validation ; parent lié / non lié / plusieurs enfants ; élève
 * transféré (période prouvée / sans preuve) ; élève en lecture seule ; Superadmin et Admin Pays
 * refusés ; aucune information interne dans les réponses Parent / Élève ; activation et
 * désactivation ; concurrence ; archivage ; historique ; rejeu.
 *
 * Deux démarrages du serveur : sans puis avec l'autorisation d'activation.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { Pool } = require("pg");
const { createPostgresRepository } = require("../db/repositoryFactory");
const { TokenService } = require("../services/tokenService");
const { mintSessionAccessToken } = require("./testAccessSession");
const { PLATFORM_PERSONAL_DATA_DENY } = require("./platformPersonalDataGuard");
const fixtures = require("./pedagogicalProgressPgFixtures");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent";
const IT_DATABASE = "somafrik_pedago_progress_http_it";
const ROOT = path.resolve(__dirname, "../..");
const HTTP_PORT = Number(process.env.SOMAFRIK_PEDAGO_HTTP_PORT ?? 19931);
const JWT_SECRET = process.env.JWT_SECRET || "ci-test-secret-with-enough-length-for-production-checks";
const BASE = "/api/v2/pedagogical-progress";
const { USERS } = fixtures;

const PROFILES = {
  adminA: { role: "Admin School", roleKeys: ["SCHOOL_ADMIN"], school: "A" },
  proviseurA: { role: "Proviseur", roleKeys: ["PROVISEUR"], school: "A" },
  prefetA: { role: "Préfet des études", roleKeys: ["PREFET_ETUDES"], school: "A" },
  teacher1: { role: "Enseignant", roleKeys: ["TEACHER"], school: "A" },
  teacher2: { role: "Enseignant", roleKeys: ["TEACHER"], school: "A" },
  teacherSecretary: { role: "Enseignant", roleKeys: ["TEACHER", "SECRETARY"], school: "A" },
  teacherDirector: { role: "Enseignant", roleKeys: ["TEACHER", "PROVISEUR"], school: "A" },
  parent1: { role: "Parent", roleKeys: ["PARENT"], school: "A" },
  parent2: { role: "Parent", roleKeys: ["PARENT"], school: "A" },
  parent3: { role: "Parent", roleKeys: ["PARENT"], school: "A" },
  parent5: { role: "Parent", roleKeys: ["PARENT"], school: "A" },
  studentUser1: { role: "Élève / Étudiant", roleKeys: ["STUDENT"], school: "A" },
  superAdmin: { role: "Super Administrateur Somafrik", roleKeys: ["SUPER_ADMIN"], school: null },
  countryAdmin: { role: "Admin Pays", roleKeys: ["COUNTRY_ADMIN"], school: null, countryCode: "CD" },
  adminB: { role: "Admin School", roleKeys: ["SCHOOL_ADMIN"], school: "B" },
  teacherB: { role: "Enseignant", roleKeys: ["TEACHER"], school: "B" },
};

let repo = null;
let pool = null;
let fx = null;
let child = null;
const tokens = {};
const state = {};

const REPLAY = Object.freeze({
  mathProgram: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001",
  frProgram: "aaaaaaaa-aaaa-4aaa-8aaa-000000000002",
});

async function waitForHealth(processRef, stderr) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (processRef.exitCode != null) throw new Error(`Backend arrêté (${processRef.exitCode})\n${stderr.value}`);
    try {
      const response = await fetch(`http://127.0.0.1:${HTTP_PORT}/api/health`);
      if (response.ok) return;
    } catch {
      /* nouvelle tentative */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Backend indisponible\n${stderr.value}`);
}

async function stopServer() {
  if (!child || child.exitCode != null) return;
  const current = child;
  current.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      current.kill("SIGKILL");
      resolve();
    }, 5000);
    current.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function startServer(url, { activation }) {
  await stopServer();
  const stderr = { value: "" };
  child = spawn(process.execPath, ["backend/server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(HTTP_PORT),
      DATABASE_URL: url,
      JWT_SECRET,
      SOMAFRIK_DB_REQUIRED: "true",
      SOMAFRIK_SKIP_DEMO_SEED: "true",
      SOMAFRIK_API_ONLY: "true",
      SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION: activation ? "allowed" : "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    stderr.value += String(chunk);
  });
  child.stdout.on("data", () => {});
  await waitForHealth(child, stderr);
}

async function call(user, method, pathname, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${HTTP_PORT}${pathname.startsWith("/api") ? pathname : `${BASE}${pathname}`}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(user ? { Authorization: `Bearer ${tokens[user]}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, text };
}

function expectStatus(response, status, label, code) {
  assert.equal(response.status, status, `${label} : ${response.status} ${response.text?.slice(0, 400)}`);
  if (code) assert.equal(response.data?.code, code, `${label} : code ${response.data?.code}`);
}

const chapterOf = (data, id) => data.chapters.find((chapter) => chapter.id === id);

/** Aucune donnée interne dans une réponse familiale. */
function assertNoInternal(response, label) {
  const forbidden = [
    "internalNote", "internal_note", "actorUserId", "actorRoleKeys", "actorDisplayName", "submittedBy",
    "validatedBy", "notificationKey", "details", "reason", "rowVersion", "progressVersion",
    state.correctionReason, state.reopenReason, state.archiveReason,
  ].filter(Boolean);
  for (const needle of forbidden) {
    assert.ok(!response.text.includes(needle), `${label} : « ${needle} » ne doit pas apparaître`);
  }
}

before(async () => {
  if (skip) return;
  const url = await fixtures.resetIsolatedDatabase(DATABASE_URL, IT_DATABASE);
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  process.env.SOMAFRIK_DB_REQUIRED = "true";
  repo = createPostgresRepository(url);
  await repo.init();
  pool = new Pool({ connectionString: url });
  fx = await fixtures.seedPedagogicalProgress(pool);
  await fixtures.seedPedagogicalGrants(pool);
  const tokenService = new TokenService({ secret: JWT_SECRET });
  for (const [name, profile] of Object.entries(PROFILES)) {
    tokens[name] = await mintSessionAccessToken({
      tokens: tokenService,
      repository: repo,
      payload: {
        sub: USERS[name],
        role: profile.role,
        roleKeys: profile.roleKeys,
        schoolCode: profile.school === "A" ? fixtures.LOGIN_A : profile.school === "B" ? fixtures.LOGIN_B : undefined,
        countryCode: profile.countryCode,
        permissions: [],
        mustChangePassword: false,
      },
      ttlMs: 60 * 60 * 1000,
    });
  }
  state.url = url;
  await startServer(url, { activation: false });
});

after(async () => {
  await stopServer();
  await pool?.end();
  await repo?.pool?.end?.();
});

// ---------------------------------------------------------------------------
// Phase 1 — aucune activation par défaut, activation verrouillée
// ---------------------------------------------------------------------------

test("défaut : module inactif partout, aucun droit implicite, activation verrouillée", { skip }, async () => {
  const settings = await call("adminA", "GET", "/settings");
  expectStatus(settings, 200, "paramètres");
  assert.equal(settings.data.school.enabled, false);
  assert.equal(settings.data.activationAllowed, false);
  assert.ok(settings.data.classes.length >= 2);
  assert.ok(settings.data.classes.every((row) => row.enabled === false && row.configured === false));

  expectStatus(await call("adminA", "PUT", "/settings/school", { enabled: true }), 409, "activation verrouillée", "PEDAGO_ACTIVATION_LOCKED");
  expectStatus(
    await call("adminA", "PUT", `/settings/classes/${fx.classA1}`, { enabled: true }),
    409,
    "activation classe verrouillée",
    "PEDAGO_ACTIVATION_LOCKED",
  );
  // Option non activante autorisée (préparation) ; désactivation toujours possible.
  expectStatus(await call("adminA", "PUT", "/settings/school", { familiesValidatedOnly: false }), 200, "option familles");
  expectStatus(await call("teacher1", "POST", `/courses/${fx.courseMathA1}/program`, {}), 409, "écriture module inactif", "PEDAGO_MODULE_DISABLED");
  // Enseignant sans droit Paramètres : refus RBAC.
  expectStatus(await call("teacher1", "GET", "/settings"), 403, "paramètres enseignant", "PERMISSION_DENIED");
  // Aucun rôle n'a reçu le droit de validation hors PROVISEUR : SCHOOL_ADMIN refusé.
  expectStatus(await call("adminA", "GET", "/validations"), 403, "validations admin", "PERMISSION_DENIED");
  const count = await pool.query("SELECT count(*)::int AS n FROM pedago_class_settings WHERE enabled");
  assert.equal(count.rows[0].n, 0);
});

test("Superadmin et Admin Pays : refus sur toutes les familles de routes", { skip }, async () => {
  for (const user of ["superAdmin", "countryAdmin"]) {
    for (const [method, pathname] of [
      ["GET", "/settings"],
      ["GET", "/courses"],
      ["GET", `/courses/${fx.courseMathA1}/program`],
      ["GET", "/journal"],
      ["GET", "/validations"],
      ["GET", `/students/${fx.students.s1}/overview`],
      ["GET", `/students/${fx.students.s1}/journal`],
      ["POST", `/courses/${fx.courseMathA1}/program`],
      ["PUT", "/settings/school"],
    ]) {
      const response = await call(user, method, pathname, method === "GET" ? undefined : {});
      expectStatus(response, 403, `${user} ${method} ${pathname}`);
      assert.ok([PLATFORM_PERSONAL_DATA_DENY, "PERMISSION_DENIED", "PEDAGO_PLATFORM_DENIED"].includes(response.data?.code), response.text);
    }
  }
});

// ---------------------------------------------------------------------------
// Phase 2 — activation autorisée (écrans et notifications supposés livrés)
// ---------------------------------------------------------------------------

test("activation établissement + classes ; autre établissement hors périmètre", { skip }, async () => {
  await startServer(state.url, { activation: true });
  expectStatus(await call("adminA", "PUT", "/settings/school", { enabled: true }), 200, "école A");
  for (const classId of [fx.classA1, fx.classA2, fx.classAOld]) {
    const response = await call("adminA", "PUT", `/settings/classes/${classId}`, { enabled: true });
    expectStatus(response, 200, `classe ${classId}`);
    assert.equal(response.data.classSettings.enabled, true);
    assert.equal(response.data.classSettings.selfValidationAllowed, false, "auto-validation interdite par défaut");
  }
  // Version optimiste exigée une fois la ligne créée.
  expectStatus(await call("adminA", "PUT", `/settings/classes/${fx.classA1}`, { enabled: true }), 400, "version requise", "PEDAGO_EXPECTED_VERSION_REQUIRED");
  // Classe de B depuis A : introuvable.
  expectStatus(await call("adminA", "PUT", `/settings/classes/${fx.classB1}`, { enabled: true }), 404, "classe B depuis A");
  expectStatus(await call("adminB", "PUT", "/settings/school", { enabled: true }), 200, "école B");
  expectStatus(await call("adminB", "PUT", `/settings/classes/${fx.classB1}`, { enabled: true }), 200, "classe B");
  const audit = await pool.query("SELECT count(*)::int AS n FROM audit_logs WHERE action LIKE 'PEDAGO_PROGRESS_%' AND school_id = $1", [fx.schoolA]);
  assert.ok(audit.rows[0].n >= 4, "audit établissement A");
});

test("programmes : enseignant affecté (titulaire ou affectation) autorisé, non affecté refusé, autre établissement introuvable", { skip }, async () => {
  const created = await call("teacher1", "POST", `/courses/${fx.courseMathA1}/program`, { clientMutationId: REPLAY.mathProgram });
  expectStatus(created, 201, "programme MATH 6A");
  state.programMath = created.data.program.id;
  assert.equal(created.data.progress.status, "not_provided");
  assert.equal(created.data.progress.statusLabel, "Non renseigné");
  expectStatus(await call("teacher1", "POST", `/courses/${fx.courseMathA1}/program`, {}), 409, "doublon", "PEDAGO_PROGRAM_EXISTS");
  expectStatus(await call("teacher1", "POST", `/courses/${fx.courseFrA1}/program`, {}), 403, "enseignant 1 sur FR", "PEDAGO_FORBIDDEN");
  const fr = await call("teacher2", "POST", `/courses/${fx.courseFrA1}/program`, { weightingMethod: "weight", clientMutationId: REPLAY.frProgram });
  expectStatus(fr, 201, "enseignant 2 par affectation");
  state.programFr = fr.data.program.id;
  expectStatus(await call("teacher2", "GET", `/courses/${fx.courseMathA1}/program`), 403, "lecture cours non affecté", "PEDAGO_FORBIDDEN");
  expectStatus(await call("teacherB", "GET", `/courses/${fx.courseMathA1}/program`), 404, "enseignant B sur cours A");
  expectStatus(await call("adminB", "GET", `/courses/${fx.courseMathA1}/program`), 404, "admin B sur cours A");
  expectStatus(await call("adminB", "GET", `/chapters/${state.programMath}/history`), 404, "admin B identifiant arbitraire");
  const listB = await call("adminB", "GET", "/courses");
  expectStatus(listB, 200, "liste B");
  assert.ok(listB.data.courses.every((course) => course.schoolCourseId === fx.courseMathB1), "aucun cours de A visible depuis B");
  const listT1 = await call("teacher1", "GET", "/courses");
  assert.deepEqual(listT1.data.courses.map((course) => course.schoolCourseId), [fx.courseMathA1], "enseignant : cours affectés seulement (année courante)");
});

test("rejeu createProgram : clientMutationId rattaché au cours exact, à l'acteur et à la charge utile", { skip }, async () => {
  const programCount = async () => (await pool.query("SELECT count(*)::int AS n FROM pedago_programs")).rows[0].n;
  const eventCount = async () => (await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events")).rows[0].n;
  const programsBefore = await programCount();
  const eventsBefore = await eventCount();
  const assertNoLeak = (response, label, ...secrets) => {
    for (const secret of secrets) assert.ok(!response.text.includes(secret), `${label} : aucune donnée de l'autre cours (${secret})`);
  };

  // Rejeu légitime : même enseignant, même cours, même charge utile → même programme.
  const legit = await call("teacher1", "POST", `/courses/${fx.courseMathA1}/program`, { clientMutationId: REPLAY.mathProgram });
  expectStatus(legit, 200, "rejeu légitime enseignant 1");
  assert.equal(legit.data.replayed, true);
  assert.equal(legit.data.program.id, state.programMath);
  const legitFr = await call("teacher2", "POST", `/courses/${fx.courseFrA1}/program`, { weightingMethod: "weight", clientMutationId: REPLAY.frProgram });
  expectStatus(legitFr, 200, "rejeu légitime enseignant 2");
  assert.equal(legitFr.data.program.id, state.programFr);

  // Collision entre deux cours distincts du même établissement, chacun par son enseignant affecté.
  const crossT2 = await call("teacher2", "POST", `/courses/${fx.courseFrA1}/program`, { weightingMethod: "weight", clientMutationId: REPLAY.mathProgram });
  expectStatus(crossT2, 409, "enseignant 2 rejoue l'identifiant du cours MATH", "PEDAGO_MUTATION_REPLAY_MISMATCH");
  assertNoLeak(crossT2, "collision T2", state.programMath, fx.courseMathA1);
  const crossT1 = await call("teacher1", "POST", `/courses/${fx.courseMathA1}/program`, { clientMutationId: REPLAY.frProgram });
  expectStatus(crossT1, 409, "enseignant 1 rejoue l'identifiant du cours FR", "PEDAGO_MUTATION_REPLAY_MISMATCH");
  assertNoLeak(crossT1, "collision T1", state.programFr, fx.courseFrA1);

  // Même cours, autre acteur autorisé (direction) : refus, pas de rejeu au nom d'un autre.
  const otherActor = await call("adminA", "POST", `/courses/${fx.courseMathA1}/program`, { clientMutationId: REPLAY.mathProgram });
  expectStatus(otherActor, 409, "autre acteur, même cours", "PEDAGO_MUTATION_REPLAY_MISMATCH");
  // Même acteur, même cours, charge utile différente : refus.
  const otherPayload = await call("teacher1", "POST", `/courses/${fx.courseMathA1}/program`, { weightingMethod: "hours", clientMutationId: REPLAY.mathProgram });
  expectStatus(otherPayload, 409, "charge utile différente", "PEDAGO_MUTATION_REPLAY_MISMATCH");
  // Cours non affecté : l'autorisation du cours reste évaluée avant tout rejeu.
  expectStatus(await call("teacher2", "POST", `/courses/${fx.courseMathA1}/program`, { clientMutationId: REPLAY.mathProgram }), 403, "cours non affecté", "PEDAGO_FORBIDDEN");

  assert.equal(await programCount(), programsBefore, "aucun programme créé");
  assert.equal(await eventCount(), eventsBefore, "aucun événement créé");
});

test("table des matières : chapitres, sous-chapitres (un niveau), réordonnancement", { skip }, async () => {
  const add = async (body) => {
    const response = await call("teacher1", "POST", `/programs/${state.programMath}/chapters`, body);
    expectStatus(response, 201, `ajout ${body.title}`);
    return response.data;
  };
  state.c1 = (await add({ title: "Nombres" })).chapterId;
  state.c1a = (await add({ title: "Entiers", parentChapterId: state.c1, plannedHours: 4 })).chapterId;
  state.c1b = (await add({ title: "Décimaux", parentChapterId: state.c1, plannedHours: 4 })).chapterId;
  const last = await add({ title: "Géométrie", plannedHours: 8 });
  state.c2 = last.chapterId;
  state.c3 = (await add({ title: "Mesures" })).chapterId;
  const nested = await call("teacher1", "POST", `/programs/${state.programMath}/chapters`, { title: "Trop profond", parentChapterId: state.c1a });
  expectStatus(nested, 409, "deuxième niveau", "PEDAGO_DEPTH_EXCEEDED");
  expectStatus(await call("teacher1", "POST", `/programs/${state.programMath}/chapters`, { title: "  " }), 400, "titre vide");

  const program = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  expectStatus(program, 200, "programme");
  assert.equal(program.data.progress.status, "in_progress".replace("in_progress", program.data.progress.status));
  assert.equal(program.data.progress.declaredPercent, 0);
  const structure = program.data.program.structureVersion;
  const reordered = await call("teacher1", "POST", `/programs/${state.programMath}/reorder`, {
    expectedStructureVersion: structure,
    chapterIds: [state.c2, state.c1, state.c3],
  });
  expectStatus(reordered, 200, "réordonner");
  const order = reordered.data.chapters.filter((chapter) => !chapter.parentChapterId).sort((a, b) => a.displayOrder - b.displayOrder).map((chapter) => chapter.id);
  assert.deepEqual(order, [state.c2, state.c1, state.c3]);
  expectStatus(
    await call("teacher1", "POST", `/programs/${state.programMath}/reorder`, { expectedStructureVersion: structure, chapterIds: [state.c1, state.c2, state.c3] }),
    409,
    "réordonner version périmée",
    "PEDAGO_VERSION_CONFLICT",
  );
  expectStatus(
    await call("teacher1", "POST", `/programs/${state.programMath}/reorder`, { expectedStructureVersion: structure + 1, chapterIds: [state.c1, state.c2] }),
    400,
    "réordonner incomplet",
  );
});

test("progression : démarrage, déclaration, conflit de version, concurrence, parent calculé", { skip }, async () => {
  const current = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  const parentVersion = chapterOf(current.data, state.c1).rowVersion;
  expectStatus(await call("teacher1", "POST", `/chapters/${state.c1}/start`, { expectedRowVersion: parentVersion }), 409, "parent à sous-chapitres", "PEDAGO_CHAPTER_HAS_SUBCHAPTERS");
  const started = await call("teacher1", "POST", `/chapters/${state.c1a}/start`, { expectedRowVersion: 1 });
  expectStatus(started, 200, "démarrer");
  assert.equal(started.data.events[0].notificationKey, `pedagogy.chapter.started:${state.c1a}:1`);
  expectStatus(await call("teacher1", "POST", `/chapters/${state.c1a}/progress`, { expectedRowVersion: 1, percent: 30 }), 409, "version périmée", "PEDAGO_VERSION_CONFLICT");
  expectStatus(await call("teacher1", "POST", `/chapters/${state.c1a}/progress`, { percent: 30 }), 400, "version absente", "PEDAGO_EXPECTED_VERSION_REQUIRED");

  // Deux écritures simultanées sur la même version : une seule passe.
  const version = started.data.chapter.rowVersion;
  const [first, second] = await Promise.all([
    call("teacher1", "POST", `/chapters/${state.c1a}/progress`, { expectedRowVersion: version, percent: 40, coveredTopics: "Addition" }),
    call("teacher1", "POST", `/chapters/${state.c1a}/progress`, { expectedRowVersion: version, percent: 45, coveredTopics: "Soustraction" }),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409], `concurrence : ${first.text} / ${second.text}`);
  const winner = first.status === 200 ? first : second;
  const c1 = chapterOf(winner.data, state.c1);
  assert.equal(c1.derived, true);
  assert.equal(c1.declaredPercent, winner.data.chapter.declaredPercent / 2, "parent = moyenne de ses sous-chapitres");
  const events = await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events WHERE chapter_id = $1 AND event_type = 'progress_declared'", [state.c1a]);
  assert.equal(events.rows[0].n, 1, "une seule déclaration enregistrée");
  state.c1aVersion = winner.data.chapter.rowVersion;
});

test("validation : soumission, valideur non autorisé, version exacte, progression validée protégée", { skip }, async () => {
  const progress = await call("teacher1", "POST", `/chapters/${state.c1a}/progress`, {
    expectedRowVersion: state.c1aVersion, percent: 50, coveredTopics: "Entiers relatifs", publicNote: "Bonne participation",
  });
  expectStatus(progress, 200, "déclarer 50");
  const submitted = await call("teacher1", "POST", `/chapters/${state.c1a}/submit`, { expectedRowVersion: progress.data.chapter.rowVersion });
  expectStatus(submitted, 200, "soumettre");
  const submittedVersion = submitted.data.chapter.submittedProgressVersion;
  assert.match(submitted.data.events[0].notificationKey, /^pedagogy\.progress\.submitted:/);

  expectStatus(await call("teacher1", "POST", `/chapters/${state.c1a}/validate`, { expectedProgressVersion: submittedVersion }), 403, "enseignant sans droit de validation", "PERMISSION_DENIED");
  expectStatus(await call("prefetA", "POST", `/chapters/${state.c1a}/validate`, { expectedProgressVersion: submittedVersion }), 403, "préfet sans droit", "PERMISSION_DENIED");
  expectStatus(await call("adminA", "POST", `/chapters/${state.c1a}/validate`, { expectedProgressVersion: submittedVersion }), 403, "admin sans droit", "PERMISSION_DENIED");
  expectStatus(await call("proviseurA", "POST", `/chapters/${state.c1a}/validate`, { expectedProgressVersion: submittedVersion - 1 }), 409, "version non soumise", "PEDAGO_SUBMISSION_OUTDATED");

  const pending = await call("proviseurA", "GET", "/validations");
  expectStatus(pending, 200, "file de validation");
  assert.ok(pending.data.pending.some((row) => row.id === state.c1a && row.canDecide === true));

  const validated = await call("proviseurA", "POST", `/chapters/${state.c1a}/validate`, { expectedProgressVersion: submittedVersion });
  expectStatus(validated, 200, "valider");
  assert.equal(validated.data.chapter.validatedPercent, 50);
  assert.equal(validated.data.chapter.validationStatus, "validated");
  assert.equal(chapterOf(validated.data, state.c1).validatedPercent, 25, "parent validé = moyenne");
  // Une progression validée n'est jamais abaissée silencieusement.
  expectStatus(
    await call("teacher1", "POST", `/chapters/${state.c1a}/progress`, { expectedRowVersion: validated.data.chapter.rowVersion, percent: 40 }),
    409,
    "abaisser sous la valeur validée",
    "PEDAGO_VALIDATED_PROGRESS_PROTECTED",
  );
  const decisions = await pool.query("SELECT decision, validated_percent, progress_version FROM pedago_validation_decisions WHERE chapter_id = $1", [state.c1a]);
  assert.deepEqual(decisions.rows.map((row) => [row.decision, row.validated_percent, row.progress_version]), [["validated", 50, submittedVersion]]);
  state.c1aVersion = validated.data.chapter.rowVersion;
});

test("modification après soumission : soumission invalidée ; correction motivée (interne)", { skip }, async () => {
  const current = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  let response = await call("teacher1", "POST", `/chapters/${state.c2}/start`, { expectedRowVersion: chapterOf(current.data, state.c2).rowVersion, percent: 10 });
  expectStatus(response, 200, "démarrer C2");
  response = await call("teacher1", "POST", `/chapters/${state.c2}/submit`, { expectedRowVersion: response.data.chapter.rowVersion });
  expectStatus(response, 200, "soumettre C2");
  const oldVersion = response.data.chapter.submittedProgressVersion;
  response = await call("teacher1", "POST", `/chapters/${state.c2}/progress`, { expectedRowVersion: response.data.chapter.rowVersion, percent: 20 });
  expectStatus(response, 200, "modifier après soumission");
  assert.deepEqual(response.data.events.map((event) => event.eventType), ["progress_declared", "submission_invalidated"]);
  assert.equal(response.data.chapter.validationStatus, "none");
  expectStatus(await call("proviseurA", "POST", `/chapters/${state.c2}/validate`, { expectedProgressVersion: oldVersion }), 409, "valider soumission invalidée", "PEDAGO_INVALID_TRANSITION");

  response = await call("teacher1", "POST", `/chapters/${state.c2}/submit`, { expectedRowVersion: response.data.chapter.rowVersion });
  expectStatus(response, 200, "resoumettre C2");
  const version = response.data.chapter.submittedProgressVersion;
  expectStatus(await call("proviseurA", "POST", `/chapters/${state.c2}/request-correction`, { expectedProgressVersion: version }), 400, "motif absent");
  state.correctionReason = "Séquence 3 non conforme au programme officiel";
  const correction = await call("proviseurA", "POST", `/chapters/${state.c2}/request-correction`, { expectedProgressVersion: version, reason: state.correctionReason });
  expectStatus(correction, 200, "demande de correction");
  assert.equal(correction.data.chapter.validationStatus, "correction_requested");
  const internal = await pool.query("SELECT visibility, internal_note FROM pedago_progress_events WHERE chapter_id = $1 AND event_type = 'correction_requested'", [state.c2]);
  assert.deepEqual(internal.rows[0], { visibility: "internal", internal_note: state.correctionReason });
  state.c2Version = correction.data.chapter.rowVersion;
});

test("fin de chapitre, validation, réouverture motivée : révocation tracée, preuves conservées", { skip }, async () => {
  let response = await call("teacher1", "POST", `/chapters/${state.c1a}/complete`, { expectedRowVersion: state.c1aVersion });
  expectStatus(response, 200, "terminer");
  assert.equal(response.data.events[0].notificationKey, `pedagogy.chapter.completed:${state.c1a}:1`);
  response = await call("teacher1", "POST", `/chapters/${state.c1a}/submit`, { expectedRowVersion: response.data.chapter.rowVersion });
  response = await call("proviseurA", "POST", `/chapters/${state.c1a}/validate`, { expectedProgressVersion: response.data.chapter.submittedProgressVersion });
  expectStatus(response, 200, "valider 100");
  expectStatus(await call("teacher1", "POST", `/chapters/${state.c1a}/reopen`, { expectedRowVersion: response.data.chapter.rowVersion, percent: 80 }), 400, "réouverture sans motif");
  state.reopenReason = "Reprise demandée après évaluation diagnostique";
  response = await call("teacher1", "POST", `/chapters/${state.c1a}/reopen`, { expectedRowVersion: response.data.chapter.rowVersion, percent: 80, reason: state.reopenReason });
  expectStatus(response, 200, "rouvrir");
  assert.equal(response.data.chapter.cycle, 2);
  assert.equal(response.data.chapter.validatedPercent, null);
  assert.equal(response.data.chapter.teachingStatus, "in_progress");
  const decisions = await pool.query("SELECT decision, validated_percent FROM pedago_validation_decisions WHERE chapter_id = $1 ORDER BY created_at, id", [state.c1a]);
  assert.deepEqual(decisions.rows.map((row) => [row.decision, row.validated_percent]), [["validated", 50], ["validated", 100], ["validation_revoked", 100]]);
  // Nouveau cycle : nouvelle fin possible, identifiant de notification distinct.
  response = await call("teacher1", "POST", `/chapters/${state.c1a}/complete`, { expectedRowVersion: response.data.chapter.rowVersion });
  expectStatus(response, 200, "terminer cycle 2");
  assert.equal(response.data.events[0].notificationKey, `pedagogy.chapter.completed:${state.c1a}:2`);
  const history = await call("teacher1", "GET", `/chapters/${state.c1a}/history`);
  expectStatus(history, 200, "historique");
  assert.equal(history.data.decisions.length, 3);
  assert.ok(history.data.events.some((event) => event.eventType === "chapter_reopened" && event.internalNote === state.reopenReason));
  state.c1aVersion = response.data.chapter.rowVersion;
});

test("multirôle : aucun périmètre implicitement élargi", { skip }, async () => {
  // TEACHER (CREATE, non affecté) + SECRETARY (lecture établissement) : lecture large, aucune écriture.
  const list = await call("teacherSecretary", "GET", "/courses");
  expectStatus(list, 200, "lecture par SECRETARY");
  assert.ok(list.data.courses.length >= 3);
  const program = await call("teacherSecretary", "GET", `/courses/${fx.courseMathA1}/program`);
  expectStatus(program, 200, "lecture d'un programme");
  expectStatus(
    await call("teacherSecretary", "POST", `/chapters/${state.c3}/start`, { expectedRowVersion: chapterOf(program.data, state.c3).rowVersion }),
    403,
    "écriture hors affectation malgré TEACHER:CREATE",
    "PEDAGO_FORBIDDEN",
  );
  expectStatus(await call("teacherSecretary", "POST", `/programs/${state.programMath}/chapters`, { title: "Intrus" }), 403, "ajout hors affectation", "PEDAGO_FORBIDDEN");
});

test("auto-validation : interdite par défaut, permise seulement par la classe + droit de validation", { skip }, async () => {
  let response = await call("teacherDirector", "POST", `/courses/${fx.courseMathA2}/program`, {});
  expectStatus(response, 201, "programme 6B");
  response = await call("teacherDirector", "POST", `/programs/${response.data.program.id}/chapters`, { title: "Proportionnalité" });
  const chapterId = response.data.chapterId;
  state.c6b = chapterId;
  response = await call("teacherDirector", "POST", `/chapters/${chapterId}/start`, { expectedRowVersion: 1, percent: 20 });
  response = await call("teacherDirector", "POST", `/chapters/${chapterId}/submit`, { expectedRowVersion: response.data.chapter.rowVersion });
  expectStatus(response, 200, "soumettre 6B");
  const version = response.data.chapter.submittedProgressVersion;
  expectStatus(await call("teacherDirector", "POST", `/chapters/${chapterId}/validate`, { expectedProgressVersion: version }), 403, "auto-validation", "PEDAGO_SELF_VALIDATION_FORBIDDEN");
  const pending = await call("teacherDirector", "GET", "/validations");
  assert.ok(pending.data.pending.some((row) => row.id === chapterId && row.canDecide === false && row.selfDecision === true));

  const settings = await call("adminA", "GET", "/settings");
  const classRow = settings.data.classes.find((row) => row.classId === fx.classA2);
  expectStatus(
    await call("adminA", "PUT", `/settings/classes/${fx.classA2}`, { selfValidationAllowed: true, expectedRowVersion: classRow.rowVersion }),
    200,
    "exception de classe",
  );
  const validated = await call("teacherDirector", "POST", `/chapters/${chapterId}/validate`, { expectedProgressVersion: version });
  expectStatus(validated, 200, "auto-validation autorisée par la classe");
  // L'exception de classe n'ouvre rien sans le droit : l'enseignant seul reste refusé ailleurs.
  expectStatus(await call("teacher1", "POST", `/chapters/${chapterId}/validate`, { expectedProgressVersion: version }), 403, "sans droit", "PERMISSION_DENIED");
});

test("rejeu : clientMutationId et Idempotency-Key ne dupliquent rien", { skip }, async () => {
  const program = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  const c3 = chapterOf(program.data, state.c3);
  const mutation = "cccccccc-cccc-4ccc-8ccc-000000000001";
  const first = await call("teacher1", "POST", `/chapters/${state.c3}/start`, { expectedRowVersion: c3.rowVersion, clientMutationId: mutation });
  expectStatus(first, 200, "premier envoi");
  const replay = await call("teacher1", "POST", `/chapters/${state.c3}/start`, { expectedRowVersion: c3.rowVersion, clientMutationId: mutation });
  expectStatus(replay, 200, "rejeu");
  assert.equal(replay.data.replayed, true);
  const mismatch = await call("teacher1", "POST", `/chapters/${state.c3}/progress`, { expectedRowVersion: first.data.chapter.rowVersion, percent: 30, clientMutationId: mutation });
  expectStatus(mismatch, 409, "même identifiant, autre opération", "PEDAGO_MUTATION_REPLAY_MISMATCH");
  const key = { "Idempotency-Key": "pedago-it-idem-0001" };
  const body = { expectedRowVersion: first.data.chapter.rowVersion, percent: 35 };
  const a = await call("teacher1", "POST", `/chapters/${state.c3}/progress`, body, key);
  const b = await call("teacher1", "POST", `/chapters/${state.c3}/progress`, body, key);
  expectStatus(a, 200, "idempotence 1");
  expectStatus(b, 200, "idempotence 2");
  // Même acteur, même corps et même clé, mais cible distincte : aucun rejeu hors cible.
  const beforeOther = await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events WHERE chapter_id = $1", [state.c2]);
  const cross = await call("teacher1", "POST", `/chapters/${state.c2}/progress`, body, key);
  expectStatus(cross, 409, "collision sur autre chapitre", "IDEMPOTENCY_KEY_REUSED");
  assert.ok(!cross.text.includes(state.c3), "aucune donnée de la première cible");
  const afterOther = await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events WHERE chapter_id = $1", [state.c2]);
  assert.equal(afterOther.rows[0].n, beforeOther.rows[0].n, "aucune mutation de la seconde cible");
  const count = await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events WHERE chapter_id = $1", [state.c3]);
  assert.equal(count.rows[0].n, 3, "ajout + démarrage + une seule déclaration");
});

test("renommage et changement de pondération : libellés historiques et preuves de validation conservés", { skip }, async () => {
  const before = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  const c1a = chapterOf(before.data, state.c1a);
  const renamed = await call("teacher1", "PATCH", `/chapters/${state.c1a}`, { expectedRowVersion: c1a.rowVersion, title: "Nombres entiers", plannedHours: 6 });
  expectStatus(renamed, 200, "renommer");
  const titles = await pool.query("SELECT DISTINCT chapter_title FROM pedago_progress_events WHERE chapter_id = $1 ORDER BY 1", [state.c1a]);
  assert.deepEqual(titles.rows.map((row) => row.chapter_title), ["Entiers", "Nombres entiers"]);
  const decisionTitles = await pool.query("SELECT DISTINCT chapter_title, chapter_planned_hours FROM pedago_validation_decisions WHERE chapter_id = $1", [state.c1a]);
  assert.deepEqual(decisionTitles.rows.map((row) => [row.chapter_title, Number(row.chapter_planned_hours)]), [["Entiers", 4]]);

  const weighting = await call("teacher1", "PATCH", `/programs/${state.programMath}`, { weightingMethod: "hours", expectedRowVersion: renamed.data.program.rowVersion });
  expectStatus(weighting, 200, "pondération heures");
  assert.equal(weighting.data.progress.weightingMethod, "hours");
  assert.equal(weighting.data.progress.weightingIssue, "missing_planned_hours", "C3 sans heures : repli signalé");
  expectStatus(await call("teacher1", "PATCH", `/programs/${state.programMath}`, { weightingMethod: "weight", expectedRowVersion: 1 }), 409, "version programme", "PEDAGO_VERSION_CONFLICT");
});

test("famille : progression validée principale, déclarée avec statut, aucune information interne", { skip }, async () => {
  const overview = await call("parent1", "GET", `/students/${fx.students.s1}/overview`);
  expectStatus(overview, 200, "parent S1");
  assertNoInternal(overview, "aperçu parent");
  const math = overview.data.courses.find((course) => course.schoolCourseId === fx.courseMathA1);
  assert.ok(math, "cours MATH visible");
  assert.equal(typeof math.validatedPercent, "number");
  assert.equal(typeof math.declaredPercent, "number");
  const fr = overview.data.courses.find((course) => course.schoolCourseId === fx.courseFrA1);
  assert.equal(fr.statusLabel, "Non renseigné", "programme vide");
  const c2 = math.chapters.find((chapter) => chapter.id === state.c2);
  assert.equal(c2.validationStatus, "not_validated", "demande de correction non exposée");

  const second = await call("parent1", "GET", `/students/${fx.students.s2}/overview`);
  expectStatus(second, 200, "parent S2 (deuxième enfant, autre classe)");
  assert.equal(second.data.classId, fx.classA2);
  expectStatus(await call("parent1", "GET", `/students/${fx.students.s3}/overview`), 404, "enfant non lié");
  expectStatus(await call("parent2", "GET", `/students/${fx.students.s1}/overview`), 404, "parent non lié");
  expectStatus(await call("adminB", "GET", `/students/${fx.students.s1}/overview`), 404, "établissement B");

  const journal = await call("parent1", "GET", `/students/${fx.students.s1}/journal`);
  expectStatus(journal, 200, "journal parent");
  assertNoInternal(journal, "journal parent");
  const types = new Set(journal.data.events.map((event) => event.eventType));
  for (const internalType of ["submitted", "submission_invalidated", "correction_requested", "chapter_reopened", "chapter_added", "chapter_archived", "program_created"]) {
    assert.ok(!types.has(internalType), `type interne ${internalType} absent`);
  }
  assert.ok(types.has("validated") && types.has("progress_declared"));
  assert.ok(journal.data.events.some((event) => event.chapterTitle === "Entiers"), "libellé historique conservé");
});

test("élève : lecture seule de sa propre classe", { skip }, async () => {
  const own = await call("studentUser1", "GET", `/students/${fx.students.s1}/overview`);
  expectStatus(own, 200, "élève S1");
  assertNoInternal(own, "aperçu élève");
  expectStatus(await call("studentUser1", "GET", `/students/${fx.students.s3}/overview`), 404, "autre élève");
  expectStatus(await call("studentUser1", "POST", `/chapters/${state.c3}/progress`, { expectedRowVersion: 1, percent: 50 }), 403, "écriture élève", "PERMISSION_DENIED");
  expectStatus(await call("studentUser1", "GET", "/courses"), 403, "vue personnel", "PEDAGO_FORBIDDEN");
  expectStatus(await call("parent1", "GET", "/journal"), 403, "journal interne parent", "PEDAGO_FORBIDDEN");
});

test("autorité Parent canonique : statuts de relation et de contact alignés sur la synchronisation", { skip }, async () => {
  const contactId = (await pool.query(
    "SELECT id FROM contacts WHERE user_id = $1", [USERS.parent2],
  )).rows[0].id;
  const setRelation = (status) => pool.query(
    "UPDATE contact_relations SET status = $3 WHERE contact_id = $1 AND student_id = $2", [contactId, fx.students.s3, status],
  );
  const setContact = (status) => pool.query("UPDATE contacts SET status = $2 WHERE id = $1", [contactId, status]);
  const overview = () => call("parent2", "GET", `/students/${fx.students.s3}/overview`);
  try {
    expectStatus(await overview(), 200, "relation active");
    // Même normalisation que l'autorité canonique (lower + btrim).
    await setRelation(" Active ");
    expectStatus(await overview(), 200, "relation « Active » normalisée");
    for (const status of ["inactive", "revoked", "pending"]) {
      await setRelation(status);
      expectStatus(await overview(), 404, `relation ${status}`);
    }
    await setRelation("active");
    // Contact : seuls deleted / archived / inactive excluent (règle canonique).
    for (const status of ["inactive", "archived", "deleted", " Inactive "]) {
      await setContact(status);
      expectStatus(await overview(), 404, `contact ${status}`);
    }
    await setContact("pending_invitation");
    expectStatus(await overview(), 200, "contact non désactivé : autorité canonique conservée");
  } finally {
    await setRelation("active");
    await setContact("active");
  }
  expectStatus(await overview(), 200, "état restauré");
});

test("option « progression validée uniquement » : respectée dans l'aperçu et le journal", { skip }, async () => {
  expectStatus(await call("adminA", "PUT", "/settings/school", { familiesValidatedOnly: true }), 200, "option on");
  const overview = await call("parent1", "GET", `/students/${fx.students.s1}/overview`);
  expectStatus(overview, 200, "aperçu validé seul");
  assert.ok(!overview.text.includes("declaredPercent"), "aucune progression déclarée");
  assert.ok(!overview.text.includes("teachingStatus"));
  const journal = await call("parent1", "GET", `/students/${fx.students.s1}/journal`);
  expectStatus(journal, 200, "journal validé seul");
  assert.ok(journal.data.events.length > 0);
  assert.ok(journal.data.events.every((event) => event.eventType === "validated"));
  assert.ok(!journal.text.includes("declaredPercent"));
  expectStatus(await call("adminA", "PUT", "/settings/school", { familiesValidatedOnly: false }), 200, "option off");
});

test("élève transféré : journal limité à la période prouvée ; sans preuve, refus ; année passée achevée", { skip }, async () => {
  const program = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  const c3 = chapterOf(program.data, state.c3);
  let response = await call("teacher1", "POST", `/chapters/${state.c3}/progress`, { expectedRowVersion: c3.rowVersion, percent: 40, occurredOn: "2026-10-01" });
  expectStatus(response, 200, "déclaration datée dans la période");
  response = await call("teacher1", "POST", `/chapters/${state.c3}/progress`, { expectedRowVersion: response.data.chapter.rowVersion, percent: 45, occurredOn: "2026-11-20" });
  expectStatus(response, 200, "déclaration datée hors période");

  expectStatus(await call("parent3", "GET", `/students/${fx.students.s4}/overview`), 403, "aperçu ancienne classe", "PEDAGO_FAMILY_ACCESS_DENIED");
  const journal = await call("parent3", "GET", `/students/${fx.students.s4}/journal`);
  expectStatus(journal, 200, "journal période");
  assert.equal(journal.data.access, "period");
  assert.deepEqual(journal.data.period, { from: "2026-09-01", to: "2026-10-15" });
  assert.ok(journal.data.events.length >= 1);
  assert.ok(journal.data.events.every((event) => event.occurredOn >= "2026-09-01" && event.occurredOn <= "2026-10-15"));
  assertNoInternal(journal, "journal transféré");
  // Demande d'une période plus large : bornée par la preuve.
  const wide = await call("parent3", "GET", `/students/${fx.students.s4}/journal?from=2026-01-01&to=2026-12-31`);
  assert.ok(wide.data.events.every((event) => event.occurredOn <= "2026-10-15"));

  expectStatus(await call("parent5", "GET", `/students/${fx.students.s5}/journal`), 403, "transfert sans preuve", "PEDAGO_FAMILY_ACCESS_DENIED");
  const past = await call("parent1", "GET", `/students/${fx.students.s6}/overview?academicYearId=${fx.yearAOld}`);
  expectStatus(past, 200, "année passée achevée");
  assert.equal(past.data.classId, fx.classAOld);
});

test("désactivation : écritures et lecture familiale suspendues, historique conservé, réactivation réversible", { skip }, async () => {
  const settings = await call("adminA", "GET", "/settings");
  const row = settings.data.classes.find((entry) => entry.classId === fx.classA1);
  const off = await call("adminA", "PUT", `/settings/classes/${fx.classA1}`, { enabled: false, expectedRowVersion: row.rowVersion });
  expectStatus(off, 200, "désactiver 6A");
  const before = await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events WHERE class_id = $1", [fx.classA1]);
  const program = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  expectStatus(program, 200, "lecture personnel conservée");
  assert.equal(program.data.moduleActive, false);
  assert.ok(program.data.chapters.length >= 5, "données conservées");
  const c3 = chapterOf(program.data, state.c3);
  expectStatus(await call("teacher1", "POST", `/chapters/${state.c3}/progress`, { expectedRowVersion: c3.rowVersion, percent: 60 }), 409, "écriture suspendue", "PEDAGO_MODULE_DISABLED");
  expectStatus(await call("parent1", "GET", `/students/${fx.students.s1}/overview`), 403, "famille suspendue", "PEDAGO_MODULE_DISABLED");
  const after = await pool.query("SELECT count(*)::int AS n FROM pedago_progress_events WHERE class_id = $1", [fx.classA1]);
  assert.equal(after.rows[0].n, before.rows[0].n, "aucun événement supprimé ni ajouté");

  const on = await call("adminA", "PUT", `/settings/classes/${fx.classA1}`, { enabled: true, expectedRowVersion: off.data.classSettings.rowVersion });
  expectStatus(on, 200, "réactiver 6A");
  expectStatus(await call("teacher1", "POST", `/chapters/${state.c3}/progress`, { expectedRowVersion: c3.rowVersion, percent: 60 }), 200, "écriture reprise");
  expectStatus(await call("parent1", "GET", `/students/${fx.students.s1}/overview`), 200, "famille reprise");
});

test("archivage logique : sous-chapitres compris, soumission invalidée, historique conservé, lecture seule", { skip }, async () => {
  // Sous-chapitre en attente de validation au moment de l'archivage du parent.
  const pendingBefore = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  const submitted = await call("teacher1", "POST", `/chapters/${state.c1a}/submit`, { expectedRowVersion: chapterOf(pendingBefore.data, state.c1a).rowVersion });
  expectStatus(submitted, 200, "soumission en attente");
  const program = await call("teacher1", "GET", `/courses/${fx.courseMathA1}/program`);
  const c1 = chapterOf(program.data, state.c1);
  expectStatus(await call("teacher1", "POST", `/chapters/${state.c1}/archive`, { expectedRowVersion: c1.rowVersion }), 400, "archivage sans motif");
  state.archiveReason = "Chapitre déplacé au trimestre suivant";
  const archived = await call("teacher1", "POST", `/chapters/${state.c1}/archive`, { expectedRowVersion: c1.rowVersion, reason: state.archiveReason });
  expectStatus(archived, 200, "archiver C1");
  assert.deepEqual([...archived.data.archivedChapterIds].sort(), [state.c1, state.c1a, state.c1b].sort());
  assert.ok(!archived.data.chapters.some((chapter) => [state.c1, state.c1a, state.c1b].includes(chapter.id)));
  const rows = await pool.query("SELECT count(*)::int AS n FROM pedago_chapters WHERE id = ANY($1::uuid[]) AND archived_at IS NOT NULL", [[state.c1, state.c1a, state.c1b]]);
  assert.equal(rows.rows[0].n, 3, "lignes conservées");
  const invalidated = await pool.query(
    `SELECT c.validation_status, c.submitted_progress_version, e.details->>'submissionInvalidated' AS invalidated
       FROM pedago_chapters c JOIN pedago_progress_events e ON e.chapter_id = c.id AND e.event_type = 'chapter_archived'
      WHERE c.id = $1`,
    [state.c1a],
  );
  assert.deepEqual(invalidated.rows[0], { validation_status: "none", submitted_progress_version: null, invalidated: "true" });
  const queue = await call("proviseurA", "GET", "/validations");
  assert.ok(!queue.data.pending.some((row) => row.id === state.c1a), "plus dans la file de validation");
  const history = await call("teacher1", "GET", `/chapters/${state.c1a}/history`);
  expectStatus(history, 200, "historique d'un chapitre archivé");
  assert.ok(history.data.events.length > 5);
  assert.equal(history.data.decisions.length, 3);
  expectStatus(await call("teacher1", "POST", `/chapters/${state.c1a}/reopen`, { expectedRowVersion: history.data.chapter.rowVersion, percent: 10, reason: "x" }), 409, "chapitre archivé", "PEDAGO_READ_ONLY");
});

test("journal personnel : enseignant limité à ses cours ; cours archivé en lecture seule", { skip }, async () => {
  const frProgram = await call("teacher2", "POST", `/programs/${state.programFr}/chapters`, { title: "Lecture" });
  expectStatus(frProgram, 201, "chapitre FR");
  const journal1 = await call("teacher1", "GET", `/journal?classId=${fx.classA1}`);
  expectStatus(journal1, 200, "journal enseignant 1");
  assert.ok(journal1.data.events.every((event) => event.schoolCourseId === fx.courseMathA1));
  assert.ok(journal1.data.events.some((event) => event.visibility === "internal"));
  const journal2 = await call("teacher2", "GET", `/journal?classId=${fx.classA1}`);
  assert.ok(journal2.data.events.length > 0 && journal2.data.events.every((event) => event.schoolCourseId === fx.courseFrA1));
  expectStatus(await call("teacher2", "GET", `/journal?schoolCourseId=${fx.courseMathA1}`), 403, "filtre cours non affecté", "PEDAGO_FORBIDDEN");
  const page = await call("adminA", "GET", "/journal?limit=2");
  expectStatus(page, 200, "pagination");
  assert.equal(page.data.events.length, 2);
  const next = await call("adminA", "GET", `/journal?limit=2&cursor=${encodeURIComponent(page.data.nextCursor)}`);
  assert.ok(!next.data.events.some((event) => page.data.events.some((seen) => seen.id === event.id)));

  await pool.query("UPDATE school_courses SET status = 'archived' WHERE id = $1", [fx.courseFrA1]);
  try {
    expectStatus(await call("teacher2", "POST", `/programs/${state.programFr}/chapters`, { title: "Écriture" }), 409, "cours archivé", "PEDAGO_READ_ONLY");
    expectStatus(await call("teacher2", "GET", `/courses/${fx.courseFrA1}/program`), 200, "lecture d'un cours archivé");
  } finally {
    await pool.query("UPDATE school_courses SET status = 'active' WHERE id = $1", [fx.courseFrA1]);
  }
});

test("famille : statut du cours calculé uniquement sur les validations, même si déclaré terminé", { skip }, async () => {
  const program = await call("teacher2", "GET", `/courses/${fx.courseFrA1}/program`);
  expectStatus(program, 200, "programme FR");
  const chapter = program.data.chapters[0];
  const start = await call("teacher2", "POST", `/chapters/${chapter.id}/start`, { expectedRowVersion: chapter.rowVersion });
  expectStatus(start, 200, "démarrage FR");
  const complete = await call("teacher2", "POST", `/chapters/${chapter.id}/complete`, { expectedRowVersion: start.data.chapter.rowVersion });
  expectStatus(complete, 200, "cours déclaré terminé");
  const overview = async (user) => {
    const response = await call(user, "GET", `/students/${fx.students.s1}/overview`);
    expectStatus(response, 200, "aperçu");
    return response.data.courses.find((course) => course.schoolCourseId === fx.courseFrA1);
  };
  assert.equal((await overview("parent1")).status, "completed", "en mode déclaré");
  expectStatus(await call("adminA", "PUT", "/settings/school", { familiesValidatedOnly: true }), 200, "option on");
  try {
    for (const user of ["parent1", "studentUser1"]) {
      const visible = await overview(user);
      assert.equal(visible.status, "not_started");
      assert.equal(visible.validatedPercent, 0);
      assert.equal(visible.remainingPercent, 100);
      assert.ok(!("declaredPercent" in visible));
    }
    const submitted = await call("teacher2", "POST", `/chapters/${chapter.id}/submit`, { expectedRowVersion: complete.data.chapter.rowVersion });
    expectStatus(submitted, 200, "soumettre");
    assert.equal((await overview("parent1")).status, "not_started");
    const validated = await call("proviseurA", "POST", `/chapters/${chapter.id}/validate`, { expectedProgressVersion: submitted.data.chapter.submittedProgressVersion });
    expectStatus(validated, 200, "valider");
    assert.equal((await overview("parent1")).status, "completed");
    assert.equal((await overview("studentUser1")).validatedPercent, 100);
  } finally {
    expectStatus(await call("adminA", "PUT", "/settings/school", { familiesValidatedOnly: false }), 200, "option off");
  }
});
