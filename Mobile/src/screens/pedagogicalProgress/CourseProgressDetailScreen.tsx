/**
 * PEDAGO-PROGRESSION-01 / PR 2 — détail d'une matière côté famille : chapitres terminés / en cours /
 * à venir (parité Web FamilyCourseCard). Lecture seule.
 * P1-02 : seul un élève rattaché à la session est demandé ; changement de cible, révocation ou perte
 * de focus effacent la vue précédente et invalident les réponses en vol.
 */
import { useCallback, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { useFocusEffect, useRoute } from "@react-navigation/native";
import { DECLARED_LABEL, FAMILY_VALIDATION_LABELS, familyChapterGroup, formatPercent, pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import { createFamilyOverviewLoader, familyOverviewFor, linkedFamilyStudentId, type FamilyOverviewState } from "../../lib/pedagogicalProgressFamily";
import type { FamilyCourse, StudentOverview } from "../../lib/pedagogicalProgressTypes";
import { pedagoOutboxSession, usePedagoSession } from "../../lib/usePedagoSession";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import { Card, CoverageBars, CoverageDisclaimer, Notice, SectionTitle, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

const GROUPS = [
  ["done", "Terminés"],
  ["in_progress", "En cours"],
  ["upcoming", "À venir"],
] as const;

export default function CourseProgressDetailScreen() {
  const route = useRoute<any>();
  const { session } = usePedagoSession();
  const studentId = linkedFamilyStudentId(session as never, String(route.params?.studentId ?? ""));
  const scope = pedagoOutboxSession(session);
  const sessionKey = `${scope.userId}|${scope.schoolScope}`;
  const schoolCourseId = String(route.params?.schoolCourseId ?? "");
  const focusChapterId: string | undefined = route.params?.chapterId;
  const bottomPadding = useStackScreenBottomPadding();
  const [view, setView] = useState<FamilyOverviewState<StudentOverview>>({ scopeKey: "", overview: null, error: null, loading: false });
  const [loader] = useState(() => createFamilyOverviewLoader<StudentOverview>((id) => pedagogicalProgressApi.getStudentOverview(id), setView));

  useFocusEffect(
    useCallback(() => {
      void loader.load(sessionKey, studentId);
      return () => loader.dispose();
    }, [loader, sessionKey, studentId]),
  );

  // Garde d'affichage : vue rendue seulement pour la session et l'élève rattaché actifs.
  const inScope = Boolean(studentId) && view.scopeKey === `${sessionKey}::${studentId}`;
  const overview = familyOverviewFor(view, sessionKey, studentId);
  const error = !studentId
    ? "Cet élève n'est pas rattaché à votre compte."
    : inScope && view.error
      ? pedagoErrorMessage(view.error)
      : null;

  const course: FamilyCourse | undefined = overview?.courses.find((row) => row.schoolCourseId === schoolCourseId);
  const validatedOnly = Boolean(overview?.validatedOnly);

  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} testID="pedago-family-course-detail">
      <CoverageDisclaimer />
      {error ? <Notice tone="err">{error}</Notice> : null}
      {!overview && !error ? <ActivityIndicator /> : null}
      {overview && !course ? <Notice tone="info">Matière introuvable pour cet élève.</Notice> : null}
      {course ? (
        <>
          <Text style={pedagoStyles.title}>{course.subjectName}</Text>
          {course.status !== "not_provided" ? (
            <Card>
              <CoverageBars validatedPercent={course.validatedPercent} declaredPercent={validatedOnly ? undefined : (course.declaredPercent ?? null)} showDeclared={!validatedOnly} />
            </Card>
          ) : (
            <Notice tone="neutral">{course.statusLabel ?? "Non renseigné"}</Notice>
          )}
          {GROUPS.map(([key, label]) => {
            const chapters = [...course.chapters].sort((a, b) => a.displayOrder - b.displayOrder).filter((chapter) => familyChapterGroup(chapter) === key);
            if (!chapters.length) return null;
            return (
              <View key={key} style={{ gap: 6 }}>
                <SectionTitle>{`${label} (${chapters.length})`}</SectionTitle>
                {chapters.map((chapter) => (
                  <Card key={chapter.id} testID={`pedago-family-chapter-${chapter.id}`}>
                    <View
                      style={[
                        pedagoStyles.rowBetween,
                        focusChapterId === chapter.id ? { borderLeftWidth: 3, borderLeftColor: "#1D4ED8", paddingLeft: 8 } : null,
                      ]}
                    >
                      <Text style={[pedagoStyles.text, chapter.parentChapterId ? { paddingLeft: 12 } : null, { flex: 1 }]}>{chapter.title}</Text>
                      <Text style={pedagoStyles.muted}>{formatPercent(chapter.validatedPercent ?? 0)}</Text>
                    </View>
                    {!validatedOnly && chapter.declaredPercent !== undefined ? (
                      <Text style={pedagoStyles.muted}>
                        {DECLARED_LABEL} : {formatPercent(chapter.declaredPercent)}
                        {chapter.validationStatus ? ` · ${FAMILY_VALIDATION_LABELS[chapter.validationStatus] ?? ""}` : ""}
                      </Text>
                    ) : null}
                    {!validatedOnly && chapter.coveredTopics ? <Text style={pedagoStyles.muted}>Notions : {chapter.coveredTopics}</Text> : null}
                    {!validatedOnly && chapter.publicNote ? <Text style={pedagoStyles.muted}>{chapter.publicNote}</Text> : null}
                  </Card>
                ))}
              </View>
            );
          })}
        </>
      ) : null}
    </ScrollView>
  );
}
