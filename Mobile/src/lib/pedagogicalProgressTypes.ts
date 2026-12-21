/**
 * PEDAGO-PROGRESSION-01 / PR 2 — contrat API (miroir exact de web/src/lib/pedagogicalProgressApi.ts).
 * Toute évolution doit être faite des deux côtés (test de parité `pedagogicalProgress.parity.test.ts`).
 */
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

