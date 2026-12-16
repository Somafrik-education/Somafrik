/**
 * PEDAGO-PROGRESSION-01 / PR 2 — détail d'une matière côté famille : chapitres terminés / en cours /
 * à venir (parité Web FamilyCourseCard). Lecture seule.
 */
import { useCallback, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { useFocusEffect, useRoute } from "@react-navigation/native";
import { DECLARED_LABEL, FAMILY_VALIDATION_LABELS, familyChapterGroup, formatPercent, pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import type { FamilyCourse, StudentOverview } from "../../lib/pedagogicalProgressTypes";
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
  const studentId = String(route.params?.studentId ?? "");
  const schoolCourseId = String(route.params?.schoolCourseId ?? "");
  const focusChapterId: string | undefined = route.params?.chapterId;
  const bottomPadding = useStackScreenBottomPadding();
  const [overview, setOverview] = useState<StudentOverview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      pedagogicalProgressApi
        .getStudentOverview(studentId)
        .then((next) => alive && setOverview(next))
        .catch((cause) => alive && setError(pedagoErrorMessage(cause)));
      return () => {
        alive = false;
      };
    }, [studentId]),
  );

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
