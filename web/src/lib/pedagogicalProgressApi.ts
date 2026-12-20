/**
 * PEDAGO-PROGRESSION-01 / PR 2 — client Web de l'API `/api/v2/pedagogical-progress` (socle #1228).
 *
 * Aucun identifiant d'établissement n'est transmis : le serveur le déduit de la session. Toute
 * écriture porte une clé `Idempotency-Key` et, pour les transitions, un `clientMutationId` : un
 * double clic ou un rejeu après coupure ne produit jamais deux événements.
 */
import { api } from "../api/client";

// The shared HTTP client already prefixes all paths with /api.
const BASE = "/v2/pedagogical-progress";

export type WeightingMethod = "equal" | "weight" | "hours";
export type TeachingStatus = "not_started" | "in_progress" | "completed";
export type ValidationStatus = "none" | "pending" | "validated" | "correction_requested";
export type ProgramStatus = TeachingStatus | "not_provided";

export type ProgressCounts = {
  chapters: number;
  leaves: number;
  notStarted: number;
  inProgress: number;
  completed: number;
  pendingValidation: number;
  validated: number;
  correctionRequested: number;
  late: number;
};

export type ProgressSummary = {
  status: ProgramStatus;
  statusLabel: string | null;
  declaredPercent: number | null;
  validatedPercent: number | null;
  remainingPercent: number | null;
  weightingMethod: WeightingMethod;
  effectiveMethod?: WeightingMethod;
  weightingIssue?: string | null;
  counts: ProgressCounts;
};

export type SchoolSettings = { enabled: boolean; familiesValidatedOnly: boolean; configured: boolean };

export type ClassSettingsRow = {
  classId: string;
  className: string;
  classCode: string;
  classStatus: string;
  configured: boolean;
  enabled: boolean;
  selfValidationAllowed: boolean;
  rowVersion: number | null;
  enabledAt: string | null;
  disabledAt: string | null;
};

export type SettingsResponse = {
  school: SchoolSettings;
  activationAllowed: boolean;
  academicYearId: string | null;
  classes: ClassSettingsRow[];
};

export type CourseRow = {
  schoolCourseId: string;
  courseCode: string;
  classId: string;
  className: string;
  subjectId: string;
  subjectName: string;
  academicYearId: string;
  status: string;
  classStatus: string;
  moduleActive: boolean;
  programId: string | null;
  progress: ProgressSummary;
};

export type CoursesResponse = { academicYearId: string | null; authority?: string; courses: CourseRow[] };

export type Program = {
  id: string;
  schoolCourseId: string;
  classId: string;
  subjectId: string;
  academicYearId: string;
  weightingMethod: WeightingMethod;
  status: string;
  structureVersion: number;
  rowVersion: number;
};

export type Chapter = {
  id: string;
  programId: string;
  parentChapterId: string | null;
  title: string;
  description: string | null;
  objectives: string | null;
  displayOrder: number;
  plannedHours: number | null;
  weight: number;
  plannedStartDate: string | null;
  plannedEndDate: string | null;
  actualStartDate: string | null;
  actualEndDate: string | null;
  teachingStatus: TeachingStatus;
  validationStatus: ValidationStatus;
  declaredPercent: number;
  validatedPercent: number | null;
  remainingPercent: number;
  derived: boolean;
  late: boolean;
  cycle: number;
  progressVersion: number;
  submittedProgressVersion: number | null;
  submittedPercent: number | null;
  submittedAt: string | null;
  submittedBy: string | null;
  validatedAt: string | null;
  validatedBy: string | null;
  coveredTopics: string | null;
  publicNote: string | null;
  rowVersion: number;
  archivedAt: string | null;
  archiveReason: string | null;
};

export type CourseProgram = {
  course: Omit<CourseRow, "moduleActive" | "programId" | "progress">;
  authority: string;
  moduleActive: boolean;
  selfValidationAllowed: boolean;
  program: Program | null;
  progress: ProgressSummary;
  chapters: Chapter[];
};

export type StaffEvent = {
  id: string;
  eventType: string;
  visibility: "public" | "internal";
  chapterId: string | null;
  schoolCourseId: string;
  classId: string;
  cycle: number | null;
  declaredPercent: number | null;
  previousDeclaredPercent: number | null;
  validatedPercent: number | null;
  teachingStatus: TeachingStatus | null;
  validationStatus: ValidationStatus | null;
  coveredTopics: string | null;
  publicNote: string | null;
  internalNote: string | null;
  chapterTitle: string | null;
  parentChapterTitle: string | null;
  subjectName: string | null;
  className: string | null;
  actorDisplayName: string | null;
  occurredOn: string;
  createdAt: string | null;
};

export type Decision = {
  id: string;
  decision: string;
  submittedPercent: number | null;
  validatedPercent: number | null;
  cycle: number;
  reason: string | null;
  createdAt: string | null;
};

export type ChapterHistory = {
  course?: { schoolCourseId: string; subjectName: string; className: string; classId: string };
  chapter: Chapter;
  events: StaffEvent[];
  decisions: Decision[];
};

export type PendingValidation = Chapter & {
  schoolCourseId: string;
  classId: string;
  className: string;
  subjectName: string;
  parentTitle: string | null;
  canDecide: boolean;
  selfDecision: boolean;
};

export type FamilyChapter = {
  id: string;
  parentChapterId: string | null;
  title: string;
  displayOrder: number;
  validatedPercent: number | null;
  declaredPercent?: number;
  teachingStatus?: TeachingStatus;
  validationStatus?: "not_submitted" | "pending_validation" | "validated" | "not_validated" | null;
  coveredTopics?: string | null;
  publicNote?: string | null;
  actualStartDate?: string | null;
  actualEndDate?: string | null;
};

export type FamilyCourse = {
  schoolCourseId: string;
  subjectName: string;
  status: ProgramStatus;
  statusLabel: string | null;
  validatedPercent: number | null;
  remainingPercent: number | null;
  declaredPercent?: number | null;
  declaredStatus?: "pending_validation" | "declared";
  chapters: FamilyChapter[];
};

export type StudentOverview = {
  studentId: string;
  academicYearId: string;
  classId: string;
  className: string | null;
  validatedOnly: boolean;
  courses: FamilyCourse[];
};

export type FamilyEvent = {
  id: string;
  eventType: string;
  occurredOn: string;
  subjectName: string | null;
  className: string | null;
  chapterTitle: string | null;
  parentChapterTitle: string | null;
  validatedPercent: number | null;
  coveredTopics: string | null;
  declaredPercent?: number | null;
  teachingStatus?: TeachingStatus | null;
  publicNote?: string | null;
};

export type StudentJournal = {
  studentId: string;
  className: string | null;
  access: "full" | "period";
  period: { from: string; to: string } | null;
  validatedOnly: boolean;
  events: FamilyEvent[];
  nextCursor: string | null;
};

export type TransitionAction = "start" | "progress" | "complete" | "submit" | "reopen" | "validate" | "request-correction";

export type TransitionBody = {
  expectedRowVersion?: number;
  expectedProgressVersion?: number | null;
  percent?: number;
  coveredTopics?: string | null;
  publicNote?: string | null;
  reason?: string;
  comment?: string;
  occurredOn?: string;
  clientMutationId?: string;
};

export type ChapterInput = {
  title: string;
  description?: string | null;
  objectives?: string | null;
  plannedHours?: number | null;
  weight?: number;
  plannedStartDate?: string | null;
  plannedEndDate?: string | null;
  parentChapterId?: string | null;
};

export function newMutationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Repli RFC 4122 v4 (environnements sans crypto.randomUUID).
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    return (char === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
}

function query(params: Record<string, string | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) search.set(key, value);
  const text = search.toString();
  return text ? `?${text}` : "";
}

function write<T>(method: "POST" | "PUT" | "PATCH", path: string, body: unknown, idempotencyKey = newMutationId()): Promise<T> {
  const headers = { "Idempotency-Key": idempotencyKey };
  if (method === "POST") return api.post<T>(path, body, { headers });
  return api.post<T>(path, body, { method, headers });
}

const id = (value: string) => encodeURIComponent(value);

export const pedagogicalProgressApi = {
  getSettings: (academicYearId?: string) => api.get<SettingsResponse>(`${BASE}/settings${query({ academicYearId })}`),
  updateSchoolSettings: (body: { enabled?: boolean; familiesValidatedOnly?: boolean }) =>
    write<{ school: SchoolSettings }>("PUT", `${BASE}/settings/school`, body),
  updateClassSettings: (classId: string, body: { enabled?: boolean; selfValidationAllowed?: boolean; expectedRowVersion?: number | null }) =>
    write<{ classSettings: ClassSettingsRow }>("PUT", `${BASE}/settings/classes/${id(classId)}`, body),

  listCourses: (params: { academicYearId?: string; classId?: string } = {}) =>
    api.get<CoursesResponse>(`${BASE}/courses${query(params)}`),
  getCourseProgram: (schoolCourseId: string) => api.get<CourseProgram>(`${BASE}/courses/${id(schoolCourseId)}/program`),
  createProgram: (schoolCourseId: string, weightingMethod: WeightingMethod = "equal") =>
    write<CourseProgram>("POST", `${BASE}/courses/${id(schoolCourseId)}/program`, { weightingMethod, clientMutationId: newMutationId() }),
  updateProgram: (programId: string, body: { weightingMethod: WeightingMethod; expectedRowVersion: number }) =>
    write<CourseProgram>("PATCH", `${BASE}/programs/${id(programId)}`, body),
  addChapter: (programId: string, input: ChapterInput) =>
    write<CourseProgram & { chapterId: string }>("POST", `${BASE}/programs/${id(programId)}/chapters`, { ...input, clientMutationId: newMutationId() }),
  updateChapter: (chapterId: string, input: Partial<ChapterInput> & { expectedRowVersion: number }) =>
    write<CourseProgram>("PATCH", `${BASE}/chapters/${id(chapterId)}`, input),
  reorderChapters: (programId: string, body: { chapterIds: string[]; parentChapterId?: string | null; expectedStructureVersion: number }) =>
    write<CourseProgram>("POST", `${BASE}/programs/${id(programId)}/reorder`, body),
  archiveChapter: (chapterId: string, body: { expectedRowVersion: number; reason: string }) =>
    write<CourseProgram>("POST", `${BASE}/chapters/${id(chapterId)}/archive`, body),

  transition: (chapterId: string, action: TransitionAction, body: TransitionBody) => {
    const payload = { ...body, clientMutationId: body.clientMutationId ?? newMutationId() };
    // La clé d'idempotence HTTP suit le clientMutationId : un rejeu reste un seul événement.
    return write<CourseProgram & { chapter: Chapter; replayed?: boolean }>(
      "POST",
      `${BASE}/chapters/${id(chapterId)}/${action}`,
      payload,
      payload.clientMutationId,
    );
  },
  getChapterHistory: (chapterId: string) => api.get<ChapterHistory>(`${BASE}/chapters/${id(chapterId)}/history`),
  getJournal: (params: { academicYearId?: string; classId?: string; schoolCourseId?: string; cursor?: string; limit?: string } = {}) =>
    api.get<{ events: StaffEvent[]; nextCursor: string | null }>(`${BASE}/journal${query(params)}`),
  listValidations: (classId?: string) => api.get<{ pending: PendingValidation[] }>(`${BASE}/validations${query({ classId })}`),

  getStudentOverview: (studentId: string, academicYearId?: string) =>
    api.get<StudentOverview>(`${BASE}/students/${id(studentId)}/overview${query({ academicYearId })}`),
  getStudentJournal: (studentId: string, params: { cursor?: string; academicYearId?: string } = {}) =>
    api.get<StudentJournal>(`${BASE}/students/${id(studentId)}/journal${query(params)}`),
};
