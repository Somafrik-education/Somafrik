import { useCallback, useEffect, useState } from "react";
import {
  Badge,
  DashboardLayout,
  EmptyState,
  ErrorState,
  InlineAlert,
  LoadingState,
  SectionHeader,
  Switch,
} from "../../design-system";
import { pedagoErrorMessage } from "../../lib/pedagogicalProgress";
import { pedagogicalProgressApi, type SettingsResponse } from "../../lib/pedagogicalProgressApi";
import { hasPedagoPermission } from "../../lib/permissions";
import { usePermissionContext } from "../../lib/usePermissionContext";
import { CoverageDisclaimer } from "./components";

/** Paramétrage du module : établissement (activation, visibilité familles) puis classe par classe. */
export function PedagogicalProgressSettingsPage() {
  const ctx = usePermissionContext();
  const canUpdate = hasPedagoPermission(ctx, "Paramètres Établissement", "UPDATE");
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setSettings(await pedagogicalProgressApi.getSettings());
    } catch (error) {
      setLoadError(pedagoErrorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (key: string, action: () => Promise<unknown>, success: string) => {
    setSaving(key);
    setFeedback(null);
    try {
      await action();
      setFeedback({ tone: "success", text: success });
      await load();
    } catch (error) {
      setFeedback({ tone: "danger", text: pedagoErrorMessage(error) });
    } finally {
      setSaving(null);
    }
  };

  const locked = settings ? !settings.activationAllowed : false;

  return (
    <DashboardLayout>
      <DashboardLayout.Header>
        <SectionHeader
          title="Progression pédagogique"
          description="Activez le suivi de la couverture des programmes pour l'établissement, puis classe par classe."
        />
      </DashboardLayout.Header>
      <DashboardLayout.Content>
        <div className="space-y-4">
          <CoverageDisclaimer />
          {loading && !settings ? <LoadingState message="Chargement du paramétrage…" /> : null}
          {loadError ? <ErrorState message={loadError} /> : null}
          {feedback ? <InlineAlert tone={feedback.tone}>{feedback.text}</InlineAlert> : null}
          {locked ? (
            <InlineAlert tone="warning" title="Activation verrouillée">
              Le module n'est pas encore ouvert sur cet environnement. Le paramétrage reste consultable ; aucune
              activation n'est possible tant que l'ouverture n'a pas été décidée.
            </InlineAlert>
          ) : null}
          {!canUpdate && settings ? (
            <InlineAlert tone="info">Lecture seule : vous n'avez pas le droit de modifier ces paramètres.</InlineAlert>
          ) : null}

          {settings ? (
            <>
              <section className="space-y-3 rounded-2xl border border-line bg-white p-5" aria-labelledby="pedago-school">
                <h2 id="pedago-school" className="text-base font-black text-ink">
                  Établissement
                </h2>
                <Switch
                  checked={settings.school.enabled}
                  label="Activer la progression pédagogique pour l'établissement"
                  disabled={!canUpdate || Boolean(saving) || (locked && !settings.school.enabled)}
                  onCheckedChange={(enabled) =>
                    void run(
                      "school",
                      () => pedagogicalProgressApi.updateSchoolSettings({ enabled }),
                      enabled ? "Module activé pour l'établissement." : "Module désactivé pour l'établissement.",
                    )
                  }
                />
                <Switch
                  checked={settings.school.familiesValidatedOnly}
                  label="Familles : n'afficher que la progression validée"
                  disabled={!canUpdate || Boolean(saving)}
                  onCheckedChange={(familiesValidatedOnly) =>
                    void run(
                      "families",
                      () => pedagogicalProgressApi.updateSchoolSettings({ familiesValidatedOnly }),
                      "Visibilité des familles mise à jour.",
                    )
                  }
                />
                <p className="text-xs text-muted">
                  En mode « validée uniquement », les parents et élèves ne voient ni les pourcentages déclarés ni les notes
                  publiques non encore validées.
                </p>
              </section>

              <section className="space-y-3 rounded-2xl border border-line bg-white p-5" aria-labelledby="pedago-classes">
                <h2 id="pedago-classes" className="text-base font-black text-ink">
                  Classes
                </h2>
                {settings.classes.length === 0 ? (
                  <EmptyState title="Aucune classe" description="Aucune classe active pour l'année scolaire en cours." />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="text-xs uppercase text-muted">
                        <tr>
                          <th className="py-2 pr-3">Classe</th>
                          <th className="py-2 pr-3">Module</th>
                          <th className="py-2 pr-3">Auto-validation par l'enseignant</th>
                          <th className="py-2">État</th>
                        </tr>
                      </thead>
                      <tbody>
                        {settings.classes.map((row) => (
                          <tr key={row.classId} className="border-t border-line" data-testid={`class-row-${row.classId}`}>
                            <td className="py-2 pr-3 font-semibold text-ink">{row.className}</td>
                            <td className="py-2 pr-3">
                              <Switch
                                checked={row.enabled}
                                label={`Activer pour ${row.className}`}
                                disabled={!canUpdate || Boolean(saving) || (locked && !row.enabled)}
                                onCheckedChange={(enabled) =>
                                  void run(
                                    `class-${row.classId}`,
                                    () =>
                                      pedagogicalProgressApi.updateClassSettings(row.classId, {
                                        enabled,
                                        expectedRowVersion: row.rowVersion,
                                      }),
                                    `${row.className} : module ${enabled ? "activé" : "désactivé"}.`,
                                  )
                                }
                              />
                            </td>
                            <td className="py-2 pr-3">
                              <Switch
                                checked={row.selfValidationAllowed}
                                label={`Auto-validation pour ${row.className}`}
                                disabled={!canUpdate || Boolean(saving)}
                                onCheckedChange={(selfValidationAllowed) =>
                                  void run(
                                    `self-${row.classId}`,
                                    () =>
                                      pedagogicalProgressApi.updateClassSettings(row.classId, {
                                        selfValidationAllowed,
                                        expectedRowVersion: row.rowVersion,
                                      }),
                                    `${row.className} : auto-validation ${selfValidationAllowed ? "autorisée" : "interdite"}.`,
                                  )
                                }
                              />
                            </td>
                            <td className="py-2">
                              {row.enabled && settings.school.enabled ? (
                                <Badge tone="success">Actif</Badge>
                              ) : row.enabled ? (
                                <Badge tone="warning">Établissement inactif</Badge>
                              ) : (
                                <Badge tone="neutral">Inactif</Badge>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </>
          ) : null}
        </div>
      </DashboardLayout.Content>
    </DashboardLayout>
  );
}

export default PedagogicalProgressSettingsPage;
