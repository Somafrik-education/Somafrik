import { afterEach, describe, expect, it, vi } from "vitest";
import { pedagogicalProgressApi } from "./pedagogicalProgressApi";

vi.mock("./apiUrl", () => ({ API_URL: "https://api.example.test" }));

// Keep the actual shared HTTP client: mocking api.get/post hides duplicate prefixes.
const cases: Array<[string, string, () => Promise<unknown>]> = [
  ["GET", "/settings?academicYearId=year", () => pedagogicalProgressApi.getSettings("year")],
  ["PUT", "/settings/school", () => pedagogicalProgressApi.updateSchoolSettings({ enabled: true })],
  ["PUT", "/settings/classes/class%2F1", () => pedagogicalProgressApi.updateClassSettings("class/1", { enabled: true })],
  ["GET", "/courses?academicYearId=year&classId=class", () => pedagogicalProgressApi.listCourses({ academicYearId: "year", classId: "class" })],
  ["GET", "/courses/course/program", () => pedagogicalProgressApi.getCourseProgram("course")],
  ["POST", "/courses/course/program", () => pedagogicalProgressApi.createProgram("course")],
  ["PATCH", "/programs/program", () => pedagogicalProgressApi.updateProgram("program", { weightingMethod: "equal", expectedRowVersion: 1 })],
  ["POST", "/programs/program/chapters", () => pedagogicalProgressApi.addChapter("program", { title: "Chapitre" })],
  ["PATCH", "/chapters/chapter", () => pedagogicalProgressApi.updateChapter("chapter", { title: "Titre", expectedRowVersion: 1 })],
  ["POST", "/programs/program/reorder", () => pedagogicalProgressApi.reorderChapters("program", { chapterIds: ["chapter"], expectedStructureVersion: 1 })],
  ["POST", "/chapters/chapter/archive", () => pedagogicalProgressApi.archiveChapter("chapter", { expectedRowVersion: 1, reason: "Motif" })],
  ["POST", "/chapters/chapter/start", () => pedagogicalProgressApi.transition("chapter", "start", { clientMutationId: "mutation-1" })],
  ["POST", "/chapters/chapter/progress", () => pedagogicalProgressApi.transition("chapter", "progress", { clientMutationId: "mutation-1" })],
  ["POST", "/chapters/chapter/complete", () => pedagogicalProgressApi.transition("chapter", "complete", { clientMutationId: "mutation-1" })],
  ["POST", "/chapters/chapter/submit", () => pedagogicalProgressApi.transition("chapter", "submit", { clientMutationId: "mutation-1" })],
  ["POST", "/chapters/chapter/reopen", () => pedagogicalProgressApi.transition("chapter", "reopen", { clientMutationId: "mutation-1" })],
  ["POST", "/chapters/chapter/validate", () => pedagogicalProgressApi.transition("chapter", "validate", { clientMutationId: "mutation-1" })],
  ["POST", "/chapters/chapter/request-correction", () => pedagogicalProgressApi.transition("chapter", "request-correction", { clientMutationId: "mutation-1" })],
  ["GET", "/chapters/chapter/history", () => pedagogicalProgressApi.getChapterHistory("chapter")],
  ["GET", "/journal?cursor=next", () => pedagogicalProgressApi.getJournal({ cursor: "next" })],
  ["GET", "/validations?classId=class", () => pedagogicalProgressApi.listValidations("class")],
  ["GET", "/students/student/overview?academicYearId=year", () => pedagogicalProgressApi.getStudentOverview("student", "year")],
  ["GET", "/students/student/journal?cursor=next", () => pedagogicalProgressApi.getStudentJournal("student", { cursor: "next" })],
];

afterEach(() => vi.unstubAllGlobals());

describe("Pedagogical progress — actual HTTP URL contract", () => {
  it.each(cases)("%s %s", async (method, path, send) => {
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
      new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await send();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.example.test/api/v2/pedagogical-progress${path}`);
    expect(init.method ?? "GET").toBe(method);
    if (method !== "GET") {
      const headers = new Headers(init.headers);
      expect(headers.get("Idempotency-Key")).toBeTruthy();
      if (path.startsWith("/chapters/chapter/") && path !== "/chapters/chapter/archive") {
        expect(headers.get("Idempotency-Key")).toBe("mutation-1");
        expect(JSON.parse(String(init.body)).clientMutationId).toBe("mutation-1");
      }
    }
  });
});
