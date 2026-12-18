"use strict";

/**
 * Lot R4 (RED) — contrat des producteurs de notifications.
 *
 * Objectif : geler la matrice des types de notifications et interdire qu'un
 * producteur déclarant une ressource ouvrable sorte avec une cible vide.
 *
 * Deux garde-fous complémentaires :
 *  1. tout évènement déclaré « ouvrable » doit affecter une `navigationTarget`
 *     non vide dans `eventSpec()` ;
 *  2. tout évènement traité par `eventSpec()` doit être déclaré dans la matrice,
 *     de sorte qu'un futur producteur ne puisse pas être livré sans décision
 *     explicite sur son ouverture.
 *
 * État actuel (develop@7bcca23a) : `planning.timetable.changed` et
 * `planning.teacher.replacement` affectent `navigationTarget = {}`. Le premier
 * garde-fou échoue donc aujourd'hui, par conception.
 */

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { LOT_I_EVENTS, mapDispatcherEventToLotI } = require("./schoolNotificationPolicy");

const ROOT = path.resolve(__dirname, "../..");
const SERVICE = path.join(ROOT, "backend/lib/communicationsNotificationsService.js");

/**
 * Matrice gelée. `openable: true` signifie « la notification désigne une
 * ressource métier consultable » et impose donc une cible de navigation.
 * `targetType` fige le discriminant attendu côté client.
 */
const NOTIFICATION_CONTRACT = Object.freeze({
  "communication.message.created": { openable: true, targetType: "conversation", requiredKeys: ["conversationId"] },
  "communication.announcement.published": { openable: true, targetType: "announcement", requiredKeys: ["announcementId"] },
  "attendance.student.absent": { openable: true, targetType: "attendance", requiredKeys: ["studentId", "attendanceId"] },
  "attendance.student.late": { openable: true, targetType: "attendance", requiredKeys: ["studentId", "attendanceId"] },
  "pedagogy.grade.published": { openable: true, targetType: "grade", requiredKeys: ["studentId", "gradeId"] },
  "pedagogy.report_card.published": { openable: true, targetType: "report_card", requiredKeys: ["studentId", "reportCardId"] },
  "finance.payment.recorded": { openable: true, targetType: "payment", requiredKeys: ["studentId", "paymentId"] },
  "finance.payment.due": { openable: true, targetType: "finance_obligation", requiredKeys: ["studentId", "obligationId"] },
  "planning.timetable.changed": { openable: true, targetType: "timetable", requiredKeys: ["weeklySlotId", "classId"] },
  "planning.teacher.replacement": { openable: true, targetType: "teacher_replacement", requiredKeys: ["replacementId", "classId", "occurrenceDate"] },
  // PEDAGO-PROGRESSION-01 / PR 3 : cible produite par pedagoNotificationSpec() (vérifiée par
  // pedagogicalProgressNotifications.test.js), branche eventSpec() par isPedagoOutboxEventType().
  "pedagogy.chapter.started": { openable: true, targetType: "pedagogical_progress", requiredKeys: ["chapterId", "programId", "schoolCourseId", "classId"] },
  "pedagogy.chapter.completed": { openable: true, targetType: "pedagogical_progress", requiredKeys: ["chapterId", "programId", "schoolCourseId", "classId"] },
  "pedagogy.progress.submitted": { openable: true, targetType: "pedagogical_progress", requiredKeys: ["chapterId", "programId", "schoolCourseId", "classId"] },
  "pedagogy.progress.validated": { openable: true, targetType: "pedagogical_progress", requiredKeys: ["chapterId", "programId", "schoolCourseId", "classId"] },
  "pedagogy.progress.correction_requested": { openable: true, targetType: "pedagogical_progress", requiredKeys: ["chapterId", "programId", "schoolCourseId", "classId"] },
  "pedagogy.chapter.reopened": { openable: true, targetType: "pedagogical_progress", requiredKeys: ["chapterId", "programId", "schoolCourseId", "classId"] },
});

function serviceSource() {
  return fs.readFileSync(SERVICE, "utf8");
}

/** Corps de `eventSpec()`, seule zone où les cibles de navigation sont décidées. */
function eventSpecBody(source) {
  const start = source.indexOf("async function eventSpec(");
  assert.ok(start >= 0, "eventSpec() introuvable dans le service");
  const end = source.indexOf("\nasync function ", start + 1);
  return source.slice(start, end > 0 ? end : undefined);
}

/**
 * Découpe `eventSpec()` par branche `eventType === "..."` et retourne, pour
 * chaque type, la dernière affectation de `navigationTarget` de sa branche.
 */
function navigationAssignmentsByEventType(body) {
  const markers = [...body.matchAll(/eventType === "([^"]+)"/g)];
  const assignments = new Map();
  for (const [index, marker] of markers.entries()) {
    const from = marker.index;
    const to = index + 1 < markers.length ? markers[index + 1].index : body.length;
    const branch = body.slice(from, to);
    const found = [...branch.matchAll(/navigationTarget = ([\s\S]*?);\n/g)];
    assignments.set(marker[1], found.length ? found.at(-1)[1].trim() : null);
  }
  return assignments;
}

test("RED-N7-01 — tout évènement ouvrable affecte une cible de navigation non vide", () => {
  const assignments = navigationAssignmentsByEventType(eventSpecBody(serviceSource()));
  const offenders = [];
  for (const [eventType, contract] of Object.entries(NOTIFICATION_CONTRACT)) {
    if (!contract.openable) continue;
    const assigned = assignments.get(eventType);
    if (assigned === undefined) continue; // couvert par RED-N7-03
    if (assigned === null || assigned === "{}") {
      offenders.push(`${eventType} -> ${assigned === null ? "aucune affectation" : "{}"}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `producteurs déclarant une ressource ouvrable mais sortant sans cible : ${offenders.join(" | ")}`,
  );
});

/**
 * PEDAGO-PROGRESSION-01 / PR 3 — les évènements pédagogiques sont délégués par eventSpec()
 * à pedagoNotificationSpec() : la cible est lue dans ce module (une seule affectation pour les six).
 */
const PEDAGO_MODULE = path.join(ROOT, "backend/lib/pedagogicalProgressNotifications.js");
// Le discriminant est déclaré une seule fois, dans le module de navigation par destinataire.
const PEDAGO_NAV_MODULE = path.join(ROOT, "backend/lib/pedagogicalProgressNotificationNav.js");
function pedagoNavigationAssignments() {
  const source = fs.readFileSync(PEDAGO_MODULE, "utf8");
  const navSource = fs.readFileSync(PEDAGO_NAV_MODULE, "utf8");
  const imported = /NAVIGATION_TYPE[^;]*require\("\.\/pedagogicalProgressNotificationNav"\)/.test(source);
  const navigationType = /const NAVIGATION_TYPE = "([^"]+)"/.exec(imported ? navSource : source)?.[1];
  const block = /navigationTarget: (\{[\s\S]*?\}),\n/.exec(source.slice(source.indexOf("async function pedagoNotificationSpec(")))?.[1] ?? null;
  const assigned = block && navigationType ? block.replace("type: NAVIGATION_TYPE", `type: "${navigationType}"`) : null;
  const types = [...source.matchAll(/: "(pedagogy\.(?:chapter|progress)\.[a-z_]+)"/g)].map((m) => m[1]);
  return new Map(types.map((type) => [type, assigned]));
}

test("RED-N7-02 — la cible d'un évènement ouvrable porte son discriminant et ses identifiants", () => {
  const assignments = new Map([
    ...navigationAssignmentsByEventType(eventSpecBody(serviceSource())),
    ...pedagoNavigationAssignments(),
  ]);
  const offenders = [];
  for (const [eventType, contract] of Object.entries(NOTIFICATION_CONTRACT)) {
    if (!contract.openable) continue;
    const assigned = assignments.get(eventType);
    if (!assigned || assigned === "{}") {
      offenders.push(`${eventType} : cible vide`);
      continue;
    }
    if (!assigned.includes(`type: "${contract.targetType}"`)) {
      offenders.push(`${eventType} : discriminant « ${contract.targetType} » absent`);
    }
    for (const key of contract.requiredKeys) {
      if (!assigned.includes(`${key}:`)) offenders.push(`${eventType} : clé « ${key} » absente de la cible`);
    }
  }
  assert.deepEqual(offenders, [], `cibles incomplètes : ${offenders.join(" | ")}`);
});

test("RED-N7-03 — aucun producteur ne peut être livré hors de la matrice gelée", () => {
  const assignments = navigationAssignmentsByEventType(eventSpecBody(serviceSource()));
  const undeclared = [...assignments.keys()].filter((eventType) => !(eventType in NOTIFICATION_CONTRACT));
  assert.deepEqual(
    undeclared,
    [],
    `évènements traités par eventSpec() mais absents de la matrice : ${undeclared.join(", ")}`,
  );
});

test("RED-N7-04 — la matrice couvre les 15 évènements Lot I", () => {
  const mapped = Object.keys(NOTIFICATION_CONTRACT)
    .map((eventType) => mapDispatcherEventToLotI(eventType))
    .filter(Boolean);
  const missing = LOT_I_EVENTS.filter((event) => !mapped.includes(event));
  assert.deepEqual(missing, [], `évènements Lot I absents de la matrice de navigation : ${missing.join(", ")}`);
});

test("RED-N7-05 — les discriminants de cible restent uniques et stables", () => {
  const byType = new Map();
  for (const [eventType, contract] of Object.entries(NOTIFICATION_CONTRACT)) {
    if (!contract.openable) continue;
    const bucket = byType.get(contract.targetType) ?? [];
    bucket.push(eventType);
    byType.set(contract.targetType, bucket);
  }
  // `attendance` est volontairement partagé par absence et retard : même écran cible.
  // `pedagogical_progress` est partagé par les six évènements de progression : même module,
  // l'écran est choisi par le rôle du destinataire (contrat PR 2 / PR 3).
  const SHARED = new Set(["attendance", "pedagogical_progress"]);
  const shared = [...byType.entries()].filter(([type, events]) => events.length > 1 && !SHARED.has(type));
  assert.deepEqual(
    shared.map(([type]) => type),
    [],
    "deux évènements distincts ne doivent pas réutiliser le même discriminant de cible",
  );
});
