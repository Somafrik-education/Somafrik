import { ScrollView, Text, TouchableOpacity } from "react-native";
import { MIN_TOUCH_TARGET_DP } from "../../lib/mobileUsability";
import { PEDAGO_COLORS } from "./PedagoUi";

/** Choix horizontal (filtre classe, pondération, chapitre parent). */
export function ChoiceRow({ options, value, onChange }: { options: Array<{ value: string; label: string }>; value: string; onChange: (value: string) => void }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <TouchableOpacity
            key={option.value || "_"}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => onChange(option.value)}
            style={{
              minHeight: MIN_TOUCH_TARGET_DP,
              justifyContent: "center",
              paddingHorizontal: 14,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: selected ? PEDAGO_COLORS.brand : PEDAGO_COLORS.line,
              backgroundColor: selected ? PEDAGO_COLORS.brandSoft : "#FFFFFF",
            }}
          >
            <Text style={{ color: selected ? PEDAGO_COLORS.brand : PEDAGO_COLORS.ink, fontWeight: "700" }}>{option.label}</Text>
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}
