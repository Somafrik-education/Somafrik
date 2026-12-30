/**
 * PEDAGO-PROGRESSION-01 / PR 2 — liste de synchronisation des transitions hors ligne
 * (patron OfflineRollCallSyncList) : en attente, envoi, conflit 409, refus, blocage de session.
 */
import { useCallback, useEffect, useState } from "react";
import { Text, View } from "react-native";
import { dismissFailedOutboxEntry, listOutbox, subscribeOutbox, type OutboxEntry } from "../../lib/outbox";
import { describePedagoSyncRows, type PedagoSyncRow } from "../../lib/pedagogicalProgressOffline";
import { Btn, Card, Pill, SectionTitle, pedagoStyles } from "./PedagoUi";

const TONE = { pending: "info", sending: "info", conflict: "err", rejected: "err", blocked: "warn" } as const;
const STATE_LABEL = { pending: "En attente", sending: "Envoi", conflict: "Conflit", rejected: "Refusée", blocked: "Bloquée" } as const;

export default function PedagoSyncList({
  session,
  chapterId,
  onOpenChapter,
}: {
  session: { userId: string; schoolScope: string };
  chapterId?: string;
  onOpenChapter?: (row: PedagoSyncRow) => void;
}) {
  const [rows, setRows] = useState<PedagoSyncRow[]>([]);

  const apply = useCallback(
    (entries: OutboxEntry[]) => {
      const all = describePedagoSyncRows(entries, session);
      setRows(chapterId ? all.filter((row) => row.chapterId === chapterId.toLowerCase()) : all);
    },
    [chapterId, session],
  );

  useEffect(() => subscribeOutbox(apply), [apply]);

  const dismiss = useCallback(
    async (key: string) => {
      await dismissFailedOutboxEntry(key);
      apply(await listOutbox());
    },
    [apply],
  );

  if (!rows.length) return null;
  return (
    <Card testID="pedago-sync-list">
      <SectionTitle>Synchronisation hors ligne</SectionTitle>
      {rows.map((row) => (
        <View key={row.key} style={{ gap: 4, borderTopWidth: 1, borderTopColor: "#E2E8F0", paddingTop: 8 }}>
          <View style={pedagoStyles.rowBetween}>
            <Text style={pedagoStyles.strong} numberOfLines={1}>
              {row.title}
            </Text>
            <Pill tone={TONE[row.state]}>{STATE_LABEL[row.state]}</Pill>
          </View>
          {row.context ? <Text style={pedagoStyles.muted}>{row.context}</Text> : null}
          <Text style={pedagoStyles.text}>{row.actionLabel}</Text>
          <Text style={pedagoStyles.muted}>{row.message}</Text>
          <View style={pedagoStyles.row}>
            {onOpenChapter && (row.state === "conflict" || row.state === "rejected") ? (
              <Btn label="Recharger le chapitre" variant="secondary" onPress={() => onOpenChapter(row)} />
            ) : null}
            {row.dismissible ? <Btn label="Retirer" variant="ghost" onPress={() => void dismiss(row.key)} /> : null}
          </View>
        </View>
      ))}
    </Card>
  );
}
