/**
 * PEDAGO-PROGRESSION-01 / PR 2 — client Mobile de `/api/v2/pedagogical-progress`.
 * L'établissement vient du jeton (aucun schoolCode envoyé). Écritures : `Idempotency-Key` +
 * `clientMutationId` pour les transitions (rejeu hors ligne idempotent côté serveur).
 */
import { httpRequest } from "./httpClient";
import type {
  ChapterHistory,
  ChapterInput,
  ClassSettingsRow,
  CourseProgram,
  CoursesResponse,
  PendingValidation,
  SchoolSettings,
  SettingsResponse,
  StaffEvent,
  StudentJournal,
  StudentOverview,
  TransitionAction,
  TransitionBody,
  WeightingMethod,
  Chapter,
} from "../lib/pedagogicalProgressTypes";

export const PEDAGO_API_BASE = "/v2/pedagogical-progress";

export function newMutationId(): string {
  const cryptoRef = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoRef && typeof cryptoRef.randomUUID === "function") return cryptoRef.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    return (char === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
}

function query(params: Record<string, string | null | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, value]) => Boolean(value))
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  return parts.length ? `?${parts.join("&")}` : "";
}

const id = (value: string) => encodeURIComponent(value);

function write<T>(method: "POST" | "PUT" | "PATCH", path: string, body: unknown, idempotencyKey = newMutationId()): Promise<T> {
  return httpRequest<T>(path, { method, body: JSON.stringify(body), idempotencyKey });
}

export function transitionPath(chapterId: string, action: TransitionAction): string {
  return `${PEDAGO_API_BASE}/chapters/${id(chapterId)}/${action}`;
}

export const pedagogicalProgressApi = {
  getSettings: (academicYearId?: string) => httpRequest<SettingsResponse>(`${PEDAGO_API_BASE}/settings${query({ academicYearId })}`),
  updateSchoolSettings: (body: { enabled?: boolean; familiesValidatedOnly?: boolean }) =>
    write<{ school: SchoolSettings }>("PUT", `${PEDAGO_API_BASE}/settings/school`, body),
  updateClassSettings: (classId: string, body: { enabled?: boolean; selfValidationAllowed?: boolean; expectedRowVersion?: number | null }) =>
    write<{ classSettings: ClassSettingsRow }>("PUT", `${PEDAGO_API_BASE}/settings/classes/${id(classId)}`, body),

  listCourses: (params: { academicYearId?: string; classId?: string } = {}) =>
    httpRequest<CoursesResponse>(`${PEDAGO_API_BASE}/courses${query(params)}`),
  getCourseProgram: (schoolCourseId: string) => httpRequest<CourseProgram>(`${PEDAGO_API_BASE}/courses/${id(schoolCourseId)}/program`),
  createProgram: (schoolCourseId: string, weightingMethod: WeightingMethod = "equal") =>
    write<CourseProgram>("POST", `${PEDAGO_API_BASE}/courses/${id(schoolCourseId)}/program`, { weightingMethod, clientMutationId: newMutationId() }),
  updateProgram: (programId: string, body: { weightingMethod: WeightingMethod; expectedRowVersion: number }) =>
    write<CourseProgram>("PATCH", `${PEDAGO_API_BASE}/programs/${id(programId)}`, body),
  addChapter: (programId: string, input: ChapterInput) =>
    write<CourseProgram>("POST", `${PEDAGO_API_BASE}/programs/${id(programId)}/chapters`, { ...input, clientMutationId: newMutationId() }),
  updateChapter: (chapterId: string, input: Partial<ChapterInput> & { expectedRowVersion: number }) =>
    write<CourseProgram>("PATCH", `${PEDAGO_API_BASE}/chapters/${id(chapterId)}`, input),
  reorderChapters: (programId: string, body: { chapterIds: string[]; parentChapterId?: string | null; expectedStructureVersion: number }) =>
    write<CourseProgram>("POST", `${PEDAGO_API_BASE}/programs/${id(programId)}/reorder`, body),
  archiveChapter: (chapterId: string, body: { expectedRowVersion: number; reason: string }) =>
    write<CourseProgram>("POST", `${PEDAGO_API_BASE}/chapters/${id(chapterId)}/archive`, body),

  /** Transition : la clé d'idempotence HTTP suit le clientMutationId (un rejeu = un seul événement). */
  transition: (chapterId: string, action: TransitionAction, body: TransitionBody & { clientMutationId: string }) =>
    write<CourseProgram & { chapter: Chapter; replayed?: boolean }>("POST", transitionPath(chapterId, action), body, body.clientMutationId),
  getChapterHistory: (chapterId: string) => httpRequest<ChapterHistory>(`${PEDAGO_API_BASE}/chapters/${id(chapterId)}/history`),
  getJournal: (params: { classId?: string; schoolCourseId?: string; cursor?: string } = {}) =>
    httpRequest<{ events: StaffEvent[]; nextCursor: string | null }>(`${PEDAGO_API_BASE}/journal${query(params)}`),
  listValidations: (classId?: string) => httpRequest<{ pending: PendingValidation[] }>(`${PEDAGO_API_BASE}/validations${query({ classId })}`),
  getStudentOverview: (studentId: string) => httpRequest<StudentOverview>(`${PEDAGO_API_BASE}/students/${id(studentId)}/overview`),
  getStudentJournal: (studentId: string, params: { cursor?: string } = {}) =>
    httpRequest<StudentJournal>(`${PEDAGO_API_BASE}/students/${id(studentId)}/journal${query(params)}`),
};
