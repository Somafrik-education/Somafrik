/**
 * PEDAGO-PROGRESSION-01 / PR 2 — règles d'affichage (miroir Mobile de web/src/lib/pedagogicalProgress.ts).
 *
 * Les actions proposées reflètent les gardes du workflow serveur (#1228) ; le serveur reste
 * seul juge (droits, versions, auto-validation). Libellé obligatoire : « Couverture du
 * programme » — ne mesure ni les résultats ni la maîtrise des élèves.
 */
import type {
  Chapter,
  FamilyChapter,
  CourseRow,
  FamilyEvent,
  PendingValidation,
  ProgressSummary,
  StaffEvent,
  StudentOverview,
  TeachingStatus,
  ValidationStatus,
  WeightingMethod,
} from "./pedagogicalProgressTypes";

export const COVERAGE_LABEL = "Couverture du programme";
/** Libellé imposé (LOT 0 §8) : « Couverture du programme — ne mesure ni les résultats ni la maîtrise des élèves ». */
export const COVERAGE_DISCLAIMER = "ne mesure ni les résultats ni la maîtrise des élèves";
export const DECLARED_LABEL = "Déclarée par l'enseignant";
export const VALIDATED_LABEL = "Validée";

export const TEACHING_STATUS_LABELS: Record<TeachingStatus, string> = {
  not_started: "À venir",
  in_progress: "En cours",
  completed: "Terminé",
};

export const VALIDATION_STATUS_LABELS: Record<ValidationStatus, string> = {
  none: "Non soumis",
  pending: "En attente de validation",
  validated: "Validé",
  correction_requested: "Correction demandée",
};

export const FAMILY_VALIDATION_LABELS: Record<string, string> = {
  not_submitted: "Non validé",
  pending_validation: "En attente de validation",
  validated: "Validé",
  not_validated: "Non validé",
};

export const WEIGHTING_LABELS: Record<WeightingMethod, string> = {
  equal: "Pondération égale par chapitre",
  weight: "Poids pédagogique",
  hours: "Heures prévues",
};

export type ChapterAction = "start" | "progress" | "complete" | "submit" | "reopen";

/** Actions de progression proposées pour un chapitre (miroir des gardes serveur). */
export function chapterActions(chapter: Pick<Chapter, "teachingStatus" | "validationStatus" | "declaredPercent" | "validatedPercent" | "archivedAt" | "derived">): ChapterAction[] {
  if (chapter.archivedAt || chapter.derived) return [];
  const actions: ChapterAction[] = [];
  if (chapter.teachingStatus === "not_started") actions.push("start");
  if (chapter.teachingStatus === "in_progress") actions.push("progress", "complete");
  const alreadyValidated = chapter.validatedPercent ?? 0;
  if (
    chapter.teachingStatus !== "not_started" &&
    (chapter.validationStatus === "none" || chapter.validationStatus === "correction_requested") &&
    chapter.declaredPercent > 0 &&
    chapter.declaredPercent > alreadyValidated
  ) {
    actions.push("submit");
  }
  // Une nouvelle déclaration peut effacer le statut de validation, mais pas le pourcentage validé.
  const hasValidation = chapter.validatedPercent !== null && chapter.validatedPercent !== undefined;
  if (chapter.teachingStatus === "completed" || hasValidation) actions.push("reopen");
  return actions;
}

export const ACTION_LABELS: Record<ChapterAction, string> = {
  start: "Démarrer",
  progress: "Déclarer la progression",
  complete: "Terminer",
  submit: "Soumettre pour validation",
  reopen: "Rouvrir",
};

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "—";
  const rounded = Math.round(Number(value) * 10) / 10;
  return `${String(rounded).replace(".", ",")} %`;
}

export function formatDay(iso: string | null | undefined): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
  return match ? `${match[3]}-${match[2]}-${match[1]}` : "—";
}

/** Pondération par heures impossible : le calcul retombe sur « égale par chapitre » (jamais un code brut à l'écran). */
export function weightingIssueMessage(issue: string | null | undefined): string | null {
  if (!issue) return null;
  if (issue === "missing_planned_hours") {
    return "Pondération par heures impossible : des chapitres n'ont pas d'heures prévues. Le calcul utilise une pondération égale par chapitre.";
  }
  return "Pondération indisponible : le calcul utilise une pondération égale par chapitre.";
}

export function clampPercent(value: number, max = 99): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(max, Math.round(value)));
}

/** Chapitres ordonnés en arbre à un niveau : parents puis leurs sous-chapitres. */
export function orderChapters<T extends Pick<Chapter, "id" | "parentChapterId" | "displayOrder">>(chapters: T[]): Array<T & { depth: number }> {
  const byParent = new Map<string, T[]>();
  for (const chapter of chapters) {
    const key = chapter.parentChapterId ?? "";
    byParent.set(key, [...(byParent.get(key) ?? []), chapter]);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.displayOrder - b.displayOrder);
  const out: Array<T & { depth: number }> = [];
  const visit = (parentId: string, depth: number) => {
    for (const chapter of byParent.get(parentId) ?? []) {
      out.push({ ...chapter, depth });
      visit(chapter.id, depth + 1);
    }
  };
  visit("", 0);
  return out;
}

/** Nouvel ordre d'un niveau après déplacement d'un chapitre (↑ = -1, ↓ = +1). */
export function moveWithinLevel(chapters: Chapter[], chapterId: string, direction: -1 | 1): { ids: string[]; parentChapterId: string | null } | null {
  const target = chapters.find((chapter) => chapter.id === chapterId);
  if (!target) return null;
  const level = chapters
    .filter((chapter) => !chapter.archivedAt && (chapter.parentChapterId ?? null) === (target.parentChapterId ?? null))
    .sort((a, b) => a.displayOrder - b.displayOrder);
  const index = level.findIndex((chapter) => chapter.id === chapterId);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= level.length) return null;
  const ids = level.map((chapter) => chapter.id);
  [ids[index], ids[next]] = [ids[next], ids[index]];
  return { ids, parentChapterId: target.parentChapterId ?? null };
}

export type DashboardGroup = {
  key: string;
  label: string;
  courses: number;
  activeCourses: number;
  withoutProgram: number;
  declaredPercent: number | null;
  validatedPercent: number | null;
  pendingValidation: number;
  late: number;
};

export type DashboardSummary = {
  courses: number;
  activeCourses: number;
  withoutProgram: number;
  declaredPercent: number | null;
  validatedPercent: number | null;
  pendingValidation: number;
  late: number;
  correctionRequested: number;
  byClass: DashboardGroup[];
};

function mean(values: number[]): number | null {
  if (!values.length) return null;
  return Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10;
}

function summarize(key: string, label: string, courses: CourseRow[]): DashboardGroup {
  const active = courses.filter((course) => course.moduleActive);
  const provided = active.filter((course) => course.progress.status !== "not_provided");
  return {
    key,
    label,
    courses: courses.length,
    activeCourses: active.length,
    withoutProgram: active.length - provided.length,
    declaredPercent: mean(provided.map((course) => Number(course.progress.declaredPercent ?? 0))),
    validatedPercent: mean(provided.map((course) => Number(course.progress.validatedPercent ?? 0))),
    pendingValidation: active.reduce((sum, course) => sum + course.progress.counts.pendingValidation, 0),
    late: active.reduce((sum, course) => sum + course.progress.counts.late, 0),
  };
}

/** Indicateurs de supervision calculés à partir des cours du périmètre (aucune donnée inventée). */
export function buildDashboard(courses: CourseRow[]): DashboardSummary {
  const overall = summarize("all", "Établissement", courses);
  const byClassMap = new Map<string, CourseRow[]>();
  for (const course of courses) byClassMap.set(course.classId, [...(byClassMap.get(course.classId) ?? []), course]);
  const byClass = [...byClassMap.entries()]
    .map(([classId, list]) => summarize(classId, list[0]?.className ?? "—", list))
    .sort((a, b) => a.label.localeCompare(b.label, "fr"));
  return {
    courses: overall.courses,
    activeCourses: overall.activeCourses,
    withoutProgram: overall.withoutProgram,
    declaredPercent: overall.declaredPercent,
    validatedPercent: overall.validatedPercent,
    pendingValidation: overall.pendingValidation,
    late: overall.late,
    correctionRequested: courses
      .filter((course) => course.moduleActive)
      .reduce((sum, course) => sum + course.progress.counts.correctionRequested, 0),
    byClass,
  };
}

export function progressHeadline(progress: Pick<ProgressSummary, "status" | "statusLabel" | "declaredPercent" | "validatedPercent">): string {
  if (progress.status === "not_provided") return progress.statusLabel ?? "Non renseigné";
  return `${VALIDATED_LABEL} ${formatPercent(progress.validatedPercent)} · ${DECLARED_LABEL.toLowerCase()} ${formatPercent(progress.declaredPercent)}`;
}

/** Phrase lisible d'un événement du journal (familles et personnel). */
export function journalSentence(event: Pick<FamilyEvent | StaffEvent, "eventType" | "subjectName" | "chapterTitle" | "declaredPercent" | "validatedPercent">): string {
  const subject = event.subjectName ?? "Cours";
  const chapter = event.chapterTitle ? ` « ${event.chapterTitle} »` : "";
  switch (event.eventType) {
    case "chapter_started":
      return `${subject} : début du chapitre${chapter}`;
    case "progress_declared":
      return `${subject} : progression du chapitre${chapter} à ${formatPercent(event.declaredPercent ?? null)}`;
    case "chapter_completed":
      return `${subject} : chapitre${chapter} terminé (déclaré par l'enseignant)`;
    case "validated":
      return `${subject} : progression du chapitre${chapter} validée (${formatPercent(event.validatedPercent ?? null)})`;
    case "submitted":
      return `${subject} : progression du chapitre${chapter} soumise pour validation`;
    case "correction_requested":
      return `${subject} : correction demandée sur le chapitre${chapter}`;
    case "chapter_reopened":
      return `${subject} : chapitre${chapter} rouvert`;
    case "chapter_added":
      return `${subject} : chapitre${chapter} ajouté au programme`;
    case "chapter_archived":
      return `${subject} : chapitre${chapter} archivé`;
    case "program_created":
      return `${subject} : programme créé`;
    default:
      return `${subject} : mise à jour du programme${chapter}`;
  }
}

export function pendingTitle(row: Pick<PendingValidation, "subjectName" | "className" | "title" | "parentTitle">): string {
  const parent = row.parentTitle ? `${row.parentTitle} › ` : "";
  return `${row.subjectName} — ${row.className} : ${parent}${row.title}`;
}

/** Message utilisateur d'une erreur API du module (codes stables du socle). */
export function pedagoErrorMessage(error: unknown): string {
  const code = String((error as { code?: unknown })?.code ?? "");
  const status = Number((error as { status?: unknown; statusCode?: unknown })?.status ?? (error as { statusCode?: unknown })?.statusCode ?? 0);
  if (code === "PEDAGO_VERSION_CONFLICT" || code === "PEDAGO_SUBMISSION_OUTDATED") {
    return "Les données ont changé entre-temps. Rechargez puis recommencez.";
  }
  if (code === "PEDAGO_SELF_VALIDATION_FORBIDDEN") return "Auto-validation interdite : une autre personne autorisée doit valider.";
  if (code === "PEDAGO_MODULE_DISABLED") return "La progression pédagogique n'est pas activée pour cette classe.";
  if (code === "PEDAGO_ACTIVATION_LOCKED") return "Activation verrouillée : le module n'est pas encore ouvert sur cet environnement.";
  if (code === "PEDAGO_NOTHING_TO_SUBMIT") return "Rien de nouveau à soumettre : déclarez une progression supérieure à la part déjà validée.";
  if (code === "PEDAGO_READ_ONLY") return "Élément en lecture seule (archivé ou calculé à partir des sous-chapitres).";
  if (code === "PEDAGO_CHAPTER_HAS_SUBCHAPTERS") return "Ce chapitre est calculé à partir de ses sous-chapitres.";
  if (code === "PEDAGO_MUTATION_REPLAY_MISMATCH") return "Une opération différente a déjà été enregistrée avec cet identifiant.";
  if (status === 404) return "Ressource introuvable ou inaccessible.";
  if (status === 403) return "Vous n'avez pas accès à cette ressource.";
  return error instanceof Error && error.message ? error.message : "Opération impossible pour le moment.";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Identifiant canonique (UUID) d'un élève lié : le serveur refuse tout autre format (anti-IDOR). */
export function familyStudentId(row: Record<string, unknown> | null | undefined): string | null {
  if (!row) return null;
  for (const key of ["studentUuid", "studentId", "id", "uuid", "pgId"]) {
    const value = String(row[key] ?? "").trim();
    if (UUID_RE.test(value)) return value.toLowerCase();
  }
  return null;
}

/** Regroupement familial des chapitres : terminés / en cours / à venir (fonctionne aussi en mode « validée uniquement »). */
export function familyChapterGroup(chapter: Pick<FamilyChapter, "teachingStatus" | "validatedPercent" | "declaredPercent">): "done" | "in_progress" | "upcoming" {
  if (chapter.teachingStatus === "completed" || Number(chapter.validatedPercent ?? 0) >= 100) return "done";
  if (chapter.teachingStatus === "in_progress" || Number(chapter.validatedPercent ?? 0) > 0) return "in_progress";
  return "upcoming";
}

/* ------------------------------------------------------------------------------------------------
 * Journal de classe famille (P1-02) : isolation des réponses asynchrones.
 * Chaque sélection (session + élève) ouvre une génération ; toute réponse — chargement initial ou
 * pagination, succès ou erreur — d'une génération dépassée est ignorée. Données, curseur et erreur
 * sont réinitialisés à chaque changement d'élève : aucune page tardive n'alimente un autre enfant.
 * ---------------------------------------------------------------------------------------------- */

export type FamilyJournalState = {
  scopeKey: string;
  studentId: string;
  overview: StudentOverview | null;
  events: FamilyEvent[];
  cursor: string | null;
  error: unknown;
  loading: boolean;
  loadingMore: boolean;
};

export type FamilyJournalApi = {
  getStudentOverview: (studentId: string) => Promise<StudentOverview>;
  getStudentJournal: (studentId: string, params?: { cursor?: string }) => Promise<{ events: FamilyEvent[]; nextCursor: string | null }>;
};

/** Périmètre d'une vue : compte connecté + établissement + élève. */
export function familyJournalScopeKey(sessionKey: string, studentId: string): string {
  return `${String(sessionKey ?? "").trim()}::${String(studentId ?? "").trim().toLowerCase()}`;
}

export function emptyFamilyJournal(scopeKey = "", studentId = ""): FamilyJournalState {
  return { scopeKey, studentId, overview: null, events: [], cursor: null, error: null, loading: false, loadingMore: false };
}

/** HTTP 401 / 403 / 404 : l'accès au journal de cet élève est perdu (révocation, détachement, session). */
export function isFamilyAccessLoss(error: unknown): boolean {
  const raw = (error as { status?: unknown; statusCode?: unknown } | null) ?? null;
  const status = Number(raw?.status ?? raw?.statusCode ?? 0);
  return status === 401 || status === 403 || status === 404;
}

/**
 * Données affichables pour la session et l'élève ACTIFS : si le périmètre de l'état ne correspond
 * pas (changement de compte ou d'élève pas encore rechargé), rien des anciennes données n'est rendu.
 */
export function familyJournalView(state: FamilyJournalState, sessionKey: string, studentId: string): FamilyJournalState {
  const scopeKey = familyJournalScopeKey(sessionKey, studentId);
  return state.scopeKey === scopeKey ? state : { ...emptyFamilyJournal(scopeKey, studentId), loading: Boolean(studentId) };
}

export function createFamilyJournalController(api: FamilyJournalApi, onChange: (state: FamilyJournalState) => void) {
  let generation = 0;
  let state = emptyFamilyJournal();
  const emit = (next: FamilyJournalState) => {
    state = next;
    onChange(state);
  };
  const current = (gen: number, scopeKey: string) => gen === generation && state.scopeKey === scopeKey;

  /** Sélectionne (ou recharge) un élève : réinitialise tout, puis charge vue + première page. */
  function select(sessionKey: string, studentId: string): Promise<void> {
    generation += 1;
    const gen = generation;
    const id = String(studentId ?? "").trim();
    const scopeKey = familyJournalScopeKey(sessionKey, id);
    emit({ ...emptyFamilyJournal(scopeKey, id), loading: Boolean(id) });
    if (!id) return Promise.resolve();
    return Promise.all([api.getStudentOverview(id), api.getStudentJournal(id)]).then(
      ([overview, journal]) => {
        if (!current(gen, scopeKey)) return;
        emit({ ...state, overview, events: journal.events, cursor: journal.nextCursor ?? null, loading: false });
      },
      (error: unknown) => {
        if (!current(gen, scopeKey)) return;
        emit({ ...state, overview: null, events: [], cursor: null, error, loading: false });
      },
    );
  }

  /** Page suivante de l'élève affiché ; ignorée si l'élève, la session ou le curseur ont changé. */
  function more(): Promise<void> {
    const { scopeKey, studentId, cursor } = state;
    if (!cursor || !studentId || state.loadingMore) return Promise.resolve();
    const gen = generation;
    emit({ ...state, loadingMore: true });
    return api.getStudentJournal(studentId, { cursor }).then(
      (page) => {
        if (!current(gen, scopeKey) || state.cursor !== cursor) return;
        emit({ ...state, events: [...state.events, ...page.events], cursor: page.nextCursor ?? null, loadingMore: false });
      },
      (error: unknown) => {
        if (!current(gen, scopeKey)) return;
        if (isFamilyAccessLoss(error)) {
          // Accès perdu : vue, événements et curseur déjà chargés sont effacés.
          emit({ ...state, overview: null, events: [], cursor: null, error, loadingMore: false });
          return;
        }
        emit({ ...state, error, loadingMore: false });
      },
    );
  }

  /** Invalide toute réponse en vol (démontage, perte de focus, déconnexion). */
  function dispose() {
    generation += 1;
  }

  return { select, more, dispose, getState: () => state };
}
