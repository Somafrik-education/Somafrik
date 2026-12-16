/**
 * PEDAGO-PROGRESSION-01 / PR 2 — détail d'une soumission : avant / après, historique, décision
 * (en ligne uniquement). Cible des notifications « soumis pour validation » (contrat PR 3).
 */
import { useCallback, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { useFocusEffect, useNavigation, useRoute } from "@react-navigation/native";
import { formatDay, formatPercent, journalSentence, pedagoErrorMessage, pendingTitle } from "../../lib/pedagogicalProgress";
import type { ChapterHistory, PendingValidation } from "../../lib/pedagogicalProgressTypes";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { usePedagoSession } from "../../lib/usePedagoSession";
import { newMutationId, pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import { Btn, Card, CoverageDisclaimer, Field, Notice, SectionTitle, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

export default function ValidationDetailScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const chapterId = String(route.params?.chapterId ?? "");
  const { canDecide } = usePedagoSession();
  const bottomPadding = useStackScreenBottomPadding();
  const [row, setRow] = useState<PendingValidation | null | undefined>(undefined);
  const [history, setHistory] = useState<ChapterHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      let alive = true;
      Promise.all([pedagogicalProgressApi.listValidations(), pedagogicalProgressApi.getChapterHistory(chapterId).catch(() => null)])
        .then(([queue, nextHistory]) => {
          if (!alive) return;
          setRow(queue.pending.find((item) => item.id === chapterId) ?? null);
          setHistory(nextHistory);
        })
        .catch((cause) => alive && setError(pedagoErrorMessage(cause)));
      return () => {
        alive = false;
      };
    }, [chapterId]),
  );

  const decide = async (action: "validate" | "request-correction") => {
    if (!row) return;
    setBusy(true);
    setError(null);
    try {
      await pedagogicalProgressApi.transition(row.id, action, {
        expectedProgressVersion: row.submittedProgressVersion,
        clientMutationId: newMutationId(),
        ...(action === "validate" ? { comment: comment.trim() || undefined } : { reason: reason.trim() }),
      });
      setDone(action === "validate" ? "Progression validée." : "Correction demandée à l'enseignant.");
    } catch (cause) {
      setError(pedagoErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} keyboardShouldPersistTaps="handled" testID="pedago-validation-detail">
      <CoverageDisclaimer />
      {error ? <Notice tone="err">{error}</Notice> : null}
      {done ? <Notice tone="ok">{done}</Notice> : null}
      {row === undefined && !error ? <ActivityIndicator /> : null}
      {row === null ? <Notice tone="info">Cette soumission a déjà été traitée ou n'est plus accessible.</Notice> : null}
      {row ? (
        <>
          <Card>
            <Text style={pedagoStyles.strong}>{pendingTitle(row)}</Text>
            <View style={pedagoStyles.row}>
              <View style={{ flex: 1, padding: 10, borderRadius: 12, backgroundColor: "#F1F5F9" }}>
                <Text style={pedagoStyles.muted}>Avant (validé)</Text>
                <Text style={pedagoStyles.title}>{formatPercent(row.validatedPercent ?? 0)}</Text>
              </View>
              <View style={{ flex: 1, padding: 10, borderRadius: 12, backgroundColor: "#DBEAFE" }}>
                <Text style={pedagoStyles.muted}>Après (soumis)</Text>
                <Text style={pedagoStyles.title}>{formatPercent(row.submittedPercent)}</Text>
              </View>
            </View>
            {row.coveredTopics ? <Text style={pedagoStyles.text}>Notions abordées : {row.coveredTopics}</Text> : null}
            {row.publicNote ? <Text style={pedagoStyles.text}>Note publique : {row.publicNote}</Text> : null}
            <Text style={pedagoStyles.muted}>Soumis le {formatDay(row.submittedAt)}</Text>
          </Card>
          {canDecide && row.canDecide && !done ? (
            <Card>
              <SectionTitle>Décision</SectionTitle>
              <Field label="Commentaire (facultatif)" value={comment} onChangeText={setComment} multiline />
              <Btn label="Valider" busy={busy} onPress={() => void decide("validate")} />
              <Field label="Motif de la demande de correction" value={reason} onChangeText={setReason} multiline required />
              <Btn label="Demander une correction" variant="secondary" busy={busy} disabled={!reason.trim()} onPress={() => void decide("request-correction")} />
              <Text style={pedagoStyles.muted}>Décision en ligne uniquement.</Text>
            </Card>
          ) : !done ? (
            <Notice tone="info">
              {row.selfDecision ? "Vous avez soumis ou enseignez ce cours : une autre personne autorisée doit valider." : "Vous ne pouvez pas décider sur cette soumission."}
            </Notice>
          ) : null}
          <Btn label="Voir dans la table des matières" variant="secondary" onPress={() => navigation.navigate("CourseProgram", { schoolCourseId: row.schoolCourseId, chapterId: row.id })} />
        </>
      ) : null}
      {history ? (
        <Card>
          <SectionTitle>Historique</SectionTitle>
          {history.events.map((event) => (
            <Text key={event.id} style={pedagoStyles.muted}>
              <Text style={pedagoStyles.strong}>{formatDay(event.occurredOn)}</Text> — {journalSentence(event)}
            </Text>
          ))}
        </Card>
      ) : null}
    </ScrollView>
  );
}
