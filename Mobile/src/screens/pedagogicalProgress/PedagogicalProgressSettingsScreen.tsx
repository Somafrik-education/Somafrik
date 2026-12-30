/**
 * PEDAGO-PROGRESSION-01 / PR 2 — paramétrage du module par établissement et par classe
 * (parité Web PedagogicalProgressSettingsPage). Activation verrouillée tant que le serveur l'interdit.
 */
import { useCallback, useState } from "react";
import { ActivityIndicator, ScrollView, Switch, Text, View } from "react-native";
import { useFocusEffect } from "@react-navigation/native";
import { pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import type { SettingsResponse } from "../../lib/pedagogicalProgressTypes";
import { useStackScreenBottomPadding } from "../../lib/screenLayout";
import { usePedagoSession } from "../../lib/usePedagoSession";
import { pedagogicalProgressApi } from "../../services/pedagogicalProgressApi";
import { Card, CoverageDisclaimer, Notice, Pill, SectionTitle, pedagoStyles } from "../../components/pedagogicalProgress/PedagoUi";

function Row({ label, value, disabled, onChange }: { label: string; value: boolean; disabled: boolean; onChange: (value: boolean) => void }) {
  return (
    <View style={[pedagoStyles.rowBetween, { minHeight: 44 }]}>
      <Text style={[pedagoStyles.text, { flex: 1 }]}>{label}</Text>
      <Switch accessibilityLabel={label} value={value} disabled={disabled} onValueChange={onChange} />
    </View>
  );
}

export default function PedagogicalProgressSettingsScreen() {
  const { can } = usePedagoSession();
  const canUpdate = can("Paramètres Établissement", "UPDATE");
  const bottomPadding = useStackScreenBottomPadding();
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setSettings(await pedagogicalProgressApi.getSettings());
      setError(null);
    } catch (cause) {
      setError(pedagoErrorMessage(cause));
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const run = async (action: () => Promise<unknown>, success: string) => {
    setSaving(true);
    setFeedback(null);
    try {
      await action();
      setFeedback({ tone: "ok", text: success });
    } catch (cause) {
      setFeedback({ tone: "err", text: pedagoErrorMessage(cause) });
    } finally {
      await load();
      setSaving(false);
    }
  };

  const locked = settings ? !settings.activationAllowed : false;
  return (
    <ScrollView contentContainerStyle={[pedagoStyles.screen, { paddingBottom: bottomPadding }]} testID="pedago-settings">
      <CoverageDisclaimer />
      {error ? <Notice tone="err">{error}</Notice> : null}
      {!settings && !error ? <ActivityIndicator /> : null}
      {feedback ? <Notice tone={feedback.tone}>{feedback.text}</Notice> : null}
      {locked ? <Notice tone="warn">Activation verrouillée : le module n'est pas encore ouvert sur cet environnement.</Notice> : null}
      {settings && !canUpdate ? <Notice tone="info">Lecture seule : vous n'avez pas le droit de modifier ces paramètres.</Notice> : null}
      {settings ? (
        <>
          <Card>
            <SectionTitle>Établissement</SectionTitle>
            <Row
              label="Activer la progression pédagogique"
              value={settings.school.enabled}
              disabled={!canUpdate || saving || (locked && !settings.school.enabled)}
              onChange={(enabled) => void run(() => pedagogicalProgressApi.updateSchoolSettings({ enabled }), enabled ? "Module activé." : "Module désactivé.")}
            />
            <Row
              label="Familles : progression validée uniquement"
              value={settings.school.familiesValidatedOnly}
              disabled={!canUpdate || saving}
              onChange={(familiesValidatedOnly) =>
                void run(() => pedagogicalProgressApi.updateSchoolSettings({ familiesValidatedOnly }), "Visibilité des familles mise à jour.")
              }
            />
          </Card>
          <SectionTitle>Classes</SectionTitle>
          {settings.classes.length === 0 ? <Notice tone="neutral">Aucune classe active pour l'année en cours.</Notice> : null}
          {settings.classes.map((row) => (
            <Card key={row.classId} testID={`pedago-class-settings-${row.classId}`}>
              <View style={pedagoStyles.rowBetween}>
                <Text style={pedagoStyles.strong}>{row.className}</Text>
                {row.enabled && settings.school.enabled ? <Pill tone="ok">Actif</Pill> : row.enabled ? <Pill tone="warn">Établissement inactif</Pill> : <Pill>Inactif</Pill>}
              </View>
              <Row
                label={`Activer pour ${row.className}`}
                value={row.enabled}
                disabled={!canUpdate || saving || (locked && !row.enabled)}
                onChange={(enabled) =>
                  void run(
                    () => pedagogicalProgressApi.updateClassSettings(row.classId, { enabled, expectedRowVersion: row.rowVersion }),
                    `${row.className} : module ${enabled ? "activé" : "désactivé"}.`,
                  )
                }
              />
              <Row
                label="Auto-validation par l'enseignant"
                value={row.selfValidationAllowed}
                disabled={!canUpdate || saving}
                onChange={(selfValidationAllowed) =>
                  void run(
                    () => pedagogicalProgressApi.updateClassSettings(row.classId, { selfValidationAllowed, expectedRowVersion: row.rowVersion }),
                    `${row.className} : auto-validation ${selfValidationAllowed ? "autorisée" : "interdite"}.`,
                  )
                }
              />
            </Card>
          ))}
        </>
      ) : null}
    </ScrollView>
  );
}
