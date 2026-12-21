# Audit automatisé des dates Web / Mobile

> Généré par `scripts/audit-date-ui-contract.js`. Ne pas éditer manuellement.

- Fichiers candidats : **262** (Web 151, Mobile 111)
- Inputs calendrier natifs Web : **0**
- Violations du contrat UI détectées : **0**
- D1 : **0** · D7 locale : **0** · D7 Intl : **0**

## Inventaire

| Plateforme | Fichier | Termes date | Inputs date |
|---|---|---:|---:|
| Web | `web/src/api/client.ts` | 1 | 0 |
| Web | `web/src/components/communications/InternalNotificationsCenter.tsx` | 3 | 0 |
| Web | `web/src/components/dashboard/SchoolRecentActivities.tsx` | 8 | 0 |
| Web | `web/src/components/demo/DemoRuntimeChrome.tsx` | 2 | 0 |
| Web | `web/src/components/grades/EvaluationFormModal.tsx` | 9 | 0 |
| Web | `web/src/components/grades/ParentChildGradesPanel.tsx` | 4 | 0 |
| Web | `web/src/components/grades/StudentGradesPanel.tsx` | 1 | 0 |
| Web | `web/src/components/marketing/MarketingFooter.tsx` | 1 | 0 |
| Web | `web/src/components/payments/OpenObligationCards.tsx` | 3 | 0 |
| Web | `web/src/components/payments/PaymentReceipt.tsx` | 3 | 0 |
| Web | `web/src/components/payments/QuickPaymentModal.tsx` | 5 | 0 |
| Web | `web/src/components/planning/CoursePlanningCalendar.tsx` | 12 | 0 |
| Web | `web/src/components/planning/PlanningMonthGrid.tsx` | 5 | 0 |
| Web | `web/src/components/planning/PlanningTimeGrid.tsx` | 13 | 0 |
| Web | `web/src/components/students/StudentCardTab.tsx` | 1 | 0 |
| Web | `web/src/components/students/StudentCurrentEnrollmentCard.tsx` | 3 | 0 |
| Web | `web/src/components/students/StudentEnrollmentActions.tsx` | 8 | 0 |
| Web | `web/src/components/students/StudentEnrollmentHistory.tsx` | 1 | 0 |
| Web | `web/src/components/students/StudentIdentityTab.tsx` | 1 | 0 |
| Web | `web/src/components/students/StudentOverviewTab.tsx` | 2 | 0 |
| Web | `web/src/components/students/editing/StudentEditingPanel.tsx` | 2 | 0 |
| Web | `web/src/components/students/editing/StudentIdentityEditForm.tsx` | 10 | 0 |
| Web | `web/src/components/ui/DatePicker.tsx` | 7 | 0 |
| Web | `web/src/context/DataContext.tsx` | 4 | 0 |
| Web | `web/src/hooks/useStudentEditingContext.ts` | 6 | 0 |
| Web | `web/src/lib/academicPeriods.ts` | 83 | 0 |
| Web | `web/src/lib/academicYearsApi.ts` | 6 | 0 |
| Web | `web/src/lib/announcementsApi.ts` | 3 | 0 |
| Web | `web/src/lib/audit.ts` | 2 | 0 |
| Web | `web/src/lib/bulletinGrapesTemplate.ts` | 2 | 0 |
| Web | `web/src/lib/chartPeriod.ts` | 35 | 0 |
| Web | `web/src/lib/classStudentsApi.ts` | 3 | 0 |
| Web | `web/src/lib/classesApi.ts` | 2 | 0 |
| Web | `web/src/lib/contacts.ts` | 21 | 0 |
| Web | `web/src/lib/coursePlanning.ts` | 61 | 0 |
| Web | `web/src/lib/dashboardChartPeriod.ts` | 11 | 0 |
| Web | `web/src/lib/dashboardCharts.ts` | 1 | 0 |
| Web | `web/src/lib/demoRuntime.ts` | 6 | 0 |
| Web | `web/src/lib/entityModules.ts` | 32 | 0 |
| Web | `web/src/lib/evaluations.ts` | 38 | 0 |
| Web | `web/src/lib/examsApi.ts` | 1 | 0 |
| Web | `web/src/lib/fees.ts` | 18 | 0 |
| Web | `web/src/lib/financeApi.ts` | 5 | 0 |
| Web | `web/src/lib/financeIdempotency.ts` | 1 | 0 |
| Web | `web/src/lib/financePaymentWrite.ts` | 11 | 0 |
| Web | `web/src/lib/format.ts` | 4 | 0 |
| Web | `web/src/lib/internalNotificationsApi.ts` | 2 | 0 |
| Web | `web/src/lib/messagesApi.ts` | 5 | 0 |
| Web | `web/src/lib/parentFinance.ts` | 4 | 0 |
| Web | `web/src/lib/parentReportCards.ts` | 2 | 0 |
| Web | `web/src/lib/pariteL3Pedagogy.red.ts` | 4 | 0 |
| Web | `web/src/lib/pedagogicalProgressApi.ts` | 2 | 0 |
| Web | `web/src/lib/pedagogyParityContract.ts` | 2 | 0 |
| Web | `web/src/lib/pedagogySync.ts` | 1 | 0 |
| Web | `web/src/lib/planningCalendarUtils.ts` | 63 | 0 |
| Web | `web/src/lib/planningExamsSync.ts` | 2 | 0 |
| Web | `web/src/lib/presenceMetrics.ts` | 16 | 0 |
| Web | `web/src/lib/presencesPageApi.ts` | 7 | 0 |
| Web | `web/src/lib/quickFeeGrid.ts` | 2 | 0 |
| Web | `web/src/lib/quickPayment.ts` | 17 | 0 |
| Web | `web/src/lib/rbacApi.ts` | 4 | 0 |
| Web | `web/src/lib/reportCardConfigurationApi.ts` | 1 | 0 |
| Web | `web/src/lib/schoolAuditApi.ts` | 1 | 0 |
| Web | `web/src/lib/schoolComplianceApi.ts` | 1 | 0 |
| Web | `web/src/lib/schoolDocumentsApi.ts` | 2 | 0 |
| Web | `web/src/lib/schoolLogo.ts` | 1 | 0 |
| Web | `web/src/lib/schoolModule.ts` | 1 | 0 |
| Web | `web/src/lib/schoolSetupGuidedApi.ts` | 1 | 0 |
| Web | `web/src/lib/scope.ts` | 1 | 0 |
| Web | `web/src/lib/studentAdministrativeDocumentView.ts` | 2 | 0 |
| Web | `web/src/lib/studentAdministrativeDocumentsApi.ts` | 2 | 0 |
| Web | `web/src/lib/studentAdministrativeHttp.ts` | 10 | 0 |
| Web | `web/src/lib/studentCardsApi.ts` | 2 | 0 |
| Web | `web/src/lib/studentDocuments.ts` | 12 | 0 |
| Web | `web/src/lib/studentDomain.ts` | 35 | 0 |
| Web | `web/src/lib/studentDossierFromApi.ts` | 19 | 0 |
| Web | `web/src/lib/studentEditing.ts` | 19 | 0 |
| Web | `web/src/lib/studentEditingAdapters.ts` | 51 | 0 |
| Web | `web/src/lib/studentEditingChangeSet.ts` | 8 | 0 |
| Web | `web/src/lib/studentEditingCommands.ts` | 3 | 0 |
| Web | `web/src/lib/studentEditingRepository.mock.ts` | 24 | 0 |
| Web | `web/src/lib/studentEditingService.ts` | 19 | 0 |
| Web | `web/src/lib/studentEditingValidation.ts` | 29 | 0 |
| Web | `web/src/lib/studentEnrollment.ts` | 31 | 0 |
| Web | `web/src/lib/studentEnrollmentC18Api.ts` | 3 | 0 |
| Web | `web/src/lib/studentEnrollmentHttpRepository.ts` | 19 | 0 |
| Web | `web/src/lib/studentEnrollmentOverlay.ts` | 2 | 0 |
| Web | `web/src/lib/studentEnrollmentSelection.ts` | 4 | 0 |
| Web | `web/src/lib/studentEnrollmentViewModel.ts` | 1 | 0 |
| Web | `web/src/lib/studentGuardian.ts` | 18 | 0 |
| Web | `web/src/lib/studentHistory.ts` | 58 | 0 |
| Web | `web/src/lib/studentHistoryViewModel.ts` | 18 | 0 |
| Web | `web/src/lib/studentIdentityHttp.ts` | 15 | 0 |
| Web | `web/src/lib/studentMedical.ts` | 6 | 0 |
| Web | `web/src/lib/studentMedicalViewModel.ts` | 1 | 0 |
| Web | `web/src/lib/studentWorkspaceAlerts.ts` | 6 | 0 |
| Web | `web/src/lib/studentWorkspaceDates.ts` | 21 | 0 |
| Web | `web/src/lib/studentWorkspaceOverview.ts` | 9 | 0 |
| Web | `web/src/lib/studentWorkspaceService.ts` | 1 | 0 |
| Web | `web/src/lib/studentWorkspaceViewModel.ts` | 4 | 0 |
| Web | `web/src/lib/studentsApi.ts` | 10 | 0 |
| Web | `web/src/lib/subscriptionModule.ts` | 50 | 0 |
| Web | `web/src/lib/syncOutbox.ts` | 16 | 0 |
| Web | `web/src/lib/teacherRules.ts` | 22 | 0 |
| Web | `web/src/lib/teachersApi.ts` | 2 | 0 |
| Web | `web/src/lib/unpaidModule.ts` | 29 | 0 |
| Web | `web/src/lib/useSchoolDashboardKpis.ts` | 2 | 0 |
| Web | `web/src/lib/userAccountRules.ts` | 1 | 0 |
| Web | `web/src/lib/userAccounts.ts` | 5 | 0 |
| Web | `web/src/lib/userTeacherSync.ts` | 7 | 0 |
| Web | `web/src/pages/AnnouncementsPage.tsx` | 8 | 0 |
| Web | `web/src/pages/ConfigurationPage.tsx` | 32 | 0 |
| Web | `web/src/pages/CountriesPage.tsx` | 4 | 0 |
| Web | `web/src/pages/CoursePlanningPage.tsx` | 6 | 0 |
| Web | `web/src/pages/EntityPage.tsx` | 6 | 0 |
| Web | `web/src/pages/GradesEvaluationsPage.tsx` | 3 | 0 |
| Web | `web/src/pages/MessagesConversationsPage.tsx` | 3 | 0 |
| Web | `web/src/pages/ParentDashboardPage.tsx` | 8 | 0 |
| Web | `web/src/pages/ParentReportCardsPage.tsx` | 2 | 0 |
| Web | `web/src/pages/PermissionsPage.tsx` | 12 | 0 |
| Web | `web/src/pages/PlatformNotificationsPage.tsx` | 4 | 0 |
| Web | `web/src/pages/PresencesPage.tsx` | 6 | 0 |
| Web | `web/src/pages/ReportCardCatalogAdminPage.tsx` | 7 | 0 |
| Web | `web/src/pages/ReportCardCatalogSchoolPage.tsx` | 1 | 0 |
| Web | `web/src/pages/ReportCardHistoryPage.tsx` | 3 | 0 |
| Web | `web/src/pages/SchoolComplianceDashboard.tsx` | 11 | 0 |
| Web | `web/src/pages/SchoolsPage.tsx` | 8 | 0 |
| Web | `web/src/pages/SubscriptionsPage.tsx` | 6 | 0 |
| Web | `web/src/pages/UsersPage.tsx` | 2 | 0 |
| Web | `web/src/pages/abonnements/MonAbonnementPage.tsx` | 2 | 0 |
| Web | `web/src/pages/abonnements/MonAbonnementPaymentsPage.tsx` | 2 | 0 |
| Web | `web/src/pages/abonnements/SubscriptionDelinquencyPage.tsx` | 1 | 0 |
| Web | `web/src/pages/abonnements/SubscriptionDiscountsPage.tsx` | 3 | 0 |
| Web | `web/src/pages/abonnements/SubscriptionInvoicesPage.tsx` | 1 | 0 |
| Web | `web/src/pages/abonnements/SubscriptionOffersPage.tsx` | 6 | 0 |
| Web | `web/src/pages/abonnements/SubscriptionPaymentsPage.tsx` | 2 | 0 |
| Web | `web/src/pages/abonnements/SubscriptionSchoolsPage.tsx` | 5 | 0 |
| Web | `web/src/pages/abonnements/TrialRequestsPage.tsx` | 1 | 0 |
| Web | `web/src/pages/entity-page/entityColumns.tsx` | 3 | 0 |
| Web | `web/src/pages/entity-page/entityCrudCore.ts` | 1 | 0 |
| Web | `web/src/pages/etablissement/ClassStudentsPage.tsx` | 9 | 0 |
| Web | `web/src/pages/etablissement/TeachersListPage.tsx` | 15 | 0 |
| Web | `web/src/pages/finances/FinanceFeesPage.tsx` | 14 | 0 |
| Web | `web/src/pages/finances/FinanceUnpaidPage.tsx` | 3 | 0 |
| Web | `web/src/pages/finances/ParentFinancePage.tsx` | 4 | 0 |
| Web | `web/src/pages/parametres/DataBackupSettingsPage.tsx` | 2 | 0 |
| Web | `web/src/pages/parametres/EstablishmentProfilePage.tsx` | 1 | 0 |
| Web | `web/src/pages/parametres/SecuritySettingsPage.tsx` | 7 | 0 |
| Web | `web/src/pages/pedagogicalProgress/CourseProgramPage.tsx` | 1 | 0 |
| Web | `web/src/pages/planning/PlanningSubstitutionsPage.tsx` | 14 | 0 |
| Web | `web/src/types.ts` | 30 | 0 |
| Mobile | `Mobile/src/components/AnnouncementMutationControls.tsx` | 2 | 0 |
| Mobile | `Mobile/src/components/FormField.tsx` | 1 | 0 |
| Mobile | `Mobile/src/components/OfflineRollCallModal.tsx` | 12 | 0 |
| Mobile | `Mobile/src/components/OfflineRollCallSyncList.tsx` | 5 | 0 |
| Mobile | `Mobile/src/components/PaymentMutationControls.tsx` | 3 | 0 |
| Mobile | `Mobile/src/components/PaymentReceiptCard.tsx` | 3 | 0 |
| Mobile | `Mobile/src/components/StudentCardClassRollCallModal.tsx` | 4 | 0 |
| Mobile | `Mobile/src/components/StudentCardEntryControlModal.tsx` | 1 | 0 |
| Mobile | `Mobile/src/components/StudentCardNfcBatchControl.tsx` | 2 | 0 |
| Mobile | `Mobile/src/components/StudentCardNfcEnrollmentPanel.tsx` | 1 | 0 |
| Mobile | `Mobile/src/components/StudentCardNfcScannerModal.tsx` | 3 | 0 |
| Mobile | `Mobile/src/components/StudentCardQrScannerModal.tsx` | 4 | 0 |
| Mobile | `Mobile/src/components/StudentCardRollCallModal.tsx` | 3 | 0 |
| Mobile | `Mobile/src/components/StudentCardRollCallOverview.tsx` | 4 | 0 |
| Mobile | `Mobile/src/components/StudentMutationControls.tsx` | 4 | 0 |
| Mobile | `Mobile/src/components/TeacherMutationControls.tsx` | 15 | 0 |
| Mobile | `Mobile/src/components/pedagogicalProgress/ChapterEditSheet.tsx` | 3 | 0 |
| Mobile | `Mobile/src/context/AdminDataContext.tsx` | 4 | 0 |
| Mobile | `Mobile/src/data/catalog.ts` | 89 | 0 |
| Mobile | `Mobile/src/domain/communication/MessageService.ts` | 19 | 0 |
| Mobile | `Mobile/src/lib/academicPeriods.ts` | 39 | 0 |
| Mobile | `Mobile/src/lib/attendanceDraft.ts` | 3 | 0 |
| Mobile | `Mobile/src/lib/attendanceOffline.ts` | 2 | 0 |
| Mobile | `Mobile/src/lib/attendanceTruth.ts` | 16 | 0 |
| Mobile | `Mobile/src/lib/canonicalResourceNormalize.ts` | 31 | 0 |
| Mobile | `Mobile/src/lib/classTodayPresenceBadge.ts` | 6 | 0 |
| Mobile | `Mobile/src/lib/communicationPagination.ts` | 11 | 0 |
| Mobile | `Mobile/src/lib/coursePlanning.ts` | 15 | 0 |
| Mobile | `Mobile/src/lib/dataTruth.ts` | 10 | 0 |
| Mobile | `Mobile/src/lib/evaluationsV2.ts` | 15 | 0 |
| Mobile | `Mobile/src/lib/examEdit.ts` | 9 | 0 |
| Mobile | `Mobile/src/lib/formFieldTokens.ts` | 1 | 0 |
| Mobile | `Mobile/src/lib/formFieldValidation.ts` | 13 | 0 |
| Mobile | `Mobile/src/lib/format.ts` | 9 | 0 |
| Mobile | `Mobile/src/lib/l1Freshness.ts` | 5 | 0 |
| Mobile | `Mobile/src/lib/offlinePermissionsSnapshot.ts` | 2 | 0 |
| Mobile | `Mobile/src/lib/outbox.ts` | 3 | 0 |
| Mobile | `Mobile/src/lib/paymentEnrollment.ts` | 20 | 0 |
| Mobile | `Mobile/src/lib/pedagogicalProgressTypes.ts` | 2 | 0 |
| Mobile | `Mobile/src/lib/pedagogyParityContract.ts` | 2 | 0 |
| Mobile | `Mobile/src/lib/planningNativeCalendar.ts` | 32 | 0 |
| Mobile | `Mobile/src/lib/planningV2.ts` | 3 | 0 |
| Mobile | `Mobile/src/lib/progressiveDisclosureUxContract.ts` | 2 | 0 |
| Mobile | `Mobile/src/lib/schoolAcademicPeriods.ts` | 84 | 0 |
| Mobile | `Mobile/src/lib/schoolLogo.ts` | 1 | 0 |
| Mobile | `Mobile/src/lib/schoolSetupGuidedApi.ts` | 1 | 0 |
| Mobile | `Mobile/src/lib/scope.ts` | 1 | 0 |
| Mobile | `Mobile/src/lib/studentCardClassRollCall.ts` | 4 | 0 |
| Mobile | `Mobile/src/lib/studentCardEntryControl.ts` | 5 | 0 |
| Mobile | `Mobile/src/lib/studentCardNfcAttendanceScanner.ts` | 3 | 0 |
| Mobile | `Mobile/src/lib/studentCardNfcEncoding.ts` | 1 | 0 |
| Mobile | `Mobile/src/lib/studentCardRollCall.ts` | 5 | 0 |
| Mobile | `Mobile/src/lib/studentCardRollCallRoles.ts` | 5 | 0 |
| Mobile | `Mobile/src/lib/studentCardRollCallSession.ts` | 2 | 0 |
| Mobile | `Mobile/src/lib/studentCardScan.ts` | 7 | 0 |
| Mobile | `Mobile/src/lib/studentCardVerify.ts` | 1 | 0 |
| Mobile | `Mobile/src/lib/studentFicheLot2.ts` | 1 | 0 |
| Mobile | `Mobile/src/lib/todayPresenceKpi.ts` | 8 | 0 |
| Mobile | `Mobile/src/lib/unpaidLedger.ts` | 3 | 0 |
| Mobile | `Mobile/src/lib/unpaidReminders.ts` | 12 | 0 |
| Mobile | `Mobile/src/lib/userTeacherSync.ts` | 1 | 0 |
| Mobile | `Mobile/src/models/Note.ts` | 1 | 0 |
| Mobile | `Mobile/src/models/Paiement.ts` | 1 | 0 |
| Mobile | `Mobile/src/models/Presence.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/l1/database.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/l1/l1LoadCoordinator.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/l1/migrations.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/l1/perfPr5.benchmark.ts` | 6 | 0 |
| Mobile | `Mobile/src/offline/l1/repository.ts` | 2 | 0 |
| Mobile | `Mobile/src/offline/l1/schema.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/l1/uiProjection.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/rollCall/crypto/parity.ts` | 2 | 0 |
| Mobile | `Mobile/src/offline/rollCall/crypto/primitives.ts` | 5 | 0 |
| Mobile | `Mobile/src/offline/rollCall/pack/clock.ts` | 4 | 0 |
| Mobile | `Mobile/src/offline/rollCall/pack/packService.ts` | 3 | 0 |
| Mobile | `Mobile/src/offline/rollCall/pack/revocations.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/rollCall/pack/verifyPack.ts` | 7 | 0 |
| Mobile | `Mobile/src/offline/rollCall/session/localRollCallStatusLoader.ts` | 8 | 0 |
| Mobile | `Mobile/src/offline/rollCall/session/localRollCallStatuses.ts` | 2 | 0 |
| Mobile | `Mobile/src/offline/rollCall/session/offlineRollCall.ts` | 13 | 0 |
| Mobile | `Mobile/src/offline/rollCall/session/offlineRollCallProofHelpers.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/rollCall/store/database.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/rollCall/store/nativePlatform.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/rollCall/store/rcTestPlatform.testutil.ts` | 1 | 0 |
| Mobile | `Mobile/src/offline/rollCall/store/repository.ts` | 20 | 0 |
| Mobile | `Mobile/src/offline/rollCall/sync/syncRunner.ts` | 5 | 0 |
| Mobile | `Mobile/src/offline/rollCall/sync/syncStatus.ts` | 4 | 0 |
| Mobile | `Mobile/src/screens/AnnouncementsScreen.tsx` | 10 | 0 |
| Mobile | `Mobile/src/screens/ExamsScreen.tsx` | 8 | 0 |
| Mobile | `Mobile/src/screens/FeeGridsScreen.tsx` | 1 | 0 |
| Mobile | `Mobile/src/screens/InternalNotificationsScreen.tsx` | 3 | 0 |
| Mobile | `Mobile/src/screens/MessagesScreen.tsx` | 4 | 0 |
| Mobile | `Mobile/src/screens/ReportCardsScreen.tsx` | 4 | 0 |
| Mobile | `Mobile/src/screens/SchoolYearSettingsScreen.tsx` | 33 | 0 |
| Mobile | `Mobile/src/screens/StudentDetailScreen.tsx` | 8 | 0 |
| Mobile | `Mobile/src/screens/StudentPaymentsScreen.tsx` | 4 | 0 |
| Mobile | `Mobile/src/screens/StudentPresencesScreen.tsx` | 1 | 0 |
| Mobile | `Mobile/src/screens/StudentsScreen.tsx` | 2 | 0 |
| Mobile | `Mobile/src/screens/TeacherAttendanceScreen.tsx` | 34 | 0 |
| Mobile | `Mobile/src/screens/TeacherGradesScreen.tsx` | 15 | 0 |
| Mobile | `Mobile/src/screens/TimetableScreen.tsx` | 23 | 0 |
| Mobile | `Mobile/src/screens/UnpaidScreen.tsx` | 2 | 0 |
| Mobile | `Mobile/src/screens/pedagogicalProgress/ChapterProgressScreen.tsx` | 1 | 0 |
| Mobile | `Mobile/src/services/api.ts` | 17 | 0 |
| Mobile | `Mobile/src/services/domainHydrationApi.ts` | 3 | 0 |
| Mobile | `Mobile/src/services/internalNotificationsApi.ts` | 2 | 0 |
| Mobile | `Mobile/src/services/rollCallOfflineApi.ts` | 8 | 0 |
| Mobile | `Mobile/src/services/schoolSettingsApi.ts` | 6 | 0 |
| Mobile | `Mobile/src/services/studentAdministrativeDocumentsApi.ts` | 2 | 0 |
| Mobile | `Mobile/src/services/studentCardRollCallApi.ts` | 10 | 0 |
| Mobile | `Mobile/src/services/studentCardScanApi.ts` | 2 | 0 |

## Inputs calendrier détectés

Aucun input calendrier natif détecté.

## Violations D1 / D7

Aucune violation détectée par le garde statique.

## Contrat cible

- UI : `JJ-MM-AAAA`.
- Date civile API/DB : `YYYY-MM-DD`.
- Horodatage technique : ISO 8601.
- Les libellés de calendrier mois/année (ex. septembre 2026) ne sont pas des dates civiles complètes et restent localisés.
- Les noms de fichiers et sérialisations ISO internes ne sont pas assimilés à un affichage UI.
- Aucun parsing UTC implicite pour transformer une date civile.
