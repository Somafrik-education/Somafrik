/**
 * PEDAGO-PROGRESSION-01 / PR 2 — briques d'interface Mobile partagées par les écrans du module.
 * Libellé imposé : « Couverture du programme — ne mesure ni les résultats ni la maîtrise des élèves ».
 */
import type { ReactNode } from "react";
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import { MIN_TOUCH_TARGET_DP } from "../../lib/mobileUsability";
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
import type { Chapter } from "../../lib/pedagogicalProgressTypes";

export const PEDAGO_COLORS = {
  ink: "#0F172A",
  muted: "#64748B",
  line: "#E2E8F0",
  brand: "#1D4ED8",
  brandSoft: "#DBEAFE",
  validated: "#0D9488",
  declared: "#60A5FA",
  danger: "#B91C1C",
  warnBg: "#FEF3C7",
  warnInk: "#92400E",
  okBg: "#DCFCE7",
  okInk: "#166534",
  errBg: "#FEE2E2",
  errInk: "#991B1B",
  neutralBg: "#F1F5F9",
};

export function CoverageDisclaimer() {
  return (
    <Text style={styles.disclaimer} accessibilityRole="text">
      <Text style={styles.disclaimerStrong}>{COVERAGE_LABEL}</Text> — {COVERAGE_DISCLAIMER}.
    </Text>
  );
}

export function CoverageBars({
  validatedPercent,
  declaredPercent,
  showDeclared = true,
}: {
  validatedPercent: number | null | undefined;
  declaredPercent?: number | null;
  showDeclared?: boolean;
}) {
  const validated = Math.max(0, Math.min(100, Number(validatedPercent ?? 0)));
  const declared = Math.max(0, Math.min(100, Number(declaredPercent ?? 0)));
  return (
    <View style={styles.bars}>
      <View style={styles.barHead}>
        <Text style={styles.barLabel}>{VALIDATED_LABEL}</Text>
        <Text style={styles.barValue}>{formatPercent(validatedPercent ?? null)}</Text>
      </View>
      <View
        style={styles.track}
        accessibilityRole="progressbar"
        accessibilityLabel={`${COVERAGE_LABEL} — ${VALIDATED_LABEL}`}
        accessibilityValue={{ min: 0, max: 100, now: validated }}
      >
        <View style={[styles.fill, { width: `${validated}%`, backgroundColor: PEDAGO_COLORS.validated }]} />
      </View>
      {showDeclared && declaredPercent !== undefined ? (
        <>
          <View style={styles.barHead}>
            <Text style={styles.barSecondary}>{DECLARED_LABEL}</Text>
            <Text style={styles.barSecondary}>{formatPercent(declaredPercent)}</Text>
          </View>
          <View
            style={[styles.track, styles.trackThin]}
            accessibilityRole="progressbar"
            accessibilityLabel={`${COVERAGE_LABEL} — ${DECLARED_LABEL}`}
            accessibilityValue={{ min: 0, max: 100, now: declared }}
          >
            <View style={[styles.fill, { width: `${declared}%`, backgroundColor: PEDAGO_COLORS.declared }]} />
          </View>
        </>
      ) : null}
    </View>
  );
}

type Tone = "neutral" | "ok" | "warn" | "err" | "info";
const TONES: Record<Tone, { backgroundColor: string; color: string }> = {
  neutral: { backgroundColor: PEDAGO_COLORS.neutralBg, color: PEDAGO_COLORS.muted },
  ok: { backgroundColor: PEDAGO_COLORS.okBg, color: PEDAGO_COLORS.okInk },
  warn: { backgroundColor: PEDAGO_COLORS.warnBg, color: PEDAGO_COLORS.warnInk },
  err: { backgroundColor: PEDAGO_COLORS.errBg, color: PEDAGO_COLORS.errInk },
  info: { backgroundColor: PEDAGO_COLORS.brandSoft, color: PEDAGO_COLORS.brand },
};

export function Pill({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <View style={[styles.pill, { backgroundColor: TONES[tone].backgroundColor }]}>
      <Text style={[styles.pillText, { color: TONES[tone].color }]}>{children}</Text>
    </View>
  );
}

export function ChapterPills({ chapter }: { chapter: Pick<Chapter, "teachingStatus" | "validationStatus" | "late" | "derived" | "archivedAt"> }) {
  const teachingTone: Tone = chapter.teachingStatus === "completed" ? "ok" : chapter.teachingStatus === "in_progress" ? "info" : "neutral";
  const validationTone: Tone =
    chapter.validationStatus === "validated"
      ? "ok"
      : chapter.validationStatus === "pending"
        ? "warn"
        : chapter.validationStatus === "correction_requested"
          ? "err"
          : "neutral";
  return (
    <View style={styles.pills}>
      {chapter.archivedAt ? <Pill>Archivé</Pill> : null}
      <Pill tone={teachingTone}>{TEACHING_STATUS_LABELS[chapter.teachingStatus]}</Pill>
      {chapter.derived ? <Pill>Calculé</Pill> : <Pill tone={validationTone}>{VALIDATION_STATUS_LABELS[chapter.validationStatus]}</Pill>}
      {chapter.late ? <Pill tone="err">En retard</Pill> : null}
    </View>
  );
}

export function Card({ children, testID }: { children: ReactNode; testID?: string }) {
  return (
    <View style={styles.card} testID={testID}>
      {children}
    </View>
  );
}

export function SectionTitle({ children }: { children: ReactNode }) {
  return <Text style={styles.sectionTitle}>{children}</Text>;
}

export function Notice({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <View style={[styles.notice, { backgroundColor: TONES[tone].backgroundColor }]}>
      <Text style={[styles.noticeText, { color: TONES[tone].color }]}>{children}</Text>
    </View>
  );
}

export function Btn({
  label,
  onPress,
  variant = "primary",
  disabled,
  busy,
  accessibilityLabel,
}: {
  label: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "danger" | "ghost";
  disabled?: boolean;
  busy?: boolean;
  accessibilityLabel?: string;
}) {
  const style =
    variant === "primary" ? styles.btnPrimary : variant === "danger" ? styles.btnDanger : variant === "ghost" ? styles.btnGhost : styles.btnSecondary;
  const textStyle = variant === "primary" || variant === "danger" ? styles.btnTextLight : styles.btnTextDark;
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled || busy) }}
      disabled={disabled || busy}
      onPress={onPress}
      style={[styles.btn, style, (disabled || busy) && styles.btnDisabled]}
    >
      {busy ? <ActivityIndicator color={variant === "primary" ? "#FFFFFF" : PEDAGO_COLORS.brand} /> : <Text style={textStyle}>{label}</Text>}
    </TouchableOpacity>
  );
}

/** Pourcentage : boutons −5 / +5 + saisie libre, borné (100 % = « Terminer »). */
export function PercentStepper({ value, min, max = 99, onChange, label }: { value: number; min: number; max?: number; onChange: (value: number) => void; label: string }) {
  const set = (next: number) => onChange(Math.max(min, clampPercent(next, max)));
  return (
    <View style={styles.stepper}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <View style={styles.stepperRow}>
        <Btn label="−5" variant="secondary" accessibilityLabel="Diminuer de 5 %" onPress={() => set(value - 5)} disabled={value <= min} />
        <TextInput
          accessibilityLabel={label}
          keyboardType="number-pad"
          value={String(value)}
          onChangeText={(text) => set(Number(text.replace(/[^0-9]/g, "") || 0))}
          style={styles.stepperInput}
        />
        <Btn label="+5" variant="secondary" accessibilityLabel="Augmenter de 5 %" onPress={() => set(value + 5)} disabled={value >= max} />
        <Text style={styles.muted}>%</Text>
      </View>
      <Text style={styles.muted}>
        Min. {min} %, max. {max} % — 100 % s'obtient avec « Terminer ».
      </Text>
    </View>
  );
}

export function Field({ label, value, onChangeText, multiline, required, keyboardType }: {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  multiline?: boolean;
  required?: boolean;
  keyboardType?: "default" | "number-pad" | "decimal-pad";
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>
        {label}
        {required ? " *" : ""}
      </Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        multiline={multiline}
        keyboardType={keyboardType}
        style={[styles.input, multiline && styles.inputMultiline]}
      />
    </View>
  );
}

export const pedagoStyles = StyleSheet.create({
  screen: { padding: 16, gap: 12 },
  title: { color: PEDAGO_COLORS.ink, fontSize: 18, fontWeight: "900" },
  subtitle: { color: PEDAGO_COLORS.muted, fontSize: 13 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  row: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
  muted: { color: PEDAGO_COLORS.muted, fontSize: 12 },
  strong: { color: PEDAGO_COLORS.ink, fontWeight: "800", fontSize: 15 },
  text: { color: PEDAGO_COLORS.ink, fontSize: 14 },
});

const styles = StyleSheet.create({
  disclaimer: { color: PEDAGO_COLORS.muted, fontSize: 12, lineHeight: 17 },
  disclaimerStrong: { color: PEDAGO_COLORS.ink, fontWeight: "800" },
  bars: { gap: 4 },
  barHead: { flexDirection: "row", justifyContent: "space-between" },
  barLabel: { color: PEDAGO_COLORS.ink, fontWeight: "700", fontSize: 13 },
  barValue: { color: PEDAGO_COLORS.ink, fontWeight: "900", fontSize: 13 },
  barSecondary: { color: PEDAGO_COLORS.muted, fontSize: 12 },
  track: { height: 10, borderRadius: 6, backgroundColor: PEDAGO_COLORS.neutralBg, overflow: "hidden" },
  trackThin: { height: 6 },
  fill: { height: "100%", borderRadius: 6 },
  pills: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 4 },
  pill: { borderRadius: 999, paddingHorizontal: 8, paddingVertical: 3 },
  pillText: { fontSize: 11, fontWeight: "800" },
  card: { backgroundColor: "#FFFFFF", borderRadius: 16, borderWidth: 1, borderColor: PEDAGO_COLORS.line, padding: 14, gap: 8 },
  sectionTitle: { color: PEDAGO_COLORS.ink, fontSize: 15, fontWeight: "900" },
  notice: { borderRadius: 12, padding: 10 },
  noticeText: { fontSize: 13, fontWeight: "600" },
  btn: { minHeight: MIN_TOUCH_TARGET_DP, minWidth: MIN_TOUCH_TARGET_DP, borderRadius: 12, paddingHorizontal: 14, alignItems: "center", justifyContent: "center" },
  btnPrimary: { backgroundColor: PEDAGO_COLORS.brand },
  btnSecondary: { backgroundColor: "#FFFFFF", borderWidth: 1, borderColor: PEDAGO_COLORS.line },
  btnDanger: { backgroundColor: PEDAGO_COLORS.danger },
  btnGhost: { backgroundColor: "transparent" },
  btnDisabled: { opacity: 0.45 },
  btnTextLight: { color: "#FFFFFF", fontWeight: "800" },
  btnTextDark: { color: PEDAGO_COLORS.ink, fontWeight: "800" },
  stepper: { gap: 6 },
  stepperRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  stepperInput: { minHeight: MIN_TOUCH_TARGET_DP, width: 72, borderWidth: 1, borderColor: PEDAGO_COLORS.line, borderRadius: 10, textAlign: "center", fontSize: 16, color: PEDAGO_COLORS.ink },
  muted: { color: PEDAGO_COLORS.muted, fontSize: 12 },
  field: { gap: 4 },
  fieldLabel: { color: PEDAGO_COLORS.ink, fontWeight: "700", fontSize: 13 },
  input: { minHeight: MIN_TOUCH_TARGET_DP, borderWidth: 1, borderColor: PEDAGO_COLORS.line, borderRadius: 10, paddingHorizontal: 10, color: PEDAGO_COLORS.ink, backgroundColor: "#FFFFFF" },
  inputMultiline: { minHeight: 80, textAlignVertical: "top", paddingVertical: 8 },
});
