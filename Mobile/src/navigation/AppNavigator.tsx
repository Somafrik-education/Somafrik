import { useRef } from "react";
import { ActivityIndicator, Text, TouchableOpacity, View } from "react-native";
import { ROLE_SELECTION_NAV_TITLE } from "../lib/roleSelectionLayout";
import { NavigationContainer } from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { navigationRef } from "./rootNavigation";
import { flushPendingPushNavigation } from "../lib/pushNotificationTap";
import { observePushNavigationState } from "../lib/pushNotificationNavigate";
import { createPushNotificationOpener } from "../lib/pushNotificationOpener";

import RoleSelectionScreen from "../screens/RoleSelectionScreen";
import WelcomeScreen from "../screens/WelcomeScreen";
import LoginScreen from "../screens/LoginScreen";
import BottomTabsNavigator from "./BottomTabsNavigator";

import StudentsScreen from "../screens/StudentsScreen";
import SchoolManagementScreen from "../screens/SchoolManagementScreen";
import ClassesScreen from "../screens/ClassesScreen";
import StudentDetailScreen from "../screens/StudentDetailScreen";
import StudentNotesScreen from "../screens/StudentNotesScreen";
import StudentPresencesScreen from "../screens/StudentPresencesScreen";
import StudentPaymentsScreen from "../screens/StudentPaymentsScreen";
import ParentProfileScreen from "../screens/ParentProfileScreen";
import TeachersScreen from "../screens/TeachersScreen";
import UsersScreen from "../screens/UsersScreen";
import PaymentsScreen from "../screens/PaymentsScreen";
import UnpaidScreen from "../screens/UnpaidScreen";
import FeeGridsScreen from "../screens/FeeGridsScreen";
import AnnouncementsScreen from "../screens/AnnouncementsScreen";
import MessagesScreen from "../screens/MessagesScreen";
import TimetableScreen from "../screens/TimetableScreen";
import ReportCardsScreen from "../screens/ReportCardsScreen";
import ExamsScreen from "../screens/ExamsScreen";
import ClassGradesStatsScreen from "../screens/ClassGradesStatsScreen";
import TeacherAttendanceScreen from "../screens/TeacherAttendanceScreen";
import StudentCardEntryControlScreen from "../screens/StudentCardEntryControlScreen";
import StudentCardNfcDiagnosisScreen from "../screens/StudentCardNfcDiagnosisScreen";
import { canDiagnoseNfc } from "../lib/studentCardNfcDiagnosis";
import { entryControlActor } from "../lib/studentCardEntryControl";
import TeacherGradesScreen from "../screens/TeacherGradesScreen";
import {
  MobilePaymentScreen,
  OfflineModeScreen,
  SupportScreen,
  SynchronizationScreen,
} from "../screens/MvpUtilityScreens";
import ConfigurationScreen from "../screens/ConfigurationScreen";
import EstablishmentProfileScreen from "../screens/EstablishmentProfileScreen";
import SchoolYearSettingsScreen from "../screens/SchoolYearSettingsScreen";
import SchoolNotificationSettingsScreen from "../screens/SchoolNotificationSettingsScreen";
import ChapterProgressScreen from "../screens/pedagogicalProgress/ChapterProgressScreen";
import ClassJournalScreen from "../screens/pedagogicalProgress/ClassJournalScreen";
import CourseProgramScreen from "../screens/pedagogicalProgress/CourseProgramScreen";
import CourseProgressDetailScreen from "../screens/pedagogicalProgress/CourseProgressDetailScreen";
import PedagogicalProgressSettingsScreen from "../screens/pedagogicalProgress/PedagogicalProgressSettingsScreen";
import PedagogicalSupervisionScreen from "../screens/pedagogicalProgress/PedagogicalSupervisionScreen";
import TeacherCoursesProgressScreen from "../screens/pedagogicalProgress/TeacherCoursesProgressScreen";
import ValidationDetailScreen from "../screens/pedagogicalProgress/ValidationDetailScreen";
import ValidationQueueScreen from "../screens/pedagogicalProgress/ValidationQueueScreen";
import SchoolPedagogicalStructureScreen from "../screens/SchoolPedagogicalStructureScreen";
import SchoolingHubScreen from "../screens/SchoolingHubScreen";
import SchoolSetupSettingsScreen from "../screens/SchoolSetupSettingsScreen";
import SchoolSetupWelcomeScreen from "../screens/SchoolSetupWelcomeScreen";
import SchoolAssignableRolesScreen from "../screens/SchoolAssignableRolesScreen";
import InternalNotificationsScreen from "../screens/InternalNotificationsScreen";
import OfflineBanner from "../components/OfflineBanner";
import ScreenErrorBoundary from "../components/ScreenErrorBoundary";
import { HelpHost } from "../help/HelpHost";
import { HelpUiProvider } from "../help/HelpUiContext";
import { useAuth } from "../context/AuthContext";
import { canPersistFullSession } from "../lib/dataTruth";
import { canReadRoute, canReadView } from "../domain/security/permissions";
import { canAccessMessagesRoute } from "../lib/mobileCtaRbacAlignment";
import { isMetierRenderable } from "../lib/livePermissionsRefresh";

export type UserRole = string;

export type RootStackParamList = {
  Welcome: undefined;
  RoleSelection: undefined;
  Login: {
    school?: {
      id?: string;
      publicId?: string;
      code: string;
      name: string;
      city: string;
      slogan?: string;
      logoUrl?: string;
    };
    platformContext?: {
      kind: "global" | "country";
      countryCode?: string;
    };
    accessIdentifier?: string;
    accessRole?: UserRole;
    accessRoleLabel?: string;
  };
  Home: { role: UserRole };
  Students: { className?: string };
  StudentDetail: { studentId: string };
  StudentNotes: { studentId: string };
  StudentPresences: { studentId: string };
  StudentPayments: { studentId: string };
  ParentProfile: undefined;
  SchoolManagement: undefined;
  Classes: undefined;
  Schooling: undefined;
  Teachers: undefined;
  Users: undefined;
  TeacherStudents: undefined;
  TeacherAttendance: undefined;
  EntryControl: undefined;
  NfcDiagnosis: undefined;
  TeacherGrades: undefined;
  ClassGradesStats: undefined;
  Exams: undefined;
  Payments: undefined;
  Unpaid: undefined;
  FeeGrids: undefined;
  Announcements: { announcementId?: string } | undefined;
  Messages: { conversationId?: string } | undefined;
  Timetable: undefined;
  ReportCards: undefined;
  Support: undefined;
  MobilePayment: undefined;
  OfflineMode: undefined;
  Synchronization: undefined;
  Configuration: undefined;
  SchoolSetup: undefined;
  SchoolSetupWelcome: undefined;
  EstablishmentProfile: undefined;
  SchoolYearSettings: undefined;
  SchoolPedagogicalStructure: undefined;
  SchoolAssignableRoles: undefined;
  SchoolNotificationSettings: undefined;
  InternalNotifications: undefined;
  // PEDAGO-PROGRESSION-01 — paramètres compatibles avec le contrat de navigation des notifications (PR 3).
  TeacherCoursesProgress: undefined;
  CourseProgram: { schoolCourseId: string; chapterId?: string };
  ChapterProgress: { chapterId: string; schoolCourseId?: string };
  ValidationQueue: { classId?: string } | undefined;
  ValidationDetail: { chapterId: string };
  PedagogicalSupervision: undefined;
  PedagogicalProgressSettings: undefined;
  ClassJournal: { studentId?: string; chapterId?: string; schoolCourseId?: string } | undefined;
  CourseProgressDetail: { studentId: string; schoolCourseId: string; chapterId?: string };
};

const Stack = createNativeStackNavigator<RootStackParamList>();

function HomeTabs() {
  const { session, permissionsBootstrap } = useAuth();

  // Défense en profondeur : aucune coque métier sans session authentifiée
  // et permissions live ready, ou snapshot offline validé (ready_offline).
  if (!isMetierRenderable(session, permissionsBootstrap)) {
    return <View style={{ flex: 1, backgroundColor: "#F8FAFC" }} />;
  }

  return (
    <View style={{ flex: 1 }}>
      <OfflineBanner />
      <View style={{ flex: 1 }}>
        <BottomTabsNavigator />
      </View>
    </View>
  );
}

function PermissionsBootstrapScreen({
  error,
  onRetry,
  onLogout,
}: {
  error?: string | null;
  onRetry?: () => void;
  onLogout?: () => void;
}) {
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: "#F8FAFC",
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: 28,
      }}
    >
      {error ? (
        <>
          <Text style={{ color: "#0F172A", fontSize: 20, fontWeight: "800", textAlign: "center" }}>
            Permissions indisponibles
          </Text>
          <Text style={{ color: "#64748B", fontSize: 15, lineHeight: 22, textAlign: "center", marginTop: 10 }}>
            {error}
          </Text>
          <TouchableOpacity
            accessibilityRole="button"
            onPress={onRetry}
            style={{
              marginTop: 22,
              minHeight: 48,
              minWidth: 180,
              borderRadius: 14,
              backgroundColor: "#2563EB",
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: 20,
            }}
          >
            <Text style={{ color: "#FFFFFF", fontWeight: "800", fontSize: 16 }}>Réessayer</Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            onPress={onLogout}
            style={{ marginTop: 12, minHeight: 44, justifyContent: "center", paddingHorizontal: 18 }}
          >
            <Text style={{ color: "#475569", fontWeight: "700" }}>Se déconnecter</Text>
          </TouchableOpacity>
        </>
      ) : (
        <>
          <ActivityIndicator size="large" color="#2563EB" />
          <Text style={{ color: "#475569", fontSize: 15, fontWeight: "600", marginTop: 14 }}>
            Vérification des droits…
          </Text>
        </>
      )}
    </View>
  );
}

export default function AppNavigator() {
  const {
    session,
    bootstrapping,
    permissionsBootstrap,
    permissionsBootstrapError,
    refreshEffectivePermissions,
    logout,
  } = useAuth();
  const pushSessionRef = useRef(session);
  pushSessionRef.current = session;

  if (bootstrapping) {
    return <View style={{ flex: 1, backgroundColor: "#F8FAFC" }} />;
  }

  if (session && (permissionsBootstrap === "idle" || permissionsBootstrap === "loading")) {
    return <PermissionsBootstrapScreen />;
  }

  if (session && permissionsBootstrap === "error") {
    return (
      <PermissionsBootstrapScreen
        error={permissionsBootstrapError}
        onRetry={() => {
          void refreshEffectivePermissions();
        }}
        onLogout={logout}
      />
    );
  }

  // Chaque écran reste filtré par canReadRoute. SchoolManagement n'ouvre plus
  // le bundle par identité établissement : seul Établissements:READ le déclenche.
  const canOpenAdminScreens =
    canReadRoute(session, "SchoolManagement") ||
    canReadRoute(session, "Teachers") ||
    canReadView(session, "users") ||
    canReadRoute(session, "Payments") ||
    canReadRoute(session, "Unpaid") ||
    canReadRoute(session, "FeeGrids");
  const canOpenStudentScreens =
    canReadRoute(session, "StudentDetail") ||
    canReadRoute(session, "StudentNotes") ||
    canReadRoute(session, "StudentPresences");

  return (
    <HelpUiProvider>
      <NavigationContainer
        ref={navigationRef}
        onStateChange={(state) => observePushNavigationState(state)}
        key={session ? "authenticated" : "public"}
        onReady={() => {
        flushPendingPushNavigation(
          createPushNotificationOpener(() => pushSessionRef.current),
          {
            isReady: () => navigationRef.isReady(),
            isAuthenticated: () => Boolean(session) && canPersistFullSession(session),
          },
        );
      }}
    >
      <Stack.Navigator
        initialRouteName={session ? "Home" : "Welcome"}
        // LOT 1 / LOT 7 : une exception de rendu reste confinée à l'écran et s'affiche
        // explicitement (jamais d'écran blanc global silencieux).
        screenLayout={({ children, route, navigation }) => (
          <ScreenErrorBoundary
            routeName={route.name}
            routeKey={route.key}
            onBack={navigation.canGoBack() ? () => navigation.goBack() : undefined}
          >
            {children}
          </ScreenErrorBoundary>
        )}
      >
        <Stack.Screen name="Welcome" component={WelcomeScreen} options={{ headerShown: false }} />
        <Stack.Screen
          name="RoleSelection"
          component={RoleSelectionScreen}
          options={{
            title: ROLE_SELECTION_NAV_TITLE,
            headerTitleAlign: "center",
            headerTitleStyle: { fontSize: 18, fontWeight: "700" },
          }}
        />
        <Stack.Screen name="Login" component={LoginScreen} options={{ headerShown: false }} />
        <Stack.Screen name="Home" component={HomeTabs} options={{ headerShown: false }} />
        {canReadRoute(session, "ParentProfile") && (
          <Stack.Screen name="ParentProfile" component={ParentProfileScreen} options={{ title: "Mon profil" }} />
        )}

        {canOpenAdminScreens && (
          <>
            {session?.role !== "school_admin" && canReadRoute(session, "SchoolManagement") && (
              <Stack.Screen name="SchoolManagement" component={SchoolManagementScreen} options={{ title: "Gestion de l'établissement" }} />
            )}
            {canReadRoute(session, "Teachers") && (
              <Stack.Screen name="Teachers" component={TeachersScreen} options={{ title: "Enseignants" }} />
            )}
            {canReadView(session, "users") && <Stack.Screen name="Users" component={UsersScreen} options={{ title: "Utilisateurs" }} />}
            {canReadRoute(session, "Payments") && (
              <Stack.Screen name="Payments" component={PaymentsScreen} options={{ title: "Paiements" }} />
            )}
            {canReadRoute(session, "Unpaid") && (
              <Stack.Screen name="Unpaid" component={UnpaidScreen} options={{ title: "Impayés" }} />
            )}
            {canReadRoute(session, "FeeGrids") && (
              <Stack.Screen name="FeeGrids" component={FeeGridsScreen} options={{ title: "Grilles de frais" }} />
            )}
          </>
        )}

        {canReadRoute(session, "Schooling") && <Stack.Screen name="Schooling" component={SchoolingHubScreen} options={{ title: "Scolarité" }} />}
        {canReadRoute(session, "Classes") && <Stack.Screen name="Classes" component={ClassesScreen} options={{ title: "Classes" }} />}
        {canReadRoute(session, "Students") && <Stack.Screen name="Students" component={StudentsScreen} options={{ title: "Élèves" }} />}
        {canReadRoute(session, "TeacherStudents") && <Stack.Screen name="TeacherStudents" component={StudentsScreen} options={{ title: "Mes élèves" }} />}
        {canReadRoute(session, "TeacherAttendance") && <Stack.Screen name="TeacherAttendance" component={TeacherAttendanceScreen} options={{ title: "Appel" }} />}
        {/* CARTE-PR3-M1 : clé admissible + permission Contrôle d'entrée:CREATE, indépendant des droits Présences. */}
        {entryControlActor(session) && <Stack.Screen name="EntryControl" component={StudentCardEntryControlScreen} options={{ title: "Contrôle d'entrée" }} />}
        {canDiagnoseNfc(session) && <Stack.Screen name="NfcDiagnosis" component={StudentCardNfcDiagnosisScreen} options={{ title: "Diagnostic NFC" }} />}
        {canReadRoute(session, "TeacherGrades") && <Stack.Screen name="TeacherGrades" component={TeacherGradesScreen} options={{ title: "Notes" }} />}
        {canReadRoute(session, "ClassGradesStats") && (
          <Stack.Screen name="ClassGradesStats" component={ClassGradesStatsScreen} options={{ title: "Statistiques de classe" }} />
        )}
        {canReadRoute(session, "Exams") && <Stack.Screen name="Exams" component={ExamsScreen} options={{ title: "Examens" }} />}

        {canOpenStudentScreens && (
          <>
            {canReadRoute(session, "StudentDetail") && (
              <Stack.Screen name="StudentDetail" component={StudentDetailScreen} options={{ title: "Fiche élève" }} />
            )}
            {canReadRoute(session, "StudentNotes") && <Stack.Screen name="StudentNotes" component={StudentNotesScreen} options={{ title: "Notes" }} />}
            {canReadRoute(session, "StudentPresences") && <Stack.Screen name="StudentPresences" component={StudentPresencesScreen} options={{ title: "Présences" }} />}
          </>
        )}

        {canReadRoute(session, "StudentPayments") && <Stack.Screen name="StudentPayments" component={StudentPaymentsScreen} options={{ title: "Paiements" }} />}
        {canReadRoute(session, "Announcements") && (
          <Stack.Screen name="Announcements" component={AnnouncementsScreen} options={{ title: "Annonces" }} />
        )}
        {canAccessMessagesRoute(session) && <Stack.Screen name="Messages" component={MessagesScreen} options={{ title: "Messages" }} />}

        {(canReadRoute(session, "Timetable") || canReadRoute(session, "ReportCards")) && (
          <>
            {canReadRoute(session, "Timetable") && <Stack.Screen name="Timetable" component={TimetableScreen} options={{ title: "Emploi du temps" }} />}
            {canReadRoute(session, "ReportCards") && <Stack.Screen name="ReportCards" component={ReportCardsScreen} options={{ title: "Bulletins" }} />}
          </>
        )}

        {canReadRoute(session, "MobilePayment") && <Stack.Screen name="MobilePayment" component={MobilePaymentScreen} options={{ title: "Paiement mobile" }} />}
        {canReadRoute(session, "OfflineMode") && <Stack.Screen name="OfflineMode" component={OfflineModeScreen} options={{ title: "Mode hors ligne" }} />}
        {canReadRoute(session, "Synchronization") && <Stack.Screen name="Synchronization" component={SynchronizationScreen} options={{ title: "Synchronisation" }} />}
        {canReadRoute(session, "Support") && <Stack.Screen name="Support" component={SupportScreen} options={{ title: "Support" }} />}
        {canReadView(session, "Configuration") && <Stack.Screen name="Configuration" component={ConfigurationScreen} options={{ title: "Paramètres" }} />}
        {canReadView(session, "Configuration") && (
          <Stack.Screen name="SchoolSetup" component={SchoolSetupSettingsScreen} options={{ title: "Configuration de l'établissement" }} />
        )}
        {canReadView(session, "Configuration") && (
          <Stack.Screen name="SchoolSetupWelcome" component={SchoolSetupWelcomeScreen} options={{ title: "Bienvenue sur Somafrik" }} />
        )}
        {canReadView(session, "EstablishmentProfile") && (
          <Stack.Screen name="EstablishmentProfile" component={EstablishmentProfileScreen} options={{ title: "Profil établissement" }} />
        )}
        {canReadView(session, "SchoolYearSettings") && (
          <Stack.Screen name="SchoolYearSettings" component={SchoolYearSettingsScreen} options={{ title: "Année scolaire" }} />
        )}
        {canReadView(session, "SchoolNotificationSettings") && (
          <Stack.Screen name="SchoolNotificationSettings" component={SchoolNotificationSettingsScreen} options={{ title: "Notifications" }} />
        )}
        {canReadView(session, "SchoolPedagogicalStructure") && (
          <Stack.Screen
            name="SchoolPedagogicalStructure"
            component={SchoolPedagogicalStructureScreen}
            options={{ title: "Structure pédagogique" }}
          />
        )}
        {canReadView(session, "SchoolAssignableRoles") && (
          <Stack.Screen name="SchoolAssignableRoles" component={SchoolAssignableRolesScreen} options={{ title: "Rôles disponibles" }} />
        )}
        {canReadRoute(session, "TeacherCoursesProgress") && (
          <Stack.Screen name="TeacherCoursesProgress" component={TeacherCoursesProgressScreen} options={{ title: "Progression pédagogique" }} />
        )}
        {canReadRoute(session, "CourseProgram") && <Stack.Screen name="CourseProgram" component={CourseProgramScreen} options={{ title: "Table des matières" }} />}
        {canReadRoute(session, "ChapterProgress") && <Stack.Screen name="ChapterProgress" component={ChapterProgressScreen} options={{ title: "Chapitre" }} />}
        {canReadRoute(session, "ValidationQueue") && <Stack.Screen name="ValidationQueue" component={ValidationQueueScreen} options={{ title: "Validation pédagogique" }} />}
        {canReadRoute(session, "ValidationDetail") && <Stack.Screen name="ValidationDetail" component={ValidationDetailScreen} options={{ title: "Soumission" }} />}
        {canReadRoute(session, "PedagogicalSupervision") && (
          <Stack.Screen name="PedagogicalSupervision" component={PedagogicalSupervisionScreen} options={{ title: "Tableau de bord pédagogique" }} />
        )}
        {canReadRoute(session, "PedagogicalProgressSettings") && (
          <Stack.Screen name="PedagogicalProgressSettings" component={PedagogicalProgressSettingsScreen} options={{ title: "Progression pédagogique" }} />
        )}
        {canReadRoute(session, "ClassJournal") && <Stack.Screen name="ClassJournal" component={ClassJournalScreen} options={{ title: "Journal de classe" }} />}
        {canReadRoute(session, "CourseProgressDetail") && (
          <Stack.Screen name="CourseProgressDetail" component={CourseProgressDetailScreen} options={{ title: "Programme de la matière" }} />
        )}
        {canReadRoute(session, "InternalNotifications") && <Stack.Screen name="InternalNotifications" component={InternalNotificationsScreen} options={{ title: "Notifications" }} />}
      </Stack.Navigator>
        <HelpHost />
      </NavigationContainer>
    </HelpUiProvider>
  );
}
