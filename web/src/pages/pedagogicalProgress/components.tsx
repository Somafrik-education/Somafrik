import { NavLink } from "react-router-dom";
import { Badge, Input } from "../../design-system";
import type { Chapter, ProgressSummary } from "../../lib/pedagogicalProgressApi";
import {
  COVERAGE_DISCLAIMER,
  COVERAGE_LABEL,
  DECLARED_LABEL,
  TEACHING_STATUS_LABELS,
  VALIDATED_LABEL,
  VALIDATION_STATUS_LABELS,
  clampPercent,
  formatPercent,
} from "../../lib/pedagogicalProgress";
import { canReadView } from "../../lib/permissions";
import { usePermissionContext } from "../../lib/usePermissionContext";

/** Barre de couverture : validée (principale) + déclarée (secondaire, libellée). */
export function CoverageBars({
  validatedPercent,
  declaredPercent,
  showDeclared = true,
  compact = false,
}: {
  validatedPercent: number | null | undefined;
  declaredPercent?: number | null;
  showDeclared?: boolean;
  compact?: boolean;
}) {
  const validated = Math.max(0, Math.min(100, Number(validatedPercent ?? 0)));
  const declared = Math.max(0, Math.min(100, Number(declaredPercent ?? 0)));
  return (
    <div className="space-y-1.5" data-testid="coverage-bars">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="font-semibold text-ink">{VALIDATED_LABEL}</span>
        <span className="font-black text-ink">{formatPercent(validatedPercent ?? null)}</span>
      </div>
      <div
        className={`overflow-hidden rounded-full bg-slate-100 ${compact ? "h-2" : "h-3"}`}
        role="progressbar"
        aria-label={`${COVERAGE_LABEL} — ${VALIDATED_LABEL}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={validated}
      >
        <div className="h-full rounded-full bg-teal" style={{ width: `${validated}%` }} />
      </div>
      {showDeclared && declaredPercent !== undefined ? (
        <>
          <div className="flex items-baseline justify-between gap-2 text-xs text-muted">
            <span>{DECLARED_LABEL}</span>
            <span>{formatPercent(declaredPercent)}</span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-slate-100"
            role="progressbar"
            aria-label={`${COVERAGE_LABEL} — ${DECLARED_LABEL}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={declared}
          >
            <div className="h-full rounded-full bg-brand/60" style={{ width: `${declared}%` }} />
          </div>
        </>
      ) : null}
    </div>
  );
}

export function CoverageDisclaimer() {
  return (
    <p className="text-xs text-muted" data-testid="coverage-disclaimer">
      <strong className="font-semibold text-ink">{COVERAGE_LABEL}</strong> — {COVERAGE_DISCLAIMER}.
    </p>
  );
}

export function ProgressSummaryBlock({ progress }: { progress: ProgressSummary }) {
  if (progress.status === "not_provided") {
    return <Badge tone="neutral">{progress.statusLabel ?? "Non renseigné"}</Badge>;
  }
  return <CoverageBars validatedPercent={progress.validatedPercent} declaredPercent={progress.declaredPercent} compact />;
}

export function ChapterBadges({ chapter }: { chapter: Pick<Chapter, "teachingStatus" | "validationStatus" | "late" | "derived" | "archivedAt"> }) {
  const teachingTone = chapter.teachingStatus === "completed" ? "success" : chapter.teachingStatus === "in_progress" ? "info" : "neutral";
  const validationTone =
    chapter.validationStatus === "validated"
      ? "success"
      : chapter.validationStatus === "pending"
        ? "warning"
        : chapter.validationStatus === "correction_requested"
          ? "danger"
          : "neutral";
  return (
    <span className="inline-flex flex-wrap gap-1">
      {chapter.archivedAt ? <Badge tone="neutral">Archivé</Badge> : null}
      <Badge tone={teachingTone}>{TEACHING_STATUS_LABELS[chapter.teachingStatus]}</Badge>
      {chapter.derived ? <Badge tone="neutral">Calculé</Badge> : <Badge tone={validationTone}>{VALIDATION_STATUS_LABELS[chapter.validationStatus]}</Badge>}
      {chapter.late ? <Badge tone="danger">En retard</Badge> : null}
    </span>
  );
}

/** Saisie du pourcentage : pas de 5 + saisie libre, bornée (100 % = « Terminer »). */
export function PercentInput({
  id,
  value,
  min,
  max = 99,
  onChange,
}: {
  id: string;
  value: number;
  min: number;
  max?: number;
  onChange: (value: number) => void;
}) {
  const set = (next: number) => onChange(Math.max(min, clampPercent(next, max)));
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        className="h-9 w-9 rounded-lg border border-line text-lg font-bold"
        aria-label="Diminuer de 5 %"
        onClick={() => set(value - 5)}
        disabled={value <= min}
      >
        −
      </button>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={5}
        className="w-24 text-center"
        value={String(value)}
        onChange={(event) => set(Number(event.target.value))}
      />
      <button
        type="button"
        className="h-9 w-9 rounded-lg border border-line text-lg font-bold"
        aria-label="Augmenter de 5 %"
        onClick={() => set(value + 5)}
        disabled={value >= max}
      >
        +
      </button>
      <span className="text-sm text-muted">% (min. {min} %, max. {max} %)</span>
    </div>
  );
}

const TABS = [
  { to: "/progression-pedagogique", label: "Mes cours", view: "pedagogicalProgress", end: true },
  { to: "/progression-pedagogique/validation", label: "Validation", view: "pedagogicalValidation", end: false },
  { to: "/progression-pedagogique/tableau-de-bord", label: "Tableau de bord", view: "pedagogicalProgress", end: false },
  { to: "/progression-pedagogique/journal", label: "Journal", view: "pedagogicalProgress", end: false },
  { to: "/parametres/progression-pedagogique", label: "Paramétrage", view: "pedagogicalProgressSettings", end: false },
];

export function PedagoTabs() {
  const ctx = usePermissionContext();
  const tabs = TABS.filter((tab) => canReadView(ctx, tab.view));
  return (
    <nav className="flex flex-wrap gap-2 border-b border-line pb-2" aria-label="Progression pédagogique">
      {tabs.map((tab) => (
        <NavLink
          key={tab.to}
          to={tab.to}
          end={tab.end}
          className={({ isActive }) =>
            `rounded-lg px-3 py-1.5 text-sm font-semibold ${isActive ? "bg-brand text-white" : "text-muted hover:bg-slate-100"}`
          }
        >
          {tab.label}
        </NavLink>
      ))}
    </nav>
  );
}
