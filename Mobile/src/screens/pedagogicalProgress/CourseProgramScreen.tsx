/**
 * PEDAGO-PROGRESSION-01 / PR 2 — table des matières d'un cours (parité Web CourseProgramPage).
 * Ordre : boutons ↑ / ↓ (pas de glisser-déposer sur Mobile). Structure : en ligne uniquement.
 */
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, Text, TextInput, TouchableOpacity, View } from "react-native";
import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import { WEIGHTING_LABELS, moveWithinLevel, orderChapters, pedagoErrorMessage, weightingIssueMessage } from "../../lib/pedagogicalProgress";
import type { Chapter, ChapterInput, CourseProgram, WeightingMethod } from "../../lib/pedagogicalProgressTypes";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { usePedagoSession } from "../../lib/usePedagoSession";
import { pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import ChapterEditSheet from "../../components/pedagogicalProgress/ChapterEditSheet";
import { ChoiceRow } from "../../components/pedagogicalProgress/ChoiceRow";
import { Btn, Card, ChapterPills, CoverageBars, CoverageDisclaimer, Notice, SectionTitle, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

const WEIGHTING_OPTIONS = (Object.keys(WEIGHTING_LABELS) as WeightingMethod[]).map((value) => ({ value, label: WEIGHTING_LABELS[value] }));

export default function CourseProgramScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const schoolCourseId: string = route.params?.schoolCourseId ?? "";
  const focusChapterId: string | undefined = route.params?.chapterId;
  const { canCreate, canUpdate, canArchive } = usePedagoSession();
  const bottomPadding = useStackScreenBottomPadding();
  const [data, setData] = useState<CourseProgram | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<{ chapter: Chapter | null } | null>(null);
  const [archive, setArchive] = useState<{ chapter: Chapter; reason: string } | null>(null);
  const [newWeighting, setNewWeighting] = useState<WeightingMethod>("equal");

  const load = useCallback(async () => {
    try {
      setData(await pedagogicalProgressApi.getCourseProgram(schoolCourseId));
      setError(null);
    } catch (cause) {
      setError(pedagoErrorMessage(cause));
    }
  }, [schoolCourseId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const run = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await action();
      setFeedback({ tone: "ok", text: success });
      await load();
      return true;
    } catch (cause) {
      setFeedback({ tone: "err", text: pedagoErrorMessage(cause) });
      await load();
      return false;
    } finally {
      setBusy(false);
    }
  };

  const writable = Boolean(data?.moduleActive && data.program);
  const chapters = useMemo(() => orderChapters((data?.chapters ?? []).filter((chapter) => !chapter.archivedAt)), [data]);
  const parents = (data?.chapters ?? []).filter((chapter) => !chapter.parentChapterId && !chapter.archivedAt);

  const move = (chapterId: string, direction: -1 | 1) => {
    const program = data?.program;
    const result = moveWithinLevel(data?.chapters ?? [], chapterId, direction);
    if (!program || !result) return;
    void run(
      () => pedagogicalProgressApi.reorderChapters(program.id, { chapterIds: result.ids, parentChapterId: result.parentChapterId, expectedStructureVersion: program.structureVersion }),
      "Ordre des chapitres enregistré.",
    );
  };

  const save = async (input: ChapterInput) => {
    const program = data?.program;
    if (!program || !editor) return;
    const chapter = editor.chapter;
    const ok = chapter
      ? await run(() => pedagogicalProgressApi.updateChapter(chapter.id, { ...input, expectedRowVersion: chapter.rowVersion }), "Chapitre mis à jour.")
      : await run(() => pedagogicalProgressApi.addChapter(program.id, input), "Chapitre ajouté.");
    if (ok) setEditor(null);
  };

  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} testID="pedago-program-screen">
      {data ? (
        <View>
          <Text style={pedagoStyles.title}>{data.course.subjectName}</Text>
          <Text style={pedagoStyles.subtitle}>{data.course.className}</Text>
        </View>
      ) : null}
      <CoverageDisclaimer />
      {error ? <Notice tone="err">{error}</Notice> : null}
      {!data && !error ? <ActivityIndicator /> : null}
      {feedback ? <Notice tone={feedback.tone}>{feedback.text}</Notice> : null}
      {data && !data.moduleActive ? <Notice tone="warn">Module inactif pour cette classe : programme consultable, modifications suspendues.</Notice> : null}

      {data && !data.program ? (
        <Card>
          <SectionTitle>Aucune table des matières</SectionTitle>
          <Text style={pedagoStyles.muted}>Créez la table des matières de ce cours pour déclarer son avancement.</Text>
          {canCreate && data.moduleActive ? (
            <>
              <ChoiceRow options={WEIGHTING_OPTIONS} value={newWeighting} onChange={(value) => setNewWeighting(value as WeightingMethod)} />
              <Btn label="Créer la table des matières" busy={busy} onPress={() => void run(() => pedagogicalProgressApi.createProgram(schoolCourseId, newWeighting), "Table des matières créée.")} />
            </>
          ) : null}
        </Card>
      ) : null}

      {data?.program ? (
        <>
          <Card>
            <CoverageBars validatedPercent={data.progress.validatedPercent} declaredPercent={data.progress.declaredPercent} />
            {data.progress.weightingIssue ? <Notice tone="warn">{weightingIssueMessage(data.progress.weightingIssue)}</Notice> : null}
            <Text style={pedagoStyles.muted}>Pondération</Text>
            <ChoiceRow
              options={WEIGHTING_OPTIONS}
              value={data.program.weightingMethod}
              onChange={(value) => {
                const program = data.program;
                if (!program || !canUpdate || !writable || value === program.weightingMethod) return;
                void run(
                  () => pedagogicalProgressApi.updateProgram(program.id, { weightingMethod: value as WeightingMethod, expectedRowVersion: program.rowVersion }),
                  "Pondération mise à jour.",
                );
              }}
            />
            {canCreate && writable ? <Btn label="Ajouter un chapitre" onPress={() => setEditor({ chapter: null })} /> : null}
          </Card>
          <SectionTitle>Table des matières</SectionTitle>
          {chapters.length === 0 ? <Notice tone="neutral">Ajoutez le premier chapitre du programme.</Notice> : null}
          {chapters.map((chapter) => (
            <View key={chapter.id} style={{ marginLeft: chapter.depth * 16 }}>
              <Card testID={`pedago-chapter-${chapter.id}`}>
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => navigation.navigate("ChapterProgress", { chapterId: chapter.id, schoolCourseId })}
                  style={focusChapterId === chapter.id ? { borderLeftWidth: 3, borderLeftColor: "#1D4ED8", paddingLeft: 8 } : undefined}
                >
                  <Text style={pedagoStyles.strong}>{chapter.title}</Text>
                  <ChapterPills chapter={chapter} />
                </TouchableOpacity>
                <CoverageBars validatedPercent={chapter.validatedPercent} declaredPercent={chapter.declaredPercent} />
                {writable && (canUpdate || canArchive) ? (
                  <View style={pedagoStyles.row}>
                    {canUpdate ? <Btn label="↑" variant="secondary" accessibilityLabel={`Monter ${chapter.title}`} disabled={busy} onPress={() => move(chapter.id, -1)} /> : null}
                    {canUpdate ? <Btn label="↓" variant="secondary" accessibilityLabel={`Descendre ${chapter.title}`} disabled={busy} onPress={() => move(chapter.id, 1)} /> : null}
                    {canUpdate ? <Btn label="Modifier" variant="secondary" disabled={busy} onPress={() => setEditor({ chapter })} /> : null}
                    {canArchive ? <Btn label="Archiver" variant="ghost" disabled={busy} onPress={() => setArchive({ chapter, reason: "" })} /> : null}
                  </View>
                ) : null}
              </Card>
            </View>
          ))}
        </>
      ) : null}

      {archive ? (
        <Card>
          <SectionTitle>Archiver « {archive.chapter.title} »</SectionTitle>
          <Text style={pedagoStyles.muted}>Motif obligatoire. L'historique du chapitre est conservé.</Text>
          <TextInput
            accessibilityLabel="Motif d'archivage"
            value={archive.reason}
            onChangeText={(reason) => setArchive({ ...archive, reason })}
            multiline
            style={{ minHeight: 70, borderWidth: 1, borderColor: "#E2E8F0", borderRadius: 10, padding: 8 }}
          />
          <View style={pedagoStyles.row}>
            <Btn label="Annuler" variant="secondary" onPress={() => setArchive(null)} />
            <Btn
              label="Archiver"
              variant="danger"
              busy={busy}
              disabled={!archive.reason.trim()}
              onPress={() => {
                const target = archive;
                Alert.alert("Archiver le chapitre", "Confirmer l'archivage ?", [
                  { text: "Annuler", style: "cancel" },
                  {
                    text: "Archiver",
                    style: "destructive",
                    onPress: () =>
                      void run(
                        () => pedagogicalProgressApi.archiveChapter(target.chapter.id, { expectedRowVersion: target.chapter.rowVersion, reason: target.reason.trim() }),
                        "Chapitre archivé.",
                      ).then((ok) => ok && setArchive(null)),
                  },
                ]);
              }}
            />
          </View>
        </Card>
      ) : null}

      <ChapterEditSheet
        visible={Boolean(editor)}
        chapter={editor?.chapter ?? null}
        parents={parents}
        busy={busy}
        onClose={() => setEditor(null)}
        onSave={(input) => void save(input)}
      />
    </ScrollView>
  );
}
