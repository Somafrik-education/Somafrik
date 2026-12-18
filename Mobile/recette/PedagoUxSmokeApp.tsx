import { useMemo, useState, type ReactNode } from "react";
import { NavigationContainer } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { Platform, StyleSheet, Text, View } from "react-native";
import { AuthContext, type AuthContextValue } from "../src/context/AuthContext";
import { createPedagoUxSmokeSession, installPedagoUxSmoke, type PedagoSmokeRole } from "./pedagoUxSmoke";
import fixtures from "./pedagoUxFixtures.json";
import TeacherCoursesProgressScreen from "../src/screens/pedagogicalProgress/TeacherCoursesProgressScreen";
import CourseProgramScreen from "../src/screens/pedagogicalProgress/CourseProgramScreen";
import ChapterProgressScreen from "../src/screens/pedagogicalProgress/ChapterProgressScreen";
import ValidationQueueScreen from "../src/screens/pedagogicalProgress/ValidationQueueScreen";
import ValidationDetailScreen from "../src/screens/pedagogicalProgress/ValidationDetailScreen";
import PedagogicalSupervisionScreen from "../src/screens/pedagogicalProgress/PedagogicalSupervisionScreen";
import PedagogicalProgressSettingsScreen from "../src/screens/pedagogicalProgress/PedagogicalProgressSettingsScreen";
import ClassJournalScreen from "../src/screens/pedagogicalProgress/ClassJournalScreen";
import CourseProgressDetailScreen from "../src/screens/pedagogicalProgress/CourseProgressDetailScreen";

const Stack = createNativeStackNavigator();

function readQuery() {
  const search = Platform.OS === "web" && typeof window !== "undefined" ? window.location.search : "";
  const params = new URLSearchParams(search);
  const role = (params.get("role") as PedagoSmokeRole) || "teacher";
  const screen = params.get("screen") || "TeacherCoursesProgress";
  return { role, screen };
}

const INITIAL_PARAMS: Record<string, Record<string, string>> = {
  CourseProgram: { schoolCourseId: fixtures.ids.maths },
  ChapterProgress: { chapterId: fixtures.ids.chapterPending, schoolCourseId: fixtures.ids.maths },
  ValidationDetail: { chapterId: fixtures.ids.chapterPending },
  ClassJournal: { studentId: fixtures.ids.studentA },
  CourseProgressDetail: { studentId: fixtures.ids.studentA, schoolCourseId: fixtures.ids.maths },
};

function SmokeAuth({ role, children }: { role: PedagoSmokeRole; children: ReactNode }) {
  const session = useMemo(() => createPedagoUxSmokeSession(role), [role]);
  const [selectedStudentId, setSelectedStudentId] = useState<string | null>(role === "parent" ? fixtures.ids.studentA : null);
  const value = useMemo<AuthContextValue>(
    () => ({
      session,
      selectedStudentId,
      bootstrapping: false,
      permissionsBootstrap: "ready",
      permissionsBootstrapError: null,
      setSession: () => undefined,
      setSelectedStudentId: (id: string | null) => setSelectedStudentId(id),
      refreshEffectivePermissions: async () => true,
      logout: () => undefined,
    }) as AuthContextValue,
    [session, selectedStudentId],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export default function PedagoUxSmokeApp() {
  const { role, screen } = readQuery();
  installPedagoUxSmoke(role);
  const banner = () => (
    <View style={styles.banner}>
      <Text style={styles.bannerText}>Expo / React Native (cible web) — recette Progression pédagogique · {role}</Text>
    </View>
  );
  return (
    <SmokeAuth role={role}>
      <NavigationContainer>
        <Stack.Navigator initialRouteName={screen} screenOptions={{ header: banner, animation: "none", contentStyle: { backgroundColor: "#F8FAFC" } }}>
          <Stack.Screen name="TeacherCoursesProgress" component={TeacherCoursesProgressScreen as any} />
          <Stack.Screen name="CourseProgram" component={CourseProgramScreen as any} initialParams={INITIAL_PARAMS.CourseProgram} />
          <Stack.Screen name="ChapterProgress" component={ChapterProgressScreen as any} initialParams={INITIAL_PARAMS.ChapterProgress} />
          <Stack.Screen name="ValidationQueue" component={ValidationQueueScreen as any} />
          <Stack.Screen name="ValidationDetail" component={ValidationDetailScreen as any} initialParams={INITIAL_PARAMS.ValidationDetail} />
          <Stack.Screen name="PedagogicalSupervision" component={PedagogicalSupervisionScreen as any} />
          <Stack.Screen name="PedagogicalProgressSettings" component={PedagogicalProgressSettingsScreen as any} />
          <Stack.Screen name="ClassJournal" component={ClassJournalScreen as any} initialParams={INITIAL_PARAMS.ClassJournal} />
          <Stack.Screen name="CourseProgressDetail" component={CourseProgressDetailScreen as any} initialParams={INITIAL_PARAMS.CourseProgressDetail} />
        </Stack.Navigator>
      </NavigationContainer>
    </SmokeAuth>
  );
}

const styles = StyleSheet.create({
  banner: { backgroundColor: "#0F172A", paddingHorizontal: 12, paddingVertical: 8 },
  bannerText: { color: "#F8FAFC", fontSize: 11, fontWeight: "700" },
});
