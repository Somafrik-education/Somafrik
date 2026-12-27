import { navigationRef } from "../navigation/rootNavigation";
import { safeLogger } from "../services/safeLogger";
import { verifyPedagoPushNotification, markPedagoPushNotificationRead, markInternalNotificationRead } from "../services/internalNotificationsApi";
import { notifyInternalNotificationsChanged } from "./internalNotificationsRead";
import { openNotificationWithServerCheck, openResolvedNotification } from "./notificationNavigationOpen";
import type {
  AllowedPushDestination,
  AllowedPushNavigationParams,
  ResolvedNotificationNavigation,
} from "./pushNotificationDestinations";

/**
 * NOTIF-MOBILE-NAV — point d'ouverture unique des Push.
 * Utilisé par `PushNotificationsRuntime` (premier plan, arrière-plan, démarrage à froid)
 * et par `AppNavigator.onReady` (navigation en attente après connexion).
 */

type SessionGetter = () => Parameters<typeof openResolvedNotification>[1];

let studentSelector: ((studentId: string) => void) | undefined;

/** Branché par le runtime (AuthContext) pour présélectionner l'enfant d'un parent. */
export function registerPushStudentSelector(selector: (studentId: string) => void): () => void {
  studentSelector = selector;
  return () => {
    if (studentSelector === selector) studentSelector = undefined;
  };
}

export function createPushNotificationOpener(getSession: SessionGetter) {
  return (
    destination: AllowedPushDestination,
    params?: AllowedPushNavigationParams,
    resolved?: ResolvedNotificationNavigation,
  ) => {
    const target: ResolvedNotificationNavigation =
      resolved ?? { destination, params, resolved: destination !== "Home", meta: {} };
    const pedago = ["ValidationDetail", "ChapterProgress", "ClassJournal"].includes(target.destination);
    void openNotificationWithServerCheck(target, getSession(), {
      navigation: navigationRef,
      markRead: pedago ? markPedagoPushNotificationRead : markInternalNotificationRead,
      getCurrentSession: getSession,
      // Pédagogie : destination relue sur le serveur (réautorisée), jamais celle du seul Push.
      verifyNotification: verifyPedagoPushNotification,
      onReadChanged: notifyInternalNotificationsChanged,
      selectStudent: (studentId) => studentSelector?.(studentId),
      onDecision: ({ destination, reason }) => {
        // Ne jamais journaliser notificationId, schoolCode, identifiants métier ou texte.
        safeLogger.warn("NOTIF_TAP_DECISION", { destination, reason });
      },
    });
  };
}
