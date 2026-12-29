/**
 * PEDAGO-PROGRESSION-01 / PR 2 — fiche chapitre : démarrer, déclarer (pas de 5), terminer,
 * soumettre (hors ligne via outbox), rouvrir (en ligne) + historique. Parité Web ChapterPanel.
 */
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import { subscribeOutbox } from "../../lib/outbox";
import {
  ACTION_LABELS,
  chapterActions,
  formatDay,
  formatPercent,
  journalSentence,
  pedagoErrorMessage,
  type ChapterAction,
} from "../../lib/pedagogicalProgress";
import {
  isOfflineEligibleAction,
  pendingPedagoIntention,
  submitPedagoTransition,
  type ParsedPedagoEntry,
} from "../../lib/pedagogicalProgressOffline";
import type { Chapter, ChapterHistory, CourseProgram, TransitionBody } from "../../lib/pedagogicalProgressTypes";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { usePedagoSession } from "../../lib/usePedagoSession";
import { newMutationId, pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import PedagoSyncList from "../../components/pedagogicalProgress/PedagoSyncList";
import {
  Btn,
  Card,
  ChapterPills,
  CoverageBars,
  CoverageDisclaimer,
  Field,
  Notice,
  PercentStepper,
  Pill,
  SectionTitle,
  pedagoStyles,
} from "../../components/pedagogicalProgress/PedagoUi";

const QUEUED_COPY = "Enregistré sur l'appareil : envoi automatique au retour du réseau.";

export default function ChapterProgressScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const chapterId: string = String(route.params?.chapterId ?? "");
  const routeCourseId: string | undefined = route.params?.schoolCourseId;
  const { outbox, canCreate, canUpdate } = usePedagoSession();
  const bottomPadding = useStackScreenBottomPadding();
  const [program, setProgram] = useState<CourseProgram | null>(null);
  const [history, setHistory] = useState<ChapterHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err" | "info"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<ParsedPedagoEntry | null>(null);
  const [percent, setPercent] = useState(0);
  const [coveredTopics, setCoveredTopics] = useState("");
  const [publicNote, setPublicNote] = useState("");
  const [reopenReason, setReopenReason] = useState("");

  const chapter: Chapter | null = program?.chapters.find((row) => row.id === chapterId) ?? null;

  const load = useCallback(async () => {
    try {
      const nextHistory = await pedagogicalProgressApi.getChapterHistory(chapterId).catch(() => null);
      setHistory(nextHistory);
      const courseId = routeCourseId ?? nextHistory?.course?.schoolCourseId;
      if (!courseId) throw Object.assign(new Error("Chapitre introuvable."), { status: 404 });
      const nextProgram = await pedagogicalProgressApi.getCourseProgram(courseId);
      setProgram(nextProgram);
      const current = nextProgram.chapters.find((row) => row.id === chapterId);
      if (current) {
        const min = current.teachingStatus === "completed" ? 0 : Math.min(99, current.validatedPercent ?? 0);
        setPercent(Math.min(99, Math.max(min, current.declaredPercent)));
        setCoveredTopics(current.coveredTopics ?? "");
        setPublicNote(current.publicNote ?? "");
      }
      setError(null);
    } catch (cause) {
      setError(pedagoErrorMessage(cause));
    }
  }, [chapterId, routeCourseId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  useEffect(
    () =>
      subscribeOutbox((entries) => {
        const next = pendingPedagoIntention(entries, chapterId, outbox);
        setPending((current) => {
          if (current && !next) void load();
          return next;
        });
      }),
    [chapterId, load, outbox],
  );

  const writable = Boolean(program?.moduleActive && program.program);
  const actions = chapter && writable ? chapterActions(chapter) : [];
  const allowed = (action: ChapterAction) => (action === "reopen" ? canUpdate : canCreate);
  const minPercent = chapter ? (chapter.teachingStatus === "completed" ? 0 : Math.min(99, chapter.validatedPercent ?? 0)) : 0;

  const transition = async (action: ChapterAction) => {
    if (!chapter || !program) return;
    setBusy(true);
    setFeedback(null);
    const details = { coveredTopics: coveredTopics.trim() || null, publicNote: publicNote.trim() || null };
    const base: TransitionBody = { expectedRowVersion: chapter.rowVersion };
    const body: TransitionBody =
      action === "start" || action === "progress"
        ? { ...base, ...details, percent }
        : action === "complete"
          ? { ...base, ...details }
          : action === "reopen"
            ? { ...base, reason: reopenReason.trim(), percent }
            : base;
    try {
      if (!isOfflineEligibleAction(action)) {
        await pedagogicalProgressApi.transition(chapter.id, action, { ...body, clientMutationId: newMutationId() });
        setFeedback({ tone: "ok", text: "Chapitre rouvert." });
        setReopenReason("");
        await load();
        return;
      }
      const outcome = await submitPedagoTransition({
        chapterId: chapter.id,
        action,
        body,
        display: {
          chapterTitle: chapter.title,
          subjectName: program.course.subjectName,
          className: program.course.className,
          schoolCourseId: program.course.schoolCourseId,
          percent: body.percent ?? null,
        },
        session: outbox,
        send: (id, eligible, payload) => pedagogicalProgressApi.transition(id, eligible, payload),
      });
      if (outcome.outcome === "confirmed") {
        setFeedback({ tone: "ok", text: `${ACTION_LABELS[action]} : enregistré.` });
        await load();
      } else if (outcome.outcome === "queued" || outcome.outcome === "in_flight") {
        setFeedback({ tone: "info", text: QUEUED_COPY });
      } else if (outcome.outcome === "blocked_pending") {
        setFeedback({ tone: "err", text: `Une action « ${ACTION_LABELS[outcome.pendingAction]} » attend encore la synchronisation pour ce chapitre.` });
      } else if (outcome.outcome === "original_replayed" || outcome.outcome === "original_pending") {
        // P1-04 : la saisie précédente (déjà tentée) a été rejouée telle quelle ; la nouvelle n'est
        // ni enregistrée ni envoyée. Rechargement de l'état canonique avant toute nouvelle déclaration.
        const previous = `${ACTION_LABELS[outcome.action]}${outcome.percent != null ? ` (${outcome.percent} %)` : ""}`;
        setFeedback({
          tone: "info",
          text:
            outcome.outcome === "original_pending"
              ? `La saisie précédente « ${previous} » attend sa synchronisation et sera envoyée telle quelle. Votre nouvelle saisie n'a pas été enregistrée : recommencez après synchronisation.`
              : `La saisie précédente « ${previous} » a été renvoyée telle quelle. Votre nouvelle saisie n'a pas été enregistrée : vérifiez l'état rechargé puis recommencez.`,
        });
        await load();
      } else if (outcome.outcome === "blocked_sending" && outcome.reason === "frozen") {
        setFeedback({ tone: "err", text: "La saisie précédente doit d'abord être synchronisée. Rechargez le chapitre." });
        await load();
      } else if (outcome.outcome === "blocked_sending") {
        setFeedback({ tone: "err", text: "Envoi déjà en cours pour ce chapitre. Patientez." });
      } else {
        setFeedback({ tone: "err", text: pedagoErrorMessage(outcome.error) });
        await load();
      }
    } catch (cause) {
      setFeedback({ tone: "err", text: pedagoErrorMessage(cause) });
    } finally {
      setBusy(false);
    }
  };

  const parentTitle = chapter?.parentChapterId ? program?.chapters.find((row) => row.id === chapter.parentChapterId)?.title : null;

  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} keyboardShouldPersistTaps="handled" testID="pedago-chapter-screen">
      <CoverageDisclaimer />
      {error ? <Notice tone="err">{error}</Notice> : null}
      {!chapter && !error ? <ActivityIndicator /> : null}
      {feedback ? <Notice tone={feedback.tone}>{feedback.text}</Notice> : null}
      {pending ? (
        <Notice tone="info">
          {`${ACTION_LABELS[pending.action]} en attente de synchronisation${typeof pending.body.percent === "number" ? ` (${pending.body.percent} %)` : ""}.`}
        </Notice>
      ) : null}
      {chapter && program ? (
        <>
          <Card>
            <Text style={pedagoStyles.muted}>
              {program.course.subjectName} — {program.course.className}
              {parentTitle ? ` › ${parentTitle}` : ""}
            </Text>
            <Text style={pedagoStyles.title}>{chapter.title}</Text>
            <ChapterPills chapter={chapter} />
            <CoverageBars validatedPercent={chapter.validatedPercent} declaredPercent={chapter.declaredPercent} />
            <Text style={pedagoStyles.muted}>
              Prévu : {formatDay(chapter.plannedStartDate)} → {formatDay(chapter.plannedEndDate)} · Réalisé : {formatDay(chapter.actualStartDate)} →{" "}
              {formatDay(chapter.actualEndDate)}
            </Text>
            {chapter.submittedPercent !== null ? <Text style={pedagoStyles.muted}>Soumis : {formatPercent(chapter.submittedPercent)}</Text> : null}
            {chapter.objectives ? <Text style={pedagoStyles.text}>{chapter.objectives}</Text> : null}
          </Card>
          {!program.moduleActive ? <Notice tone="warn">Module inactif pour cette classe : déclarations suspendues.</Notice> : null}
          {chapter.derived ? <Notice tone="info">Chapitre calculé à partir de ses sous-chapitres : déclarez sur les sous-chapitres.</Notice> : null}

          {!pending && actions.filter(allowed).length ? (
            <Card>
              <SectionTitle>Déclaration</SectionTitle>
              {actions.includes("start") || actions.includes("progress") || actions.includes("reopen") ? (
                <PercentStepper
                  label={actions.includes("reopen") && !actions.includes("progress") ? "Avancement après réouverture" : "Avancement déclaré"}
                  value={percent}
                  min={actions.includes("reopen") && !actions.includes("progress") ? 0 : minPercent}
                  onChange={setPercent}
                />
              ) : null}
              {actions.some((action) => action === "start" || action === "progress" || action === "complete") ? (
                <>
                  <Field label="Notions abordées" value={coveredTopics} onChangeText={setCoveredTopics} multiline />
                  <Field label="Note publique (visible des familles)" value={publicNote} onChangeText={setPublicNote} multiline />
                </>
              ) : null}
              {actions.includes("reopen") && canUpdate ? (
                <Field label="Motif de réouverture (en ligne uniquement)" value={reopenReason} onChangeText={setReopenReason} multiline required />
              ) : null}
              <View style={pedagoStyles.row}>
                {actions.filter(allowed).map((action) => (
                  <Btn
                    key={action}
                    label={ACTION_LABELS[action]}
                    variant={action === "reopen" ? "secondary" : "primary"}
                    busy={busy}
                    disabled={action === "reopen" && !reopenReason.trim()}
                    onPress={() => void transition(action)}
                  />
                ))}
              </View>
            </Card>
          ) : null}

          <PedagoSyncList session={outbox} chapterId={chapter.id} onOpenChapter={() => void load()} />

          <Card>
            <SectionTitle>Historique</SectionTitle>
            {(history?.decisions ?? []).map((decision) => (
              <View key={decision.id} style={pedagoStyles.row}>
                <Pill tone={decision.decision === "validated" ? "ok" : "err"}>{decision.decision === "validated" ? "Validé" : "Correction demandée"}</Pill>
                <Text style={pedagoStyles.muted}>
                  {formatPercent(decision.submittedPercent)} · {formatDay(decision.createdAt)}
                  {decision.reason ? ` — ${decision.reason}` : ""}
                </Text>
              </View>
            ))}
            {(history?.events ?? []).map((event) => (
              <Text key={event.id} style={pedagoStyles.muted}>
                <Text style={pedagoStyles.strong}>{formatDay(event.occurredOn)}</Text> — {journalSentence(event)}
                {event.actorDisplayName ? ` (${event.actorDisplayName})` : ""}
              </Text>
            ))}
            {history && history.events.length === 0 ? <Text style={pedagoStyles.muted}>Aucun événement.</Text> : null}
          </Card>
          <Btn label="Table des matières" variant="secondary" onPress={() => navigation.navigate("CourseProgram", { schoolCourseId: program.course.schoolCourseId, chapterId: chapter.id })} />
        </>
      ) : null}
    </ScrollView>
  );
}
