"use strict";

/**
 * PEDAGO-PROGRESSION-01 — politique RBAC des routes `/api/v2/pedagogical-progress`.
 *
 * Chaque route a sa propre clé `routePermissions` (fail-closed global de RbacService : une route
 * sans mapping n'est jamais autorisée). Aucun alias historique, aucun ALL_PRIVILEGES ni
 * COUNTRY_PRIVILEGES : Superadmin et Admin Pays n'ont aucun accès aux contenus pédagogiques
 * (refus explicite en plus dans platformPersonalDataGuard et dans le service).
 *
 * Le jeton ouvre la route ; le PÉRIMÈTRE est ensuite évalué rôle par rôle par le service
 * (enseignant affecté, personnel de l'établissement, parent lié, élève inscrit) : un compte
 * multirôle n'obtient jamais le périmètre d'un rôle grâce au droit d'un autre.
 */

const PROGRESS_MODULE_KEY = "pedagogical_progress";
const VALIDATION_MODULE_KEY = "pedagogical_progress_validation";
const PROGRESS_MODULE_NAME = "Progression pédagogique";
const VALIDATION_MODULE_NAME = "Progression pédagogique — Valider";
const SETTINGS_MODULE_NAME = "Paramètres Établissement";

const PROGRESS = Object.freeze({
  READ: `${PROGRESS_MODULE_NAME}:READ`,
  CREATE: `${PROGRESS_MODULE_NAME}:CREATE`,
  UPDATE: `${PROGRESS_MODULE_NAME}:UPDATE`,
  DELETE: `${PROGRESS_MODULE_NAME}:DELETE`,
});

const VALIDATION = Object.freeze({
  READ: `${VALIDATION_MODULE_NAME}:READ`,
  CREATE: `${VALIDATION_MODULE_NAME}:CREATE`,
});

const SETTINGS = Object.freeze({
  READ: `${SETTINGS_MODULE_NAME}:READ`,
  UPDATE: `${SETTINGS_MODULE_NAME}:UPDATE`,
});

const ROUTE_PREFIX = "/api/v2/pedagogical-progress";

/** Chaque route : verbe, chemin, jeton exigé (un seul, jamais un composite). */
const ROUTES = Object.freeze([
  ["GET", "/settings", SETTINGS.READ],
  ["PUT", "/settings/school", SETTINGS.UPDATE],
  ["PUT", "/settings/classes/:classId", SETTINGS.UPDATE],
  ["GET", "/courses", PROGRESS.READ],
  ["GET", "/courses/:schoolCourseId/program", PROGRESS.READ],
  ["POST", "/courses/:schoolCourseId/program", PROGRESS.CREATE],
  ["PATCH", "/programs/:programId", PROGRESS.UPDATE],
  ["POST", "/programs/:programId/chapters", PROGRESS.CREATE],
  ["POST", "/programs/:programId/reorder", PROGRESS.UPDATE],
  ["PATCH", "/chapters/:chapterId", PROGRESS.UPDATE],
  ["POST", "/chapters/:chapterId/archive", PROGRESS.DELETE],
  ["POST", "/chapters/:chapterId/start", PROGRESS.CREATE],
  ["POST", "/chapters/:chapterId/progress", PROGRESS.CREATE],
  ["POST", "/chapters/:chapterId/complete", PROGRESS.CREATE],
  ["POST", "/chapters/:chapterId/submit", PROGRESS.CREATE],
  ["POST", "/chapters/:chapterId/reopen", PROGRESS.UPDATE],
  ["GET", "/chapters/:chapterId/history", PROGRESS.READ],
  ["GET", "/journal", PROGRESS.READ],
  ["GET", "/validations", VALIDATION.READ],
  ["POST", "/chapters/:chapterId/validate", VALIDATION.CREATE],
  ["POST", "/chapters/:chapterId/request-correction", VALIDATION.CREATE],
  ["GET", "/students/:studentId/overview", PROGRESS.READ],
  ["GET", "/students/:studentId/journal", PROGRESS.READ],
].map(([method, subPath, permission]) => Object.freeze({
  method,
  path: `${ROUTE_PREFIX}${subPath}`,
  routeKey: `${method} ${ROUTE_PREFIX}${subPath}`,
  permission,
})));

const PEDAGOGICAL_PROGRESS_ROUTE_PERMISSIONS = Object.freeze(
  Object.fromEntries(ROUTES.map((route) => [route.routeKey, Object.freeze([route.permission])])),
);

const PEDAGOGICAL_PROGRESS_ROUTE_KEYS = Object.freeze(ROUTES.map((route) => route.routeKey));

function routeFor(method, subPath) {
  const routeKey = `${method} ${ROUTE_PREFIX}${subPath}`;
  const route = ROUTES.find((candidate) => candidate.routeKey === routeKey);
  if (!route) throw new Error(`Route pédagogique non déclarée : ${routeKey}`);
  return route;
}

module.exports = {
  PROGRESS_MODULE_KEY,
  VALIDATION_MODULE_KEY,
  PROGRESS_MODULE_NAME,
  VALIDATION_MODULE_NAME,
  PROGRESS,
  VALIDATION,
  SETTINGS,
  ROUTE_PREFIX,
  ROUTES,
  PEDAGOGICAL_PROGRESS_ROUTE_PERMISSIONS,
  PEDAGOGICAL_PROGRESS_ROUTE_KEYS,
  routeFor,
};
