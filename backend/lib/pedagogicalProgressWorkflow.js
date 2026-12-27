"use strict";

/**
 * PEDAGO-PROGRESSION-01 — règles de transition d'un chapitre (fonctions pures).
 *
 * État pédagogique (teachingStatus) : not_started → in_progress → completed (→ in_progress par
 * réouverture motivée). État de validation (validationStatus), distinct : none → pending →
 * validated | correction_requested.
 *
 * Invariants :
 * - un chapitre qui porte des sous-chapitres n'a pas de progression propre ;
 * - une soumission porte sur une version exacte (progressVersion) ; toute modification de la
 *   progression après soumission invalide la soumission (événement explicite) ;
 * - une progression validée n'est jamais écrasée silencieusement : la baisser sous la valeur
 *   validée exige une réouverture motivée, qui révoque la validation (décision immuable) ;
 * - la validation fige la valeur soumise, et exige la version soumise.
 *
 * Identifiants de notification préparés (aucun envoi ici, PR 3) :
 * - début / fin : par chapitre et cycle pédagogique ;
 * - soumission, validation, correction, réouverture : propres à l'événement.
 */

const PERCENT_MAX_IN_PROGRESS = 99;
const TEXT_LIMIT = 4000;

const PEDAGO_ERROR = Object.freeze({
  INVALID_INPUT: "PEDAGO_INVALID_INPUT",
  INVALID_TRANSITION: "PEDAGO_INVALID_TRANSITION",
  HAS_SUBCHAPTERS: "PEDAGO_CHAPTER_HAS_SUBCHAPTERS",
  VALIDATED_PROTECTED: "PEDAGO_VALIDATED_PROGRESS_PROTECTED",
  VERSION_CONFLICT: "PEDAGO_VERSION_CONFLICT",
  VERSION_REQUIRED: "PEDAGO_EXPECTED_VERSION_REQUIRED",
  SUBMISSION_OUTDATED: "PEDAGO_SUBMISSION_OUTDATED",
  NOTHING_TO_SUBMIT: "PEDAGO_NOTHING_TO_SUBMIT",
  SELF_VALIDATION: "PEDAGO_SELF_VALIDATION_FORBIDDEN",
  MODULE_DISABLED: "PEDAGO_MODULE_DISABLED",
  READ_ONLY: "PEDAGO_READ_ONLY",
  NOT_FOUND: "PEDAGO_NOT_FOUND",
  FORBIDDEN: "PEDAGO_FORBIDDEN",
  PLATFORM_DENIED: "PEDAGO_PLATFORM_DENIED",
  FAMILY_ACCESS_DENIED: "PEDAGO_FAMILY_ACCESS_DENIED",
  ENGINE_UNAVAILABLE: "PEDAGO_ENGINE_UNAVAILABLE",
  MUTATION_REPLAY_MISMATCH: "PEDAGO_MUTATION_REPLAY_MISMATCH",
});

function createHttpError(statusCode, message, code, details) {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  if (details) error.details = details;
  return error;
}

const invalid = (message) => createHttpError(400, message, PEDAGO_ERROR.INVALID_INPUT);
const illegal = (message) => createHttpError(409, message, PEDAGO_ERROR.INVALID_TRANSITION);

function readPercent(value, { max = 100, label = "Le pourcentage" } = {}) {
  if (value === null || value === undefined || value === "") throw invalid(`${label} est obligatoire.`);
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw invalid(`${label} doit être un entier compris entre 0 et ${max}.`);
  }
  return number;
}

function readOptionalText(value, label) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw invalid(`${label} doit être un texte.`);
  const trimmed = value.trim();
  if (trimmed.length > TEXT_LIMIT) throw invalid(`${label} dépasse ${TEXT_LIMIT} caractères.`);
  return trimmed || null;
}

function readReason(value, label = "Le motif") {
  const text = readOptionalText(value, label);
  if (!text) throw invalid(`${label} est obligatoire.`);
  return text;
}

function readExpectedVersion(value, label = "expectedRowVersion") {
  if (value === null || value === undefined || value === "") {
    throw createHttpError(400, `Version attendue requise (${label}).`, PEDAGO_ERROR.VERSION_REQUIRED);
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw invalid(`${label} invalide.`);
  return number;
}

function assertExpectedVersion(current, expected, label = "expectedRowVersion", currentState) {
  if (Number(current) !== Number(expected)) {
    throw createHttpError(
      409,
      "La donnée a été modifiée entre-temps. Rechargez puis recommencez.",
      PEDAGO_ERROR.VERSION_CONFLICT,
      { field: label, expected: Number(expected), current: Number(current), ...(currentState ? { current_state: currentState } : {}) },
    );
  }
}

function readOccurredOn(value, today) {
  if (value === undefined || value === null || value === "") return today;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
    throw invalid("Date pédagogique invalide (AAAA-MM-JJ).");
  }
  if (text > today) throw invalid("La date pédagogique ne peut pas être dans le futur.");
  return text;
}

function startedKey(chapterId, cycle) {
  return `pedagogy.chapter.started:${chapterId}:${cycle}`;
}

function completedKey(chapterId, cycle) {
  return `pedagogy.chapter.completed:${chapterId}:${cycle}`;
}

function perEventKey(kind, eventId) {
  return `pedagogy.${kind}:${eventId}`;
}

function assertLeafWritable(chapter, { hasActiveChildren }) {
  if (chapter.archivedAt) throw createHttpError(409, "Chapitre archivé : lecture seule.", PEDAGO_ERROR.READ_ONLY);
  if (hasActiveChildren) {
    throw createHttpError(
      409,
      "Ce chapitre contient des sous-chapitres : sa progression est calculée à partir de ceux-ci.",
      PEDAGO_ERROR.HAS_SUBCHAPTERS,
    );
  }
}

/** Remise à zéro de la soumission en cours (la soumission ne porte plus sur la progression actuelle). */
function submissionReset() {
  return {
    submittedProgressVersion: null,
    submittedPercent: null,
    submittedAt: null,
    submittedBy: null,
  };
}

/**
 * Prépare une transition de progression. Ne lit ni n'écrit rien : renvoie le patch du chapitre,
 * les événements à journaliser (dans l'ordre) et l'éventuelle décision de validation.
 */
function planProgressTransition(action, chapter, input = {}, context = {}) {
  const today = context.today;
  const now = context.now;
  const eventId = context.eventId;
  const extraEventId = context.extraEventId;
  const actorUserId = context.actorUserId;
  if (!today || !now || !eventId) throw new Error("planProgressTransition: contexte incomplet");

  const occurredOn = readOccurredOn(input.occurredOn, today);
  const events = [];
  let patch = {};
  let decision = null;

  const invalidatePendingIfNeeded = (base) => {
    if (chapter.validationStatus !== "pending") return base;
    events.push({
      id: extraEventId,
      eventType: "submission_invalidated",
      visibility: "internal",
      internalNote: "Soumission invalidée : la progression a été modifiée après soumission.",
      details: {
        submittedProgressVersion: chapter.submittedProgressVersion,
        submittedPercent: chapter.submittedPercent,
      },
    });
    return { ...base, validationStatus: "none", ...submissionReset() };
  };

  switch (action) {
    case "start": {
      assertLeafWritable(chapter, context);
      if (chapter.teachingStatus !== "not_started") throw illegal("Ce chapitre a déjà commencé.");
      const percent = input.percent === undefined || input.percent === null
        ? 0
        : readPercent(input.percent, { max: PERCENT_MAX_IN_PROGRESS });
      patch = {
        teachingStatus: "in_progress",
        declaredPercent: percent,
        actualStartDate: occurredOn,
        progressVersion: chapter.progressVersion + 1,
        coveredTopics: readOptionalText(input.coveredTopics, "Les notions abordées"),
        publicNote: readOptionalText(input.publicNote, "L'observation"),
      };
      events.push({
        id: eventId,
        eventType: "chapter_started",
        visibility: "public",
        notificationKey: startedKey(chapter.id, chapter.cycle),
      });
      break;
    }
    case "progress": {
      assertLeafWritable(chapter, context);
      if (chapter.teachingStatus !== "in_progress") {
        throw illegal(chapter.teachingStatus === "completed"
          ? "Chapitre terminé : une réouverture motivée est nécessaire pour le modifier."
          : "Démarrez le chapitre avant de déclarer sa progression.");
      }
      if (input.percent !== undefined && input.percent !== null && Number(input.percent) === 100) {
        throw illegal("Pour déclarer 100 %, terminez le chapitre.");
      }
      const percent = readPercent(input.percent, { max: PERCENT_MAX_IN_PROGRESS });
      if (chapter.validatedPercent !== null && chapter.validatedPercent !== undefined && percent < chapter.validatedPercent) {
        throw createHttpError(
          409,
          `La progression validée (${chapter.validatedPercent} %) ne peut pas être abaissée sans réouverture motivée.`,
          PEDAGO_ERROR.VALIDATED_PROTECTED,
        );
      }
      const base = {
        declaredPercent: percent,
        progressVersion: chapter.progressVersion + 1,
        coveredTopics: readOptionalText(input.coveredTopics, "Les notions abordées"),
        publicNote: readOptionalText(input.publicNote, "L'observation"),
      };
      patch = invalidatePendingIfNeeded(base);
      if (chapter.validationStatus === "validated") patch.validationStatus = "none";
      events.unshift({
        id: eventId,
        eventType: "progress_declared",
        visibility: "public",
        previousDeclaredPercent: chapter.declaredPercent,
      });
      break;
    }
    case "complete": {
      assertLeafWritable(chapter, context);
      if (chapter.teachingStatus !== "in_progress") {
        throw illegal(chapter.teachingStatus === "completed"
          ? "Ce chapitre est déjà terminé."
          : "Démarrez le chapitre avant de le terminer.");
      }
      const base = {
        teachingStatus: "completed",
        declaredPercent: 100,
        actualEndDate: occurredOn < (chapter.actualStartDate ?? occurredOn) ? chapter.actualStartDate : occurredOn,
        progressVersion: chapter.progressVersion + 1,
        coveredTopics: readOptionalText(input.coveredTopics, "Les notions abordées"),
        publicNote: readOptionalText(input.publicNote, "L'observation"),
      };
      patch = invalidatePendingIfNeeded(base);
      if (chapter.validationStatus === "validated") patch.validationStatus = "none";
      events.unshift({
        id: eventId,
        eventType: "chapter_completed",
        visibility: "public",
        previousDeclaredPercent: chapter.declaredPercent,
        notificationKey: completedKey(chapter.id, chapter.cycle),
      });
      break;
    }
    case "submit": {
      assertLeafWritable(chapter, context);
      if (chapter.teachingStatus === "not_started") throw illegal("Un chapitre non commencé ne peut pas être soumis.");
      if (!["none", "correction_requested"].includes(chapter.validationStatus)) {
        throw illegal(chapter.validationStatus === "pending"
          ? "Cette progression est déjà en attente de validation."
          : "Cette progression est déjà validée.");
      }
      const alreadyValidated = chapter.validatedPercent ?? -1;
      if (chapter.declaredPercent <= alreadyValidated || chapter.declaredPercent === 0) {
        throw createHttpError(409, "Aucune nouvelle progression à soumettre.", PEDAGO_ERROR.NOTHING_TO_SUBMIT);
      }
      patch = {
        validationStatus: "pending",
        submittedProgressVersion: chapter.progressVersion,
        submittedPercent: chapter.declaredPercent,
        submittedAt: now,
        submittedBy: actorUserId,
      };
      events.push({
        id: eventId,
        eventType: "submitted",
        visibility: "internal",
        notificationKey: perEventKey("progress.submitted", eventId),
        details: { submittedPercent: chapter.declaredPercent },
      });
      break;
    }
    case "validate": {
      if (chapter.archivedAt) throw createHttpError(409, "Chapitre archivé : lecture seule.", PEDAGO_ERROR.READ_ONLY);
      if (chapter.validationStatus !== "pending") throw illegal("Aucune progression en attente de validation.");
      const expected = readExpectedVersion(input.expectedProgressVersion, "expectedProgressVersion");
      if (expected !== chapter.submittedProgressVersion || chapter.submittedProgressVersion !== chapter.progressVersion) {
        throw createHttpError(
          409,
          "La progression a changé depuis la soumission : validation refusée.",
          PEDAGO_ERROR.SUBMISSION_OUTDATED,
          { expected, submittedProgressVersion: chapter.submittedProgressVersion, progressVersion: chapter.progressVersion },
        );
      }
      if (context.selfValidationBlocked) {
        throw createHttpError(
          403,
          "Auto-validation interdite : la progression doit être validée par une autre personne autorisée.",
          PEDAGO_ERROR.SELF_VALIDATION,
        );
      }
      patch = {
        validationStatus: "validated",
        validatedPercent: chapter.submittedPercent,
        validatedAt: now,
        validatedBy: actorUserId,
        ...submissionReset(),
      };
      const comment = readOptionalText(input.comment, "Le commentaire");
      events.push({
        id: eventId,
        eventType: "validated",
        visibility: "public",
        notificationKey: perEventKey("progress.validated", eventId),
        validatedPercent: chapter.submittedPercent,
        details: comment ? { validatorComment: comment } : {},
      });
      decision = {
        decision: "validated",
        eventId,
        submittedPercent: chapter.submittedPercent,
        validatedPercent: chapter.submittedPercent,
        reason: comment,
        submittedBy: chapter.submittedBy,
        submittedAt: chapter.submittedAt,
      };
      break;
    }
    case "request_correction": {
      if (chapter.archivedAt) throw createHttpError(409, "Chapitre archivé : lecture seule.", PEDAGO_ERROR.READ_ONLY);
      if (chapter.validationStatus !== "pending") throw illegal("Aucune progression en attente de validation.");
      const expected = readExpectedVersion(input.expectedProgressVersion, "expectedProgressVersion");
      if (expected !== chapter.submittedProgressVersion) {
        throw createHttpError(409, "La progression a changé depuis la soumission.", PEDAGO_ERROR.SUBMISSION_OUTDATED);
      }
      if (context.selfValidationBlocked) {
        throw createHttpError(
          403,
          "Auto-validation interdite : la décision doit être prise par une autre personne autorisée.",
          PEDAGO_ERROR.SELF_VALIDATION,
        );
      }
      const reason = readReason(input.reason, "Le motif de la demande de correction");
      patch = { validationStatus: "correction_requested", ...submissionReset() };
      events.push({
        id: eventId,
        eventType: "correction_requested",
        visibility: "internal",
        internalNote: reason,
        notificationKey: perEventKey("progress.correction_requested", eventId),
      });
      decision = {
        decision: "correction_requested",
        eventId,
        submittedPercent: chapter.submittedPercent,
        validatedPercent: null,
        reason,
        submittedBy: chapter.submittedBy,
        submittedAt: chapter.submittedAt,
      };
      break;
    }
    case "reopen": {
      assertLeafWritable(chapter, context);
      const hasValidation = chapter.validatedPercent !== null && chapter.validatedPercent !== undefined;
      if (chapter.teachingStatus !== "completed" && !hasValidation) {
        throw illegal("Seul un chapitre terminé ou validé peut être rouvert.");
      }
      const reason = readReason(input.reason, "Le motif de réouverture");
      const percent = readPercent(input.percent, { max: PERCENT_MAX_IN_PROGRESS, label: "La progression après réouverture" });
      patch = {
        teachingStatus: "in_progress",
        declaredPercent: percent,
        actualEndDate: null,
        cycle: chapter.cycle + 1,
        progressVersion: chapter.progressVersion + 1,
        validationStatus: "none",
        validatedPercent: null,
        validatedAt: null,
        validatedBy: null,
        ...submissionReset(),
      };
      events.push({
        id: eventId,
        eventType: "chapter_reopened",
        visibility: "internal",
        internalNote: reason,
        previousDeclaredPercent: chapter.declaredPercent,
        notificationKey: perEventKey("chapter.reopened", eventId),
        details: {
          previousValidatedPercent: hasValidation ? chapter.validatedPercent : null,
          previousCycle: chapter.cycle,
          submissionInvalidated: chapter.validationStatus === "pending",
        },
      });
      if (hasValidation) {
        decision = {
          decision: "validation_revoked",
          eventId,
          submittedPercent: null,
          validatedPercent: chapter.validatedPercent,
          reason,
          submittedBy: null,
          submittedAt: null,
        };
      }
      break;
    }
    default:
      throw new Error(`Action inconnue : ${action}`);
  }

  for (const event of events) event.occurredOn = occurredOn;
  return { patch, events, decision };
}

module.exports = {
  PEDAGO_ERROR,
  PERCENT_MAX_IN_PROGRESS,
  createHttpError,
  planProgressTransition,
  readPercent,
  readOptionalText,
  readReason,
  readExpectedVersion,
  assertExpectedVersion,
  readOccurredOn,
  startedKey,
  completedKey,
  perEventKey,
};
