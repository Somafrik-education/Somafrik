"use strict";

/**
 * PEDAGO-PROGRESSION-01 — routes `/api/v2/pedagogical-progress` (branchées par un seul appel dans
 * server.js). Chaîne existante réutilisée : requireAuth → requirePermission(routeKey) (permissions
 * effectives live, fail-closed, refus plateforme) → résolution d'acteur et de périmètre du service.
 * Écritures : withIdempotency (en-tête Idempotency-Key) + clientMutationId optionnel + version optimiste.
 */

const { createPedagogicalProgressService } = require("./pedagogicalProgressService");
const { createHttpError, PEDAGO_ERROR } = require("./pedagogicalProgressWorkflow");
const { auditMetaFromRequest } = require("./teacherTransactionalAudit");

function registerPedagogicalProgressRoutes(app, deps) {
  const { requireAuth, requirePermission, asyncHandler, withIdempotency, getRepository } = deps;

  let cached = null;
  function service() {
    const repository = getRepository();
    if (!cached || cached.repository !== repository) {
      cached = { repository, service: createPedagogicalProgressService({ repository }) };
    }
    if (cached.service.unavailable) {
      throw createHttpError(501, "Progression pédagogique : PostgreSQL canonique requis.", PEDAGO_ERROR.ENGINE_UNAVAILABLE);
    }
    return cached.service;
  }

  async function actorFor(req) {
    const repository = getRepository();
    const { attachEnrollmentMembershipScope } = require("./enrollmentSchoolScope");
    const principal = await attachEnrollmentMembershipScope(req.principal, repository.one.bind(repository));
    return service().resolveActor(principal);
  }

  /** Lecture : réponse JSON, aucune mise en cache. */
  function read(handler) {
    return async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const svc = service();
      const actor = await actorFor(req);
      res.json(await handler(svc, actor, req));
    };
  }

  /** Écriture : rejouable via Idempotency-Key (même transaction que la mutation). */
  function write(routeKey, handler) {
    return async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const svc = service();
      const actor = await actorFor(req);
      await withIdempotency({
        req,
        res,
        routeKey,
        principal: req.principal,
        // Le modèle de route reste stable : une même clé sur une autre cible doit donner 409.
        requestTarget: Object.keys(req.params ?? {}).length ? req.params : undefined,
        handler: async () => {
          const result = await handler(svc, actor, req, auditMetaFromRequest(req));
          const { statusCode, ...body } = result ?? {};
          return { statusCode: Number.isInteger(statusCode) ? statusCode : 200, body };
        },
      });
    };
  }

  const transition = (action) => (svc, actor, req, meta) => svc.transition(actor, action, req.params.chapterId, req.body, meta);

  // Déclarations littérales (une ligne par route) : l'inventaire MONO-T1 et le test de couverture
  // relisent `requirePermission("…")` dans le source ; chaque clé existe dans routePermissions.

  // Paramétrage
  app.get("/api/v2/pedagogical-progress/settings", requireAuth, requirePermission("GET /api/v2/pedagogical-progress/settings"), asyncHandler(read((svc, actor, req) => svc.getSettings(actor, req.query))));
  app.put("/api/v2/pedagogical-progress/settings/school", requireAuth, requirePermission("PUT /api/v2/pedagogical-progress/settings/school"), asyncHandler(write("PUT /api/v2/pedagogical-progress/settings/school", (svc, actor, req, meta) => svc.updateSchoolSettings(actor, req.body, meta))));
  app.put("/api/v2/pedagogical-progress/settings/classes/:classId", requireAuth, requirePermission("PUT /api/v2/pedagogical-progress/settings/classes/:classId"), asyncHandler(write("PUT /api/v2/pedagogical-progress/settings/classes/:classId", (svc, actor, req, meta) => svc.updateClassSettings(actor, req.params.classId, req.body, meta))));

  // Lecture personnel / enseignant
  app.get("/api/v2/pedagogical-progress/courses", requireAuth, requirePermission("GET /api/v2/pedagogical-progress/courses"), asyncHandler(read((svc, actor, req) => svc.listCourses(actor, req.query))));
  app.get("/api/v2/pedagogical-progress/courses/:schoolCourseId/program", requireAuth, requirePermission("GET /api/v2/pedagogical-progress/courses/:schoolCourseId/program"), asyncHandler(read((svc, actor, req) => svc.getCourseProgram(actor, req.params.schoolCourseId))));
  app.get("/api/v2/pedagogical-progress/chapters/:chapterId/history", requireAuth, requirePermission("GET /api/v2/pedagogical-progress/chapters/:chapterId/history"), asyncHandler(read((svc, actor, req) => svc.getChapterHistory(actor, req.params.chapterId))));
  app.get("/api/v2/pedagogical-progress/journal", requireAuth, requirePermission("GET /api/v2/pedagogical-progress/journal"), asyncHandler(read((svc, actor, req) => svc.getJournal(actor, req.query))));
  app.get("/api/v2/pedagogical-progress/validations", requireAuth, requirePermission("GET /api/v2/pedagogical-progress/validations"), asyncHandler(read((svc, actor, req) => svc.listValidations(actor, req.query))));

  // Structure du programme
  app.post("/api/v2/pedagogical-progress/courses/:schoolCourseId/program", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/courses/:schoolCourseId/program"), asyncHandler(write("POST /api/v2/pedagogical-progress/courses/:schoolCourseId/program", (svc, actor, req, meta) => svc.createProgram(actor, req.params.schoolCourseId, req.body, meta))));
  app.patch("/api/v2/pedagogical-progress/programs/:programId", requireAuth, requirePermission("PATCH /api/v2/pedagogical-progress/programs/:programId"), asyncHandler(write("PATCH /api/v2/pedagogical-progress/programs/:programId", (svc, actor, req, meta) => svc.updateProgram(actor, req.params.programId, req.body, meta))));
  app.post("/api/v2/pedagogical-progress/programs/:programId/chapters", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/programs/:programId/chapters"), asyncHandler(write("POST /api/v2/pedagogical-progress/programs/:programId/chapters", (svc, actor, req, meta) => svc.addChapter(actor, req.params.programId, req.body, meta))));
  app.post("/api/v2/pedagogical-progress/programs/:programId/reorder", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/programs/:programId/reorder"), asyncHandler(write("POST /api/v2/pedagogical-progress/programs/:programId/reorder", (svc, actor, req, meta) => svc.reorderChapters(actor, req.params.programId, req.body, meta))));
  app.patch("/api/v2/pedagogical-progress/chapters/:chapterId", requireAuth, requirePermission("PATCH /api/v2/pedagogical-progress/chapters/:chapterId"), asyncHandler(write("PATCH /api/v2/pedagogical-progress/chapters/:chapterId", (svc, actor, req, meta) => svc.updateChapterDetails(actor, req.params.chapterId, req.body, meta))));
  app.post("/api/v2/pedagogical-progress/chapters/:chapterId/archive", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/chapters/:chapterId/archive"), asyncHandler(write("POST /api/v2/pedagogical-progress/chapters/:chapterId/archive", (svc, actor, req, meta) => svc.archiveChapter(actor, req.params.chapterId, req.body, meta))));

  // Progression (enseignant affecté ou personnel autorisé)
  app.post("/api/v2/pedagogical-progress/chapters/:chapterId/start", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/chapters/:chapterId/start"), asyncHandler(write("POST /api/v2/pedagogical-progress/chapters/:chapterId/start", transition("start"))));
  app.post("/api/v2/pedagogical-progress/chapters/:chapterId/progress", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/chapters/:chapterId/progress"), asyncHandler(write("POST /api/v2/pedagogical-progress/chapters/:chapterId/progress", transition("progress"))));
  app.post("/api/v2/pedagogical-progress/chapters/:chapterId/complete", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/chapters/:chapterId/complete"), asyncHandler(write("POST /api/v2/pedagogical-progress/chapters/:chapterId/complete", transition("complete"))));
  app.post("/api/v2/pedagogical-progress/chapters/:chapterId/submit", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/chapters/:chapterId/submit"), asyncHandler(write("POST /api/v2/pedagogical-progress/chapters/:chapterId/submit", transition("submit"))));
  app.post("/api/v2/pedagogical-progress/chapters/:chapterId/reopen", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/chapters/:chapterId/reopen"), asyncHandler(write("POST /api/v2/pedagogical-progress/chapters/:chapterId/reopen", transition("reopen"))));

  // Validation (rôle configuré avec le droit de validation)
  app.post("/api/v2/pedagogical-progress/chapters/:chapterId/validate", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/chapters/:chapterId/validate"), asyncHandler(write("POST /api/v2/pedagogical-progress/chapters/:chapterId/validate", transition("validate"))));
  app.post("/api/v2/pedagogical-progress/chapters/:chapterId/request-correction", requireAuth, requirePermission("POST /api/v2/pedagogical-progress/chapters/:chapterId/request-correction"), asyncHandler(write("POST /api/v2/pedagogical-progress/chapters/:chapterId/request-correction", transition("request_correction"))));

  // Lecture familiale (parent lié, élève lui-même ; personnel autorisé)
  app.get("/api/v2/pedagogical-progress/students/:studentId/overview", requireAuth, requirePermission("GET /api/v2/pedagogical-progress/students/:studentId/overview"), asyncHandler(read((svc, actor, req) => svc.getStudentOverview(actor, req.params.studentId, req.query))));
  app.get("/api/v2/pedagogical-progress/students/:studentId/journal", requireAuth, requirePermission("GET /api/v2/pedagogical-progress/students/:studentId/journal"), asyncHandler(read((svc, actor, req) => svc.getStudentJournal(actor, req.params.studentId, req.query))));
}

module.exports = { registerPedagogicalProgressRoutes };
