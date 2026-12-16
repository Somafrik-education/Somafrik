/**
 * PEDAGO-PROGRESSION-01 / PR 2 — « Mes cours » (parité Web TeacherCoursesPage).
 */
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, ScrollView, Text, TouchableOpacity, View } from "react-native";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { canReadRoute } from "../../domain/security/permissions";
import { pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import type { CourseRow } from "../../lib/pedagogicalProgressTypes";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { usePedagoSession } from "../../lib/usePedagoSession";
import { pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import { ChoiceRow } from "../../components/pedagogicalProgress/ChoiceRow";
import PedagoSyncList from "../../components/pedagogicalProgress/PedagoSyncList";
import { Btn, Card, CoverageBars, CoverageDisclaimer, Notice, Pill, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

export default function TeacherCoursesProgressScreen() {
  const navigation = useNavigation<any>();
  const { session, outbox } = usePedagoSession();
  const bottomPadding = useStackScreenBottomPadding();
  const [courses, setCourses] = useState<CourseRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [classId, setClassId] = useState("");

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      setError(null);
      pedagogicalProgressApi
        .listCourses()
        .then((response) => alive && setCourses(response.courses))
        .catch((cause) => alive && setError(pedagoErrorMessage(cause)));
      return () => {
        alive = false;
      };
    }, []),
  );

  const classOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const course of courses ?? []) map.set(course.classId, course.className);
    return [{ value: "", label: "Toutes" }, ...[...map.entries()].sort((a, b) => a[1].localeCompare(b[1], "fr")).map(([value, label]) => ({ value, label }))];
  }, [courses]);
  const visible = (courses ?? []).filter((course) => !classId || course.classId === classId);

  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} testID="pedago-courses-screen">
      <CoverageDisclaimer />
      <View style={pedagoStyles.row}>
        {canReadRoute(session, "ValidationQueue") ? <Btn label="Validation" variant="secondary" onPress={() => navigation.navigate("ValidationQueue")} /> : null}
        {canReadRoute(session, "PedagogicalSupervision") ? (
          <Btn label="Tableau de bord" variant="secondary" onPress={() => navigation.navigate("PedagogicalSupervision")} />
        ) : null}
        {canReadRoute(session, "PedagogicalProgressSettings") ? (
          <Btn label="Paramétrage" variant="ghost" onPress={() => navigation.navigate("PedagogicalProgressSettings")} />
        ) : null}
      </View>
      <PedagoSyncList
        session={outbox}
        onOpenChapter={(row) => navigation.navigate("ChapterProgress", { chapterId: row.chapterId, schoolCourseId: row.schoolCourseId ?? undefined })}
      />
      {classOptions.length > 2 ? <ChoiceRow options={classOptions} value={classId} onChange={setClassId} /> : null}
      {error ? <Notice tone="err">{error}</Notice> : null}
      {!courses && !error ? <ActivityIndicator /> : null}
      {courses && visible.length === 0 ? <Notice tone="neutral">Aucun cours n'est rattaché à votre périmètre pour l'année en cours.</Notice> : null}
      {visible.map((course) => (
        <TouchableOpacity
          key={course.schoolCourseId}
          accessibilityRole="button"
          onPress={() => navigation.navigate("CourseProgram", { schoolCourseId: course.schoolCourseId })}
        >
          <Card testID={`pedago-course-${course.schoolCourseId}`}>
            <View style={pedagoStyles.rowBetween}>
              <View style={{ flex: 1 }}>
                <Text style={pedagoStyles.strong}>{course.subjectName}</Text>
                <Text style={pedagoStyles.muted}>{course.className}</Text>
              </View>
              {course.moduleActive ? <Pill tone="ok">Actif</Pill> : <Pill>Module inactif</Pill>}
            </View>
            {course.progress.status === "not_provided" ? (
              <Pill>{course.progress.statusLabel ?? "Non renseigné"}</Pill>
            ) : (
              <CoverageBars validatedPercent={course.progress.validatedPercent} declaredPercent={course.progress.declaredPercent} />
            )}
            <Text style={pedagoStyles.muted}>
              {course.progress.counts.leaves} chapitre(s) · {course.progress.counts.pendingValidation} en attente · {course.progress.counts.late} en retard
            </Text>
          </Card>
        </TouchableOpacity>
      ))}
    </ScrollView>
  );
}
