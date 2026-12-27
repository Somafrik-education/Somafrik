"use strict";

/**
 * PEDAGO-PROGRESSION-01 / PR 3 — notifications de progression pédagogique.
 *
 * Aucun nouveau système : l'infrastructure Communications C4 existante est réutilisée.
 *
 * - Production : `enqueuePedagoNotification` écrit dans `communication_event_outbox`, dans la
 *   transaction même de la mutation pédagogique (rollback de la mutation ⇒ aucun événement).
 *   `event_key` = `notification_key` stable du socle (#1228) ; ON CONFLICT DO NOTHING ⇒ aucun
 *   doublon au rejeu.
 * - Distribution : `pedagoNotificationSpec` est appelé par `processOneEvent` (worker C4) au
 *   moment du traitement. Il relit l'état réel et réapplique les droits du module, par les
 *   fonctions mêmes de l'API (`buildActor`, `familyAuthority`, `authorizeCourse`,
 *   `isAssignedTeacher`, `resolveStudentClassWindow`). Un refus ⇒ destinataire exclu.
 * - Texte : messages courts en français, avec clé de message et paramètres (`metadata`) pour la
 *   traduction. Aucune note interne ni motif. Le Push reste générique (`pushSafeCopy`).
 */

const store = require("../db/pedagogicalProgressPgStore");
const access = require("./pedagogicalProgressAccess");
const { PROGRESS, VALIDATION } = require("./pedagogicalProgressRbacPolicy");
const { getSchoolPolicyEventsBySchoolId, mapDispatcherEventToLotI } = require("./schoolNotificationPolicy");
const { PEDAGO_NAVIGATION_VIEWS, pedagoRecipientNavigation } = require("./pedagogicalProgressNotificationNav");

/** Type d'événement du journal pédagogique → type d'événement C4. */
const PEDAGO_EVENT_TO_OUTBOX = Object.freeze({
  chapter_started: "pedagogy.chapter.started",
  chapter_completed: "pedagogy.chapter.completed",
  submitted: "pedagogy.progress.submitted",
  validated: "pedagogy.progress.validated",
  correction_requested: "pedagogy.progress.correction_requested",
  chapter_reopened: "pedagogy.chapter.reopened",
});

const PEDAGO_OUTBOX_EVENT_TYPES = Object.freeze(Object.values(PEDAGO_EVENT_TO_OUTBOX));
const SOURCE_ENTITY_TYPE = "pedago_chapter";
const { NAVIGATION_TYPE } = require("./pedagogicalProgressNotificationNav");

/** Messages (fr) : clé stable pour la traduction, texte court sans donnée personnelle d'élève. */
const MESSAGES = Object.freeze({
  "pedagogy.chapter.started": {
    key: "pedago.notification.chapterStarted",
    title: () => "Nouveau chapitre commencé",
    body: (p) => `${p.subjectName} — ${p.className} : le chapitre « ${p.chapterTitle} » a commencé le ${p.date}.`,
  },
  "pedagogy.chapter.completed": {
    key: "pedago.notification.chapterCompleted",
    title: () => "Chapitre terminé",
    body: (p) => `${p.subjectName} — ${p.className} : le chapitre « ${p.chapterTitle} » est terminé. `
      + "Progression déclarée par l'enseignant : 100 % (déclaration, distincte d'une validation).",
  },
  "pedagogy.progress.submitted": {
    key: "pedago.notification.progressSubmitted",
    title: () => "Progression soumise pour validation",
    body: (p) => `${p.subjectName} — ${p.className} : la progression du chapitre « ${p.chapterTitle} » est soumise pour validation.`,
  },
  "pedagogy.progress.validated": {
    key: "pedago.notification.progressValidated",
    title: () => "Progression validée",
    body: (p) => `${p.subjectName} — ${p.className} : la progression du chapitre « ${p.chapterTitle} » est validée${p.percent === null ? "" : ` (${p.percent} %)`}.`,
  },
  "pedagogy.progress.correction_requested": {
    key: "pedago.notification.correctionRequested",
    title: () => "Correction demandée",
    body: (p) => `${p.subjectName} — ${p.className} : une correction est demandée sur la progression du chapitre « ${p.chapterTitle} ».`,
  },
  "pedagogy.chapter.reopened": {
    key: "pedago.notification.chapterReopened",
    title: () => "Chapitre rouvert",
    body: (p) => `${p.subjectName} — ${p.className} : le chapitre « ${p.chapterTitle} » a été rouvert.`,
  },
});

function isPedagoOutboxEventType(eventType) {
  return PEDAGO_OUTBOX_EVENT_TYPES.includes(String(eventType ?? "").trim());
}

function frenchDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
  return match ? `${match[3]}/${match[2]}/${match[1]}` : "";
}

function same(a, b) {
  return String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
}

// ---------------------------------------------------------------------------
// Production (transaction de la mutation pédagogique)
// ---------------------------------------------------------------------------

/**
 * Enregistre l'événement de notification dans la transaction de la mutation. Renvoie `true`
 * si une ligne a été créée, `false` si l'événement existait déjà (clé stable) ou ne notifie pas.
 */
async function enqueuePedagoNotification(tx, {
  schoolId,
  actorUserId,
  pedagoEvent,
  chapter,
  program,
  course,
  extra = {},
}) {
  const eventType = PEDAGO_EVENT_TO_OUTBOX[pedagoEvent?.eventType];
  const eventKey = String(pedagoEvent?.notificationKey ?? "").trim();
  if (!eventType || !eventKey) return false;
  const payload = {
    pedagoEventId: pedagoEvent.id,
    pedagoEventType: pedagoEvent.eventType,
    chapterId: chapter.id,
    programId: program.id,
    schoolCourseId: course.id,
    classId: course.class_id,
    subjectId: course.subject_id,
    academicYearId: course.academic_year_id,
    cycle: chapter.cycle,
    occurredOn: pedagoEvent.occurredOn,
    // Libellés figés (historique), jamais de note interne ni de motif.
    chapterTitle: chapter.title,
    subjectName: course.subject_name,
    className: course.class_name,
    ...extra,
  };
  const row = await tx.one(
    `INSERT INTO communication_event_outbox (
       event_key, event_type, school_id, actor_user_id, source_entity_type, source_entity_id,
       occurred_at, payload, status, available_at
     ) VALUES ($1, $2, $3::uuid, $4::uuid, $5, $6::uuid, NOW(), $7::jsonb, 'pending', NOW())
     ON CONFLICT (event_key) DO NOTHING
     RETURNING id::text AS id`,
    [eventKey, eventType, schoolId, actorUserId ?? null, SOURCE_ENTITY_TYPE, chapter.id, JSON.stringify(payload)],
  );
  return Boolean(row?.id);
}

// ---------------------------------------------------------------------------
// Distribution (worker C4)
// ---------------------------------------------------------------------------

/**
 * Lecture dans la transaction du worker, avec les méthodes canoniques du dépôt PostgreSQL
 * (autorité Parent / Élève, rôles vivants, fiche enseignant) disponibles sur `rootRepository`.
 */
function pedagoDb(tx) {
  const root = tx?.rootRepository ?? null;
  const facade = Object.create(root);
  facade.one = (sql, params) => tx.one(sql, params);
  facade.all = (sql, params) => tx.all(sql, params);
  facade.query = (sql, params) => tx.query(sql, params);
  return facade;
}

function parsePayload(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return {};
}

function suppressed(reason) {
  return { title: "", body: "", navigationTarget: {}, metadata: { suppressed: reason }, recipients: [], suppressed: reason };
}

/** Catégories ayant au moins un canal ouvert dans la politique établissement (IN_APP / PUSH). */
function openCategories(policyEvents, lotI) {
  const block = policyEvents?.[lotI] ?? {};
  const result = new Set();
  for (const category of block.allowedRecipients ?? []) {
    const rule = block[category] ?? {};
    if (rule.IN_APP !== false || rule.PUSH !== false) result.add(category);
  }
  return result;
}

async function activeSchoolUserIds(db, schoolId) {
  const rows = await db.all(
    `SELECT DISTINCT u.id::text AS user_id
       FROM users u
       JOIN user_roles ur
         ON ur.user_id = u.id AND ur.school_id = u.school_id
        AND ur.status = 'active' AND ur.revoked_at IS NULL
      WHERE u.school_id = $1::uuid
        AND COALESCE(lower(btrim(u.status)), 'active') = 'active'`,
    [schoolId],
  );
  return rows.map((row) => row.user_id);
}

/** Acteurs des comptes candidats ; un rôle plateforme ou un compte sans rôle est écarté. */
function createActorLoader(db, ctx) {
  const cache = new Map();
  const permissionCache = new Map();
  return async (userId) => {
    const key = String(userId).toLowerCase();
    if (!cache.has(key)) {
      cache.set(key, access.buildActor(db, {
        userId: key,
        schoolId: ctx.schoolId,
        schoolCode: ctx.schoolCode,
        permissionCache,
      }).catch(() => null));
    }
    return cache.get(key);
  };
}

async function courseAuthority(db, actor, course, token) {
  try {
    const result = await access.authorizeCourse(db, actor, course, token);
    return result.authority;
  } catch {
    return null;
  }
}

/** Élèves inscrits dans la classe de l'événement, période vérifiable en cours (accès « full »). */
async function eligibleStudentIds(db, ctx) {
  const rows = await db.all(
    `SELECT DISTINCT e.student_id::text AS student_id
       FROM enrollments e
      WHERE e.school_id = $1::uuid AND e.class_id = $2::uuid AND e.academic_year_id = $3::uuid`,
    [ctx.schoolId, ctx.classId, ctx.academicYearId],
  );
  const eligible = [];
  for (const row of rows) {
    try {
      const window = await access.resolveStudentClassWindow(db, ctx.schoolId, row.student_id, ctx.academicYearId);
      if (window.access === "full" && same(window.classId, ctx.classId)) eligible.push(row.student_id);
    } catch {
      // Aucune période de présence vérifiable : exclu.
    }
  }
  return eligible;
}

async function resolveFamilyRecipients(db, ctx, categories, loadActor, add) {
  if (!categories.has("PARENT") && !categories.has("STUDENT")) return;
  const students = await eligibleStudentIds(db, ctx);
  if (!students.length) return;

  if (categories.has("PARENT")) {
    // Candidats larges (aucun filtre de statut) : l'autorité canonique tranche ensuite.
    const rows = await db.all(
      `SELECT DISTINCT u.id::text AS user_id, r.student_id::text AS student_id
         FROM contact_relations r
         JOIN contacts c ON c.id = r.contact_id AND c.school_id = r.school_id
         JOIN users u ON u.id = c.user_id AND u.school_id = r.school_id
        WHERE r.school_id = $1::uuid AND r.student_id = ANY($2::uuid[])
          AND COALESCE(lower(btrim(u.status)), 'active') = 'active'`,
      [ctx.schoolId, students],
    );
    const byUser = new Map();
    for (const row of rows) {
      const list = byUser.get(row.user_id) ?? [];
      list.push(row.student_id);
      byUser.set(row.user_id, list);
    }
    for (const [userId, studentIds] of byUser) {
      const actor = await loadActor(userId);
      if (!actor) continue;
      const holders = actor.holders(PROGRESS.READ);
      const concerned = [];
      for (const studentId of studentIds) {
        if (await access.familyAuthority(db, actor, studentId, holders) === "parent") concerned.push(studentId);
      }
      // Un parent de plusieurs enfants de la classe : une seule notification, enfants indiqués.
      if (concerned.length) add(userId, "parent", { studentIds: concerned.sort() });
    }
  }

  if (categories.has("STUDENT")) {
    const rows = await db.all(
      `SELECT DISTINCT u.id::text AS user_id, st.id::text AS student_id
         FROM students st
         JOIN users u ON u.school_id = st.school_id
          AND (st.user_id = u.id OR (st.user_id IS NULL AND u.user_code = st.student_code))
        WHERE st.school_id = $1::uuid AND st.id = ANY($2::uuid[])
          AND COALESCE(lower(btrim(u.status)), 'active') = 'active'`,
      [ctx.schoolId, students],
    );
    for (const row of rows) {
      const actor = await loadActor(row.user_id);
      if (!actor) continue;
      if (await access.familyAuthority(db, actor, row.student_id, actor.holders(PROGRESS.READ)) === "student") {
        add(row.user_id, "student", { studentIds: [row.student_id] });
      }
    }
  }
}

/** Personnel : enseignants affectés au cours (droit de lecture) et/ou valideurs habilités. */
async function resolveStaffRecipients(db, ctx, categories, loadActor, add, { validators, assignedTeachers, userIds = [] }) {
  if (!categories.has("TEACHER") && !categories.has("SCHOOL_ADMIN")) return;
  const kindOf = (authority) => (authority === "teacher" ? "teacher" : "school_admin");
  const allowedKind = (kind) => categories.has(kind === "teacher" ? "TEACHER" : "SCHOOL_ADMIN");
  for (const userId of await activeSchoolUserIds(db, ctx.schoolId)) {
    const actor = await loadActor(userId);
    if (!actor) continue;
    const assigned = await access.isAssignedTeacher(db, actor, ctx.course);
    if (validators) {
      const authority = await courseAuthority(db, actor, ctx.course, VALIDATION.CREATE);
      // Même règle que la décision : auto-validation interdite sauf paramétrage de la classe.
      const selfBlocked = !ctx.classSettings.selfValidationAllowed
        && (assigned || same(ctx.submittedBy, userId));
      if (authority && !selfBlocked && allowedKind(kindOf(authority))) {
        add(userId, kindOf(authority), { role: "validator" });
        continue;
      }
    }
    const concerned = (assignedTeachers && assigned) || userIds.some((id) => same(id, userId));
    if (!concerned) continue;
    const authority = await courseAuthority(db, actor, ctx.course, PROGRESS.READ);
    if (authority && allowedKind(kindOf(authority))) add(userId, kindOf(authority), { role: "teacher" });
  }
}

/**
 * Spécification C4 d'un événement pédagogique : titre, texte, cible, destinataires.
 * Fail-closed : module désactivé, chapitre archivé, état devenu incohérent ⇒ aucun destinataire
 * (l'événement est marqué traité et ne sera jamais distribué, même après réactivation).
 */
async function pedagoNotificationSpec(tx, event) {
  const eventType = String(event.event_type ?? "");
  const message = MESSAGES[eventType];
  if (!message) throw new Error(`Type d'événement pédagogique non supporté: ${eventType}`);
  const payload = parsePayload(event.payload);
  const schoolId = String(event.school_id).toLowerCase();
  const db = pedagoDb(tx);

  const schoolSettings = await store.readSchoolSettings(db, schoolId);
  const classSettings = payload.classId ? await store.readClassSettings(db, schoolId, payload.classId) : null;
  if (!schoolSettings.enabled || !classSettings?.enabled) return suppressed("module_disabled");
  const chapter = await store.readChapter(db, schoolId, payload.chapterId);
  if (!chapter || chapter.archivedAt) return suppressed("chapter_unavailable");
  const program = await store.readProgram(db, schoolId, chapter.programId);
  if (!program || program.status !== "active" || !same(program.id, payload.programId)) return suppressed("program_unavailable");
  const course = await store.readCourse(db, schoolId, program.schoolCourseId);
  if (!course || !same(course.class_id, payload.classId)) return suppressed("course_unavailable");
  const school = await db.one("SELECT COALESCE(login_code, school_code) AS code FROM schools WHERE id = $1::uuid", [schoolId]);

  const lotI = mapDispatcherEventToLotI(eventType);
  const categories = openCategories(await getSchoolPolicyEventsBySchoolId(db, schoolId), lotI);
  const ctx = {
    schoolId,
    schoolCode: school?.code ?? null,
    classId: course.class_id,
    academicYearId: program.academicYearId,
    course,
    classSettings,
    submittedBy: payload.submittedBy ?? null,
  };
  const loadActor = createActorLoader(db, ctx);
  const actorUserId = String(event.actor_user_id ?? "").toLowerCase();
  const recipients = new Map();
  const add = (userId, kind, context = {}) => {
    const id = String(userId ?? "").toLowerCase();
    if (!id || id === actorUserId) return;
    const existing = recipients.get(id);
    if (existing) {
      // Un même compte (ex. parent et personnel) : un seul destinataire, contextes réunis.
      const kinds = [...new Set([...(existing.context.kinds ?? []), kind])];
      const studentIds = [...new Set([...(existing.context.studentIds ?? []), ...(context.studentIds ?? [])])].sort();
      existing.context = { ...existing.context, ...context, kinds, ...(studentIds.length ? { studentIds } : {}) };
      return;
    }
    recipients.set(id, { userId: id, kind, context: { ...context, kinds: [kind] } });
  };

  const familyAllowed = !schoolSettings.familiesValidatedOnly;
  const sameCycle = Number(chapter.cycle) === Number(payload.cycle);
  switch (eventType) {
    case "pedagogy.chapter.started":
      // Mode « validée uniquement » : le démarrage est une information déclarée ⇒ supprimée.
      if (familyAllowed) await resolveFamilyRecipients(db, ctx, categories, loadActor, add);
      break;
    case "pedagogy.chapter.completed":
      // Fin périmée (réouverture avant distribution) ou mode « validée uniquement » ⇒ supprimée.
      if (familyAllowed && sameCycle && chapter.teachingStatus === "completed") {
        await resolveFamilyRecipients(db, ctx, categories, loadActor, add);
      }
      break;
    case "pedagogy.progress.submitted":
      // Soumission invalidée ou décidée avant distribution ⇒ plus rien à valider.
      if (sameCycle && chapter.validationStatus === "pending") {
        await resolveStaffRecipients(db, ctx, categories, loadActor, add, { validators: true });
      }
      break;
    case "pedagogy.progress.validated":
      await resolveStaffRecipients(db, ctx, categories, loadActor, add, {
        assignedTeachers: true,
        userIds: [payload.submittedBy].filter(Boolean),
      });
      // Familles : option établissement, désactivée par défaut (politique Lot I).
      if (sameCycle && chapter.validatedPercent !== null) {
        await resolveFamilyRecipients(db, ctx, categories, loadActor, add);
      }
      break;
    case "pedagogy.progress.correction_requested":
      await resolveStaffRecipients(db, ctx, categories, loadActor, add, {
        assignedTeachers: true,
        userIds: [payload.submittedBy].filter(Boolean),
      });
      break;
    case "pedagogy.chapter.reopened":
      // Pertinent pour les enseignants du cours ; pour les valideurs seulement si une
      // validation ou une soumission a été révoquée.
      await resolveStaffRecipients(db, ctx, categories, loadActor, add, {
        assignedTeachers: true,
        validators: Boolean(payload.previousValidated || payload.submissionInvalidated),
      });
      break;
    default:
      break;
  }

  const params = {
    subjectName: payload.subjectName ?? course.subject_name,
    className: payload.className ?? course.class_name,
    chapterTitle: payload.chapterTitle ?? chapter.title,
    date: frenchDate(payload.occurredOn),
    percent: eventType === "pedagogy.progress.validated" ? (payload.validatedPercent ?? null) : null,
  };
  return {
    title: message.title(params),
    body: message.body(params),
    navigationTarget: {
      type: NAVIGATION_TYPE,
      chapterId: chapter.id,
      programId: program.id,
      schoolCourseId: course.id,
      classId: course.class_id,
    },
    metadata: {
      messageKey: message.key,
      messageParams: params,
      chapterId: chapter.id,
      programId: program.id,
      schoolCourseId: course.id,
      classId: course.class_id,
      academicYearId: program.academicYearId,
      cycle: payload.cycle ?? null,
      occurredOn: payload.occurredOn ?? null,
    },
    recipients: [...recipients.values()],
  };
}

// ---------------------------------------------------------------------------
// Réautorisation après distribution (lecture interne et Push avant envoi)
// ---------------------------------------------------------------------------

const FAMILY_EVENT_TYPES = new Set(["pedagogy.chapter.started", "pedagogy.chapter.completed"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidOf(value) {
  const id = String(value ?? "").trim().toLowerCase();
  return UUID.test(id) ? id : null;
}

/**
 * Revérifie, au moment où elle est servie, qu'une notification pédagogique reste accessible à
 * son destinataire, par les fonctions mêmes de l'API (`buildActor`, `authorizeCourse`,
 * `authorizeStudent`) et l'état réel du module. Une notification est un pointeur, jamais un droit.
 *
 * `rows` : lignes C4 `{ id, event_type, navigation_target, recipient_context }` d'un même
 * destinataire. Renvoie `Map<id, { allowed, context }>` : `context` = contexte réduit aux seuls
 * accès encore valides (enfants encore rattachés, rôle encore détenu). Toute erreur ⇒ refus.
 */
async function reauthorizePedagoRecipients(tx, { schoolId, userId }, rows) {
  const decisions = new Map();
  const pedagoRows = (rows ?? []).filter((row) => isPedagoOutboxEventType(row?.event_type));
  if (!pedagoRows.length) return decisions;
  const school = uuidOf(schoolId);
  const user = uuidOf(userId);
  const deny = (row) => decisions.set(String(row.id), { allowed: false, context: {} });
  if (!school || !user || !tx?.rootRepository) {
    for (const row of pedagoRows) deny(row);
    return decisions;
  }
  const db = pedagoDb(tx);
  const memo = new Map();
  const cached = (key, load) => {
    if (!memo.has(key)) memo.set(key, Promise.resolve().then(load).catch(() => null));
    return memo.get(key);
  };
  const schoolSettings = await cached("school", () => store.readSchoolSettings(db, school));
  const actor = await cached("actor", async () => {
    const code = await db.one("SELECT COALESCE(login_code, school_code) AS code FROM schools WHERE id = $1::uuid", [school]);
    return access.buildActor(db, { userId: user, schoolId: school, schoolCode: code?.code ?? null });
  });

  for (const row of pedagoRows) {
    try {
      const target = parsePayload(row.navigation_target);
      const context = parsePayload(row.recipient_context);
      const chapterId = uuidOf(target.chapterId);
      const classId = uuidOf(target.classId);
      const courseId = uuidOf(target.schoolCourseId);
      if (!actor || !schoolSettings?.enabled || !chapterId || !classId || !courseId) {
        deny(row);
        continue;
      }
      const classSettings = await cached(`class:${classId}`, () => store.readClassSettings(db, school, classId));
      const chapter = await cached(`chapter:${chapterId}`, () => store.readChapter(db, school, chapterId));
      const course = await cached(`course:${courseId}`, () => store.readCourse(db, school, courseId));
      if (!classSettings?.enabled || !chapter || chapter.archivedAt || !course || !same(course.class_id, classId)) {
        deny(row);
        continue;
      }
      const kinds = Array.isArray(context.kinds) ? context.kinds.map(String) : [];
      const kept = { kinds: [] };

      // Personnel : rôle encore détenu sur le cours (valideur ou lecture avec affectation).
      if (context.role === "validator" || context.role === "teacher") {
        const token = context.role === "validator" ? VALIDATION.CREATE : PROGRESS.READ;
        const authority = await cached(`course-auth:${courseId}:${token}`, () => courseAuthority(db, actor, course, token));
        if (authority) {
          kept.role = context.role;
          kept.kinds.push(...kinds.filter((kind) => kind === "teacher" || kind === "school_admin"));
        }
      }

      // Famille : mode « validée uniquement » puis rattachement canonique de chaque enfant.
      const familyKinds = kinds.filter((kind) => kind === "parent" || kind === "student");
      const familyBlocked = schoolSettings.familiesValidatedOnly && FAMILY_EVENT_TYPES.has(String(row.event_type));
      if (familyKinds.length && !familyBlocked) {
        const studentIds = [];
        for (const studentId of (Array.isArray(context.studentIds) ? context.studentIds : []).map(uuidOf).filter(Boolean)) {
          const authority = await cached(`student:${studentId}`, async () => {
            // L’autorité HTTP générale privilégie le personnel ; ici seule l’autorité familiale
            // qui a justifié la distribution peut conserver le droit au destinataire.
            const student = await db.one(
              "SELECT id::text AS id FROM students WHERE id = $1::uuid AND school_id = $2::uuid LIMIT 1",
              [studentId, actor.schoolId],
            );
            if (!student?.id) return null;
            return access.familyAuthority(db, actor, studentId, actor.holders(PROGRESS.READ));
          });
          if (familyKinds.includes(authority)) studentIds.push(studentId);
        }
        if (studentIds.length) {
          kept.studentIds = [...new Set(studentIds)].sort();
          const authorities = new Set();
          for (const id of kept.studentIds) authorities.add(await cached(`student:${id}`, () => null));
          kept.kinds.push(...familyKinds.filter((kind) => authorities.has(kind)));
        }
      }
      kept.kinds = [...new Set(kept.kinds)];
      const allowed = Boolean(kept.role) || Boolean(kept.studentIds?.length);
      decisions.set(String(row.id), allowed ? { allowed: true, context: kept } : { allowed: false, context: {} });
    } catch {
      deny(row);
    }
  }
  return decisions;
}

module.exports = {
  reauthorizePedagoRecipients,
  PEDAGO_NAVIGATION_VIEWS,
  pedagoRecipientNavigation,
  PEDAGO_EVENT_TO_OUTBOX,
  PEDAGO_OUTBOX_EVENT_TYPES,
  NAVIGATION_TYPE,
  MESSAGES,
  isPedagoOutboxEventType,
  enqueuePedagoNotification,
  pedagoNotificationSpec,
};
