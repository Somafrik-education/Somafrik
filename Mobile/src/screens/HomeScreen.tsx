import { useCallback, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useFocusEffect } from "@react-navigation/native";
import { useAuth } from "../context/AuthContext";
import StudentSwitcher from "../components/StudentSwitcher";
import SchoolSelector from "../components/SchoolSelector";
import RoleDashboardLayout, {
  type RoleDashboardAction,
  type RoleDashboardKpi,
} from "../components/RoleDashboardLayout";
import { L1_FOCUS_MAX_AGE_MS, useAdminData } from "../context/AdminDataContext";
import StudentsScopeAlert from "../components/StudentsScopeAlert";
import { formatPaymentCashAmounts } from "../lib/paymentCashKpi";
import { formatPaymentOverviewAmounts } from "../lib/paymentAmountBreakdown";
import { getPaymentStats, getPresenceStats } from "../domain/metrics/schoolMetrics";
import { canReadEntity, canReadRoute, hasSecurityPermission } from "../domain/security/permissions";
import { canAccessMessagesRoute } from "../lib/mobileCtaRbacAlignment";
import { useMessagesUnreadCount } from "../lib/messagesRead";
import { buildOverflowQuickActionItems } from "../navigation/roleTabPreferences";
import { DATA_TRUTH_TEST_IDS, METRIC_PENDING_LABEL, metricLabelFromSnapshot, parentAverageDisplay } from "../lib/dataTruth";
import {
  countLinkedParentChildren,
  parentHomeIdentityName,
  parentRatioKpiLabel,
} from "../lib/parentLinkedMetrics";
import {
  ACTIVE_USERS_KPI_LABEL,
  PAYMENT_RATE_KPI_LABEL,
  PAYMENTS_KPI_LABEL,
  formatHomePaymentRateKpi,
  formatHomePaymentsKpi,
} from "../lib/homeDashboardKpis";
import { countActiveUserAccounts, isSchoolAdminRole } from "../lib/format";
import { GuidedSchoolSetupDashboardCard } from "../components/schoolSetup/GuidedSchoolSetupDashboardCard";
import { SchoolSetupDashboardWidget } from "../components/schoolSetup/SchoolSetupDashboardWidget";
import { schoolSetupGuidedApi, type GuidedSetupPayload } from "../lib/schoolSetupGuidedApi";
import { schoolSetupStatusApi, type SchoolSetupPayload } from "../lib/schoolSetupStatusApi";
import { SCHOOL_SETUP_ROUTE, shouldShowDashboardSetupWidget } from "../lib/schoolSetupMobile";
import { filterCanonicalClasses } from "../lib/schoolingTruth";
import { TODAY_PRESENCE_KPI_LABEL, getTodayEstablishmentPresenceKpi } from "../lib/todayPresenceKpi";
import { notesForStudent } from "../lib/evaluationsV2";
import { canonicalStudentGeneralAverage } from "../lib/pedagogyAverage";
import {
  filterRowsByStudentScope,
  findStudentByIdentity,
  resolveMobileStudentScope,
  sessionStudentAliasKeys,
} from "../lib/canonicalStudentIdentity";
import { useFloatingTabBarLayout } from "../lib/screenLayout";
import { useResponsiveLayout } from "../hooks/useResponsiveLayout";
import {
  resolveTeacherAssignmentsForSession,
  teacherScopedClassLabels,
} from "../lib/establishment";
import { HOME_TEST_IDS } from "../lib/loginScreenSpec";
import {
  canOpenHomeStudentDetail,
  canOpenHomeStudentNotes,
  canShowHomeCoursesKpi,
  canShowHomeNotesKpi,
  canShowHomePresenceKpi,
  canShowHomeStudentAction,
  homeCoursesRoute,
  homePresenceRoute,
} from "../lib/homeShellPermissions";
import {
  getRoleHomeShell,
  selectHomeKpis,
  type RoleHomeActionKey,
  type RoleHomeKpiKey,
} from "../lib/roleHomeConfig";
import { useUnpaidLedger } from "../hooks/useUnpaidLedger";
import { unpaidLedgerMetricValue } from "../lib/unpaidLedger";

export default function HomeScreen({ navigation }: any) {
  const { scrollContentPaddingBottom } = useFloatingTabBarLayout();
  const { session, selectedStudentId } = useAuth();
  const [setupPayload, setSetupPayload] = useState<SchoolSetupPayload | null>(null);
  const [guidedPayload, setGuidedPayload] = useState<GuidedSetupPayload | null>(null);
  const [setupStatusFailed, setSetupStatusFailed] = useState(false);
  const {
    studentsData,
    studentsSnapshot,
    paymentsData,
    paymentsSnapshot,
    loadPayments,
    studentFeesData,
    studentFeesSnapshot,
    loadStudentFees,
    notesSnapshot,
    loadNotes,
    presencesData,
    presencesSnapshot,
    loadPresences,
    announcementsSnapshot,
    messagesSnapshot,
    loadAnnouncements,
    loadMessages,
    loadSchools,
    schoolsData,
    usersSnapshot,
    loadUsers,
    loadStudents,
    loadTeachers,
    loadClasses,
    loadAssignments,
    resourceScopeKey,
    teachersData,
    assignmentsData,
    classesData,
    classesSnapshot,
    assignmentsSnapshot,
    establishmentStudents,
    activeSchoolCode,
  } = useAdminData();
  const { isTablet, horizontalPadding, contentMaxWidth } = useResponsiveLayout();
  const teacherScopeState = {
    teachers: teachersData,
    assignments: assignmentsData,
    classes: classesData,
    assignmentsSource: assignmentsSnapshot.source,
  };
  const isPlatformAdmin = session?.role === "super_admin" || session?.role === "country_admin";
  const currentSchool =
    schoolsData.find((item) => item.code === session?.school?.code || item.code === session?.user.schoolCode) ??
    session?.school ??
    schoolsData[0] ??
    { name: "École", timezone: undefined, code: "" };
  const canReadUnpaid = hasSecurityPermission(session, "Impayés", "READ");
  const unpaidSchoolCode = activeSchoolCode || currentSchool.code;
  const { state: unpaidLedger } = useUnpaidLedger(canReadUnpaid, unpaidSchoolCode);

  const canonicalPayments =
    paymentsSnapshot.status === "success" || paymentsSnapshot.status === "empty" ? paymentsData : [];
  const cashOverview = formatPaymentCashAmounts(canonicalPayments);
  const paymentsReady =
    paymentsSnapshot.status === "success" ||
    paymentsSnapshot.status === "empty" ||
    (paymentsSnapshot.status === "offline" && paymentsSnapshot.data.length > 0);

  const visibleStudents = establishmentStudents;
  const usersValue = metricLabelFromSnapshot(usersSnapshot, (rows) => String(countActiveUserAccounts(rows)));
  const studentsValue = metricLabelFromSnapshot(studentsSnapshot, () => String(visibleStudents.length));
  const classesValue = metricLabelFromSnapshot(classesSnapshot, (rows) =>
    String(filterCanonicalClasses(rows).length),
  );
  const studentsReady =
    studentsSnapshot.status === "success" ||
    studentsSnapshot.status === "empty" ||
    (studentsSnapshot.status === "offline" && studentsSnapshot.data.length > 0);
  const presencesReady =
    presencesSnapshot.status === "success" ||
    presencesSnapshot.status === "empty" ||
    (presencesSnapshot.status === "offline" && presencesSnapshot.data.length > 0);
  const todayPresenceKpi = getTodayEstablishmentPresenceKpi({
    students: visibleStudents,
    presences: presencesData,
    timeZone: currentSchool.timezone,
  });
  const establishmentPresenceValue =
    studentsReady && presencesReady ? todayPresenceKpi.value : METRIC_PENDING_LABEL;
  const studentFeesReady =
    studentFeesSnapshot.status === "success" ||
    studentFeesSnapshot.status === "empty" ||
    (studentFeesSnapshot.status === "offline" && studentFeesSnapshot.data.length > 0);
  const feeOverview = formatPaymentOverviewAmounts(studentFeesData);
  const receivableLabel = studentFeesReady ? feeOverview.remainingLabel : "—";
  const collectedLabel = paymentsReady ? cashOverview.collectedLabel : "—";
  const paymentRateValue = metricLabelFromSnapshot(
    studentFeesSnapshot,
    (rows) => formatHomePaymentRateKpi(rows).value,
    METRIC_PENDING_LABEL,
  );
  const paymentsValue = metricLabelFromSnapshot(
    paymentsSnapshot,
    (rows) => formatHomePaymentsKpi(rows).value,
    "0",
  );
  const announcementsValue = metricLabelFromSnapshot(announcementsSnapshot, (rows) => String(rows.length));
  const { count: unreadMessagesApiCount } = useMessagesUnreadCount(
    canAccessMessagesRoute(session) && Boolean(activeSchoolCode),
    activeSchoolCode,
  );
  const unreadMessagesCount = unreadMessagesApiCount;
  const unreadMessagesValue = metricLabelFromSnapshot(messagesSnapshot, () => String(unreadMessagesApiCount));
  const unreadMessages = messagesSnapshot.status === "success" || messagesSnapshot.status === "empty" ? unreadMessagesCount : 0;
  const teachersValue = String(teachersData.length);
  const teacherStudents = visibleStudents;
  const assignedClasses = teacherScopedClassLabels(session, teacherStudents, teacherScopeState);
  const sessionCourses = session?.user?.courses ?? [];
  const assignmentCourses = resolveTeacherAssignmentsForSession(session, teacherScopeState)
    .map((assignment) => String(assignment.course ?? "").trim())
    .filter(Boolean);
  const courses = [...new Set([...sessionCourses, ...assignmentCourses])];

  const studentAliasKeys = sessionStudentAliasKeys({
    role: session?.role,
    selectedStudentId,
    user: session?.user,
  });
  const linkedChild = session?.user?.children?.find((child: { id: string }) =>
    studentAliasKeys.includes(child.id),
  );
  const selectedStudent =
    findStudentByIdentity(studentsData, studentAliasKeys) ??
    (linkedChild ? { id: linkedChild.id, name: linkedChild.name, className: linkedChild.className } : undefined);
  const studentNotes = studentAliasKeys.length
    ? notesForStudent(notesSnapshot.data, studentAliasKeys)
    : [];
  const canonicalAverage = canonicalStudentGeneralAverage(studentNotes);
  const isParent = session?.role === "parent_student";
  const parentLinkedCount = isParent ? countLinkedParentChildren(session?.user) : 0;
  const averageDisplay =
    isParent && parentLinkedCount === 0
      ? { available: false, label: "—" }
      : parentAverageDisplay({
          notesReady: notesSnapshot.status === "success" || notesSnapshot.status === "empty",
          notesForStudent: studentNotes,
          average: canonicalAverage.available ? canonicalAverage.average ?? undefined : undefined,
        });
  const studentScope = resolveMobileStudentScope({
    role: session?.role,
    selectedStudentId,
    user: session?.user,
  });
  const studentPresences = filterRowsByStudentScope(presencesData, studentScope);
  const studentPayments = paymentsReady ? filterRowsByStudentScope(paymentsData, studentScope) : [];
  const studentPresenceStats = getPresenceStats(studentPresences);
  const studentPaymentStats = getPaymentStats(studentPayments);

  useFocusEffect(
    useCallback(() => {
      if (canReadEntity(session, "users")) void loadUsers();
      // PERF-PR5 : retour d'écran — lectures L1 partagées, pas de relecture si réponse récente (30 s).
      const focus = { maxAgeMs: L1_FOCUS_MAX_AGE_MS };
      if (canReadEntity(session, "students")) void loadStudents(focus);
      if (canReadEntity(session, "classes") || canReadRoute(session, "Classes")) void loadClasses(focus);
      if (
        canReadRoute(session, "TeacherAttendance") ||
        canReadEntity(session, "students") ||
        ((session?.role === "parent_student" || session?.role === "student") &&
          canReadRoute(session, "StudentPresences"))
      ) void loadPresences();
      if (session?.role === "teacher" || canReadEntity(session, "teachers")) {
        void loadTeachers();
        void loadClasses(focus);
      }
      if (session?.role === "teacher") void loadAssignments(focus);
      if (
        canReadEntity(session, "payments") ||
        ((session?.role === "parent_student" || session?.role === "student") &&
          canReadRoute(session, "StudentPayments"))
      ) {
        void loadPayments();
        void loadStudentFees();
      }
      if (canReadEntity(session, "announcements")) void loadAnnouncements();
      if (canReadEntity(session, "messages")) void loadMessages();
      if (session?.role === "super_admin" || session?.role === "country_admin") void loadSchools();
      if (session?.role === "parent_student" || session?.role === "student") void loadNotes();
    }, [
      session,
      resourceScopeKey,
      loadUsers,
      loadStudents,
      loadPresences,
      loadTeachers,
      loadClasses,
      loadAssignments,
      loadPayments,
      loadStudentFees,
      loadAnnouncements,
      loadMessages,
      loadSchools,
      loadNotes,
    ]),
  );

  useFocusEffect(
    useCallback(() => {
      const role = session?.role ?? session?.user?.role;
      if (!isSchoolAdminRole(role)) {
        setSetupPayload(null);
        setSetupStatusFailed(false);
        return;
      }
      let cancelled = false;
      void schoolSetupStatusApi
        .get()
        .then((row) => {
          if (cancelled) return;
          setSetupPayload(row);
          setSetupStatusFailed(false);
        })
        .catch(() => {
          if (cancelled) return;
          setSetupPayload(null);
          setSetupStatusFailed(true);
        });
      void schoolSetupGuidedApi
        .get()
        .then((row) => {
          if (!cancelled) setGuidedPayload(row);
        })
        .catch(() => {
          if (!cancelled) setGuidedPayload(null);
        });
      return () => {
        cancelled = true;
      };
    }, [session]),
  );

  const shell = getRoleHomeShell(session);
  const userName = session?.user?.name ?? "Utilisateur";
  const isTeacher = session?.role === "teacher";
  const isParentLike = session?.role === "parent_student" || session?.role === "student";

  const identityName = isParent
    ? parentHomeIdentityName({
        childName: selectedStudent?.name,
        linkedCount: parentLinkedCount,
      })
    : isParentLike
      ? selectedStudent?.name ?? (session?.role === "student" ? userName : "Élève")
      : userName;
  const identityContext = isTeacher
    ? assignedClasses.join(", ") || currentSchool.name
    : isParentLike
      ? selectedStudent?.className ?? currentSchool.name
      : currentSchool.name;

  const studentsRoute = canReadRoute(session, "TeacherStudents")
    ? "TeacherStudents"
    : canReadRoute(session, "Students")
      ? "Students"
      : "Classes";
  const usersRoute = "Users";
  const presenceRoute = homePresenceRoute(session, isParentLike);
  const canReadStudentPayments = canReadRoute(session, "StudentPayments");
  const paymentsRoute = isParentLike && canReadStudentPayments ? "StudentPayments" : "Payments";
  const canShowPaymentsKpi = isParentLike
    ? canReadStudentPayments
    : canReadEntity(session, "payments") || canReadStudentPayments;

  const kpiCatalog: Partial<Record<RoleHomeKpiKey, RoleDashboardKpi | null>> = {
    users: canReadEntity(session, "users")
      ? kpi("users", "person-outline", usersValue, ACTIVE_USERS_KPI_LABEL, "#2563EB", "#EFF6FF", () => navigation.navigate(usersRoute), DATA_TRUTH_TEST_IDS.homeUsersValue)
      : null,
    classes: canReadEntity(session, "classes") || canReadRoute(session, "Classes")
      ? kpi("classes", "grid-outline", isTeacher ? String(assignedClasses.length) : classesValue, "Classes", "#2563EB", "#EFF6FF", () => navigation.navigate("Classes"))
      : null,
    students: canReadEntity(session, "students")
      ? kpi(
          "students",
          "people-outline",
          isTeacher ? String(teacherStudents.length) : studentsValue,
          "Élèves",
          "#7C3AED",
          "#F5F3FF",
          () => navigation.navigate(studentsRoute),
          DATA_TRUTH_TEST_IDS.homeStudentsValue,
        )
      : null,
    presence: canShowHomePresenceKpi(session)
      ? kpi(
          "presence",
          "checkmark-circle-outline",
          isParent
            ? parentRatioKpiLabel({
                linkedCount: parentLinkedCount,
                ready: presencesReady,
                numerator: studentPresenceStats.attended,
                denominator: studentPresenceStats.total,
              })
            : isParentLike
              ? `${studentPresenceStats.attended}/${studentPresenceStats.total}`
              : establishmentPresenceValue,
          isParentLike ? "Présence" : TODAY_PRESENCE_KPI_LABEL,
          "#16A34A",
          "#ECFDF5",
          () =>
            navigation.navigate(
              presenceRoute,
              presenceRoute === "StudentPresences" ? { studentId: selectedStudentId } : undefined,
            ),
          DATA_TRUTH_TEST_IDS.homePresenceValue,
        )
      : null,
    payments: canShowPaymentsKpi
      ? kpi(
          "payments",
          "card-outline",
          isParent
            ? parentRatioKpiLabel({
                linkedCount: parentLinkedCount,
                ready: paymentsReady,
                numerator: studentPaymentStats.paid,
                denominator: studentPaymentStats.total,
              })
            : isParentLike
              ? paymentsReady
                ? `${studentPaymentStats.paid}/${studentPaymentStats.total}`
                : "—"
              : paymentsValue,
          PAYMENTS_KPI_LABEL,
          "#EA580C",
          "#FFF7ED",
          () =>
            navigation.navigate(
              paymentsRoute,
              paymentsRoute === "StudentPayments" ? { studentId: selectedStudentId } : undefined,
            ),
          DATA_TRUTH_TEST_IDS.homePaymentsValue,
        )
      : null,
    paymentRate: canReadEntity(session, "payments")
      ? kpi(
          "paymentRate",
          "card-outline",
          studentFeesReady ? paymentRateValue : METRIC_PENDING_LABEL,
          PAYMENT_RATE_KPI_LABEL,
          "#EA580C",
          "#FFF7ED",
          () => navigation.navigate("Payments"),
        )
      : null,
    teachers: canReadEntity(session, "teachers")
      ? kpi("teachers", "school-outline", teachersValue, "Personnel", "#7C3AED", "#F5F3FF", () => navigation.navigate("Teachers"))
      : null,
    courses: canShowHomeCoursesKpi(session, isTeacher)
      ? kpi(
          "courses",
          "book-outline",
          isTeacher ? String(courses.length) : String(new Set(studentNotes.map((note) => note.subject).filter(Boolean)).size || "—"),
          "Cours",
          "#EA580C",
          "#FFF7ED",
          () => navigation.navigate(homeCoursesRoute(isTeacher)),
        )
      : null,
    notes: canShowHomeNotesKpi(session)
      ? kpi(
          "notes",
          "reader-outline",
          String(studentNotes.length),
          "Notes",
          "#7C3AED",
          "#F5F3FF",
          () => navigation.navigate("StudentNotes", { studentId: selectedStudentId }),
        )
      : null,
    average: canShowHomeNotesKpi(session)
      ? kpi(
          "average",
          "school-outline",
          averageDisplay.label,
          "Notes",
          "#2563EB",
          "#EFF6FF",
          () => navigation.navigate("StudentNotes", { studentId: selectedStudentId }),
          DATA_TRUTH_TEST_IDS.parentAverage,
        )
      : null,
    pendingPayments: canReadEntity(session, "payments")
      ? kpi("pendingPayments", "time-outline", receivableLabel, "Reste à payer", "#EA580C", "#FFF7ED", () => navigation.navigate("Payments"))
      : null,
    paidPayments: canReadEntity(session, "payments")
      ? kpi("paidPayments", "checkmark-circle-outline", collectedLabel, "Encaissé", "#16A34A", "#ECFDF5", () => navigation.navigate("Payments"))
      : null,
    unpaidPayments: canReadUnpaid
      ? kpi("unpaidPayments", "alert-circle-outline", unpaidLedgerMetricValue(unpaidLedger), "Impayés", "#DC2626", "#FEF2F2", () => navigation.navigate("Unpaid"))
      : null,
    paymentCount: canReadEntity(session, "payments")
      ? kpi("paymentCount", "card-outline", paymentsValue, PAYMENTS_KPI_LABEL, "#EA580C", "#FFF7ED", () => navigation.navigate("Payments"), DATA_TRUTH_TEST_IDS.homePaymentsValue)
      : null,
    messages: canAccessMessagesRoute(session)
      ? kpi("messages", "chatbubbles-outline", unreadMessagesValue, "Messages", "#0F766E", "#ECFDF5", () => navigation.navigate("Messages"))
      : null,
    announcements: canReadEntity(session, "announcements")
      ? kpi("announcements", "megaphone-outline", announcementsValue, "Annonces", "#7C3AED", "#F5F3FF", () => navigation.navigate("Announcements"))
      : null,
  };

  const kpis = selectHomeKpis(
    shell.kpiKeys.map((key) => kpiCatalog[key]).filter((item): item is RoleDashboardKpi => Boolean(item)),
  );

  const actionCatalog: Partial<Record<RoleHomeActionKey, RoleDashboardAction | null>> = {
    users: canReadEntity(session, "users") ? action("users", "person-circle-outline", "Utilisateurs", () => navigation.navigate("Users")) : null,
    classes: canReadRoute(session, "Classes") ? action("classes", "grid-outline", "Classes", () => navigation.navigate("Classes")) : null,
    teachers: canReadEntity(session, "teachers") ? action("teachers", "person-add-outline", "Enseignants", () => navigation.navigate("Teachers")) : null,
    payments: canReadEntity(session, "payments") ? action("payments", "card-outline", "Paiements", () => navigation.navigate("Payments")) : null,
    announcements: canReadEntity(session, "announcements") ? action("announcements", "megaphone-outline", "Annonces", () => navigation.navigate("Announcements")) : null,
    students: canReadEntity(session, "students") ? action("students", "people-outline", "Élèves", () => navigation.navigate(studentsRoute)) : null,
    attendance: canReadRoute(session, "TeacherAttendance") ? action("attendance", "checkbox-outline", "Présences", () => navigation.navigate("TeacherAttendance")) : null,
    grades: canReadRoute(session, "TeacherGrades") ? action("grades", "reader-outline", "Notes", () => navigation.navigate("TeacherGrades")) : null,
    reportCards: canReadRoute(session, "ReportCards") ? action("reportCards", "document-text-outline", "Bulletins", () => navigation.navigate("ReportCards")) : null,
    messages: canAccessMessagesRoute(session)
      ? action("messages", "chatbubbles-outline", unreadMessages > 0 ? `Messages (${unreadMessages})` : "Messages", () => navigation.navigate("Messages"))
      : null,
    timetable: canReadRoute(session, "Timetable") ? action("timetable", "time-outline", "Planning", () => navigation.navigate("Timetable")) : null,
    profile: session?.role === "parent_student" && canReadRoute(session, "ParentProfile")
      ? action("profile", "person-outline", "Mon profil", () => navigation.navigate("ParentProfile"))
      : canShowHomeStudentAction(session, "profile", selectedStudentId)
        ? action("profile", "person-outline", "Profil", () => navigation.navigate("StudentDetail", { studentId: selectedStudentId }))
        : null,
    notes: canShowHomeStudentAction(session, "notes", selectedStudentId)
      ? action("notes", "book-outline", "Notes", () => navigation.navigate("StudentNotes", { studentId: selectedStudentId }))
      : null,
    presences: canShowHomeStudentAction(session, "presences", selectedStudentId)
      ? action("presences", "calendar-outline", "Présences", () => navigation.navigate("StudentPresences", { studentId: selectedStudentId }))
      : null,
    studentPayments: canShowHomeStudentAction(session, "studentPayments", selectedStudentId)
      ? action("studentPayments", "card-outline", "Paiements", () => navigation.navigate("StudentPayments", { studentId: selectedStudentId }))
      : null,
  };

  const configuredActions = shell.actionKeys
    .map((key) => actionCatalog[key])
    .filter((item): item is RoleDashboardAction => Boolean(item));
  const configuredKeys = new Set(configuredActions.map((item) => item.key));
  const overflowActions = buildOverflowQuickActionItems(session)
    .filter((item) => !configuredKeys.has(item.tabName) && !configuredActions.some((action) => action.label === item.label))
    .map((item) => action(item.tabName, item.icon, item.label, () => navigation.navigate(item.tabName)));
  // PEDAGO-PROGRESSION-01 : carte d'accueil (aucun nouvel onglet — MAX_FLOATING_ROLE_TABS inchangé).
  const pedagoActions = [
    canReadRoute(session, "TeacherCoursesProgress")
      ? action("pedagoProgress", "book-outline", "Progression pédagogique", () => navigation.navigate("TeacherCoursesProgress"))
      : null,
    canReadRoute(session, "ClassJournal")
      ? action("classJournal", "journal-outline", "Journal de classe", () => navigation.navigate("ClassJournal", selectedStudentId ? { studentId: selectedStudentId } : undefined))
      : null,
  ].filter((item): item is RoleDashboardAction => Boolean(item) && !configuredKeys.has(item!.key));
  const actions = [...configuredActions, ...pedagoActions, ...overflowActions];

  const dashboardTestId =
    session?.role === "school_admin"
      ? HOME_TEST_IDS.adminDashboard
      : session?.role === "teacher"
        ? HOME_TEST_IDS.teacherDashboard
        : session?.role === "parent_student" || session?.role === "student"
          ? HOME_TEST_IDS.parentDashboard
          : undefined;

  const latestAnnouncement = announcementsSnapshot.data[0];
  const showParentAnnouncement = isParentLike && Boolean(latestAnnouncement || canReadRoute(session, "Announcements"));
  const setupRole = session?.role ?? session?.user?.role;
  const showSetupWidget = shouldShowDashboardSetupWidget({ payload: setupPayload, role: setupRole });
  const showSetupFailSoft = setupStatusFailed && isSchoolAdminRole(setupRole);

  return (
    <RoleDashboardLayout
      paddingBottom={scrollContentPaddingBottom}
      paddingHorizontal={isTablet ? horizontalPadding : 12}
      contentMaxWidth={contentMaxWidth}
      headerSlot={
        <>
          <StudentsScopeAlert />
          {isPlatformAdmin ? (
            <SchoolSelector />
          ) : isParentLike ? (
            <StudentSwitcher />
          ) : null}
        </>
      }
      identity={{
        name: identityName,
        context: identityContext,
        spaceLabel: shell.spaceLabel,
        icon: shell.identityIcon as keyof typeof Ionicons.glyphMap,
        accent: shell.accent,
        onPress: () => {
          if (canOpenHomeStudentDetail(session, selectedStudentId)) {
            navigation.navigate("StudentDetail", { studentId: selectedStudentId });
            return;
          }
          if (canReadRoute(session, "Classes")) navigation.navigate("Classes");
        },
      }}
      banner={{
        title: shell.spaceLabel,
        mission: shell.mission,
        icon: shell.bannerIcon as keyof typeof Ionicons.glyphMap,
        background: shell.accent,
        onPress: () => {
          if (canOpenHomeStudentNotes(session, selectedStudentId)) {
            navigation.navigate("StudentNotes", { studentId: selectedStudentId });
            return;
          }
          if (canReadRoute(session, "TeacherAttendance")) {
            navigation.navigate("TeacherAttendance");
            return;
          }
          if (canReadRoute(session, "Classes")) navigation.navigate("Classes");
        },
        testID: dashboardTestId,
      }}
      kpis={kpis}
      actions={actions}
      showSecurityMatrix={false}
      footerSlot={
        guidedPayload || (showSetupWidget && setupPayload) ? (
          <View style={footerStyles.wrap}>
            {guidedPayload ? (
              <GuidedSchoolSetupDashboardCard
                payload={guidedPayload}
                role={setupRole}
                onResume={() => navigation.navigate(SCHOOL_SETUP_ROUTE)}
              />
            ) : null}
            {showSetupWidget && setupPayload ? (
              <SchoolSetupDashboardWidget
                payload={setupPayload}
                heading="Configuration rapide"
                actionLabel="Continuer"
                onContinue={() => navigation.navigate(SCHOOL_SETUP_ROUTE)}
              />
            ) : null}
          </View>
        ) : showSetupFailSoft ? (
          <View style={footerStyles.wrap} testID="school-setup-widget">
            <TouchableOpacity
              style={footerStyles.card}
              onPress={() => navigation.navigate(SCHOOL_SETUP_ROUTE)}
              accessibilityRole="button"
              accessibilityLabel="Configurer l'établissement"
            >
              <Text style={footerStyles.cardTitle}>Configuration de l'établissement</Text>
              <Text style={footerStyles.cardBody}>
                Impossible de charger le statut. Ouvrez la configuration pour continuer.
              </Text>
            </TouchableOpacity>
          </View>
        ) : showParentAnnouncement ? (
          <View style={footerStyles.wrap}>
            <Text style={footerStyles.title}>Dernière annonce</Text>
            <TouchableOpacity style={footerStyles.card} onPress={() => navigation.navigate("Announcements")}>
              <Text style={footerStyles.cardTitle}>{latestAnnouncement?.title ?? "Aucune annonce"}</Text>
              <Text style={footerStyles.cardBody}>
                {latestAnnouncement?.message ?? "Les annonces de l'école apparaîtront ici."}
              </Text>
            </TouchableOpacity>
          </View>
        ) : null
      }
    />
  );
}

function kpi(
  key: RoleHomeKpiKey,
  icon: keyof typeof Ionicons.glyphMap,
  value: string,
  label: string,
  color: string,
  bg: string,
  onPress?: () => void,
  testID?: string,
): RoleDashboardKpi {
  return { key, icon, value, label, color, bg, onPress, testID };
}

function action(
  key: string,
  icon: keyof typeof Ionicons.glyphMap,
  label: string,
  onPress: () => void,
): RoleDashboardAction {
  return { key, icon, label, onPress };
}

const footerStyles = StyleSheet.create({
  wrap: { marginTop: 8, marginBottom: 16 },
  title: { fontSize: 15, fontWeight: "800", color: "#0F172A", marginBottom: 8 },
  card: {
    backgroundColor: "#FFFFFF",
    borderRadius: 18,
    padding: 14,
  },
  cardTitle: { fontSize: 15, fontWeight: "800", color: "#0F172A" },
  cardBody: { marginTop: 4, fontSize: 13, fontWeight: "600", color: "#64748B" },
});
