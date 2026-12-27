import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Badge,
  DashboardLayout,
  EmptyState,
  ErrorState,
  LoadingState,
  SectionHeader,
  Select,
} from "../../design-system";
import { pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import { pedagogicalProgressApi, type CourseRow } from "../../lib/pedagogicalProgressApi";
import { CoverageDisclaimer, PedagoTabs, ProgressSummaryBlock } from "./components";

/** « Mes cours » : cours du périmètre (enseignant affecté ou établissement) et leur couverture. */
export function TeacherCoursesPage() {
  const [courses, setCourses] = useState<CourseRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [classId, setClassId] = useState("");

  useEffect(() => {
    let alive = true;
    pedagogicalProgressApi
      .listCourses()
      .then((response) => alive && setCourses(response.courses))
      .catch((err) => alive && setError(pedagoErrorMessage(err)));
    return () => {
      alive = false;
    };
  }, []);

  const classOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const course of courses ?? []) map.set(course.classId, course.className);
    return [
      { value: "", label: "Toutes les classes" },
      ...[...map.entries()].sort((a, b) => a[1].localeCompare(b[1], "fr")).map(([value, label]) => ({ value, label })),
    ];
  }, [courses]);

  const visible = (courses ?? []).filter((course) => !classId || course.classId === classId);

  return (
    <DashboardLayout>
      <DashboardLayout.Header>
        <SectionHeader
          title="Progression pédagogique"
          description="Table des matières de chaque cours, déclaration de l'avancement et validation."
        />
      </DashboardLayout.Header>
      <DashboardLayout.Content>
        <div className="space-y-4">
          <PedagoTabs />
          <CoverageDisclaimer />
          {classOptions.length > 2 ? (
            <div className="max-w-xs">
              <Select aria-label="Filtrer par classe" options={classOptions} value={classId} onChange={(event) => setClassId(event.target.value)} />
            </div>
          ) : null}
          {error ? <ErrorState message={error} /> : null}
          {!courses && !error ? <LoadingState message="Chargement des cours…" /> : null}
          {courses && visible.length === 0 ? (
            <EmptyState title="Aucun cours" description="Aucun cours n'est rattaché à votre périmètre pour l'année en cours." />
          ) : null}
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {visible.map((course) => (
              <Link
                key={course.schoolCourseId}
                to={`/progression-pedagogique/cours/${encodeURIComponent(course.schoolCourseId)}`}
                className="flex flex-col gap-3 rounded-2xl border border-line bg-white p-4 transition hover:border-brand/40 hover:shadow-md"
                data-testid={`course-${course.schoolCourseId}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <p className="text-base font-black text-ink">{course.subjectName}</p>
                    <p className="text-sm text-muted">{course.className}</p>
                  </div>
                  {course.moduleActive ? <Badge tone="success">Actif</Badge> : <Badge tone="neutral">Module inactif</Badge>}
                </div>
                <ProgressSummaryBlock progress={course.progress} />
                <p className="text-xs text-muted">
                  {course.progress.counts.leaves} chapitre(s) · {course.progress.counts.pendingValidation} en attente ·{" "}
                  {course.progress.counts.late} en retard
                </p>
              </Link>
            ))}
          </div>
        </div>
      </DashboardLayout.Content>
    </DashboardLayout>
  );
}

export default TeacherCoursesPage;
