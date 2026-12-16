"use strict";

/**
 * PEDAGO-PROGRESSION-01 / PR 3 — notifications pédagogiques sur PostgreSQL réel.
 *
 * Chaîne C4 complète, sans nouveau système : mutation pédagogique → `communication_event_outbox`
 * (même transaction) → `drainOutbox` (worker C4) → `communication_notifications` /
 * `notification_recipients` → `dispatchProcessedEvents` (Push par un client enregistreur ;
 * aucun Push réel n'est envoyé).
 *
 * Couvre : écriture transactionnelle, rollback, idempotence, deux établissements, parent lié /
 * non lié / plusieurs enfants, révocation avant distribution, compte désactivé, préférences,
 * module désactivé (sans fuite à la réactivation), mode « validée uniquement », réouverture et
 * nouveau cycle, rejeu du worker, rôles plateforme refusés, réception interne.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createPostgresRepository } = require("../db/repositoryFactory");
const fixtures = require("./pedagogicalProgressPgFixtures");
const access = require("./pedagogicalProgressAccess");
const { createPedagogicalProgressService } = require("./pedagogicalProgressService");
const { drainOutbox, list: listNotifications } = require("./communicationsNotificationsService");
const { dispatchProcessedEvents } = require("./communicationsDispatcher");
const { enqueuePedagoNotification } = require("./pedagogicalProgressNotifications");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const skip = DATABASE_URL ? false : "DATABASE_URL absent";
const IT_DATABASE = "somafrik_pedago_notifications_it";
const { USERS, LOGIN_A, LOGIN_B } = fixtures;
const PLATFORM_IN_A = "bbbbbbbb-bbbb-4bbb-8bbb-000000000099";
const quiet = { error(...a) { if (process.env.PP_DEBUG) console.error(...a); }, info() {}, warn() {} };

let repo = null;
let pool = null;
let fx = null;
let service = null;
let store = null;
const actors = {};
let previousActivation;

async function actorOf(name, schoolCode = LOGIN_A) {
  const schoolId = schoolCode === LOGIN_A ? fx.schoolA : fx.schoolB;
  return access.buildActor(repo, { userId: USERS[name], schoolId, schoolCode });
}

const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const all = async (sql, params) => (await pool.query(sql, params)).rows;

async function outboxRows(eventKey) {
  return all("SELECT id, status, event_type, payload FROM communication_event_outbox WHERE event_key = $1", [eventKey]);
}

async function recipientsOf(eventKey) {
  const rows = await all(
    `SELECT r.user_id::text AS user_id, r.recipient_context
       FROM communication_notifications n
       JOIN notification_recipients r ON r.notification_id = n.id
      WHERE n.event_key = $1
      ORDER BY r.user_id`,
    [eventKey],
  );
  return rows.map((row) => ({ userId: row.user_id, context: row.recipient_context }));
}

async function notificationCount(eventKey) {
  return Number((await one("SELECT count(*)::int AS n FROM communication_notifications WHERE event_key = $1", [eventKey])).n);
}

function ids(recipients) {
  return recipients.map((r) => r.userId).sort();
}

function sortIds(list) {
  return [...list].map((id) => String(id).toLowerCase()).sort();
}

async function drain() {
  return drainOutbox(store, { limit: 100, logger: quiet });
}

let programCount = 0;
/** Programme neuf sur un cours (un seul programme actif par cours : archive le précédent). */
async function freshChapter(title, { courseId = fx.courseMathA1, actorName = "teacher1" } = {}) {
  const actor = actors[actorName];
  let programId = (await one(
    "SELECT id::text AS id FROM pedago_programs WHERE school_course_id = $1 AND status = 'active'",
    [courseId],
  ))?.id;
  if (!programId) {
    programCount += 1;
    const created = await service.createProgram(actor, courseId, { weightingMethod: "equal" });
    programId = created.program?.id ?? created.programId ?? created.program?.programId;
    if (!programId) {
      programId = (await one("SELECT id::text AS id FROM pedago_programs WHERE school_course_id = $1 AND status = 'active'", [courseId])).id;
    }
  }
  const added = await service.addChapter(actor, programId, { title });
  return added.chapterId;
}

async function chapterRow(chapterId) {
  return one(
    `SELECT row_version, progress_version, submitted_progress_version, cycle, teaching_status, validation_status
       FROM pedago_chapters WHERE id = $1`,
    [chapterId],
  );
}

async function act(actorName, action, chapterId, body = {}) {
  const row = await chapterRow(chapterId);
  const payload = { ...body };
  if (["start", "progress", "complete", "submit", "reopen"].includes(action)) payload.expectedRowVersion = row.row_version;
  if (["validate", "request_correction"].includes(action)) payload.expectedProgressVersion = row.submitted_progress_version;
  return service.transition(actors[actorName], action, chapterId, payload);
}

function keyOf(result, eventType) {
  const event = result.events.find((e) => e.eventType === eventType);
  assert.ok(event?.notificationKey, `clé de notification pour ${eventType}`);
  return event.notificationKey;
}

before(async () => {
  if (skip) return;
  previousActivation = process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION;
  const url = await fixtures.resetIsolatedDatabase(DATABASE_URL, IT_DATABASE);
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  process.env.SOMAFRIK_DB_REQUIRED = "true";
  repo = createPostgresRepository(url);
  await repo.init();
  pool = new Pool({ connectionString: url });
  fx = await fixtures.seedPedagogicalProgress(pool);
  await fixtures.seedPedagogicalGrants(pool);
  store = repo.getClientsStore();

  // Parent 1 a aussi S3 dans la 6e A (deux enfants dans la même classe).
  const c1 = await one("SELECT id FROM contacts WHERE user_id = $1", [USERS.parent1]);
  await pool.query(
    `INSERT INTO contact_relations (school_id, country_id, relation_type, contact_id, student_id, status)
     VALUES ($1, $2, 'parent', $3, $4, 'active')`,
    [fx.schoolA, fx.country, c1.id, fx.students.s3],
  );
  // Compte de l'établissement A porteur d'un rôle plateforme : jamais destinataire.
  await pool.query(
    `INSERT INTO users (id, school_id, user_code, first_name, last_name, email, role, status, must_change_password)
     VALUES ($1, $2, 'PP-PLAT-A', 'Plat', 'Forme', 'plat-a@pp.test', 'Super Administrateur Somafrik', 'active', FALSE)`,
    [PLATFORM_IN_A, fx.schoolA],
  );
  await pool.query("INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1, $2, 'SUPER_ADMIN', 'active')", [PLATFORM_IN_A, fx.schoolA]);
  await pool.query("INSERT INTO user_roles (user_id, school_id, role_key, status) VALUES ($1, $2, 'PROVISEUR', 'active')", [PLATFORM_IN_A, fx.schoolA]);

  // Déclencheur d'échec contrôlé (rollback) : l'audit final de la transition échoue sur demande.
  await pool.query("CREATE TABLE pp_fail_audit (action TEXT PRIMARY KEY)");
  await pool.query(`
    CREATE FUNCTION pp_fail_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pp_fail_audit WHERE action = NEW.action) THEN
        RAISE EXCEPTION 'pp_fail_audit: échec simulé %', NEW.action;
      END IF;
      RETURN NEW;
    END $$`);
  await pool.query("CREATE TRIGGER pp_fail_audit_trg BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION pp_fail_audit_fn()");

  process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION = "allowed";
  service = createPedagogicalProgressService({ repository: repo });
  for (const name of ["adminA", "proviseurA", "teacher1", "teacher2", "teacherDirector"]) actors[name] = await actorOf(name);
  actors.adminB = await actorOf("adminB", LOGIN_B);
  actors.teacherB = await actorOf("teacherB", LOGIN_B);
  await service.updateSchoolSettings(actors.adminA, { enabled: true });
  await service.updateClassSettings(actors.adminA, fx.classA1, { enabled: true });
  await service.updateSchoolSettings(actors.adminB, { enabled: true });
  await service.updateClassSettings(actors.adminB, fx.classB1, { enabled: true });
  // Le verrou d'activation reste fermé hors de la phase de paramétrage du banc.
  if (previousActivation === undefined) delete process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION;
  else process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION = previousActivation;
  await drain(); // aucun événement de paramétrage n'est notifiable
});

after(async () => {
  if (previousActivation === undefined) delete process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION;
  else process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION = previousActivation;
  await pool?.end();
  await repo?.close?.();
});

test("PR3-PG-01 : outbox écrite dans la transaction de la mutation, rien pour les mutations non notifiables", { skip }, async () => {
  const before = Number((await one("SELECT count(*)::int AS n FROM communication_event_outbox")).n);
  const chapterId = await freshChapter("Nombres entiers");
  // Création de programme / ajout de chapitre : aucun événement de notification.
  assert.equal(Number((await one("SELECT count(*)::int AS n FROM communication_event_outbox")).n), before);
  const started = await act("teacher1", "start", chapterId);
  const key = keyOf(started, "chapter_started");
  assert.equal(key, `pedagogy.chapter.started:${chapterId}:1`);
  const rows = await outboxRows(key);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "pending");
  assert.equal(rows[0].event_type, "pedagogy.chapter.started");
  // L'événement immuable du journal et l'outbox partagent la même clé.
  const journal = await one("SELECT notification_key FROM pedago_progress_events WHERE id = $1", [rows[0].payload.pedagoEventId]);
  assert.equal(journal.notification_key, key);
  // Aucune note interne / motif dans le payload.
  assert.equal(JSON.stringify(rows[0].payload).includes("internalNote"), false);

  // Changement de pourcentage : aucune notification.
  const countBefore = Number((await one("SELECT count(*)::int AS n FROM communication_event_outbox")).n);
  await act("teacher1", "progress", chapterId, { percent: 40 });
  await act("teacher1", "progress", chapterId, { percent: 60 });
  assert.equal(Number((await one("SELECT count(*)::int AS n FROM communication_event_outbox")).n), countBefore);
});

test("PR3-PG-02 : rollback de la mutation ⇒ aucun événement de notification", { skip }, async () => {
  const chapterId = await freshChapter("Fractions (rollback)");
  await pool.query("INSERT INTO pp_fail_audit (action) VALUES ('PEDAGO_PROGRESS_CHAPTER_START')");
  try {
    await assert.rejects(() => act("teacher1", "start", chapterId), /pp_fail_audit/);
  } finally {
    await pool.query("DELETE FROM pp_fail_audit");
  }
  assert.equal((await outboxRows(`pedagogy.chapter.started:${chapterId}:1`)).length, 0);
  assert.equal((await chapterRow(chapterId)).teaching_status, "not_started");
  assert.equal(Number((await one("SELECT count(*)::int AS n FROM pedago_progress_events WHERE chapter_id = $1 AND event_type = 'chapter_started'", [chapterId])).n), 0);
  // La même mutation, rejouée sans échec, produit exactement un événement.
  await act("teacher1", "start", chapterId);
  assert.equal((await outboxRows(`pedagogy.chapter.started:${chapterId}:1`)).length, 1);
});

test("PR3-PG-03 : destinataires du démarrage — parents liés (un par événement, enfants indiqués), élève, exclusions", { skip }, async () => {
  await drain();
  const chapterId = await freshChapter("Géométrie plane");
  const key = keyOf(await act("teacher1", "start", chapterId), "chapter_started");
  await drain();
  const recipients = await recipientsOf(key);
  assert.deepEqual(ids(recipients), sortIds([USERS.parent1, USERS.parent2, USERS.studentUser1]));
  const byId = Object.fromEntries(recipients.map((r) => [r.userId, r.context]));
  // Parent de deux enfants de la même classe : UNE notification, deux enfants indiqués.
  assert.deepEqual(byId[USERS.parent1].studentIds, sortIds([fx.students.s1, fx.students.s3]));
  assert.deepEqual(byId[USERS.parent1].kinds, ["parent"]);
  assert.deepEqual(byId[USERS.parent2].studentIds, [fx.students.s3]);
  assert.deepEqual(byId[USERS.studentUser1].kinds, ["student"]);
  // Exclus : parent 3 (S4 transféré, période close), parent 5 (transfert sans preuve), personnel,
  // auteur (enseignant 1), comptes plateforme, établissement B.
  for (const excluded of [USERS.parent3, USERS.parent5, USERS.teacher1, USERS.adminA, USERS.proviseurA, USERS.superAdmin, USERS.countryAdmin, PLATFORM_IN_A, USERS.adminB, USERS.teacherB]) {
    assert.equal(ids(recipients).includes(excluded), false, `exclu : ${excluded}`);
  }
  const notification = await one("SELECT title, body, navigation_target, metadata FROM communication_notifications WHERE event_key = $1", [key]);
  assert.equal(notification.title, "Nouveau chapitre commencé");
  assert.match(notification.body, /^Mathématiques — 6e A : le chapitre « Géométrie plane » a commencé le \d{2}\/\d{2}\/\d{4}\.$/);
  assert.deepEqual(notification.navigation_target, {
    type: "pedagogical_progress",
    chapterId,
    programId: notification.navigation_target.programId,
    schoolCourseId: fx.courseMathA1,
    classId: fx.classA1,
  });
  assert.equal(notification.metadata.messageKey, "pedago.notification.chapterStarted");
});

test("PR3-PG-04 : fin, soumission, validation (familles désactivée par défaut), correction, réouverture, nouveau cycle", { skip }, async () => {
  await drain();
  const chapterId = await freshChapter("Proportionnalité");
  await act("teacher1", "start", chapterId);
  const completedKey = keyOf(await act("teacher1", "complete", chapterId), "chapter_completed");
  assert.equal(completedKey, `pedagogy.chapter.completed:${chapterId}:1`);
  await drain();
  const completed = await recipientsOf(completedKey);
  assert.deepEqual(ids(completed), sortIds([USERS.parent1, USERS.parent2, USERS.studentUser1]));
  const completedNotif = await one("SELECT title, body FROM communication_notifications WHERE event_key = $1", [completedKey]);
  assert.equal(completedNotif.title, "Chapitre terminé");
  assert.match(completedNotif.body, /100 % \(déclaration, distincte d'une validation\)/);

  // Soumission : valideurs habilités (Proviseur, enseignant-directeur non affecté), jamais l'auteur.
  const submittedKey = keyOf(await act("teacher1", "submit", chapterId), "submitted");
  assert.match(submittedKey, /^pedagogy\.progress\.submitted:/);
  await drain();
  const submitted = await recipientsOf(submittedKey);
  assert.deepEqual(ids(submitted), sortIds([USERS.proviseurA, USERS.teacherDirector]));
  for (const r of submitted) assert.equal(r.context.role, "validator");
  assert.equal(ids(submitted).includes(PLATFORM_IN_A), false, "rôle plateforme refusé même avec un rôle d'établissement");

  // Validation : l'enseignant est notifié ; les familles NON (option désactivée par défaut).
  const validatedKey = keyOf(await act("proviseurA", "validate", chapterId), "validated");
  await drain();
  assert.deepEqual(ids(await recipientsOf(validatedKey)), [USERS.teacher1]);

  // Réouverture motivée : enseignant auteur exclu, valideurs notifiés (validation révoquée).
  const reopened = await act("teacher1", "reopen", chapterId, { reason: "Évaluation à reprendre", percent: 50 });
  const reopenedKey = keyOf(reopened, "chapter_reopened");
  assert.equal(reopened.chapter.cycle, 2);
  await drain();
  assert.deepEqual(ids(await recipientsOf(reopenedKey)), sortIds([USERS.proviseurA, USERS.teacherDirector]));
  const reopenedNotif = await one("SELECT body, metadata FROM communication_notifications WHERE event_key = $1", [reopenedKey]);
  assert.equal(reopenedNotif.body.includes("Évaluation à reprendre"), false, "aucun motif dans la notification");
  assert.equal(JSON.stringify(reopenedNotif.metadata).includes("Évaluation à reprendre"), false);
  // Aucun nouveau « démarrage » pour le cycle 2.
  assert.equal((await outboxRows(`pedagogy.chapter.started:${chapterId}:2`)).length, 0);

  // Nouveau cycle : la fin du cycle 2 a sa propre clé et notifie de nouveau.
  const completed2 = keyOf(await act("teacher1", "complete", chapterId), "chapter_completed");
  assert.equal(completed2, `pedagogy.chapter.completed:${chapterId}:2`);
  await drain();
  assert.deepEqual(ids(await recipientsOf(completed2)), sortIds([USERS.parent1, USERS.parent2, USERS.studentUser1]));
  assert.equal(await notificationCount(completedKey), 1, "la notification du cycle 1 n'est pas dupliquée");

  // Demande de correction : l'enseignant soumetteur, sans le motif.
  await act("teacher1", "submit", chapterId);
  await drain();
  const correctionKey = keyOf(await act("proviseurA", "request_correction", chapterId, { reason: "Note interne confidentielle" }), "correction_requested");
  await drain();
  assert.deepEqual(ids(await recipientsOf(correctionKey)), [USERS.teacher1]);
  const correction = await one("SELECT title, body, metadata FROM communication_notifications WHERE event_key = $1", [correctionKey]);
  assert.equal(correction.title, "Correction demandée");
  assert.equal(`${correction.body} ${JSON.stringify(correction.metadata)}`.includes("confidentielle"), false);
});

test("PR3-PG-05 : validation aux familles seulement si l'établissement l'active (politique Lot I)", { skip }, async () => {
  await drain();
  await pool.query(
    `INSERT INTO school_notification_settings (school_id, event_key, recipient_category, channel, enabled)
     VALUES ($1, 'PEDAGO_PROGRESS_VALIDATED', 'PARENT', 'IN_APP', TRUE), ($1, 'PEDAGO_PROGRESS_VALIDATED', 'PARENT', 'PUSH', TRUE)`,
    [fx.schoolA],
  );
  try {
    const chapterId = await freshChapter("Statistiques");
    await act("teacher1", "start", chapterId);
    await act("teacher1", "complete", chapterId);
    await act("teacher1", "submit", chapterId);
    const key = keyOf(await act("proviseurA", "validate", chapterId), "validated");
    await drain();
    const recipients = await recipientsOf(key);
    // Parents activés ; élève toujours désactivé (non configuré) ; enseignant notifié.
    assert.deepEqual(ids(recipients), sortIds([USERS.teacher1, USERS.parent1, USERS.parent2]));
    const notif = await one("SELECT body FROM communication_notifications WHERE event_key = $1", [key]);
    assert.match(notif.body, /est validée \(100 %\)\.$/);
  } finally {
    await pool.query("DELETE FROM school_notification_settings WHERE school_id = $1 AND event_key = 'PEDAGO_PROGRESS_VALIDATED'", [fx.schoolA]);
  }
  // L'EMAIL n'est pas un canal autorisé pour la pédagogie (contrainte PostgreSQL).
  await assert.rejects(
    () => pool.query(
      `INSERT INTO school_notification_settings (school_id, event_key, recipient_category, channel, enabled)
       VALUES ($1, 'PEDAGO_CHAPTER_STARTED', 'PARENT', 'EMAIL', TRUE)`,
      [fx.schoolA],
    ),
    /school_notification_settings_pedago_channel_chk/,
  );
});

test("PR3-PG-06 : idempotence — rejeu client, double production, rejeu du worker et reprise après crash", { skip }, async () => {
  await drain();
  const chapterId = await freshChapter("Équations");
  const clientMutationId = "aaaaaaaa-aaaa-4aaa-8aaa-000000000301";
  const row = await chapterRow(chapterId);
  const first = await service.transition(actors.teacher1, "start", chapterId, { expectedRowVersion: row.row_version, clientMutationId });
  const replay = await service.transition(actors.teacher1, "start", chapterId, { expectedRowVersion: row.row_version, clientMutationId });
  assert.equal(replay.replayed, true);
  const key = keyOf(first, "chapter_started");
  assert.equal((await outboxRows(key)).length, 1, "rejeu client : un seul événement");

  // Double production directe (même clé stable) : ON CONFLICT DO NOTHING.
  const client = await pool.connect();
  try {
    const tx = { one: async (sql, params) => (await client.query(sql, params)).rows[0] };
    const inserted = await enqueuePedagoNotification(tx, {
      schoolId: fx.schoolA,
      actorUserId: USERS.teacher1,
      pedagoEvent: { id: first.eventId, eventType: "chapter_started", notificationKey: key, occurredOn: "2026-12-16" },
      chapter: { id: chapterId, cycle: 1, title: "Équations" },
      program: { id: "00000000-0000-4000-8000-000000000000" },
      course: { id: fx.courseMathA1, class_id: fx.classA1 },
    });
    assert.equal(inserted, false);
  } finally {
    client.release();
  }
  assert.equal((await outboxRows(key)).length, 1);

  await drain();
  const firstRecipients = await recipientsOf(key);
  assert.equal(firstRecipients.length, 3);
  // Rejeu du worker : événement remis en attente puis retraité ⇒ ni doublon de notification ni de destinataire.
  await pool.query("UPDATE communication_event_outbox SET status = 'pending', processed_at = NULL WHERE event_key = $1", [key]);
  await drain();
  assert.equal(await notificationCount(key), 1);
  assert.deepEqual(await recipientsOf(key), firstRecipients);
  // Crash du worker pendant le traitement : réservation périmée reprise.
  await pool.query(
    "UPDATE communication_event_outbox SET status = 'processing', claimed_at = NOW() - interval '10 minutes', processed_at = NULL WHERE event_key = $1",
    [key],
  );
  await drain();
  assert.equal((await outboxRows(key))[0].status, "processed");
  assert.equal(await notificationCount(key), 1);
  assert.deepEqual(await recipientsOf(key), firstRecipients);
});

test("PR3-PG-07 : relation révoquée et compte désactivé avant distribution ⇒ exclus", { skip }, async () => {
  await drain();
  const chapterId = await freshChapter("Aires et périmètres");
  const key = keyOf(await act("teacher1", "start", chapterId), "chapter_started");
  const c2 = await one("SELECT id FROM contacts WHERE user_id = $1", [USERS.parent2]);
  await pool.query("UPDATE contact_relations SET status = 'revoked' WHERE contact_id = $1 AND student_id = $2", [c2.id, fx.students.s3]);
  await pool.query("UPDATE users SET status = 'disabled' WHERE id = $1", [USERS.studentUser1]);
  try {
    await drain();
    const recipients = await recipientsOf(key);
    assert.deepEqual(ids(recipients), [USERS.parent1]);
  } finally {
    await pool.query("UPDATE contact_relations SET status = 'active' WHERE contact_id = $1 AND student_id = $2", [c2.id, fx.students.s3]);
    await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [USERS.studentUser1]);
  }
});

test("PR3-PG-08 : module désactivé avant distribution ⇒ suspendu, aucune fuite à la réactivation", { skip }, async () => {
  await drain();
  const chapterId = await freshChapter("Symétrie");
  const key = keyOf(await act("teacher1", "start", chapterId), "chapter_started");
  const settings = await one("SELECT row_version FROM pedago_class_settings WHERE class_id = $1", [fx.classA1]);
  await service.updateClassSettings(actors.adminA, fx.classA1, { enabled: false, expectedRowVersion: settings.row_version });
  await drain();
  assert.equal((await outboxRows(key))[0].status, "processed");
  assert.equal(await notificationCount(key), 0);
  // Réactivation : l'événement suspendu n'est jamais distribué.
  process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION = "allowed";
  try {
    const again = await one("SELECT row_version FROM pedago_class_settings WHERE class_id = $1", [fx.classA1]);
    await service.updateClassSettings(actors.adminA, fx.classA1, { enabled: true, expectedRowVersion: again.row_version });
  } finally {
    if (previousActivation === undefined) delete process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION;
    else process.env.SOMAFRIK_PEDAGO_PROGRESS_ACTIVATION = previousActivation;
  }
  await drain();
  assert.equal(await notificationCount(key), 0);
});

test("PR3-PG-09 : mode « validée uniquement » ⇒ démarrage et fin supprimés pour les familles", { skip }, async () => {
  await drain();
  await service.updateSchoolSettings(actors.adminA, { familiesValidatedOnly: true });
  try {
    const chapterId = await freshChapter("Théorème de Thalès");
    const startedKey = keyOf(await act("teacher1", "start", chapterId), "chapter_started");
    const completedKey = keyOf(await act("teacher1", "complete", chapterId), "chapter_completed");
    await drain();
    assert.equal(await notificationCount(startedKey), 0);
    assert.equal(await notificationCount(completedKey), 0);
    assert.equal((await outboxRows(startedKey))[0].status, "processed");
    // Le personnel reste notifié des étapes de validation.
    const submittedKey = keyOf(await act("teacher1", "submit", chapterId), "submitted");
    await drain();
    assert.deepEqual(ids(await recipientsOf(submittedKey)), sortIds([USERS.proviseurA, USERS.teacherDirector]));
  } finally {
    await service.updateSchoolSettings(actors.adminA, { familiesValidatedOnly: false });
  }
});

test("PR3-PG-10 : fin périmée (réouverture avant distribution) et soumission décidée ⇒ supprimées", { skip }, async () => {
  await drain();
  const chapterId = await freshChapter("Pythagore");
  await act("teacher1", "start", chapterId);
  await drain();
  const completedKey = keyOf(await act("teacher1", "complete", chapterId), "chapter_completed");
  const submittedKey = keyOf(await act("teacher1", "submit", chapterId), "submitted");
  await act("proviseurA", "validate", chapterId);
  await act("teacher1", "reopen", chapterId, { reason: "Reprise", percent: 30 });
  await drain();
  assert.equal(await notificationCount(completedKey), 0, "fin du cycle 1 périmée");
  assert.equal(await notificationCount(submittedKey), 0, "soumission déjà décidée");
});

test("PR3-PG-11 : préférences utilisateur, Push générique sans destinataire réel, aucun EMAIL, réception interne", { skip }, async () => {
  await drain();
  await pool.query(
    `INSERT INTO mobile_push_devices (user_id, school_id, expo_push_token, platform, backend_environment, app_profile)
     VALUES ($1, $3, 'ExponentPushToken[pp-test-parent1]', 'android', 'preproduction', 'preproduction'),
            ($2, $3, 'ExponentPushToken[pp-test-parent2]', 'android', 'preproduction', 'preproduction')`,
    [USERS.parent1, USERS.parent2, fx.schoolA],
  );
  await pool.query(
    `INSERT INTO user_communication_preferences (user_id, school_id, channel, enabled)
     VALUES ($1, $2, 'PUSH', FALSE), ($3, $2, 'IN_APP', FALSE)`,
    [USERS.parent2, fx.schoolA, USERS.studentUser1],
  );
  try {
    const chapterId = await freshChapter("Vecteurs");
    const key = keyOf(await act("teacher1", "start", chapterId), "chapter_started");
    const processed = await drain();
    const sent = [];
    await dispatchProcessedEvents({
      store,
      repository: repo,
      processed,
      pushStore: repo.getMobilePushStore(),
      pushClient: {
        async sendToTokens(tokens, message) {
          sent.push({ tokens: [...tokens], title: message.title, body: message.body, data: message.data });
          return { sent: tokens.length };
        },
      },
      mailer: { async sendMail() { throw new Error("aucun e-mail attendu"); } },
      env: { NODE_ENV: "test", APP_ENV: "preproduction" },
      logger: quiet,
    });
    // Parent 2 a coupé le Push : seul le parent 1 reçoit un Push (texte générique, écran verrouillé).
    assert.deepEqual(sent.map((s) => s.tokens).flat(), ["ExponentPushToken[pp-test-parent1]"]);
    assert.equal(sent[0].title, "Somafrik");
    assert.equal(/Vecteurs|Mathématiques|6e A/.test(`${sent[0].title} ${sent[0].body}`), false, "aucun détail scolaire sur l'écran verrouillé");
    assert.equal(sent[0].data.type, "pedagogical_progress");
    assert.equal(sent[0].data.chapterId, chapterId);
    const deliveries = await all(
      `SELECT channel, user_id::text AS user_id FROM communication_channel_deliveries WHERE event_key = $1 ORDER BY channel, user_id`,
      [key],
    );
    assert.equal(deliveries.some((d) => d.channel === "EMAIL"), false, "aucun EMAIL pour la pédagogie");

    // Réception interne : parent 1 voit la notification avec ses deux enfants ; l'élève a coupé l'interne.
    const parentPrincipal = { sub: USERS.parent1, role: "Parent", roleKeys: ["PARENT"], schoolCode: LOGIN_A };
    const parentList = await listNotifications(store, parentPrincipal, {});
    const item = parentList.items.find((n) => n.navigationTarget?.chapterId === chapterId);
    assert.ok(item, "notification interne reçue par le parent");
    assert.deepEqual(sortIds(item.concernedStudentIds), sortIds([fx.students.s1, fx.students.s3]));
    const studentPrincipal = { sub: USERS.studentUser1, role: "Élève / Étudiant", roleKeys: ["STUDENT"], schoolCode: LOGIN_A };
    const studentList = await listNotifications(store, studentPrincipal, {});
    assert.equal(studentList.items.some((n) => n.navigationTarget?.chapterId === chapterId), false);
    // Parent 2 (Push coupé) garde l'interne, sans les enfants d'un autre parent.
    const parent2List = await listNotifications(store, { sub: USERS.parent2, role: "Parent", roleKeys: ["PARENT"], schoolCode: LOGIN_A }, {});
    const item2 = parent2List.items.find((n) => n.navigationTarget?.chapterId === chapterId);
    assert.deepEqual(item2.concernedStudentIds, [fx.students.s3]);
  } finally {
    await pool.query("DELETE FROM user_communication_preferences WHERE school_id = $1", [fx.schoolA]);
  }
});

test("PR3-PG-12 : deux établissements isolés", { skip }, async () => {
  await drain();
  const chapterId = await freshChapter("Algèbre B", { courseId: fx.courseMathB1, actorName: "teacherB" });
  const startedKey = keyOf(await act("teacherB", "start", chapterId), "chapter_started");
  await act("teacherB", "progress", chapterId, { percent: 50 });
  const submittedKey = keyOf(await act("teacherB", "submit", chapterId), "submitted");
  await drain();
  const outbox = await outboxRows(startedKey);
  assert.equal(outbox.length, 1);
  const schoolOf = await one("SELECT school_id::text AS school_id FROM communication_event_outbox WHERE event_key = $1", [startedKey]);
  assert.equal(schoolOf.school_id, fx.schoolB);
  // Aucun élève ni valideur dans B : aucun destinataire, et jamais un compte de A.
  assert.equal(await notificationCount(startedKey), 0);
  assert.equal(await notificationCount(submittedKey), 0);
  const leaked = await one(
    `SELECT count(*)::int AS n
       FROM notification_recipients r
       JOIN communication_notifications n ON n.id = r.notification_id
       JOIN users u ON u.id = r.user_id
      WHERE n.event_type LIKE 'pedagogy.%' AND (u.school_id IS DISTINCT FROM n.school_id)`,
  );
  assert.equal(Number(leaked.n), 0, "aucun destinataire d'un autre établissement");
  const platform = await one(
    `SELECT count(*)::int AS n
       FROM notification_recipients r
       JOIN communication_notifications n ON n.id = r.notification_id
      WHERE n.event_type LIKE 'pedagogy.%' AND r.user_id = ANY($1::uuid[])`,
    [[USERS.superAdmin, USERS.countryAdmin, PLATFORM_IN_A]],
  );
  assert.equal(Number(platform.n), 0, "Superadmin / Admin Pays jamais destinataires");
});
