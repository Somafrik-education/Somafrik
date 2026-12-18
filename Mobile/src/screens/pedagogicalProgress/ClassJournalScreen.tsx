/**
 * PEDAGO-PROGRESSION-01 / PR 2 — journal de classe Parent / Élève (parité Web ClassJournalPage).
 * StudentSwitcher pour un parent à plusieurs enfants ; `studentId` de route (notification) :
 * initialisation seule, et uniquement s'il désigne un enfant lié (P1-01). Réponses tardives d'un
 * autre enfant ou d'une autre session ignorées (P1-02). Lecture seule ; « validée uniquement » respecté.
 */
import { useCallback, useState } from "react";
import { ActivityIndicator, ScrollView, Text, TouchableOpacity, View } from "react-native";
import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import StudentSwitcher from "../../components/StudentSwitcher";
import {
  createFamilyJournalController,
  emptyFamilyJournal,
  familyChapterGroup,
  familyJournalView,
  formatDay,
  journalSentence,
  pedagoErrorMessage,
} from "../../lib/pedagogicalProgress";
import { usePedagoFamilyTarget } from "../../lib/usePedagoFamilyTarget";
import { pedagoOutboxSession, usePedagoSession } from "../../lib/usePedagoSession";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import { Btn, Card, CoverageBars, CoverageDisclaimer, Notice, Pill, SectionTitle, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

export default function ClassJournalScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const { session } = usePedagoSession();
  const target = usePedagoFamilyTarget(route.params?.studentId);
  const bottomPadding = useStackScreenBottomPadding();
  const studentId = target?.studentId ?? "";
  const scope = pedagoOutboxSession(session);
  const sessionKey = `${scope.userId}|${scope.schoolScope}`;
  const [journal, setJournal] = useState(emptyFamilyJournal);
  const [controller] = useState(() => createFamilyJournalController(pedagogicalProgressApi, setJournal));

  useFocusEffect(
    useCallback(() => {
      void controller.select(sessionKey, studentId);
      return () => controller.dispose();
    }, [controller, sessionKey, studentId]),
  );

  // Garde d'affichage : seules les données du périmètre actif (session + élève) sont rendues.
  const shown = familyJournalView(journal, sessionKey, studentId);
  const { overview, events, cursor, loadingMore } = shown;
  const error = shown.error ? pedagoErrorMessage(shown.error) : null;
  const more = () => controller.more();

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
