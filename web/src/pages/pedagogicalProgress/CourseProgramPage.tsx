import { useCallback, useEffect, useMemo, useState, type DragEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import {
  Badge,
  Button,
  DashboardLayout,
  EmptyState,
  ErrorState,
  FormField,
  InlineAlert,
  Input,
  LoadingState,
  Modal,
  SectionHeader,
  Select,
  Textarea,
} from "../../design-system";
import { DateInput } from "../../components/ui/DateInput";
import {
  ACTION_LABELS,
  WEIGHTING_LABELS,
  chapterActions,
  formatDay,
  formatPercent,
  journalSentence,
  moveWithinLevel,
  orderChapters,
  pedagoErrorMessage,
  type ChapterAction,
  weightingIssueMessage,
} from "../../lib/pedagogicalProgress";
import {
  pedagogicalProgressApi,
  type Chapter,
  type ChapterHistory,
  type ChapterInput,
  type CourseProgram,
  type WeightingMethod,
} from "../../lib/pedagogicalProgressApi";
import { hasPedagoPermission } from "../../lib/permissions";
import { usePermissionContext } from "../../lib/usePermissionContext";
import { ChapterBadges, CoverageBars, CoverageDisclaimer, PedagoTabs, PercentInput } from "./components";

const FEATURE = "Progression pédagogique";
const WEIGHTING_OPTIONS = (Object.keys(WEIGHTING_LABELS) as WeightingMethod[]).map((value) => ({ value, label: WEIGHTING_LABELS[value] }));

type ChapterForm = {
  title: string;
  description: string;
  objectives: string;
  plannedHours: string;
  weight: string;
  plannedStartDate: string;
  plannedEndDate: string;
  parentChapterId: string;
};

const EMPTY_FORM: ChapterForm = {
  title: "",
  description: "",
  objectives: "",
  plannedHours: "",
  weight: "1",
  plannedStartDate: "",
  plannedEndDate: "",
  parentChapterId: "",
};

function formFromChapter(chapter: Chapter): ChapterForm {
  return {
    title: chapter.title,
    description: chapter.description ?? "",
    objectives: chapter.objectives ?? "",
    plannedHours: chapter.plannedHours === null ? "" : String(chapter.plannedHours),
    weight: String(chapter.weight ?? 1),
    plannedStartDate: chapter.plannedStartDate?.slice(0, 10) ?? "",
    plannedEndDate: chapter.plannedEndDate?.slice(0, 10) ?? "",
    parentChapterId: chapter.parentChapterId ?? "",
  };
}

function inputFromForm(form: ChapterForm): ChapterInput {
  return {
    title: form.title.trim(),
    description: form.description.trim() || null,
    objectives: form.objectives.trim() || null,
    plannedHours: form.plannedHours === "" ? null : Number(form.plannedHours),
    weight: form.weight === "" ? 1 : Number(form.weight),
    plannedStartDate: form.plannedStartDate || null,
    plannedEndDate: form.plannedEndDate || null,
    parentChapterId: form.parentChapterId || null,
  };
}

/** Table des matières d'un cours : structure (création, ordre, archivage) + déclaration par chapitre. */
export function CourseProgramPage() {
  const { schoolCourseId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const ctx = usePermissionContext();
  const can = {
    create: hasPedagoPermission(ctx, FEATURE, "CREATE"),
    update: hasPedagoPermission(ctx, FEATURE, "UPDATE"),
    archive: hasPedagoPermission(ctx, FEATURE, "DELETE"),
  };
  const [data, setData] = useState<CourseProgram | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [editor, setEditor] = useState<{ mode: "create" | "edit"; chapter?: Chapter; form: ChapterForm } | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<{ chapter: Chapter; reason: string } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [newWeighting, setNewWeighting] = useState<WeightingMethod>("equal");
  const selectedId = params.get("chapterId");

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setData(await pedagogicalProgressApi.getCourseProgram(schoolCourseId));
    } catch (error) {
      setLoadError(pedagoErrorMessage(error));
    }
  }, [schoolCourseId]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await action();
      setFeedback({ tone: "success", text: success });
      await load();
      return true;
    } catch (error) {
      setFeedback({ tone: "danger", text: pedagoErrorMessage(error) });
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const chapters = useMemo(() => {
    const list = (data?.chapters ?? []).filter((chapter) => showArchived || !chapter.archivedAt);
    return orderChapters(list);
  }, [data, showArchived]);
  const selected = data?.chapters.find((chapter) => chapter.id === selectedId) ?? null;
  const writable = Boolean(data?.moduleActive && data.program);
  const topLevel = (data?.chapters ?? []).filter((chapter) => !chapter.parentChapterId && !chapter.archivedAt);

  const select = (chapterId: string | null) => {
    const next = new URLSearchParams(params);
    if (chapterId) next.set("chapterId", chapterId);
    else next.delete("chapterId");
    setParams(next, { replace: true });
  };

  const reorder = (ids: string[], parentChapterId: string | null) => {
    if (!data?.program) return;
    const program = data.program;
    void run(
      () => pedagogicalProgressApi.reorderChapters(program.id, { chapterIds: ids, parentChapterId, expectedStructureVersion: program.structureVersion }),
      "Ordre des chapitres enregistré.",
    );
  };

  const move = (chapterId: string, direction: -1 | 1) => {
    const result = moveWithinLevel(data?.chapters ?? [], chapterId, direction);
    if (result) reorder(result.ids, result.parentChapterId);
  };

  const onDrop = (event: DragEvent, targetId: string) => {
    event.preventDefault();
    const source = data?.chapters.find((chapter) => chapter.id === dragId);
    const target = data?.chapters.find((chapter) => chapter.id === targetId);
    setDragId(null);
    if (!source || !target || source.id === target.id) return;
    if ((source.parentChapterId ?? null) !== (target.parentChapterId ?? null)) {
      setFeedback({ tone: "danger", text: "Déplacement possible uniquement au sein du même niveau." });
      return;
    }
    const level = (data?.chapters ?? [])
      .filter((chapter) => !chapter.archivedAt && (chapter.parentChapterId ?? null) === (source.parentChapterId ?? null))
      .sort((a, b) => a.displayOrder - b.displayOrder)
      .map((chapter) => chapter.id);
    const without = level.filter((id) => id !== source.id);
    without.splice(without.indexOf(target.id) + (source.displayOrder < target.displayOrder ? 1 : 0), 0, source.id);
    reorder(without, source.parentChapterId ?? null);
  };

  const saveEditor = async () => {
    if (!editor || !data?.program) return;
    const input = inputFromForm(editor.form);
    if (!input.title) {
      setFeedback({ tone: "danger", text: "Le titre du chapitre est obligatoire." });
      return;
    }
    const programId = data.program.id;
    const chapter = editor.chapter;
    const ok =
      editor.mode === "create"
        ? await run(() => pedagogicalProgressApi.addChapter(programId, input), "Chapitre ajouté.")
        : chapter
          ? await run(() => {
              // Le parent n'est pas modifiable après création (structure gérée par l'ordre / l'archivage).
              const details: Partial<ChapterInput> = { ...input };
              delete details.parentChapterId;
              return pedagogicalProgressApi.updateChapter(chapter.id, { ...details, expectedRowVersion: chapter.rowVersion });
            }, "Chapitre mis à jour.")
          : false;
    if (ok) setEditor(null);
  };

  return (
    <DashboardLayout>
      <DashboardLayout.Header>
        <SectionHeader
          title={data ? `${data.course.subjectName} — ${data.course.className}` : "Programme du cours"}
          description="Table des matières et couverture du programme."
          actions={
            <Link to="/progression-pedagogique" className="text-sm font-semibold text-brand hover:underline">
              ← Mes cours
            </Link>
          }
        />
      </DashboardLayout.Header>
      <DashboardLayout.Content>
        <div className="space-y-4">
          <PedagoTabs />
          <CoverageDisclaimer />
          {loadError ? <ErrorState message={loadError} /> : null}
          {!data && !loadError ? <LoadingState message="Chargement du programme…" /> : null}
          {feedback ? <InlineAlert tone={feedback.tone}>{feedback.text}</InlineAlert> : null}
          {data && !data.moduleActive ? (
            <InlineAlert tone="warning" title="Module inactif pour cette classe">
              Le programme reste consultable ; les modifications sont suspendues.
            </InlineAlert>
          ) : null}

          {data && !data.program ? (
            <EmptyState
              title="Aucune table des matières"
              description="Créez la table des matières de ce cours pour déclarer son avancement."
              action={
                can.create && data.moduleActive ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      aria-label="Méthode de pondération"
                      options={WEIGHTING_OPTIONS}
                      value={newWeighting}
                      onChange={(event) => setNewWeighting(event.target.value as WeightingMethod)}
                    />
                    <Button
                      disabled={busy}
                      onClick={() => void run(() => pedagogicalProgressApi.createProgram(schoolCourseId, newWeighting), "Table des matières créée.")}
                    >
                      Créer la table des matières
                    </Button>
                  </div>
                ) : undefined
              }
            />
          ) : null}

          {data?.program ? (
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,420px)]">
              <section className="space-y-3 rounded-2xl border border-line bg-white p-4" aria-labelledby="toc-title">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 id="toc-title" className="text-base font-black text-ink">
                    Table des matières
                  </h2>
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      aria-label="Méthode de pondération"
                      options={WEIGHTING_OPTIONS}
                      value={data.program.weightingMethod}
                      disabled={!can.update || !writable || busy}
                      onChange={(event) => {
                        const program = data.program!;
                        void run(
                          () =>
                            pedagogicalProgressApi.updateProgram(program.id, {
                              weightingMethod: event.target.value as WeightingMethod,
                              expectedRowVersion: program.rowVersion,
                            }),
                          "Pondération mise à jour.",
                        );
                      }}
                    />
                    {can.create && writable ? (
                      <Button size="sm" onClick={() => setEditor({ mode: "create", form: { ...EMPTY_FORM } })}>
                        Ajouter un chapitre
                      </Button>
                    ) : null}
                  </div>
                </div>
                <CoverageBars validatedPercent={data.progress.validatedPercent} declaredPercent={data.progress.declaredPercent} />
                {data.progress.weightingIssue ? <InlineAlert tone="warning">{weightingIssueMessage(data.progress.weightingIssue)}</InlineAlert> : null}
                <label className="flex items-center gap-2 text-xs text-muted">
                  <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
                  Afficher les chapitres archivés
                </label>
                {chapters.length === 0 ? <EmptyState title="Aucun chapitre" description="Ajoutez le premier chapitre du programme." /> : null}
                <ol className="space-y-2" aria-label="Chapitres">
                  {chapters.map((chapter) => {
                    const canMove = can.update && writable && !chapter.archivedAt;
                    return (
                      <li
                        key={chapter.id}
                        draggable={canMove}
                        onDragStart={() => setDragId(chapter.id)}
                        onDragOver={(event) => canMove && event.preventDefault()}
                        onDrop={(event) => onDrop(event, chapter.id)}
                        style={{ marginLeft: chapter.depth * 20 }}
                        className={`rounded-xl border p-3 ${selectedId === chapter.id ? "border-brand bg-brand-50" : "border-line"} ${chapter.archivedAt ? "opacity-60" : ""}`}
                        data-testid={`chapter-${chapter.id}`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <button type="button" className="min-w-0 flex-1 text-left" onClick={() => select(chapter.id)}>
                            <p className="font-semibold text-ink">
                              {canMove ? <span aria-hidden className="mr-1 cursor-grab text-muted">⋮⋮</span> : null}
                              {chapter.title}
                            </p>
                            <ChapterBadges chapter={chapter} />
                          </button>
                          {canMove ? (
                            <span className="flex gap-1">
                              <Button size="sm" variant="ghost" aria-label={`Monter ${chapter.title}`} disabled={busy} onClick={() => move(chapter.id, -1)}>
                                ↑
                              </Button>
                              <Button size="sm" variant="ghost" aria-label={`Descendre ${chapter.title}`} disabled={busy} onClick={() => move(chapter.id, 1)}>
                                ↓
                              </Button>
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-2">
                          <CoverageBars validatedPercent={chapter.validatedPercent} declaredPercent={chapter.declaredPercent} compact />
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </section>

              <aside className="space-y-3">
                {selected ? (
                  <ChapterPanel
                    key={`${selected.id}:${selected.rowVersion}`}
                    chapter={selected}
                    parentTitle={data.chapters.find((chapter) => chapter.id === selected.parentChapterId)?.title ?? null}
                    writable={writable}
                    can={can}
                    busy={busy}
                    onClose={() => select(null)}
                    onEdit={() => setEditor({ mode: "edit", chapter: selected, form: formFromChapter(selected) })}
                    onArchive={() => setArchiveTarget({ chapter: selected, reason: "" })}
                    onTransition={(action, body, success) => run(() => pedagogicalProgressApi.transition(selected.id, action, body), success)}
                  />
                ) : (
                  <div className="rounded-2xl border border-dashed border-line p-6 text-sm text-muted">
                    Sélectionnez un chapitre pour déclarer sa progression et consulter son historique.
                  </div>
                )}
              </aside>
            </div>
          ) : null}
        </div>

        <Modal
          open={Boolean(editor)}
          title={editor?.mode === "edit" ? "Modifier le chapitre" : "Nouveau chapitre"}
          onClose={() => setEditor(null)}
          size="lg"
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setEditor(null)}>
                Annuler
              </Button>
              <Button disabled={busy} onClick={() => void saveEditor()}>
                Enregistrer
              </Button>
            </div>
          }
        >
          {editor ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <FormField label="Titre" htmlFor="chapter-title" required className="sm:col-span-2">
                <Input id="chapter-title" value={editor.form.title} onChange={(event) => setEditor({ ...editor, form: { ...editor.form, title: event.target.value } })} />
              </FormField>
              {editor.mode === "create" ? (
                <FormField label="Chapitre parent" htmlFor="chapter-parent" hint="Laisser vide pour un chapitre principal." className="sm:col-span-2">
                  <Select
                    id="chapter-parent"
                    options={[{ value: "", label: "— Chapitre principal —" }, ...topLevel.map((chapter) => ({ value: chapter.id, label: chapter.title }))]}
                    value={editor.form.parentChapterId}
                    onChange={(event) => setEditor({ ...editor, form: { ...editor.form, parentChapterId: event.target.value } })}
                  />
                </FormField>
              ) : null}
              <FormField label="Description" htmlFor="chapter-description" className="sm:col-span-2">
                <Textarea id="chapter-description" value={editor.form.description} onChange={(event) => setEditor({ ...editor, form: { ...editor.form, description: event.target.value } })} />
              </FormField>
              <FormField label="Objectifs" htmlFor="chapter-objectives" className="sm:col-span-2">
                <Textarea id="chapter-objectives" value={editor.form.objectives} onChange={(event) => setEditor({ ...editor, form: { ...editor.form, objectives: event.target.value } })} />
              </FormField>
              <FormField label="Heures prévues" htmlFor="chapter-hours">
                <Input id="chapter-hours" type="number" min={0} step={0.5} value={editor.form.plannedHours} onChange={(event) => setEditor({ ...editor, form: { ...editor.form, plannedHours: event.target.value } })} />
              </FormField>
              <FormField label="Poids pédagogique" htmlFor="chapter-weight">
                <Input id="chapter-weight" type="number" min={0} step={0.5} value={editor.form.weight} onChange={(event) => setEditor({ ...editor, form: { ...editor.form, weight: event.target.value } })} />
              </FormField>
              <FormField label="Début prévu" htmlFor="chapter-start">
                <DateInput id="chapter-start" value={editor.form.plannedStartDate} onChange={(event) => setEditor({ ...editor, form: { ...editor.form, plannedStartDate: event.target.value } })} />
              </FormField>
              <FormField label="Fin prévue" htmlFor="chapter-end">
                <DateInput id="chapter-end" value={editor.form.plannedEndDate} onChange={(event) => setEditor({ ...editor, form: { ...editor.form, plannedEndDate: event.target.value } })} />
              </FormField>
            </div>
          ) : null}
        </Modal>

        <Modal
          open={Boolean(archiveTarget)}
          title="Archiver le chapitre"
          onClose={() => setArchiveTarget(null)}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setArchiveTarget(null)}>
                Annuler
              </Button>
              <Button
                variant="danger"
                disabled={busy || !archiveTarget?.reason.trim()}
                onClick={async () => {
                  if (!archiveTarget) return;
                  const ok = await run(
                    () =>
                      pedagogicalProgressApi.archiveChapter(archiveTarget.chapter.id, {
                        expectedRowVersion: archiveTarget.chapter.rowVersion,
                        reason: archiveTarget.reason.trim(),
                      }),
                    "Chapitre archivé.",
                  );
                  if (ok) {
                    setArchiveTarget(null);
                    select(null);
                  }
                }}
              >
                Archiver
              </Button>
            </div>
          }
        >
          {archiveTarget ? (
            <FormField label="Motif" htmlFor="archive-reason" required hint="L'historique du chapitre est conservé.">
              <Textarea id="archive-reason" value={archiveTarget.reason} onChange={(event) => setArchiveTarget({ ...archiveTarget, reason: event.target.value })} />
            </FormField>
          ) : null}
        </Modal>
      </DashboardLayout.Content>
    </DashboardLayout>
  );
}

type PanelProps = {
  chapter: Chapter;
  parentTitle: string | null;
  writable: boolean;
  can: { create: boolean; update: boolean; archive: boolean };
  busy: boolean;
  onClose: () => void;
  onEdit: () => void;
  onArchive: () => void;
  onTransition: (action: ChapterAction, body: Parameters<typeof pedagogicalProgressApi.transition>[2], success: string) => Promise<boolean>;
};

/** Fiche chapitre : démarrer, déclarer (pas de 5), terminer, soumettre, rouvrir + historique. */
function ChapterPanel({ chapter, parentTitle, writable, can, busy, onClose, onEdit, onArchive, onTransition }: PanelProps) {
  // La progression ne redescend jamais sous la part validée (sauf réouverture, qui annule la validation).
  const minPercent = chapter.teachingStatus === "completed" ? 0 : Math.min(99, chapter.validatedPercent ?? 0);
  const [percent, setPercent] = useState(Math.min(99, Math.max(minPercent, chapter.declaredPercent)));
  const [coveredTopics, setCoveredTopics] = useState(chapter.coveredTopics ?? "");
  const [publicNote, setPublicNote] = useState(chapter.publicNote ?? "");
  const [reopenReason, setReopenReason] = useState("");
  const [history, setHistory] = useState<ChapterHistory | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    pedagogicalProgressApi
      .getChapterHistory(chapter.id)
      .then((result) => alive && setHistory(result))
      .catch((error) => alive && setHistoryError(pedagoErrorMessage(error)));
    return () => {
      alive = false;
    };
  }, [chapter.id, chapter.rowVersion]);

  const actions = writable ? chapterActions(chapter) : [];
  const allowed = (action: ChapterAction) => (action === "reopen" ? can.update : can.create);
  const details = { coveredTopics: coveredTopics.trim() || null, publicNote: publicNote.trim() || null };
  const base = { expectedRowVersion: chapter.rowVersion };

  return (
    <section className="space-y-3 rounded-2xl border border-line bg-white p-4" aria-labelledby="chapter-panel-title" data-testid="chapter-panel">
      <div className="flex items-start justify-between gap-2">
        <div>
          {parentTitle ? <p className="text-xs text-muted">{parentTitle}</p> : null}
          <h2 id="chapter-panel-title" className="text-base font-black text-ink">
            {chapter.title}
          </h2>
          <ChapterBadges chapter={chapter} />
        </div>
        <Button size="sm" variant="ghost" onClick={onClose} aria-label="Fermer la fiche">
          ✕
        </Button>
      </div>
      <CoverageBars validatedPercent={chapter.validatedPercent} declaredPercent={chapter.declaredPercent} />
      <dl className="grid grid-cols-2 gap-1 text-xs text-muted">
        <dt>Prévu</dt>
        <dd>
          {formatDay(chapter.plannedStartDate)} → {formatDay(chapter.plannedEndDate)}
        </dd>
        <dt>Réalisé</dt>
        <dd>
          {formatDay(chapter.actualStartDate)} → {formatDay(chapter.actualEndDate)}
        </dd>
        <dt>Heures / poids</dt>
        <dd>
          {chapter.plannedHours ?? "—"} h · {chapter.weight}
        </dd>
        {chapter.submittedPercent !== null ? (
          <>
            <dt>Soumis</dt>
            <dd>{formatPercent(chapter.submittedPercent)}</dd>
          </>
        ) : null}
      </dl>
      {chapter.objectives ? <p className="text-sm text-ink">{chapter.objectives}</p> : null}
      {chapter.derived ? (
        <InlineAlert tone="info">Chapitre calculé à partir de ses sous-chapitres : déclarez la progression sur les sous-chapitres.</InlineAlert>
      ) : null}

      {actions.some((action) => action === "start" || action === "progress" || action === "complete") && can.create ? (
        <div className="space-y-2">
          {actions.includes("start") || actions.includes("progress") ? (
            <FormField label="Avancement déclaré" htmlFor="chapter-percent" hint="100 % s'obtient avec « Terminer ».">
              <PercentInput id="chapter-percent" value={percent} min={minPercent} onChange={setPercent} />
            </FormField>
          ) : null}
          <FormField label="Notions abordées" htmlFor="chapter-topics">
            <Textarea id="chapter-topics" value={coveredTopics} onChange={(event) => setCoveredTopics(event.target.value)} />
          </FormField>
          <FormField label="Note publique (visible des familles)" htmlFor="chapter-note">
            <Textarea id="chapter-note" value={publicNote} onChange={(event) => setPublicNote(event.target.value)} />
          </FormField>
        </div>
      ) : null}

      {actions.includes("reopen") && can.update ? (
        <div className="space-y-2">
          <FormField label="Avancement après réouverture" htmlFor="chapter-reopen-percent">
            <PercentInput id="chapter-reopen-percent" value={percent} min={0} onChange={setPercent} />
          </FormField>
          <FormField label="Motif de réouverture" htmlFor="chapter-reopen" hint="Obligatoire. La validation précédente est annulée.">
            <Textarea id="chapter-reopen" value={reopenReason} onChange={(event) => setReopenReason(event.target.value)} />
          </FormField>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {actions.filter(allowed).map((action) => (
          <Button
            key={action}
            size="sm"
            variant={action === "submit" ? "primary" : action === "reopen" ? "secondary" : "primary"}
            disabled={busy || (action === "reopen" && !reopenReason.trim())}
            onClick={() => {
              if (action === "start") void onTransition("start", { ...base, ...details, percent }, "Chapitre démarré.");
              if (action === "progress") void onTransition("progress", { ...base, ...details, percent }, "Progression déclarée.");
              if (action === "complete") void onTransition("complete", { ...base, ...details }, "Chapitre terminé.");
              if (action === "submit") void onTransition("submit", base, "Progression soumise pour validation.");
              if (action === "reopen")
                void onTransition(
                  "reopen",
                  { ...base, reason: reopenReason.trim(), percent },
                  "Chapitre rouvert.",
                );
            }}
          >
            {ACTION_LABELS[action]}
          </Button>
        ))}
        {writable && can.update && !chapter.archivedAt ? (
          <Button size="sm" variant="secondary" onClick={onEdit} disabled={busy}>
            Modifier
          </Button>
        ) : null}
        {writable && can.archive && !chapter.archivedAt ? (
          <Button size="sm" variant="danger" onClick={onArchive} disabled={busy}>
            Archiver
          </Button>
        ) : null}
      </div>

      <div className="space-y-2 border-t border-line pt-3">
        <h3 className="text-sm font-black text-ink">Historique</h3>
        {historyError ? <p className="text-xs text-danger">{historyError}</p> : null}
        {history?.decisions.length ? (
          <ul className="space-y-1 text-xs">
            {history.decisions.map((decision) => (
              <li key={decision.id}>
                <Badge tone={decision.decision === "validated" ? "success" : "danger"}>
                  {decision.decision === "validated" ? "Validé" : "Correction demandée"}
                </Badge>{" "}
                {formatPercent(decision.submittedPercent)} · {formatDay(decision.createdAt)}
                {decision.reason ? ` — ${decision.reason}` : ""}
              </li>
            ))}
          </ul>
        ) : null}
        <ul className="space-y-1 text-xs text-muted" data-testid="chapter-history">
          {(history?.events ?? []).map((event) => (
            <li key={event.id}>
              <span className="font-semibold text-ink">{formatDay(event.occurredOn)}</span> — {journalSentence(event)}
              {event.actorDisplayName ? ` (${event.actorDisplayName})` : ""}
            </li>
          ))}
          {history && history.events.length === 0 ? <li>Aucun événement.</li> : null}
        </ul>
      </div>
    </section>
  );
}

export default CourseProgramPage;
