"use strict";

/**
 * PEDAGO-PROGRESSION-01 — calcul de la couverture du programme (fonctions pures).
 *
 * - Méthode par défaut `equal` : moyenne des pourcentages des chapitres de premier niveau.
 * - Options : `weight` (poids pédagogique) et `hours` (heures prévues servant de poids).
 * - Un chapitre qui porte des sous-chapitres actifs n'a pas de pourcentage propre : il est calculé
 *   à partir de ses sous-chapitres avec la même méthode (aucun double comptage).
 * - Trois valeurs toujours distinctes : déclarée, validée, reste à réaliser.
 * - Programme sans chapitre actif : « Non renseigné » (pourcentages null), jamais 0 %.
 *
 * La couverture du programme ne mesure ni les résultats ni la maîtrise des élèves.
 */

const WEIGHTING_METHODS = Object.freeze(["equal", "weight", "hours"]);
const PROGRAM_STATUS_NOT_PROVIDED = "not_provided";
const NOT_PROVIDED_LABEL = "Non renseigné";

function roundPercent(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  return Math.round(Number(value) * 10) / 10;
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isActive(chapter) {
  return !chapter?.archivedAt;
}

function orderKey(chapter) {
  return [Number(chapter.displayOrder ?? 0), String(chapter.createdAt ?? ""), String(chapter.id ?? "")];
}

function compareChapters(left, right) {
  const a = orderKey(left);
  const b = orderKey(right);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] < b[index]) return -1;
    if (a[index] > b[index]) return 1;
  }
  return 0;
}

/** Arbre à un niveau : chapitres de premier niveau actifs, avec leurs sous-chapitres actifs. */
function buildChapterTree(chapters = []) {
  const active = (chapters ?? []).filter(isActive);
  const childrenByParent = new Map();
  for (const chapter of active) {
    if (!chapter.parentChapterId) continue;
    const list = childrenByParent.get(String(chapter.parentChapterId)) ?? [];
    list.push(chapter);
    childrenByParent.set(String(chapter.parentChapterId), list);
  }
  return active
    .filter((chapter) => !chapter.parentChapterId)
    .sort(compareChapters)
    .map((chapter) => ({
      chapter,
      children: (childrenByParent.get(String(chapter.id)) ?? []).sort(compareChapters),
    }));
}

function rawWeight(chapter, method, children = []) {
  if (method === "weight") return toNumber(chapter.weight) ?? 1;
  if (method === "hours") {
    const own = toNumber(chapter.plannedHours);
    if (own !== null && own > 0) return own;
    if (children.length) {
      const hours = children.map((child) => toNumber(child.plannedHours));
      if (hours.every((value) => value !== null && value > 0)) return hours.reduce((sum, value) => sum + value, 0);
    }
    return null;
  }
  return 1;
}

/** La méthode `hours` exige des heures sur chaque élément pondéré ; sinon repli explicite sur `equal`. */
function resolveEffectiveMethod(method, tree) {
  const requested = WEIGHTING_METHODS.includes(method) ? method : "equal";
  if (requested !== "hours") return { effectiveMethod: requested, weightingIssue: null };
  for (const node of tree) {
    if (rawWeight(node.chapter, "hours", node.children) === null) {
      return { effectiveMethod: "equal", weightingIssue: "missing_planned_hours" };
    }
    for (const child of node.children) {
      if (rawWeight(child, "hours") === null) {
        return { effectiveMethod: "equal", weightingIssue: "missing_planned_hours" };
      }
    }
  }
  return { effectiveMethod: "hours", weightingIssue: null };
}

function weightedMean(items) {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  if (!(total > 0)) return null;
  return items.reduce((sum, item) => sum + item.value * item.weight, 0) / total;
}

function deriveTeachingStatus(statuses) {
  if (!statuses.length) return "not_started";
  if (statuses.every((status) => status === "completed")) return "completed";
  if (statuses.every((status) => status === "not_started")) return "not_started";
  return "in_progress";
}

function isLate(chapter, today) {
  if (!chapter.plannedEndDate || chapter.teachingStatus === "completed") return false;
  return String(chapter.plannedEndDate).slice(0, 10) < today;
}

function leafFigures(chapter) {
  return {
    declared: Number(chapter.declaredPercent ?? 0),
    validated: chapter.validatedPercent === null || chapter.validatedPercent === undefined ? 0 : Number(chapter.validatedPercent),
    teachingStatus: chapter.teachingStatus ?? "not_started",
  };
}

/**
 * Calcule les pourcentages d'un programme.
 * @param {{ weightingMethod?: string, chapters: object[], today?: string }} input
 */
function computeProgramProgress({ weightingMethod = "equal", chapters = [], today } = {}) {
  const day = today ?? new Date().toISOString().slice(0, 10);
  const tree = buildChapterTree(chapters);
  const { effectiveMethod, weightingIssue } = resolveEffectiveMethod(weightingMethod, tree);
  const byChapterId = {};
  const counts = {
    chapters: 0,
    leaves: 0,
    notStarted: 0,
    inProgress: 0,
    completed: 0,
    pendingValidation: 0,
    validated: 0,
    correctionRequested: 0,
    late: 0,
  };

  const countLeaf = (chapter) => {
    counts.leaves += 1;
    const status = chapter.teachingStatus ?? "not_started";
    if (status === "completed") counts.completed += 1;
    else if (status === "in_progress") counts.inProgress += 1;
    else counts.notStarted += 1;
    if (chapter.validationStatus === "pending") counts.pendingValidation += 1;
    if (chapter.validationStatus === "correction_requested") counts.correctionRequested += 1;
    if (chapter.validationStatus === "validated") counts.validated += 1;
    if (isLate(chapter, day)) counts.late += 1;
  };

  const topItems = [];
  for (const node of tree) {
    counts.chapters += 1;
    let figures;
    if (node.children.length) {
      const childItems = node.children.map((child) => {
        countLeaf(child);
        const own = leafFigures(child);
        const weight = rawWeight(child, effectiveMethod) ?? 1;
        byChapterId[String(child.id)] = {
          declaredPercent: roundPercent(own.declared),
          validatedPercent: roundPercent(own.validated),
          remainingPercent: roundPercent(100 - own.declared),
          teachingStatus: own.teachingStatus,
          derived: false,
          late: isLate(child, day),
        };
        return { ...own, weight };
      });
      figures = {
        declared: weightedMean(childItems.map((item) => ({ value: item.declared, weight: item.weight }))),
        validated: weightedMean(childItems.map((item) => ({ value: item.validated, weight: item.weight }))),
        teachingStatus: deriveTeachingStatus(childItems.map((item) => item.teachingStatus)),
      };
    } else {
      countLeaf(node.chapter);
      figures = leafFigures(node.chapter);
    }
    byChapterId[String(node.chapter.id)] = {
      declaredPercent: roundPercent(figures.declared),
      validatedPercent: roundPercent(figures.validated),
      remainingPercent: roundPercent(100 - figures.declared),
      teachingStatus: figures.teachingStatus,
      derived: node.children.length > 0,
      late: node.children.length ? node.children.some((child) => isLate(child, day)) : isLate(node.chapter, day),
    };
    topItems.push({
      declared: figures.declared,
      validated: figures.validated,
      teachingStatus: figures.teachingStatus,
      weight: rawWeight(node.chapter, effectiveMethod, node.children) ?? 1,
    });
  }

  if (!topItems.length) {
    return {
      status: PROGRAM_STATUS_NOT_PROVIDED,
      statusLabel: NOT_PROVIDED_LABEL,
      declaredPercent: null,
      validatedPercent: null,
      remainingPercent: null,
      weightingMethod,
      effectiveMethod,
      weightingIssue,
      counts,
      chapters: byChapterId,
    };
  }

  const declared = weightedMean(topItems.map((item) => ({ value: item.declared, weight: item.weight })));
  const validated = weightedMean(topItems.map((item) => ({ value: item.validated, weight: item.weight })));
  return {
    status: deriveTeachingStatus(topItems.map((item) => item.teachingStatus)),
    statusLabel: null,
    declaredPercent: roundPercent(declared),
    validatedPercent: roundPercent(validated),
    remainingPercent: roundPercent(100 - declared),
    weightingMethod,
    effectiveMethod,
    weightingIssue,
    counts,
    chapters: byChapterId,
  };
}

/** Statut familial déduit uniquement de la couverture validée des feuilles actives. */
function validatedProgramStatus(progress) {
  const leaves = Object.values(progress.chapters).filter((chapter) => !chapter.derived);
  if (!leaves.length) return PROGRAM_STATUS_NOT_PROVIDED;
  if (leaves.every((chapter) => chapter.validatedPercent === 100)) return "completed";
  if (leaves.every((chapter) => chapter.validatedPercent === 0)) return "not_started";
  return "in_progress";
}

module.exports = {
  validatedProgramStatus,
  WEIGHTING_METHODS,
  PROGRAM_STATUS_NOT_PROVIDED,
  NOT_PROVIDED_LABEL,
  buildChapterTree,
  computeProgramProgress,
  roundPercent,
};
