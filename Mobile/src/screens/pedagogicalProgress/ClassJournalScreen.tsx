/**
 * PEDAGO-PROGRESSION-01 / PR 2 — journal de classe Parent / Élève (parité Web ClassJournalPage).
 * StudentSwitcher pour un parent à plusieurs enfants ; `studentId` de route (notification) appliqué
 * uniquement s'il désigne un enfant lié. Lecture seule ; mode « validée uniquement » respecté.
 */
import { useCallback, useState } from "react";
import { ActivityIndicator, ScrollView, Text, TouchableOpacity, View } from "react-native";
import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import { useAuth } from "../../context/AuthContext";
import StudentSwitcher from "../../components/StudentSwitcher";
import { familyChapterGroup, formatDay, journalSentence, pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import { resolvePedagoFamilyStudent } from "../../lib/pedagogicalProgressFamily";
import type { FamilyEvent, StudentOverview } from "../../lib/pedagogicalProgressTypes";
import { useParentStudentRouteSelection } from "../../lib/useParentStudentRouteSelection";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import { Btn, Card, CoverageBars, CoverageDisclaimer, Notice, Pill, SectionTitle, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

export default function ClassJournalScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const { session, selectedStudentId } = useAuth();
  useParentStudentRouteSelection(route.params?.studentId);
  const bottomPadding = useStackScreenBottomPadding();
  const target = resolvePedagoFamilyStudent(session as any, selectedStudentId, route.params?.studentId);
  const studentId = target?.studentId ?? "";
  const [overview, setOverview] = useState<StudentOverview | null>(null);
  const [events, setEvents] = useState<FamilyEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useFocusEffect(
    useCallback(() => {
      if (!studentId) return undefined;
      let alive = true;
      setOverview(null);
      setError(null);
      Promise.all([pedagogicalProgressApi.getStudentOverview(studentId), pedagogicalProgressApi.getStudentJournal(studentId)])
        .then(([nextOverview, journal]) => {
          if (!alive) return;
          setOverview(nextOverview);
          setEvents(journal.events);
          setCursor(journal.nextCursor);
        })
        .catch((cause) => alive && setError(pedagoErrorMessage(cause)));
      return () => {
        alive = false;
      };
    }, [studentId]),
  );

  const more = async () => {
    if (!cursor || !studentId) return;
    setLoadingMore(true);
    try {
      const page = await pedagogicalProgressApi.getStudentJournal(studentId, { cursor });
      setEvents((current) => [...current, ...page.events]);
      setCursor(page.nextCursor);
    } catch (cause) {
      setError(pedagoErrorMessage(cause));
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} testID="pedago-class-journal">
      <StudentSwitcher />
      <CoverageDisclaimer />
      {!target ? <Notice tone="neutral">Aucun élève rattaché à votre compte.</Notice> : null}
      {error ? <Notice tone="err">{error}</Notice> : null}
      {target && !overview && !error ? <ActivityIndicator /> : null}
      {overview ? (
        <>
          <Text style={pedagoStyles.muted}>
            Classe : <Text style={pedagoStyles.strong}>{overview.className ?? "—"}</Text>
            {overview.validatedOnly ? " · progression validée uniquement" : ""}
          </Text>
          {overview.courses.length === 0 ? <Notice tone="neutral">Les programmes apparaîtront dès qu'ils seront renseignés.</Notice> : null}
          {overview.courses.map((course) => {
            const counts = { done: 0, in_progress: 0, upcoming: 0 };
            for (const chapter of course.chapters) counts[familyChapterGroup(chapter)] += 1;
            return (
              <TouchableOpacity
                key={course.schoolCourseId}
                accessibilityRole="button"
                onPress={() => navigation.navigate("CourseProgressDetail", { studentId, schoolCourseId: course.schoolCourseId, chapterId: route.params?.chapterId })}
              >
                <Card testID={`pedago-family-course-${course.schoolCourseId}`}>
                  <View style={pedagoStyles.rowBetween}>
                    <Text style={pedagoStyles.strong}>{course.subjectName}</Text>
                    {course.status === "not_provided" ? <Pill>{course.statusLabel ?? "Non renseigné"}</Pill> : null}
                  </View>
                  {course.status !== "not_provided" ? (
                    <CoverageBars
                      validatedPercent={course.validatedPercent}
                      declaredPercent={overview.validatedOnly ? undefined : (course.declaredPercent ?? null)}
                      showDeclared={!overview.validatedOnly}
                    />
                  ) : null}
                  <Text style={pedagoStyles.muted}>
                    {counts.done} terminé(s) · {counts.in_progress} en cours · {counts.upcoming} à venir
                  </Text>
                </Card>
              </TouchableOpacity>
            );
          })}
          <SectionTitle>Fil chronologique</SectionTitle>
          {events.length === 0 ? <Text style={pedagoStyles.muted}>Aucun événement pour le moment.</Text> : null}
          {events.map((event) => (
            <Card key={event.id}>
              <Text style={pedagoStyles.text}>
                <Text style={pedagoStyles.strong}>{formatDay(event.occurredOn)}</Text> — {journalSentence(event)}
              </Text>
              {event.coveredTopics ? <Text style={pedagoStyles.muted}>Notions abordées : {event.coveredTopics}</Text> : null}
              {event.publicNote ? <Text style={pedagoStyles.muted}>{event.publicNote}</Text> : null}
            </Card>
          ))}
          {cursor ? <Btn label="Afficher plus" variant="secondary" busy={loadingMore} onPress={() => void more()} /> : null}
        </>
      ) : null}
    </ScrollView>
  );
}
