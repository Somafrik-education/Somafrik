/**
 * PEDAGO-PROGRESSION-01 / PR 2 — file de validation (parité Web ValidationQueuePage).
 */
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, ScrollView, Text, TouchableOpacity } from "react-native";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { formatDay, formatPercent, pedagoErrorMessage, pendingTitle } from "../../lib/pedagogicalProgress";
import type { PendingValidation } from "../../lib/pedagogicalProgressTypes";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import { ChoiceRow } from "../../components/pedagogicalProgress/ChoiceRow";
import { Card, CoverageDisclaimer, Notice, Pill, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

export default function ValidationQueueScreen() {
  const navigation = useNavigation<any>();
  const bottomPadding = useStackScreenBottomPadding();
  const [pending, setPending] = useState<PendingValidation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [classId, setClassId] = useState("");

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      pedagogicalProgressApi
        .listValidations()
        .then((response) => alive && (setPending(response.pending), setError(null)))
        .catch((cause) => alive && setError(pedagoErrorMessage(cause)));
      return () => {
        alive = false;
      };
    }, []),
  );

  const classOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of pending ?? []) map.set(row.classId, row.className);
    return [{ value: "", label: "Toutes" }, ...[...map.entries()].map(([value, label]) => ({ value, label }))];
  }, [pending]);
  const visible = (pending ?? []).filter((row) => !classId || row.classId === classId);

  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} testID="pedago-validation-queue">
      <CoverageDisclaimer />
      {error ? <Notice tone="err">{error}</Notice> : null}
      {!pending && !error ? <ActivityIndicator /> : null}
      {classOptions.length > 2 ? <ChoiceRow options={classOptions} value={classId} onChange={setClassId} /> : null}
      {pending && visible.length === 0 ? <Notice tone="neutral">Aucune soumission en attente.</Notice> : null}
      {visible.map((row) => (
        <TouchableOpacity key={row.id} accessibilityRole="button" onPress={() => navigation.navigate("ValidationDetail", { chapterId: row.id })}>
          <Card testID={`pedago-pending-${row.id}`}>
            <Text style={pedagoStyles.strong}>{pendingTitle(row)}</Text>
            <Text style={pedagoStyles.muted}>
              {formatPercent(row.validatedPercent ?? 0)} → {formatPercent(row.submittedPercent)} · soumis le {formatDay(row.submittedAt)}
            </Text>
            {!row.canDecide ? <Pill tone="warn">{row.selfDecision ? "Auto-validation interdite" : "Lecture seule"}</Pill> : null}
          </Card>
        </TouchableOpacity>
      ))}
    </ScrollView>
  );
}
