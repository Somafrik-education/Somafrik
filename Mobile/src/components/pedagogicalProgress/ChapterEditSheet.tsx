/**
 * PEDAGO-PROGRESSION-01 / PR 2 — ajout / modification d'un chapitre (en ligne uniquement, V1).
 */
import { useEffect, useState } from "react";
import { Modal, ScrollView, Text, View } from "react-native";
import type { Chapter, ChapterInput } from "../../lib/pedagogicalProgressTypes";
import { formatDateForDisplay, isValidDisplayDate, parseDisplayDate } from "../../lib/dates";
import { Btn, Field, Notice, pedagoStyles } from "./PedagoUi";
import { ChoiceRow } from "./ChoiceRow";

type Form = {
  title: string;
  description: string;
  objectives: string;
  plannedHours: string;
  weight: string;
  plannedStartDate: string;
  plannedEndDate: string;
  parentChapterId: string;
};

const EMPTY: Form = { title: "", description: "", objectives: "", plannedHours: "", weight: "1", plannedStartDate: "", plannedEndDate: "", parentChapterId: "" };

function fromChapter(chapter: Chapter): Form {
  return {
    title: chapter.title,
    description: chapter.description ?? "",
    objectives: chapter.objectives ?? "",
    plannedHours: chapter.plannedHours === null ? "" : String(chapter.plannedHours),
    weight: String(chapter.weight ?? 1),
    plannedStartDate: formatDateForDisplay(chapter.plannedStartDate),
    plannedEndDate: formatDateForDisplay(chapter.plannedEndDate),
    parentChapterId: chapter.parentChapterId ?? "",
  };
}

export function chapterInputFromForm(form: Form): { input: ChapterInput | null; error: string | null } {
  if (!form.title.trim()) return { input: null, error: "Le titre du chapitre est obligatoire." };
  for (const date of [form.plannedStartDate, form.plannedEndDate]) {
    if (date.trim() && !isValidDisplayDate(date)) return { input: null, error: "Dates au format JJ-MM-AAAA." };
  }
  const hours = form.plannedHours.trim() === "" ? null : Number(form.plannedHours.replace(",", "."));
  const weight = form.weight.trim() === "" ? 1 : Number(form.weight.replace(",", "."));
  if ((hours !== null && !Number.isFinite(hours)) || !Number.isFinite(weight)) return { input: null, error: "Heures et poids doivent être des nombres." };
  return {
    error: null,
    input: {
      title: form.title.trim(),
      description: form.description.trim() || null,
      objectives: form.objectives.trim() || null,
      plannedHours: hours,
      weight,
      plannedStartDate: parseDisplayDate(form.plannedStartDate) || null,
      plannedEndDate: parseDisplayDate(form.plannedEndDate) || null,
      parentChapterId: form.parentChapterId || null,
    },
  };
}

export default function ChapterEditSheet({
  visible,
  chapter,
  parents,
  busy,
  onClose,
  onSave,
}: {
  visible: boolean;
  chapter: Chapter | null;
  parents: Array<Pick<Chapter, "id" | "title">>;
  busy: boolean;
  onClose: () => void;
  onSave: (input: ChapterInput) => void;
}) {
  const [form, setForm] = useState<Form>(EMPTY);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setForm(chapter ? fromChapter(chapter) : EMPTY);
    setError(null);
  }, [chapter, visible]);
  const set = (key: keyof Form) => (value: string) => setForm((current) => ({ ...current, [key]: value }));

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <ScrollView contentContainerStyle={pedagoStyles.screen} keyboardShouldPersistTaps="handled">
        <Text style={pedagoStyles.title}>{chapter ? "Modifier le chapitre" : "Nouveau chapitre"}</Text>
        {error ? <Notice tone="err">{error}</Notice> : null}
        <Field label="Titre" value={form.title} onChangeText={set("title")} required />
        {!chapter && parents.length ? (
          <View style={{ gap: 4 }}>
            <Text style={pedagoStyles.strong}>Chapitre parent</Text>
            <ChoiceRow
              options={[{ value: "", label: "Principal" }, ...parents.map((parent) => ({ value: parent.id, label: parent.title }))]}
              value={form.parentChapterId}
              onChange={set("parentChapterId")}
            />
          </View>
        ) : null}
        <Field label="Description" value={form.description} onChangeText={set("description")} multiline />
        <Field label="Objectifs" value={form.objectives} onChangeText={set("objectives")} multiline />
        <Field label="Heures prévues" value={form.plannedHours} onChangeText={set("plannedHours")} keyboardType="decimal-pad" />
        <Field label="Poids pédagogique" value={form.weight} onChangeText={set("weight")} keyboardType="decimal-pad" />
        <Field label="Début prévu (JJ-MM-AAAA)" value={form.plannedStartDate} onChangeText={set("plannedStartDate")} />
        <Field label="Fin prévue (JJ-MM-AAAA)" value={form.plannedEndDate} onChangeText={set("plannedEndDate")} />
        <View style={pedagoStyles.row}>
          <Btn label="Annuler" variant="secondary" onPress={onClose} />
          <Btn
            label="Enregistrer"
            busy={busy}
            onPress={() => {
              const result = chapterInputFromForm(form);
              if (!result.input) {
                setError(result.error);
                return;
              }
              const input = chapter ? { ...result.input, parentChapterId: undefined } : result.input;
              onSave(input);
            }}
          />
        </View>
      </ScrollView>
    </Modal>
  );
}
