import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import {
  Badge,
  Button,
  DashboardLayout,
  EmptyState,
  ErrorState,
  FormField,
  InlineAlert,
  LoadingState,
  SectionHeader,
  Select,
  Textarea,
} from "../../design-system";
import { formatDay, formatPercent, journalSentence, pedagoErrorMessage, pendingTitle } from "../../lib/pedagogicalProgress";
import { pedagogicalProgressApi, type ChapterHistory, type PendingValidation } from "../../lib/pedagogicalProgressApi";
import { hasPedagoPermission } from "../../lib/permissions";
import { usePermissionContext } from "../../lib/usePermissionContext";
import { CoverageDisclaimer, PedagoTabs } from "./components";

/** File de validation : soumissions en attente, avant / après, historique, décision. */
export function ValidationQueuePage() {
  const ctx = usePermissionContext();
  const canDecideToken = hasPedagoPermission(ctx, "Progression pédagogique — Valider", "CREATE");
  const [params, setParams] = useSearchParams();
  const [pending, setPending] = useState<PendingValidation[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [classId, setClassId] = useState("");
  const [feedback, setFeedback] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const selectedId = params.get("chapterId");

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setPending((await pedagogicalProgressApi.listValidations()).pending);
    } catch (error) {
      setLoadError(pedagoErrorMessage(error));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const classOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of pending ?? []) map.set(row.classId, row.className);
    return [{ value: "", label: "Toutes les classes" }, ...[...map.entries()].map(([value, label]) => ({ value, label }))];
  }, [pending]);
  const visible = (pending ?? []).filter((row) => !classId || row.classId === classId);
  const selected = (pending ?? []).find((row) => row.id === selectedId) ?? null;

  const select = (chapterId: string | null) => {
    const next = new URLSearchParams(params);
    if (chapterId) next.set("chapterId", chapterId);
    else next.delete("chapterId");
    setParams(next, { replace: true });
  };

  return (
    <DashboardLayout>
      <DashboardLayout.Header>
        <SectionHeader title="Validation pédagogique" description="Progressions déclarées en attente de validation." />
      </DashboardLayout.Header>
      <DashboardLayout.Content>
        <div className="space-y-4">
          <PedagoTabs />
          <CoverageDisclaimer />
          {feedback ? <InlineAlert tone={feedback.tone}>{feedback.text}</InlineAlert> : null}
          {loadError ? <ErrorState message={loadError} /> : null}
          {!pending && !loadError ? <LoadingState message="Chargement de la file…" /> : null}
          {selectedId && pending && !selected ? (
            <InlineAlert tone="info">Cette soumission a déjà été traitée ou n'est plus accessible.</InlineAlert>
          ) : null}
          {classOptions.length > 2 ? (
            <div className="max-w-xs">
              <Select aria-label="Filtrer par classe" options={classOptions} value={classId} onChange={(event) => setClassId(event.target.value)} />
            </div>
          ) : null}
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,460px)]">
            <section aria-label="Soumissions en attente" className="space-y-2">
              {pending && visible.length === 0 ? <EmptyState title="Aucune soumission en attente" description="Toutes les progressions soumises ont été traitées." /> : null}
              {visible.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => select(row.id)}
                  className={`w-full rounded-xl border p-3 text-left ${selectedId === row.id ? "border-brand bg-brand-50" : "border-line bg-white"}`}
                  data-testid={`pending-${row.id}`}
                >
                  <p className="font-semibold text-ink">{pendingTitle(row)}</p>
                  <p className="text-xs text-muted">
                    {formatPercent(row.validatedPercent ?? 0)} → <strong>{formatPercent(row.submittedPercent)}</strong> · soumis le {formatDay(row.submittedAt)}
                  </p>
                  {!row.canDecide ? (
                    <Badge tone="warning">{row.selfDecision ? "Auto-validation interdite" : "Lecture seule"}</Badge>
                  ) : null}
                </button>
              ))}
            </section>
            <aside>
              {selected ? (
                <ValidationDetail
                  key={`${selected.id}:${selected.submittedProgressVersion}`}
                  row={selected}
                  canDecide={canDecideToken && selected.canDecide}
                  onDone={async (text, tone) => {
                    setFeedback({ tone, text });
                    if (tone === "success") select(null);
                    await load();
                  }}
                />
              ) : (
                <div className="rounded-2xl border border-dashed border-line p-6 text-sm text-muted">Sélectionnez une soumission.</div>
              )}
            </aside>
          </div>
        </div>
      </DashboardLayout.Content>
    </DashboardLayout>
  );
}

function ValidationDetail({
  row,
  canDecide,
  onDone,
}: {
  row: PendingValidation;
  canDecide: boolean;
  onDone: (text: string, tone: "success" | "danger") => Promise<void>;
}) {
  const [history, setHistory] = useState<ChapterHistory | null>(null);
  const [comment, setComment] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    pedagogicalProgressApi
      .getChapterHistory(row.id)
      .then((result) => alive && setHistory(result))
      .catch(() => alive && setHistory(null));
    return () => {
      alive = false;
    };
  }, [row.id]);

  const decide = async (action: "validate" | "request-correction") => {
    setBusy(true);
    try {
      await pedagogicalProgressApi.transition(row.id, action, {
        expectedProgressVersion: row.submittedProgressVersion,
        ...(action === "validate" ? { comment: comment.trim() || undefined } : { reason: reason.trim() }),
      });
      await onDone(action === "validate" ? "Progression validée." : "Correction demandée à l'enseignant.", "success");
    } catch (error) {
      await onDone(pedagoErrorMessage(error), "danger");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3 rounded-2xl border border-line bg-white p-4" data-testid="validation-detail">
      <h2 className="text-base font-black text-ink">{pendingTitle(row)}</h2>
      <div className="grid grid-cols-2 gap-2 text-sm">
        <div className="rounded-xl bg-slate-50 p-3">
          <p className="text-xs text-muted">Avant (validé)</p>
          <p className="text-lg font-black text-ink">{formatPercent(row.validatedPercent ?? 0)}</p>
        </div>
        <div className="rounded-xl bg-brand-50 p-3">
          <p className="text-xs text-muted">Après (soumis)</p>
          <p className="text-lg font-black text-ink">{formatPercent(row.submittedPercent)}</p>
        </div>
      </div>
      {row.coveredTopics ? (
        <p className="text-sm">
          <strong>Notions abordées :</strong> {row.coveredTopics}
        </p>
      ) : null}
      {row.publicNote ? (
        <p className="text-sm">
          <strong>Note publique :</strong> {row.publicNote}
        </p>
      ) : null}
      <Link
        className="text-sm font-semibold text-brand hover:underline"
        to={`/progression-pedagogique/cours/${encodeURIComponent(row.schoolCourseId)}?chapterId=${encodeURIComponent(row.id)}`}
      >
        Voir dans la table des matières →
      </Link>
      {canDecide ? (
        <div className="space-y-2 border-t border-line pt-3">
          <FormField label="Commentaire (facultatif)" htmlFor="validate-comment">
            <Textarea id="validate-comment" value={comment} onChange={(event) => setComment(event.target.value)} />
          </FormField>
          <Button disabled={busy} onClick={() => void decide("validate")}>
            Valider
          </Button>
          <FormField label="Motif de la demande de correction" htmlFor="correction-reason" required>
            <Textarea id="correction-reason" value={reason} onChange={(event) => setReason(event.target.value)} />
          </FormField>
          <Button variant="secondary" disabled={busy || !reason.trim()} onClick={() => void decide("request-correction")}>
            Demander une correction
          </Button>
        </div>
      ) : (
        <InlineAlert tone="info">
          {row.selfDecision ? "Vous avez soumis ou enseignez ce cours : une autre personne autorisée doit valider." : "Vous ne pouvez pas décider sur cette soumission."}
        </InlineAlert>
      )}
      <div className="space-y-1 border-t border-line pt-3">
        <h3 className="text-sm font-black text-ink">Historique</h3>
        <ul className="space-y-1 text-xs text-muted">
          {(history?.events ?? []).map((event) => (
            <li key={event.id}>
              <span className="font-semibold text-ink">{formatDay(event.occurredOn)}</span> — {journalSentence(event)}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export default ValidationQueuePage;
