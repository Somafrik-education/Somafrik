import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { DashboardLayout, EmptyState, ErrorState, LoadingState, SectionHeader } from "../../design-system";
import { buildDashboard, formatPercent, pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import { pedagogicalProgressApi, type CourseRow } from "../../lib/pedagogicalProgressApi";
import { CoverageBars, CoverageDisclaimer, PedagoTabs } from "./components";

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-2xl border border-line bg-white p-4">
      <p className="text-xs font-semibold uppercase text-muted">{label}</p>
      <p className="mt-1 text-2xl font-black text-ink">{value}</p>
      {hint ? <p className="text-xs text-muted">{hint}</p> : null}
    </div>
  );
}

/** Tableau de bord de supervision : agrégé côté client à partir des cours du périmètre. */
export function SupervisionDashboardPage() {
  const [courses, setCourses] = useState<CourseRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  const summary = useMemo(() => (courses ? buildDashboard(courses) : null), [courses]);
  const attention = (courses ?? [])
    .filter((course) => course.moduleActive && (course.progress.counts.late > 0 || course.progress.counts.correctionRequested > 0 || course.progress.status === "not_provided"))
    .slice(0, 12);

  return (
    <DashboardLayout>
      <DashboardLayout.Header>
        <SectionHeader title="Tableau de bord pédagogique" description="Couverture des programmes par classe et points d'attention." />
      </DashboardLayout.Header>
      <DashboardLayout.Content>
        <div className="space-y-4">
          <PedagoTabs />
          <CoverageDisclaimer />
          {error ? <ErrorState message={error} /> : null}
          {!summary && !error ? <LoadingState message="Calcul des indicateurs…" /> : null}
          {summary ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="dashboard-tiles">
                <Tile label="Couverture validée (moyenne)" value={formatPercent(summary.validatedPercent)} hint={`Déclarée : ${formatPercent(summary.declaredPercent)}`} />
                <Tile label="Cours actifs" value={`${summary.activeCourses} / ${summary.courses}`} hint={`${summary.withoutProgram} sans table des matières`} />
                <Tile label="En attente de validation" value={String(summary.pendingValidation)} hint={`${summary.correctionRequested} correction(s) demandée(s)`} />
                <Tile label="Chapitres en retard" value={String(summary.late)} />
              </div>
              <section className="space-y-2 rounded-2xl border border-line bg-white p-4" aria-labelledby="by-class">
                <h2 id="by-class" className="text-base font-black text-ink">
                  Par classe
                </h2>
                {summary.byClass.length === 0 ? <EmptyState title="Aucune classe" /> : null}
                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {summary.byClass.map((group) => (
                    <div key={group.key} className="space-y-2 rounded-xl border border-line p-3" data-testid={`class-${group.key}`}>
                      <div className="flex items-baseline justify-between">
                        <p className="font-semibold text-ink">{group.label}</p>
                        <p className="text-xs text-muted">
                          {group.activeCourses}/{group.courses} cours actifs
                        </p>
                      </div>
                      {group.activeCourses ? (
                        <CoverageBars validatedPercent={group.validatedPercent} declaredPercent={group.declaredPercent} compact />
                      ) : (
                        <p className="text-xs text-muted">Module inactif pour cette classe.</p>
                      )}
                      <p className="text-xs text-muted">
                        {group.pendingValidation} en attente · {group.late} en retard · {group.withoutProgram} sans programme
                      </p>
                    </div>
                  ))}
                </div>
              </section>
              {attention.length ? (
                <section className="space-y-2 rounded-2xl border border-line bg-white p-4" aria-labelledby="attention">
                  <h2 id="attention" className="text-base font-black text-ink">
                    Points d'attention
                  </h2>
                  <ul className="divide-y divide-line text-sm">
                    {attention.map((course) => (
                      <li key={course.schoolCourseId} className="flex items-center justify-between gap-2 py-2">
                        <span>
                          {course.subjectName} — {course.className}
                        </span>
                        <span className="text-xs text-muted">
                          {course.progress.status === "not_provided"
                            ? "Non renseigné"
                            : `${course.progress.counts.late} en retard · ${course.progress.counts.correctionRequested} correction(s)`}
                        </span>
                        <Link className="text-xs font-semibold text-brand hover:underline" to={`/progression-pedagogique/cours/${encodeURIComponent(course.schoolCourseId)}`}>
                          Ouvrir
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </>
          ) : null}
        </div>
      </DashboardLayout.Content>
    </DashboardLayout>
  );
}

export default SupervisionDashboardPage;
