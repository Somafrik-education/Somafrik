"use strict";

/**
 * PEDAGO-PROGRESSION-01 / PR 3 — destination d'une notification pédagogique, par destinataire.
 * Module sans dépendance (utilisé par la lecture in-app et par le fan-out Push C4).
 */

const NAVIGATION_TYPE = "pedagogical_progress";

// ---------------------------------------------------------------------------
// Destination par destinataire (lecture in-app et Push)
// ---------------------------------------------------------------------------

/**
 * Vues d'arrivée : `validation` (file de validation, élément soumis), `course` (programme du cours,
 * chapitre ciblé), `family` (journal de classe de l'enfant), `student` (journal de l'élève).
 */
const PEDAGO_NAVIGATION_VIEWS = Object.freeze(["validation", "course", "family", "student"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


/**
 * Cible de navigation du destinataire COURANT, tirée de son seul contexte de distribution (jamais
 * de celui d'un autre destinataire). Un pointeur, jamais un droit : l'écran d'arrivée réautorise
 * par l'API, et le client vérifie les droits effectifs avant d'ouvrir.
 * Contexte inexploitable ⇒ `{}` (notification non ouvrable).
 */
function pedagoRecipientNavigation(navigationTarget, recipientContext) {
  const target = parsePayload(navigationTarget);
  if (target.type !== NAVIGATION_TYPE || !UUID_RE.test(String(target.chapterId ?? ""))) return {};
  const context = parsePayload(recipientContext);
  const kinds = Array.isArray(context.kinds) ? context.kinds.map(String) : [];
  const studentIds = (Array.isArray(context.studentIds) ? context.studentIds : [])
    .map((id) => String(id).toLowerCase())
    .filter((id) => UUID_RE.test(id))
    .sort();
  const base = {
    type: NAVIGATION_TYPE,
    chapterId: target.chapterId,
    programId: target.programId,
    schoolCourseId: target.schoolCourseId,
    classId: target.classId,
  };
  // Priorité : rôle de distribution le plus spécifique (valideur > personnel > parent > élève).
  if (context.role === "validator") return { ...base, view: "validation" };
  if (context.role === "teacher" || kinds.includes("teacher") || kinds.includes("school_admin")) {
    return UUID_RE.test(String(target.schoolCourseId ?? "")) ? { ...base, view: "course" } : {};
  }
  if (kinds.includes("parent")) {
    // Plusieurs enfants concernés : le premier initialise le journal ; le sélecteur reste maître.
    return studentIds.length ? { ...base, view: "family", studentId: studentIds[0] } : {};
  }
  if (kinds.includes("student")) {
    return studentIds.length ? { ...base, view: "student", studentId: studentIds[0] } : {};
  }
  return {};
}

function parsePayload(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

module.exports = {
  NAVIGATION_TYPE,
  PEDAGO_NAVIGATION_VIEWS,
  pedagoRecipientNavigation,
};
