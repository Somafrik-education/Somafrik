import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Badge,
  Button,
  DashboardLayout,
  EmptyState,
  ErrorState,
  FormField,
  LoadingState,
  SectionHeader,
  Select,
} from "../../design-system";
import { useAuth } from "../../context/AuthContext";
import { useData } from "../../context/DataContext";
import { isParentRole } from "../../lib/format";
import { parentLinkedStudents, parentStudentLabel } from "../../lib/parentNotes";
import {
  DECLARED_LABEL,
  FAMILY_VALIDATION_LABELS,
  familyChapterGroup,
  familyStudentId,
  formatDay,
  formatPercent,
  journalSentence,
  pedagoErrorMessage,
} from "../../lib/pedagogicalProgress";
import { pedagogicalProgressApi, type FamilyCourse, type FamilyEvent, type StudentOverview } from "../../lib/pedagogicalProgressApi";
import { CoverageBars, CoverageDisclaimer } from "./components";

const GROUP_LABELS = { done: "Terminés", in_progress: "En cours", upcoming: "À venir" } as const;

/** Journal de classe Parent / Élève : couverture par matière + fil chronologique (lecture seule). */
export function ClassJournalPage() {
  const { session } = useAuth();
  const { state } = useData();
  const user = session?.user ?? null;
  const parent = isParentRole(user?.role);
  const [params, setParams] = useSearchParams();

  const students = useMemo(() => {
    if (parent) {
      return parentLinkedStudents(user, state)
        .map((row) => ({ id: familyStudentId(row as Record<string, unknown>), label: parentStudentLabel(row) || "Élève" }))
        .filter((row): row is { id: string; label: string } => Boolean(row.id));
    }
    const own = familyStudentId((user?.linkedStudent ?? null) as Record<string, unknown> | null);
    return own ? [{ id: own, label: "Moi" }] : [];
  }, [parent, user, state]);

  const requested = params.get("studentId")?.toLowerCase() ?? "";
  const studentId = students.find((row) => row.id === requested)?.id ?? students[0]?.id ?? "";
  const focusChapterId = params.get("chapterId");

  const [overview, setOverview] = useState<StudentOverview | null>(null);
  const [events, setEvents] = useState<FamilyEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!studentId) return;
    let alive = true;
    setOverview(null);
    setEvents([]);
    setError(null);
    Promise.all([pedagogicalProgressApi.getStudentOverview(studentId), pedagogicalProgressApi.getStudentJournal(studentId)])
      .then(([nextOverview, journal]) => {
        if (!alive) return;
        setOverview(nextOverview);
        setEvents(journal.events);
        setCursor(journal.nextCursor);
      })
      .catch((err) => alive && setError(pedagoErrorMessage(err)));
    return () => {
      alive = false;
    };
  }, [studentId]);

  const loadMore = useCallback(async () => {
    if (!cursor || !studentId) return;
    setLoading(true);
    try {
      const page = await pedagogicalProgressApi.getStudentJournal(studentId, { cursor });
      setEvents((current) => [...current, ...page.events]);
      setCursor(page.nextCursor);
    } catch (err) {
      setError(pedagoErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [cursor, studentId]);

  const chooseStudent = (id: string) => {
    const next = new URLSearchParams(params);
    next.set("studentId", id);
    next.delete("chapterId");
    setParams(next, { replace: true });
  };

  return (
    <DashboardLayout>
      <DashboardLayout.Header>
        <SectionHeader title="Journal de classe" description="Avancement des programmes dans la classe et chronologie des cours." />
      </DashboardLayout.Header>
      <DashboardLayout.Content>
        <div className="space-y-4">
          <CoverageDisclaimer />
          {students.length === 0 ? (
            <EmptyState title="Aucun élève rattaché" description="Aucun élève n'est rattaché à votre compte." />
          ) : null}
          {parent && students.length > 1 ? (
            <div className="max-w-xs">
              <FormField label="Enfant" htmlFor="journal-child">
                <Select id="journal-child" value={studentId} options={students.map((row) => ({ value: row.id, label: row.label }))} onChange={(event) => chooseStudent(event.target.value)} />
              </FormField>
            </div>
          ) : null}
          {error ? <ErrorState message={error} /> : null}
          {studentId && !overview && !error ? <LoadingState message="Chargement du journal de classe…" /> : null}
          {overview ? (
            <>
              <p className="text-sm text-muted">
                Classe : <strong className="text-ink">{overview.className ?? "—"}</strong>
                {overview.validatedOnly ? " · seule la progression validée par l'établissement est affichée" : ""}
              </p>
              {overview.courses.length === 0 ? <EmptyState title="Aucun programme publié" description="Les programmes apparaîtront dès qu'ils seront renseignés." /> : null}
              <div className="grid gap-3 lg:grid-cols-2" data-testid="family-courses">
                {overview.courses.map((course) => (
                  <FamilyCourseCard key={course.schoolCourseId} course={course} validatedOnly={overview.validatedOnly} focusChapterId={focusChapterId} />
                ))}
              </div>
              <section className="space-y-2" aria-labelledby="family-feed">
                <h2 id="family-feed" className="text-base font-black text-ink">
                  Fil chronologique
                </h2>
                {events.length === 0 ? <p className="text-sm text-muted">Aucun événement pour le moment.</p> : null}
                <ol className="space-y-2" data-testid="family-journal">
                  {events.map((event) => (
                    <li key={event.id} className="rounded-xl border border-line bg-white p-3 text-sm">
                      <p>
                        <span className="font-semibold text-ink">{formatDay(event.occurredOn)}</span> — {journalSentence(event)}
                      </p>
                      {event.coveredTopics ? <p className="text-xs text-muted">Notions abordées : {event.coveredTopics}</p> : null}
                      {event.publicNote ? <p className="text-xs text-muted">{event.publicNote}</p> : null}
                    </li>
                  ))}
                </ol>
                {cursor ? (
                  <Button variant="secondary" disabled={loading} onClick={() => void loadMore()}>
                    Afficher plus
                  </Button>
                ) : null}
              </section>
            </>
          ) : null}
        </div>
      </DashboardLayout.Content>
    </DashboardLayout>
  );
}

function FamilyCourseCard({ course, validatedOnly, focusChapterId }: { course: FamilyCourse; validatedOnly: boolean; focusChapterId: string | null }) {
  const groups = { done: [], in_progress: [], upcoming: [] } as Record<keyof typeof GROUP_LABELS, FamilyCourse["chapters"]>;
  for (const chapter of [...course.chapters].sort((a, b) => a.displayOrder - b.displayOrder)) groups[familyChapterGroup(chapter)].push(chapter);
  return (
    <article className="space-y-3 rounded-2xl border border-line bg-white p-4" data-testid={`family-course-${course.schoolCourseId}`}>
      <div className="flex items-start justify-between gap-2">
        <h3 className="text-base font-black text-ink">{course.subjectName}</h3>
        {course.status === "not_provided" ? <Badge tone="neutral">{course.statusLabel ?? "Non renseigné"}</Badge> : null}
      </div>
      {course.status !== "not_provided" ? (
        <CoverageBars validatedPercent={course.validatedPercent} declaredPercent={validatedOnly ? undefined : (course.declaredPercent ?? null)} showDeclared={!validatedOnly} />
      ) : null}
      {(Object.keys(GROUP_LABELS) as Array<keyof typeof GROUP_LABELS>).map((key) =>
        groups[key].length ? (
          <div key={key}>
            <p className="text-xs font-semibold uppercase text-muted">
              {GROUP_LABELS[key]} ({groups[key].length})
            </p>
            <ul className="mt-1 space-y-1 text-sm">
              {groups[key].map((chapter) => (
                <li key={chapter.id} className={`rounded-lg px-2 py-1 ${focusChapterId === chapter.id ? "bg-brand-50 ring-1 ring-brand" : ""}`} data-testid={`family-chapter-${chapter.id}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className={chapter.parentChapterId ? "pl-4" : ""}>{chapter.title}</span>
                    <span className="text-xs text-muted">
                      {formatPercent(chapter.validatedPercent ?? 0)}
                      {!validatedOnly && chapter.declaredPercent !== undefined ? ` · ${DECLARED_LABEL.toLowerCase()} ${formatPercent(chapter.declaredPercent)}` : ""}
                    </span>
                  </div>
                  {!validatedOnly && chapter.validationStatus ? (
                    <span className="text-xs text-muted">{FAMILY_VALIDATION_LABELS[chapter.validationStatus] ?? ""}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null,
      )}
    </article>
  );
}

export default ClassJournalPage;
