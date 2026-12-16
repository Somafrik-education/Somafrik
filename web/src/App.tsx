import { Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { ProtectedRoute } from "./components/ProtectedRoute";
import { PermissionRoute } from "./components/PermissionRoute";
import { RouteFallback } from "./components/RouteFallback";
import { AppLayout } from "./components/layout/AppLayout";
import { DataProvider } from "./context/DataContext";
import { marketplaceEnabled } from "./lib/featureFlags";
import {
  AdministrationLayout,
  ClassJournalPage,
  CourseProgramPage,
  PedagogicalProgressSettingsPage,
  StaffJournalPage,
  SupervisionDashboardPage,
  TeacherCoursesPage,
  ValidationQueuePage,
  ReportCardCatalogAdminPage,
  ReportCardCatalogSchoolPage,
  CancellationRequestPage,
  ChangeOfferPage,
  ChartSettingsPage,
  ClassesListPage,
  ClassStudentsPage,
  StudentsListPage,
  TeachersListPage,
  ConfigurationPage,
  CountriesPage,
  EducationReferencePage,
  CoursePlanningPage,
  DashboardEntryPage,
  MarketplacePage,
  EtablissementOverviewPage,
  EntityPage,
  MessagesConversationsPage,
  AnnouncementsPage,
  FinanceFeesPage,
  FinanceIndexRedirect,
  FinancePaymentsEntryPage,
  FinanceUnpaidPage,
  FinancesLayout,
  GradesEvaluationsPage,
  LandingPage,
  LoginPage,
  PrivacyPolicyPage,
  AccountDeletionPage,
  MonAbonnementInvoicesPage,
  MonAbonnementLayout,
  MonAbonnementPage,
  MonAbonnementPaymentsPage,
  MonEtablissementLayout,
  NotificationsPage,
  ParametresLayout,
  ParentChildRelationsPage,
  ParentProfilePage,
  PermissionsPage,
  PlatformNotificationsPage,
  PlanningConflictsPage,
  PlanningLayout,
  PlanningRoomsPage,
  PlanningSubstitutionsPage,
  PresencesPage,
  ReportsPage,
  SchoolsPage,
  SchoolSetupSettingsPage,
  SchoolSetupWelcomePage,
  SettingsAppearancePage,
  SettingsDataPage,
  SettingsHubPage,
  SettingsIntegrationsPage,
  SettingsNotificationsPage,
  SettingsProfilePage,
  SettingsSecurityPage,
  SubscriptionDelinquencyPage,
  SubscriptionDiscountsPage,
  SubscriptionInvoicesPage,
  SubscriptionOffersPage,
  SubscriptionPaymentsPage,
  SubscriptionPolicySettingsPage,
  SubscriptionReportsPage,
  SubscriptionSchoolsPage,
  SubscriptionsLayout,
  TrialRequestPage,
  TrialRequestsPage,
  StudentWorkspacePage,
  TimetableByClassPage,
  TimetableByRoomPage,
  TimetableByTeacherPage,
  TimetableLayout,
  UsersPage,
  ReportCardHistoryPage,
  ReportCardManagementPage,
  ReportCardsEntryPage,
  ReportCardStaffRoute,
  VerifyReportCardPage,
} from "./lazyPages";
import { ActiveSchoolProvider } from "./context/ActiveSchoolContext";

export default function App() {
  return (
    <Suspense fallback={<RouteFallback />}>
      <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/connexion" element={<LoginPage />} />
      <Route path="/demande-essai" element={<TrialRequestPage />} />
      <Route path="/confidentialite" element={<PrivacyPolicyPage />} />
      <Route path="/suppression-compte" element={<AccountDeletionPage />} />
      <Route path="/verify/rc/:capability" element={<VerifyReportCardPage />} />
      <Route
        element={
          <ProtectedRoute>
            <DataProvider>
              <ActiveSchoolProvider>
                <AppLayout />
              </ActiveSchoolProvider>
            </DataProvider>
          </ProtectedRoute>
        }
      >
        <Route
          path="/mon-profil"
          element={
            <PermissionRoute view="parentProfile">
              <ParentProfilePage />
            </PermissionRoute>
          }
        />
        <Route
          path="/tableau-de-bord"
          element={
            <PermissionRoute view="overview">
              <DashboardEntryPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/bienvenue-etablissement"
          element={
            <PermissionRoute view="configuration">
              <SchoolSetupWelcomePage />
            </PermissionRoute>
          }
        />
        {marketplaceEnabled ? (
          <Route
            path="/marketplace"
            element={
              <PermissionRoute view="countries">
                <MarketplacePage />
              </PermissionRoute>
            }
          />
        ) : null}
        {/* Module Mon établissement */}
        <Route
          path="/etablissement"
          element={
            <PermissionRoute view="establishment">
              <MonEtablissementLayout />
            </PermissionRoute>
          }
        >
          <Route index element={<Navigate to="vue-ensemble" replace />} />
          <Route path="pilotage" element={<Navigate to="/etablissement/vue-ensemble" replace />} />
          <Route path="vue-ensemble" element={<EtablissementOverviewPage />} />
          <Route
            path="classes"
            element={
              <PermissionRoute view="classes">
                <ClassesListPage />
              </PermissionRoute>
            }
          />
          <Route
            path="classes/:classCode/eleves"
            element={
              <PermissionRoute view="students">
                <ClassStudentsPage />
              </PermissionRoute>
            }
          />
          <Route
            path="affectations"
            element={<Navigate to="/etablissement/enseignants" replace />}
          />
          <Route path="matieres" element={<Navigate to="enseignants" replace />} />
          <Route
            path="eleves"
            element={
              <PermissionRoute view="students">
                <StudentsListPage />
              </PermissionRoute>
            }
          />
          <Route
            path="eleves/:studentId"
            element={
              <PermissionRoute view="students">
                <StudentWorkspacePage />
              </PermissionRoute>
            }
          />
          <Route
            path="eleves/:studentId/:section"
            element={
              <PermissionRoute view="students">
                <StudentWorkspacePage />
              </PermissionRoute>
            }
          />
          <Route
            path="enseignants"
            element={
              <PermissionRoute view="teachers">
                <TeachersListPage />
              </PermissionRoute>
            }
          />
          <Route
            path="contacts"
            element={<Navigate to="/etablissement/comptes-utilisateurs" replace />}
          />
          <Route
            path="comptes-utilisateurs"
            element={
              <PermissionRoute view="users">
                <UsersPage />
              </PermissionRoute>
            }
          />
          <Route
            path="relations-parent-enfant"
            element={
              <PermissionRoute view="relations">
                <ParentChildRelationsPage />
              </PermissionRoute>
            }
          />
        </Route>
        {/* Anciennes URLs établissement -> onglets */}
        <Route path="/classes" element={<Navigate to="/etablissement/classes" replace />} />
        <Route path="/matieres" element={<Navigate to="/etablissement/enseignants" replace />} />
        <Route path="/eleves" element={<Navigate to="/etablissement/eleves" replace />} />
        <Route path="/enseignants" element={<Navigate to="/etablissement/enseignants" replace />} />
        <Route path="/contacts" element={<Navigate to="/etablissement/comptes-utilisateurs" replace />} />
        <Route path="/administration/contacts" element={<Navigate to="/etablissement/comptes-utilisateurs" replace />} />
        <Route path="/configuration/eleves" element={<Navigate to="/etablissement/eleves" replace />} />
        <Route
          path="/configuration/enseignants"
          element={<Navigate to="/etablissement/enseignants" replace />}
        />
        {/* Comptes utilisateurs établissement (Mon établissement) */}
        <Route
          path="/configuration/utilisateurs"
          element={<Navigate to="/etablissement/comptes-utilisateurs" replace />}
        />
        <Route path="/affectations" element={<Navigate to="/etablissement/enseignants" replace />} />
        <Route
          path="/planning"
          element={
            <PermissionRoute view="planning">
              <PlanningLayout />
            </PermissionRoute>
          }
        >
          <Route index element={<Navigate to="emploi-du-temps" replace />} />
          <Route path="affectations" element={<Navigate to="/etablissement/enseignants" replace />} />
          <Route path="emploi-du-temps" element={<TimetableLayout />}>
            <Route index element={<Navigate to="calendrier" replace />} />
            <Route path="par-classe" element={<TimetableByClassPage />} />
            <Route path="par-enseignant" element={<TimetableByTeacherPage />} />
            <Route path="par-salle" element={<TimetableByRoomPage />} />
            <Route path="calendrier" element={<CoursePlanningPage />} />
          </Route>
          <Route path="salles" element={<PlanningRoomsPage />} />
          <Route path="remplacements" element={<PlanningSubstitutionsPage />} />
          <Route path="conflits" element={<PlanningConflictsPage />} />
        </Route>
        <Route path="/paiements" element={<Navigate to="/finances/paiements" replace />} />
        <Route
          path="/finances"
          element={
            <PermissionRoute view={["payments", "fees", "unpaid"]}>
              <FinancesLayout />
            </PermissionRoute>
          }
        >
          <Route index element={<FinanceIndexRedirect />} />
          <Route
            path="paiements"
            element={
              <PermissionRoute view="payments">
                <FinancePaymentsEntryPage />
              </PermissionRoute>
            }
          />
          <Route
            path="frais"
            element={
              <PermissionRoute view="fees">
                <FinanceFeesPage />
              </PermissionRoute>
            }
          />
          <Route
            path="impayes"
            element={
              <PermissionRoute view="unpaid">
                <FinanceUnpaidPage />
              </PermissionRoute>
            }
          />
        </Route>
        {/* Communication : pages autonomes accessibles via les icônes du Topbar */}
        <Route
          path="/messages"
          element={
            <PermissionRoute view="messages">
              <MessagesConversationsPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/annonces"
          element={
            <PermissionRoute view="announcements">
              <AnnouncementsPage />
            </PermissionRoute>
          }
        />
        {/* Anciennes URLs du module Communication -> pages autonomes */}
        <Route path="/communication" element={<Navigate to="/messages" replace />} />
        <Route path="/communication/messages" element={<Navigate to="/messages" replace />} />
        <Route path="/communication/annonces" element={<Navigate to="/annonces" replace />} />
        <Route path="/conception-bulletins" element={<Navigate to="/parametres/bulletins-catalogue" replace />} />
        <Route
          path="/presences"
          element={
            <PermissionRoute view="presences">
              <PresencesPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/notes"
          element={
            <PermissionRoute view="notes">
              <GradesEvaluationsPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/examens"
          element={
            <PermissionRoute view="exams">
              <EntityPage entity="exams" />
            </PermissionRoute>
          }
        />
        <Route
          path="/bulletins/gestion"
          element={
            <PermissionRoute view="bulletins">
              <ReportCardStaffRoute>
                <ReportCardManagementPage />
              </ReportCardStaffRoute>
            </PermissionRoute>
          }
        />
        <Route
          path="/bulletins/historique"
          element={
            <PermissionRoute view="bulletins">
              <ReportCardStaffRoute>
                <ReportCardHistoryPage />
              </ReportCardStaffRoute>
            </PermissionRoute>
          }
        />
        <Route
          path="/bulletins/modele"
          element={
            <PermissionRoute view="bulletins" action="CREATE" fallbackPath="/bulletins">
              <ReportCardStaffRoute>
                <ReportCardCatalogSchoolPage />
              </ReportCardStaffRoute>
            </PermissionRoute>
          }
        />
        <Route
          path="/bulletins"
          element={
            <PermissionRoute view="bulletins">
              <ReportCardsEntryPage />
            </PermissionRoute>
          }
        />
        {/* PEDAGO-PROGRESSION-01 — progression pédagogique (personnel) et journal de classe (familles). */}
        <Route
          path="/progression-pedagogique"
          element={
            <PermissionRoute view="pedagogicalProgress">
              <TeacherCoursesPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/progression-pedagogique/cours/:schoolCourseId"
          element={
            <PermissionRoute view="pedagogicalProgress">
              <CourseProgramPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/progression-pedagogique/validation"
          element={
            <PermissionRoute view="pedagogicalValidation">
              <ValidationQueuePage />
            </PermissionRoute>
          }
        />
        <Route
          path="/progression-pedagogique/tableau-de-bord"
          element={
            <PermissionRoute view="pedagogicalProgress">
              <SupervisionDashboardPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/progression-pedagogique/journal"
          element={
            <PermissionRoute view="pedagogicalProgress">
              <StaffJournalPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/journal-de-classe"
          element={
            <PermissionRoute view="classJournal">
              <ClassJournalPage />
            </PermissionRoute>
          }
        />
        <Route path="/documents" element={<Navigate to="/administration/documents" replace />} />
        <Route
          path="/pays"
          element={
            <PermissionRoute view="countries">
              <CountriesPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/referentiels-pedagogiques"
          element={
            <PermissionRoute view="educationReference">
              <EducationReferencePage />
            </PermissionRoute>
          }
        />
        <Route
          path="/etablissements"
          element={
            <PermissionRoute view="schools">
              <SchoolsPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/abonnements"
          element={
            <PermissionRoute view="subscriptions">
              <SubscriptionsLayout />
            </PermissionRoute>
          }
        >
          <Route index element={<Navigate to="etablissements" replace />} />
          <Route path="offres" element={<SubscriptionOffersPage />} />
          <Route path="etablissements" element={<SubscriptionSchoolsPage />} />
          <Route path="paiements" element={<SubscriptionPaymentsPage />} />
          <Route path="factures" element={<SubscriptionInvoicesPage />} />
          <Route path="remises" element={<SubscriptionDiscountsPage />} />
          <Route path="retards" element={<SubscriptionDelinquencyPage />} />
          <Route path="rapports" element={<SubscriptionReportsPage />} />
          <Route path="demandes-essai" element={<TrialRequestsPage />} />
          <Route
            path="tarifs-pays"
            element={
              <PermissionRoute view="subscriptions">
                <SubscriptionPolicySettingsPage />
              </PermissionRoute>
            }
          />
        </Route>
        <Route
          path="/notifications"
          element={
            <PermissionRoute view="notifications">
              <NotificationsPage />
            </PermissionRoute>
          }
        />
        <Route
          path="/notifications-plateforme"
          element={
            <PermissionRoute view="notifications">
              <PlatformNotificationsPage />
            </PermissionRoute>
          }
        />
        {/* Module Administration (onglets : Utilisateurs, Rôles et droits, Documents, Conformité) */}
        <Route
          path="/administration"
          element={
            <PermissionRoute view="users">
              <AdministrationLayout />
            </PermissionRoute>
          }
        >
          <Route index element={<Navigate to="utilisateurs" replace />} />
          <Route path="contacts" element={<Navigate to="/etablissement/comptes-utilisateurs" replace />} />
          <Route
            path="relations"
            element={
              <PermissionRoute view="relations">
                <EntityPage entity="relations" />
              </PermissionRoute>
            }
          />
          <Route path="utilisateurs" element={<UsersPage />} />
          <Route
            path="permissions"
            element={
              <PermissionRoute view="permissions">
                <PermissionsPage />
              </PermissionRoute>
            }
          />
          <Route
            path="documents"
            element={
              <PermissionRoute view="documents">
                <EntityPage entity="documents" />
              </PermissionRoute>
            }
          />
          <Route
            path="conformite"
            element={
              <PermissionRoute view="reports">
                <ReportsPage />
              </PermissionRoute>
            }
          />
        </Route>
        {/* Anciennes URLs administration -> onglets */}
        <Route path="/utilisateurs" element={<Navigate to="/administration/utilisateurs" replace />} />
        <Route path="/permissions" element={<Navigate to="/administration/permissions" replace />} />
        <Route path="/rapports" element={<Navigate to="/administration/conformite" replace />} />

        {/* Module Paramètres : hub de cartes + pages dédiées par domaine de configuration */}
        <Route
          path="/parametres"
          element={
            <PermissionRoute view="settings">
              <ParametresLayout />
            </PermissionRoute>
          }
        >
          <Route index element={<SettingsHubPage />} />
          <Route path="etablissement" element={<Navigate to="/parametres/annee-scolaire" replace />} />
          <Route
            path="profil"
            element={
              <PermissionRoute view="configuration">
                <SettingsProfilePage />
              </PermissionRoute>
            }
          />
          <Route
            path="configuration-etablissement"
            element={
              <PermissionRoute view="configuration">
                <SchoolSetupSettingsPage />
              </PermissionRoute>
            }
          />
          <Route
            path="annee-scolaire"
            element={
              <PermissionRoute view="configuration">
                <ConfigurationPage section="annee-scolaire" />
              </PermissionRoute>
            }
          />
          <Route
            path="structure"
            element={
              <PermissionRoute view="configuration">
                <ConfigurationPage section="structure" />
              </PermissionRoute>
            }
          />
          <Route
            path="roles-droits"
            element={
              <PermissionRoute view="configuration">
                <ConfigurationPage section="roles-droits" />
              </PermissionRoute>
            }
          />
          <Route path="utilisateurs" element={<Navigate to="/parametres/roles-droits" replace />} />
          <Route path="finances" element={<Navigate to="/finances/frais" replace />} />
          <Route
            path="abonnements"
            element={
              <PermissionRoute view="subscriptions">
                <SubscriptionPolicySettingsPage />
              </PermissionRoute>
            }
          />
          <Route
            path="notifications"
            element={
              <PermissionRoute view="configuration">
                <SettingsNotificationsPage />
              </PermissionRoute>
            }
          />
          <Route
            path="progression-pedagogique"
            element={
              <PermissionRoute view="pedagogicalProgressSettings">
                <PedagogicalProgressSettingsPage />
              </PermissionRoute>
            }
          />
          {/* BULLETIN-CATALOG-01 : l'éditeur Superadmin est retiré ; anciennes URLs -> catalogue. */}
          <Route path="documents" element={<Navigate to="/parametres/bulletins-catalogue" replace />} />
          <Route path="bulletins-configuration" element={<Navigate to="/parametres/bulletins-catalogue" replace />} />
          <Route
            path="bulletins-catalogue"
            element={
              <PermissionRoute view="reportCardConfiguration">
                <ReportCardCatalogAdminPage />
              </PermissionRoute>
            }
          />
          <Route
            path="graphiques"
            element={
              <PermissionRoute view="chartSettings">
                <ChartSettingsPage />
              </PermissionRoute>
            }
          />
          <Route
            path="securite"
            element={
              <PermissionRoute view="configuration">
                <SettingsSecurityPage />
              </PermissionRoute>
            }
          />
          <Route
            path="apparence"
            element={
              <PermissionRoute view="configuration">
                <SettingsAppearancePage />
              </PermissionRoute>
            }
          />
          <Route
            path="integrations"
            element={
              <PermissionRoute view="configuration">
                <SettingsIntegrationsPage />
              </PermissionRoute>
            }
          />
          <Route
            path="donnees"
            element={
              <PermissionRoute view="dataExport">
                <SettingsDataPage />
              </PermissionRoute>
            }
          />
          <Route
            path="mon-abonnement"
            element={
              <PermissionRoute view="mySubscription">
                <MonAbonnementLayout />
              </PermissionRoute>
            }
          >
            <Route index element={<MonAbonnementPage />} />
            <Route path="factures" element={<MonAbonnementInvoicesPage />} />
            <Route path="paiements" element={<MonAbonnementPaymentsPage />} />
            <Route path="changer-offre" element={<ChangeOfferPage />} />
            <Route path="resiliation" element={<CancellationRequestPage />} />
          </Route>
        </Route>
        {/* Anciennes URLs paramètres -> hub / pages dédiées */}
        <Route path="/configuration" element={<Navigate to="/parametres" replace />} />
        <Route path="/parametres-graphiques" element={<Navigate to="/parametres/graphiques" replace />} />
      </Route>
      <Route path="*" element={<Navigate to="/tableau-de-bord" replace />} />
      </Routes>
    </Suspense>
  );
}
