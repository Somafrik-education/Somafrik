import { useCallback, useEffect, useState } from "react";
import { Badge, Button, DashboardLayout, EmptyState, ErrorState, LoadingState, SectionHeader } from "../../design-system";
import { formatDay, journalSentence, pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import { pedagogicalProgressApi, type StaffEvent } from "../../lib/pedagogicalProgressApi";
import { CoverageDisclaimer, PedagoTabs } from "./components";

/** Journal de classe côté personnel : événements publics et internes du périmètre. */
export function StaffJournalPage() {
  const [events, setEvents] = useState<StaffEvent[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (after?: string) => {
    setLoading(true);
    try {
      const page = await pedagogicalProgressApi.getJournal(after ? { cursor: after } : {});
      setEvents((current) => (after ? [...(current ?? []), ...page.events] : page.events));
      setCursor(page.nextCursor);
    } catch (err) {
      setError(pedagoErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <DashboardLayout>
      <DashboardLayout.Header>
        <SectionHeader title="Journal de classe" description="Chronologie des déclarations et décisions du périmètre." />
      </DashboardLayout.Header>
      <DashboardLayout.Content>
        <div className="space-y-4">
          <PedagoTabs />
          <CoverageDisclaimer />
          {error ? <ErrorState message={error} /> : null}
          {!events && !error ? <LoadingState message="Chargement du journal…" /> : null}
          {events && events.length === 0 ? <EmptyState title="Aucun événement" /> : null}
          <ol className="space-y-2" data-testid="staff-journal">
            {(events ?? []).map((event) => (
              <li key={event.id} className="rounded-xl border border-line bg-white p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-ink">{formatDay(event.occurredOn)}</span>
                  <span className="flex gap-1">
                    {event.className ? <Badge tone="neutral">{event.className}</Badge> : null}
                    {event.visibility === "internal" ? <Badge tone="warning">Interne</Badge> : <Badge tone="info">Public</Badge>}
                  </span>
                </div>
                <p className="text-ink">{journalSentence(event)}</p>
                {event.coveredTopics ? <p className="text-xs text-muted">Notions : {event.coveredTopics}</p> : null}
                {event.publicNote ? <p className="text-xs text-muted">Note : {event.publicNote}</p> : null}
                {event.internalNote ? <p className="text-xs text-muted">Motif : {event.internalNote}</p> : null}
                {event.actorDisplayName ? <p className="text-xs text-muted">Par {event.actorDisplayName}</p> : null}
              </li>
            ))}
          </ol>
          {cursor ? (
            <Button variant="secondary" disabled={loading} onClick={() => void load(cursor)}>
              Afficher plus
            </Button>
          ) : null}
        </div>
      </DashboardLayout.Content>
    </DashboardLayout>
  );
}

export default StaffJournalPage;
