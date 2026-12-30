import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { FormLayout, InlineAlert, LoadingState, SectionHeader } from "@/design-system";
import { StudentCardSettingsSection } from "../../components/students/StudentCardSettingsSection";
import { GuidedSchoolSetupWizard } from "../../components/schoolSetup/GuidedSchoolSetupWizard";
import { SchoolSetupOptionalCompleteness } from "../../components/schoolSetup/SchoolSetupOptionalCompleteness";
import { SchoolSetupWizard } from "../../components/schoolSetup/SchoolSetupWizard";
import { ApiError } from "../../api/client";
import { schoolSetupGuidedApi, type GuidedSetupPayload } from "../../lib/schoolSetupGuidedApi";
import { schoolSetupStatusApi, type SchoolSetupPayload } from "../../lib/schoolSetupStatusApi";
import { dashboardSetupProgressLabel } from "../../lib/schoolSetupWeb";

function schoolSetupStatusLabel(status: SchoolSetupPayload["status"]) {
  if (status === "READY") return "configuration essentielle terminée";
  if (status === "IN_PROGRESS") return "configuration en cours";
  return "configuration à démarrer";
}

export function SchoolSetupSettingsPage() {
  const navigate = useNavigate();
  const [payload, setPayload] = useState<SchoolSetupPayload | null>(null);
  const [guided, setGuided] = useState<GuidedSetupPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [guidedError, setGuidedError] = useState<string | null>(null);
  const [guidedLoading, setGuidedLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setGuidedLoading(true);
    setGuidedError(null);
    void Promise.allSettled([schoolSetupStatusApi.get(), schoolSetupGuidedApi.get()]).then(([statusResult, guidedResult]) => {
      if (cancelled) return;
      if (statusResult.status === "fulfilled") {
        setPayload(statusResult.value);
        setError(null);
      } else {
        setPayload(null);
        setError(
          statusResult.reason instanceof ApiError
            ? statusResult.reason.message
            : "Impossible de charger le statut de configuration.",
        );
      }
      if (guidedResult.status === "fulfilled") {
        setGuided(guidedResult.value);
        setGuidedError(null);
      } else {
        setGuided(null);
        const reason = guidedResult.reason;
        const suffix = reason instanceof ApiError
          ? ` (HTTP ${reason.status}${reason.code ? `, ${reason.code}` : ""})`
          : "";
        setGuidedError(`Impossible de charger l’assistant de configuration en 10 étapes${suffix}. ${
          reason instanceof Error ? reason.message : "Veuillez réessayer."
        }`);
      }
      setGuidedLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  return (
    <FormLayout>
      <FormLayout.Header>
        <SectionHeader
          title="Configuration de l'établissement"
          description="Suivez les étapes essentielles pour préparer votre établissement."
        />
      </FormLayout.Header>
      <FormLayout.Content>
        {error ? (
          <InlineAlert tone="danger" title="Statut indisponible">
            {error}
          </InlineAlert>
        ) : null}
        {guidedError && !guidedLoading ? (
          <InlineAlert tone="danger" title="Assistant complet indisponible">
            <p>{guidedError}</p>
            <button type="button" onClick={() => {
              setGuidedLoading(true);
              setGuidedError(null);
              setReloadKey((key) => key + 1);
            }}>Réessayer le chargement</button>
            {payload ? (
              <p>Le parcours simplifié en 3 étapes reste accessible, mais ne remplace pas la configuration complète en 10 étapes.</p>
            ) : null}
          </InlineAlert>
        ) : null}
        {guidedLoading ? <LoadingState message="Chargement de la configuration…" /> : null}
        {!guidedLoading && guided ? (
          <GuidedSchoolSetupWizard
            payload={guided}
            onLeave={() => navigate("/etablissement", { replace: true })}
            onCompleted={setGuided}
            onFinish={() => navigate("/tableau-de-bord", { replace: true })}
          />
        ) : !guidedLoading && payload && guidedError ? (
          <SchoolSetupWizard payload={payload} onLater={() => navigate("/etablissement", { replace: true })} />
        ) : null}
        {!guidedLoading && payload ? (
          <div className="space-y-4">
            <p className="text-sm text-muted">
              Progression : {dashboardSetupProgressLabel(payload)} · {schoolSetupStatusLabel(payload.status)}
            </p>
            <SchoolSetupOptionalCompleteness payload={payload} />
          </div>
        ) : null}
        <StudentCardSettingsSection />
      </FormLayout.Content>
    </FormLayout>
  );
}
