/**
 * PEDAGO-PROGRESSION-01 / PR 2 — tableau de bord pédagogique + journal du périmètre
 * (parité Web SupervisionDashboardPage + StaffJournalPage). Agrégation client, aucune donnée inventée.
 */
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { buildDashboard, formatDay, formatPercent, journalSentence, pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import type { CourseRow, StaffEvent } from "../../lib/pedagogicalProgressTypes";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import { Btn, Card, CoverageBars, CoverageDisclaimer, Notice, Pill, SectionTitle, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <View style={{ flexGrow: 1, flexBasis: "45%", padding: 12, borderRadius: 14, borderWidth: 1, borderColor: "#E2E8F0", backgroundColor: "#FFFFFF" }}>
      <Text style={pedagoStyles.muted}>{label}</Text>
      <Text style={pedagoStyles.title}>{value}</Text>
      {hint ? <Text style={pedagoStyles.muted}>{hint}</Text> : null}
    </View>
  );
}

export default function PedagogicalSupervisionScreen() {
  const navigation = useNavigation<any>();
  const bottomPadding = useStackScreenBottomPadding();
  const [courses, setCourses] = useState<CourseRow[] | null>(null);
  const [events, setEvents] = useState<StaffEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      Promise.all([pedagogicalProgressApi.listCourses(), pedagogicalProgressApi.getJournal()])
        .then(([list, journal]) => {
          if (!alive) return;
          setCourses(list.courses);
          setEvents(journal.events);
          setCursor(journal.nextCursor);
          setError(null);
        })
        .catch((cause) => alive && setError(pedagoErrorMessage(cause)));
      return () => {
        alive = false;
      };
    }, []),
  );

  const summary = useMemo(() => (courses ? buildDashboard(courses) : null), [courses]);

  const more = async () => {
    if (!cursor) return;
    setLoadingMore(true);
    try {
      const page = await pedagogicalProgressApi.getJournal({ cursor });
      setEvents((current) => [...current, ...page.events]);
      setCursor(page.nextCursor);
    } catch (cause) {
      setError(pedagoErrorMessage(cause));
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} testID="pedago-supervision">
      <CoverageDisclaimer />
      {error ? <Notice tone="err">{error}</Notice> : null}
      {!summary && !error ? <ActivityIndicator /> : null}
      {summary ? (
        <>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Tile label="Couverture validée" value={formatPercent(summary.validatedPercent)} hint={`Déclarée : ${formatPercent(summary.declaredPercent)}`} />
            <Tile label="Cours actifs" value={`${summary.activeCourses} / ${summary.courses}`} hint={`${summary.withoutProgram} sans table des matières`} />
            <Tile label="En attente" value={String(summary.pendingValidation)} hint={`${summary.correctionRequested} correction(s)`} />
            <Tile label="En retard" value={String(summary.late)} />
          </View>
          <SectionTitle>Par classe</SectionTitle>
          {summary.byClass.map((group) => (
            <Card key={group.key} testID={`pedago-class-${group.key}`}>
              <View style={pedagoStyles.rowBetween}>
                <Text style={pedagoStyles.strong}>{group.label}</Text>
                <Text style={pedagoStyles.muted}>
                  {group.activeCourses}/{group.courses} cours actifs
                </Text>
              </View>
              {group.activeCourses ? (
                <CoverageBars validatedPercent={group.validatedPercent} declaredPercent={group.declaredPercent} />
              ) : (
                <Text style={pedagoStyles.muted}>Module inactif pour cette classe.</Text>
              )}
              <Text style={pedagoStyles.muted}>
                {group.pendingValidation} en attente · {group.late} en retard · {group.withoutProgram} sans programme
              </Text>
            </Card>
          ))}
        </>
      ) : null}
      <SectionTitle>Journal de classe</SectionTitle>
      {events.length === 0 && summary ? <Text style={pedagoStyles.muted}>Aucun événement.</Text> : null}
      {events.map((event) => (
        <Card key={event.id}>
          <View style={pedagoStyles.rowBetween}>
            <Text style={pedagoStyles.strong}>{formatDay(event.occurredOn)}</Text>
            {event.visibility === "internal" ? <Pill tone="warn">Interne</Pill> : <Pill tone="info">Public</Pill>}
          </View>
          <Text style={pedagoStyles.text}>{journalSentence(event)}</Text>
          {event.className ? <Text style={pedagoStyles.muted}>{event.className}</Text> : null}
          {event.coveredTopics ? <Text style={pedagoStyles.muted}>Notions : {event.coveredTopics}</Text> : null}
          {event.internalNote ? <Text style={pedagoStyles.muted}>Motif : {event.internalNote}</Text> : null}
          {event.schoolCourseId && event.chapterId ? (
            <Btn label="Ouvrir" variant="ghost" onPress={() => navigation.navigate("ChapterProgress", { chapterId: event.chapterId, schoolCourseId: event.schoolCourseId })} />
          ) : null}
        </Card>
      ))}
      {cursor ? <Btn label="Afficher plus" variant="secondary" busy={loadingMore} onPress={() => void more()} /> : null}
    </ScrollView>
  );
}
