import {
  constrainParentPushNavigation,
  resolveNotificationRecord,
  type AllowedPushDestination,
  type AllowedPushNavigationParams,
  type NotificationNavigationMeta,
  type ResolvedNotificationNavigation,
} from "./pushNotificationDestinations";
import { constrainPlatformSchoolNavigation } from "./platformSchoolDomainDeny";
import { canAccessPedagoRoute } from "../domain/security/permissions";
import { linkedFamilyStudentId } from "./pedagogicalProgressFamily";
import {
  collectRegisteredRouteNames,
  dispatchRegisteredPushNavigation,
  resolveRegisteredPushDestination,
} from "./pushNotificationNavigate";

/**
 * NOTIF-MOBILE-NAV — ouverture commune d'une notification résolue (Push et centre in-app).
 *
 * Ordre : contexte d'établissement → périmètre parent → domaine plateforme →
 * route enregistrée pour la session. Seule une ouverture qui atteint la ressource
 * visée déclenche le marquage lu ; un refus ne navigue que vers l'accueil.
 */

type SessionLike = {
  role?: string | null;
  user?: { id?: string | null; schoolCode?: string | null; children?: unknown } | null;
  school?: { code?: string | null } | null;
} | null | undefined;

type NavigationRefLike = {
  isReady?: () => boolean;
  navigate: (...args: never[]) => unknown;
  getRootState?: () => unknown;
};

export type NotificationOpenRefusal =
  | "unresolved"
  | "school_mismatch"
  | "parent_scope"
  | "platform_scope"
  | "route_unavailable"
  /** Droits effectifs insuffisants à l'ouverture (révocation après distribution). */
  | "access_revoked";

/** Écrans pédagogiques ouvrables depuis une notification (PR 3). */
const PEDAGO_NOTIFICATION_DESTINATIONS = new Set<string>(["ValidationDetail", "ChapterProgress", "ClassJournal"]);

export type NotificationOpenDecision =
  | {
      ok: true;
      destination: AllowedPushDestination;
      params?: AllowedPushNavigationParams;
      /** Notification à marquer lue, avec l'établissement de la session. */
      markRead?: { notificationId: string; schoolCode: string };
      /** Élève à présélectionner pour un écran sans paramètre élève (bulletins). */
      selectStudentId?: string;
    }
  | { ok: false; reason: NotificationOpenRefusal };

const SCHOOL_CODE = /^[A-Za-z0-9_-]{1,80}$/;

/** Établissement de la session, ou chaîne vide (aucun, ou portée plateforme `*`). */
export function sessionSchoolCode(session: SessionLike): string {
  const raw = String(session?.user?.schoolCode ?? session?.school?.code ?? "").trim();
  return SCHOOL_CODE.test(raw) ? raw.toUpperCase() : "";
}

function contextSchoolCode(session: SessionLike, override?: string | null): string {
  const raw = String(override ?? "").trim();
  if (raw) return SCHOOL_CODE.test(raw) ? raw.toUpperCase() : "";
  return sessionSchoolCode(session);
}

function schoolAllowed(meta: NotificationNavigationMeta, current: string): boolean {
  if (meta.invalidSchoolCode) return false;
  if (!meta.schoolCode) return true; // ancien Push sans contexte : le serveur reste juge
  return Boolean(current) && current === meta.schoolCode;
}

/** Noms de routes enregistrés pour la session courante (vide si la navigation n'est pas prête). */
export function registeredRouteNamesOf(navigation: NavigationRefLike): Set<string> {
  if (typeof navigation.isReady === "function" && !navigation.isReady()) return new Set();
  return collectRegisteredRouteNames(navigation.getRootState?.() as never);
}

/** Décision pure : aucune navigation, aucun appel réseau. */
export function decideNotificationOpen(
  resolved: ResolvedNotificationNavigation,
  session: SessionLike,
  registeredRouteNames: Iterable<string>,
  options: { schoolCode?: string | null } = {},
): NotificationOpenDecision {
  if (!resolved.resolved) return { ok: false, reason: "unresolved" };
  const schoolCode = contextSchoolCode(session, options.schoolCode);
  if (!schoolAllowed(resolved.meta, schoolCode)) return { ok: false, reason: "school_mismatch" };

  const parentScoped = constrainParentPushNavigation(
    { destination: resolved.destination, params: resolved.params },
    session as never,
  );
  if (parentScoped.destination !== resolved.destination) return { ok: false, reason: "parent_scope" };

  const platformScoped = constrainPlatformSchoolNavigation(parentScoped, session);
  if (platformScoped.destination !== resolved.destination) return { ok: false, reason: "platform_scope" };

  if (PEDAGO_NOTIFICATION_DESTINATIONS.has(resolved.destination)) {
    // Droits relus à l'ouverture : jeton explicite du module et rôle (personnel / famille).
    if (!canAccessPedagoRoute(session, resolved.destination)) return { ok: false, reason: "access_revoked" };
    // Journal : l'élève doit être un enfant encore rattaché (parent) ou l'élève lui-même.
    if (resolved.destination === "ClassJournal" && !linkedFamilyStudentId(session as never, resolved.params?.studentId ?? null)) {
      return { ok: false, reason: "parent_scope" };
    }
  }

  if (resolveRegisteredPushDestination(resolved.destination, registeredRouteNames) !== resolved.destination) {
    return { ok: false, reason: "route_unavailable" };
  }

  const decision: NotificationOpenDecision = { ok: true, destination: resolved.destination };
  if (resolved.params) decision.params = resolved.params;
  if (resolved.meta.notificationId && schoolCode) {
    decision.markRead = { notificationId: resolved.meta.notificationId, schoolCode };
  }
  if (resolved.destination === "ReportCards" && resolved.params?.studentId && session?.role === "parent_student") {
    decision.selectStudentId = resolved.params.studentId;
  }
  return decision;
}

export type NotificationOpenDeps = {
  navigation: NavigationRefLike;
  /** Établissement de contexte (centre in-app : établissement actif). Défaut : session. */
  schoolCode?: string | null;
  markRead?: (notificationId: string, schoolCode: string) => Promise<unknown>;
  /** L'identité compte doit isoler la déduplication entre deux sessions. */
  accountId?: string | null;
  /** Relit la session active après la requête (logout/changement de compte). */
  getCurrentSession?: () => SessionLike;
  onReadChanged?: () => void;
  selectStudent?: (studentId: string) => void;
  /** Diagnostic sans données personnelles : destination/résultat uniquement. */
  onDecision?: (event: { destination: AllowedPushDestination; reason: NotificationOpenRefusal | "opened" }) => void;
  /**
   * Relecture serveur de la notification (`GET /internal-notifications/:id`), réautorisée par le
   * backend. Obligatoire pour ouvrir un écran pédagogique.
   */
  verifyNotification?: (notificationId: string, schoolCode: string) => Promise<unknown>;
};

export type NotificationOpenOptions = {
  onRefused?: "home" | "stay";
  /** Interne : la destination provient de la relecture serveur (openNotificationWithServerCheck). */
  serverVerified?: boolean;
};

const readRequested = new Set<string>();

export function resetNotificationOpenStateForTests() {
  readRequested.clear();
}

/**
 * Marquage lu idempotent : un seul appel par notification et par établissement
 * pendant la vie du processus. Une erreur réseau libère la clé (nouvel essai
 * possible) sans jamais modifier la navigation déjà décidée.
 */
async function markReadOnce(
  target: { notificationId: string; schoolCode: string },
  deps: NotificationOpenDeps,
): Promise<void> {
  if (typeof deps.markRead !== "function") return;
  const key = `${deps.accountId || "legacy-session"}:${target.schoolCode}:${target.notificationId}`;
  if (readRequested.has(key)) return;
  readRequested.add(key);
  try {
    await deps.markRead(target.notificationId, target.schoolCode);
    deps.onReadChanged?.();
  } catch {
    readRequested.delete(key);
  }
}

/**
 * Ouvre une notification résolue. Push : un refus mène à l'accueil (fail-closed).
 * Retourne la décision pour que l'appelant puisse informer l'utilisateur.
 */
function refuseOpen(
  resolved: ResolvedNotificationNavigation,
  deps: NotificationOpenDeps,
  options: NotificationOpenOptions,
  reason: NotificationOpenRefusal,
): NotificationOpenDecision {
  deps.onDecision?.({ destination: resolved.destination, reason });
  if ((options.onRefused ?? "home") === "home") {
    dispatchRegisteredPushNavigation(deps.navigation, "Home");
  }
  return { ok: false, reason };
}

export function openResolvedNotification(
  resolved: ResolvedNotificationNavigation,
  session: SessionLike,
  deps: NotificationOpenDeps,
  options: NotificationOpenOptions = {},
): NotificationOpenDecision {
  const { navigation } = deps;
  if (typeof navigation.isReady === "function" && !navigation.isReady()) {
    return { ok: false, reason: "route_unavailable" };
  }
  const routeNames = registeredRouteNamesOf(navigation);
  const decision = decideNotificationOpen(resolved, session, routeNames, { schoolCode: deps.schoolCode });
  if (!decision.ok) return refuseOpen(resolved, deps, options, decision.reason);
  // Pédagogie : la session locale peut être obsolète. Seule une destination relue sur le serveur
  // (réautorisée à l'instant) s'ouvre ; le pointeur du Push ou de la liste n'est jamais un droit.
  if (PEDAGO_NOTIFICATION_DESTINATIONS.has(decision.destination) && !options.serverVerified) {
    return refuseOpen(resolved, deps, options, "access_revoked");
  }
  deps.onDecision?.({ destination: decision.destination, reason: "opened" });
  if (decision.selectStudentId) deps.selectStudent?.(decision.selectStudentId);
  dispatchRegisteredPushNavigation(navigation, decision.destination, decision.params);
  if (decision.markRead) {
    void markReadOnce(decision.markRead, {
      ...deps,
      accountId: session?.user?.id || deps.accountId,
    });
  }
  return decision;
}

function samePedagoView(a: ResolvedNotificationNavigation, b: ResolvedNotificationNavigation): boolean {
  if (a.destination !== b.destination) return false;
  return String(a.params?.chapterId ?? "") === String(b.params?.chapterId ?? "");
}

/**
 * Ouverture avec autorisation serveur. Hors pédagogie : identique à `openResolvedNotification`.
 * Pédagogie : contrôles locaux d'abord (aucun appel réseau si déjà refusé), puis relecture de la
 * notification sur le serveur ; la destination servie (vue, enfant encore rattaché) remplace
 * celle du Push. Accès perdu (`accessRevoked`, cible vide), erreur ou vue différente ⇒ refus,
 * aucune navigation vers la ressource, aucun marquage lu.
 */
export async function openNotificationWithServerCheck(
  resolved: ResolvedNotificationNavigation,
  session: SessionLike,
  deps: NotificationOpenDeps,
  options: NotificationOpenOptions = {},
): Promise<NotificationOpenDecision> {
  const { serverVerified: _ignored, ...callerOptions } = options;
  void _ignored;
  if (!resolved.resolved || !PEDAGO_NOTIFICATION_DESTINATIONS.has(resolved.destination)) {
    return openResolvedNotification(resolved, session, deps, callerOptions);
  }
  const { navigation } = deps;
  if (typeof navigation.isReady === "function" && !navigation.isReady()) {
    return { ok: false, reason: "route_unavailable" };
  }
  const local = decideNotificationOpen(resolved, session, registeredRouteNamesOf(navigation), { schoolCode: deps.schoolCode });
  if (!local.ok) return refuseOpen(resolved, deps, callerOptions, local.reason);
  const notificationId = resolved.meta.notificationId;
  const schoolCode = contextSchoolCode(session, deps.schoolCode);
  if (!notificationId || !schoolCode || typeof deps.verifyNotification !== "function") {
    return refuseOpen(resolved, deps, callerOptions, "access_revoked");
  }
  const sessionIsCurrent = () => !deps.getCurrentSession || deps.getCurrentSession() === session;
  let record: unknown;
  try {
    record = await deps.verifyNotification(notificationId, schoolCode);
  } catch {
    if (!sessionIsCurrent()) return { ok: false, reason: "access_revoked" };
    return refuseOpen(resolved, deps, callerOptions, "access_revoked");
  }
  // Ne pas naviguer (même vers Home) et ne pas marquer lu pour une session remplacée.
  if (!sessionIsCurrent()) return { ok: false, reason: "access_revoked" };
  const raw = (record ?? {}) as { id?: unknown; accessRevoked?: unknown };
  if (raw.accessRevoked === true || String(raw.id ?? "") !== notificationId) {
    return refuseOpen(resolved, deps, callerOptions, "access_revoked");
  }
  const fresh = resolveNotificationRecord(record);
  if (!fresh.resolved || !samePedagoView(resolved, fresh)) {
    return refuseOpen(resolved, deps, callerOptions, "access_revoked");
  }
  return openResolvedNotification(
    { ...fresh, meta: { ...fresh.meta, notificationId } },
    session,
    deps,
    { ...callerOptions, serverVerified: true },
  );
}
