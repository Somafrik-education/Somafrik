import { normalize, isSchoolAdminRole } from "../../lib/format";
import { getInternalRoleDefaults } from "../../lib/internalRoleDefaults";
import { attachCanonicalRoleIdentity, resolveCanonicalRoleIdentity } from "../../lib/canonicalRoleIdentity";
import {
  isSuperAdminRole,
  sessionRoleToPlatformRole,
} from "../../lib/orgHierarchy";
import { COUNTRY_SCOPE_MODULES } from "../../lib/roleGovernance";
import { SCHOOL_ENTITY_VIEWS, VIEW_PERMISSION_FEATURES, ENTITY_VIEW_MAP } from "../../lib/constants";
import { isSchoolSettingsOperator, isSchoolSettingsView } from "../../lib/schoolSettingsAccess";
import { canReadExams } from "../../lib/examPermissions";
import {
  isPlatformAdminSession,
  isSuperAdminPrincipalSession,
  shouldDenySchoolDomain,
} from "../../lib/platformSchoolDomainDeny";

export type SecurityAction = "READ" | "CREATE" | "UPDATE" | "DELETE" | "SUSPEND";

export const SUPER_ADMIN_ROLE = "Super Administrateur Somafrik";
export const LEGACY_SUPER_ADMIN_ROLE = "Super Administrateur OKAFRIK";

export function isSuperAdminSessionRole(role?: string) {
  return role === "super_admin" || isSuperAdminRole(role);
}

const schoolAdminForbiddenFeatures = new Set(["Établissements", "Abonnements"]);

/**
 * Surfaces Parent explicitement autorisées. Un token READ partagé
 * (Élèves / Notes / Présences / Paiements) n'ouvre jamais une route staff.
 */
const PARENT_ALLOWED_ROUTES = new Set([
  "Home",
  "Profil",
  "StudentDetail",
  "StudentNotes",
  "Notes",
  "StudentPresences",
  "Presences",
  "FraisEleve",
  "StudentPayments",
  "Messages",
  "Announcements",
  "InternalNotifications",
  "ReportCards",
  "Timetable",
  "OfflineMode",
  "Support",
  "Documents",
]);

const PARENT_BLOCKED_VIEWS = new Set([
  "Schooling",
  "FeeGrids",
  "Students",
  "students",
  "Users",
  "users",
  "Teachers",
  "teachers",
  "SchoolManagement",
  "Payments",
  "Unpaid",
  "Configuration",
  "EstablishmentProfile",
  "Synchronization",
  "TeacherGrades",
  "TeacherAttendance",
  "TeacherStudents",
  "ClassGradesStats",
  "Classes",
  "classes",
]);

export function isParentMobileSession(session: any): boolean {
  if (!session) return false;
  const identity = resolveCanonicalRoleIdentity(session);
  return identity.sessionRole === "parent_student" || identity.roleKey === "PARENT";
}

/**
 * Parité Web `superAdminAccess.ts` : ALL_PRIVILEGES n'ouvre pas les modules
 * opérationnels d'un établissement dans les interfaces clientes.
 */
export const SUPER_ADMIN_ALLOWED_FEATURES = new Set([
  "Pays",
  "Établissements",
  "Abonnements",
  "Contacts",
  "Utilisateurs",
  "Référentiels pédagogiques",
  "Notifications",
  "Announcements",
  "Messages",
  "Paramètres Établissement",
  "Paramètres graphiques",
  "Droits par rôle",
  "Conception bulletins",
]);

/**
 * Vues Mobile explicitement admises pour le Super Admin. Cette liste est
 * volontairement stricte : on ne déduit jamais une vue opérationnelle depuis
 * un alias de feature (ex. Audit -> Utilisateurs, Support -> Messages).
 */
const SUPER_ADMIN_ALLOWED_VIEWS = new Set([
  "overview",
  "countries",
  "educationReference",
  "schools",
  "SchoolManagement",
  "subscriptions",
  "contacts",
  "users",
  "Users",
  "permissions",
  "Permissions",
  "chartSettings",
  "notifications",
  "PlatformNotifications",
  "announcements",
  "Announcements",
  "configuration",
  "Configuration",
  "EstablishmentProfile",
  "SchoolYearSettings",
  "SchoolPedagogicalStructure",
  "SchoolAssignableRoles",
  "bulletinDesign",
]);

export const entityFeatureMap: Record<string, string> = {
  schools: "Établissements",
  countries: "Pays",
  users: "Utilisateurs",
  classes: "Classes",
  students: "Élèves",
  teachers: "Enseignants",
  payments: "Paiements",
  subscriptions: "Abonnements",
  paymentStatuses: "Paramètres Établissement",
  messages: "Messages",
  announcements: "Announcements",
  notifications: "Notifications",
  courses: "Matières",
  assignments: "Affectations",
};

export const routeFeatureMap: Record<string, string> = {
  Profil: "Élèves",
  StudentDetail: "Élèves",
  StudentNotes: "Notes",
  StudentPresences: "Présences",
  Classes: "Classes",
  Teachers: "Enseignants",
  Students: "Élèves",
  Users: "Utilisateurs",
  TeacherStudents: "Élèves",
  TeacherAttendance: "Présences",
  TeacherGrades: "Notes",
  ClassGradesStats: "Notes",
  Notes: "Notes",
  Exams: "Examens",
  Presences: "Présences",
  FraisEleve: "Paiements",
  StudentPayments: "Paiements",
  SchoolManagement: "Établissements",
  Payments: "Paiements",
  Paiements: "Paiements",
  Unpaid: "Impayés",
  FeeGrids: "Frais & tarifs",
  Messages: "Messages",
  Announcements: "Announcements",
  Timetable: "Planning de cours",
  ReportCards: "Bulletins",
  Documents: "Documents",
  Reports: "Rapports",
  Audit: "Utilisateurs",
  Support: "Messages",
  MobilePayment: "Paiements",
  OfflineMode: "Documents",
  Synchronization: "Documents",
  Configuration: "Paramètres Établissement",
  EstablishmentProfile: "Paramètres Établissement",
  SchoolYearSettings: "Paramètres Établissement",
  SchoolPedagogicalStructure: "Paramètres Établissement",
  SchoolAssignableRoles: "Paramètres Établissement",
  SchoolNotificationSettings: "Paramètres Établissement",
  PlatformNotifications: "Notifications",
  InternalNotifications: "Notifications",
  Permissions: "Droits par rôle",
};

const COUNTRY_PRIVILEGE_FEATURES = new Set(["pays", "etablissements", "abonnements", "utilisateurs", "rapports", "referentiels pedagogiques"]);

function countryPrivilegeAllows(normalizedFeature: string, action: SecurityAction) {
  if (!COUNTRY_PRIVILEGE_FEATURES.has(normalizedFeature)) return false;
  if (normalizedFeature === "pays") return action === "READ";
  return true;
}

function matchesPresenceLegacyPermission(normalizedPermission: string, action: SecurityAction): boolean {
  if (!normalizedPermission.includes("appel")) return false;
  if (action === "READ") return true;
  if (normalizedPermission.includes("gerer")) return true;
  return action === "CREATE" || action === "UPDATE";
}

function permissionMatchesFeature(
  normalizedPermission: string,
  normalizedFeature: string,
  action: SecurityAction,
): boolean {
  if (normalizedPermission === "country-privileges") {
    return countryPrivilegeAllows(normalizedFeature, action);
  }
  if (normalizedPermission === "all-privileges") return true;
  if (
    normalizedFeature === "presences" &&
    matchesPresenceLegacyPermission(normalizedPermission, action)
  ) {
    return true;
  }
  const featureTokens =
    normalizedFeature === "announcements"
      ? ["announcements", "annonces", "annonce"]
      : [normalizedFeature];
  if (!featureTokens.some((token) => normalizedPermission.includes(token))) return false;
  if (action === "READ") {
    return (
      normalizedPermission.includes("voir") ||
      normalizedPermission.includes("lire") ||
      normalizedPermission.includes("gerer") ||
      normalizedPermission.includes("auditer") ||
      normalizedPermission.includes("suivre") ||
      normalizedPermission.includes("controler") ||
      normalizedPermission.includes("controle") ||
      normalizedPermission.includes("valider") ||
      normalizedPermission.includes("publier") ||
      normalizedPermission.includes("faire") ||
      normalizedPermission.includes("organiser") ||
      normalizedPermission.includes("creer") ||
      normalizedPermission.includes("ajouter") ||
      normalizedPermission.includes("modifier") ||
      normalizedPermission.includes("messages") ||
      normalizedPermission.includes("annonces") ||
      normalizedPermission.includes("appel") ||
      normalizedPermission.includes("eleve") ||
      normalizedPermission.includes("note") ||
      normalizedPermission.includes("classe")
    );
  }
  return (
    normalizedPermission.includes(normalize(action)) ||
    normalizedPermission.includes("gerer") ||
    normalizedPermission.includes("crud") ||
    (action === "CREATE" && normalizedPermission.includes("ajouter"))
  );
}

export function resolveEffectivePermissions(
  role: string | undefined,
  userPermissions: string[] | undefined,
  rolePermissions: Record<string, string[]> = {},
): string[] {
  if (Array.isArray(userPermissions)) {
    const merged = [...userPermissions];
    if (isSuperAdminRole(role) && !merged.includes("ALL_PRIVILEGES")) {
      merged.push("ALL_PRIVILEGES");
    }
    return merged;
  }
  const fromRole = role && Array.isArray(rolePermissions[role]) ? rolePermissions[role] : [];
  const hasCanonicalSource = fromRole.length > 0 || Object.keys(rolePermissions).length > 0;
  const fromDefaults = hasCanonicalSource ? [] : getInternalRoleDefaults(role);
  const merged = [...new Set([...fromRole, ...fromDefaults])];
  if (isSuperAdminRole(role) && !merged.includes("ALL_PRIVILEGES")) {
    merged.push("ALL_PRIVILEGES");
  }
  return merged;
}

export function roleLabelFromSessionRole(role?: string) {
  return sessionRoleToPlatformRole(role);
}

export function getEffectivePermissionsForSession(
  session: any,
  rolePermissions: Record<string, string[]> = {},
): string[] {
  if (!session) return [];
  const identity = resolveCanonicalRoleIdentity(session);
  return resolveEffectivePermissions(
    identity.roleLabel || session.user?.role,
    session.permissions ?? session.user?.permissions,
    session.rolePermissions ?? rolePermissions,
  );
}

export function enrichSessionPermissions(session: any, rolePermissions: Record<string, string[]> = {}) {
  if (!session) return null;
  const identified = attachCanonicalRoleIdentity(session);
  const permissions = getEffectivePermissionsForSession(identified, rolePermissions);
  return {
    ...identified,
    permissions,
    user: {
      ...identified.user,
      permissions,
    },
  };
}

export function buildPermissionSession(session: any) {
  const identified = attachCanonicalRoleIdentity(session) ?? session;
  const identity = resolveCanonicalRoleIdentity(identified);
  const permissions = resolveEffectivePermissions(
    identity.roleLabel,
    identified?.permissions ?? identified?.user?.permissions,
    identified?.rolePermissions ?? {},
  );
  return {
    ...identified,
    permissions,
    platformRole: identity.roleLabel,
  };
}

function hasSecurityPermissionInternal(
  permissions: Set<string>,
  feature: string,
  action: SecurityAction,
): boolean {
  if (permissions.has("ALL_PRIVILEGES")) return true;
  if (permissions.has("COUNTRY_PRIVILEGES") && action === "READ") {
    return countryPrivilegeAllows(normalize(feature), action);
  }
  if (permissions.has(`${feature}:CRUD`)) return true;
  if (action === "READ" && (permissions.has(`${feature}:R`) || permissions.has(`${feature}:READ`))) {
    return true;
  }
  if (permissions.has(`${feature}:${action}`)) return true;

  const normalizedFeature = normalize(feature);
  return [...permissions].some((permission) =>
    permissionMatchesFeature(normalize(permission), normalizedFeature, action),
  );
}

export function hasSecurityPermission(session: any, feature: string | undefined, action: SecurityAction = "READ") {
  if (!feature) return true;
  if (shouldDenySchoolDomain(session, feature)) return false;
  if (isSuperAdminSessionRole(session?.role) || isSuperAdminPrincipalSession(session)) {
    return SUPER_ADMIN_ALLOWED_FEATURES.has(feature);
  }

  const identity = resolveCanonicalRoleIdentity(session);
  const platformRole = identity.roleLabel;
  if (
    (identity.sessionRole === "school_admin" || isSchoolAdminRole(platformRole)) &&
    schoolAdminForbiddenFeatures.has(feature)
  ) {
    return false;
  }

  const permissions = new Set<string>(getEffectivePermissionsForSession(session));

  if (feature === "Pays") {
    return permissions.has("Contrôler tous les pays") || hasSecurityPermissionInternal(permissions, feature, action);
  }

  if (feature === "Abonnements") {
    return (
      permissions.has("Gérer abonnements") ||
      permissions.has("Suivre abonnements pays") ||
      hasSecurityPermissionInternal(permissions, feature, action)
    );
  }

  return hasSecurityPermissionInternal(permissions, feature, action);
}

/** Faire l'appel = création ou mise à jour des présences (legacy « Faire appel » inclus). */
export function canManagePresences(session: any): boolean {
  return (
    hasSecurityPermission(session, "Présences", "UPDATE") ||
    hasSecurityPermission(session, "Présences", "CREATE")
  );
}

/**
 * GET/POST/PATCH `/api/backoffice/notifications` exigent ALL_PRIVILEGES ou
 * COUNTRY_PRIVILEGES. Notifications:READ établissement n'ouvre pas la plateforme.
 */
export function hasPlatformBackofficePrivilege(session: any): boolean {
  if (!session) return false;
  const live = getEffectivePermissionsForSession(session);
  return live.includes("ALL_PRIVILEGES") || live.includes("COUNTRY_PRIVILEGES");
}

/**
 * PEDAGO-PROGRESSION-01 — routes Mobile du module (miroir de web `canReadPedagogicalProgressView`).
 * Superadmin / Admin Pays : refus. Jeton EXPLICITE exigé (ni ALL_PRIVILEGES ni COUNTRY_PRIVILEGES,
 * comme pedagogicalProgressRbacPolicy). Famille (Parent / Élève) : journal de classe en lecture seule.
 */
export const PEDAGO_STAFF_ROUTES = new Set([
  "TeacherCoursesProgress",
  "CourseProgram",
  "ChapterProgress",
  "PedagogicalSupervision",
]);
export const PEDAGO_VALIDATION_ROUTES = new Set(["ValidationQueue", "ValidationDetail"]);
export const PEDAGO_FAMILY_ROUTES = new Set(["ClassJournal", "CourseProgressDetail"]);
export const PEDAGO_SETTINGS_ROUTE = "PedagogicalProgressSettings";

export function isPedagoRoute(routeName?: string | null): boolean {
  if (!routeName) return false;
  return (
    PEDAGO_STAFF_ROUTES.has(routeName) ||
    PEDAGO_VALIDATION_ROUTES.has(routeName) ||
    PEDAGO_FAMILY_ROUTES.has(routeName) ||
    routeName === PEDAGO_SETTINGS_ROUTE
  );
}

export function isPedagoFamilySession(session: any): boolean {
  return isParentMobileSession(session) || resolveCanonicalRoleIdentity(session).roleKey === "STUDENT";
}

export function hasPedagoPermission(session: any, feature: string, action: SecurityAction): boolean {
  if (!session || isPlatformAdminSession(session) || isSuperAdminSessionRole(session?.role) || session?.role === "country_admin") {
    return false;
  }
  return getEffectivePermissionsForSession(session).includes(`${feature}:${action}`);
}

export function canAccessPedagoRoute(session: any, routeName: string): boolean {
  if (!session || isPlatformAdminSession(session) || isSuperAdminSessionRole(session?.role) || session?.role === "country_admin") {
    return false;
  }
  const family = isPedagoFamilySession(session);
  if (PEDAGO_FAMILY_ROUTES.has(routeName)) return family && hasPedagoPermission(session, "Progression pédagogique", "READ");
  if (family) return false;
  if (routeName === PEDAGO_SETTINGS_ROUTE) {
    return isSchoolSettingsOperator(session) && hasPedagoPermission(session, "Paramètres Établissement", "READ");
  }
  if (PEDAGO_VALIDATION_ROUTES.has(routeName)) return hasPedagoPermission(session, "Progression pédagogique — Valider", "READ");
  if (PEDAGO_STAFF_ROUTES.has(routeName)) {
    return (
      hasPedagoPermission(session, "Progression pédagogique", "READ") ||
      hasPedagoPermission(session, "Progression pédagogique — Valider", "READ")
    );
  }
  return false;
}

export function canReadView(session: any, viewName: string): boolean {
  if (isPedagoRoute(viewName)) return canAccessPedagoRoute(session, viewName);
  if (isParentMobileSession(session) && PARENT_BLOCKED_VIEWS.has(viewName)) {
    return false;
  }
  if (shouldDenySchoolDomain(session, viewName)) return false;
  if (isSuperAdminSessionRole(session?.role) || isSuperAdminPrincipalSession(session)) {
    return SUPER_ADMIN_ALLOWED_VIEWS.has(viewName);
  }
  if (viewName === "PlatformNotifications") {
    return hasPlatformBackofficePrivilege(session);
  }
  if (viewName === "FeeGrids") {
    return canReadFeeGrids(session);
  }
  if (viewName === "Exams") {
    return canReadExams(session);
  }
  if (viewName === "overview") return true;
  if (viewName === "Schooling") {
    if (session?.role === "country_admin") return false;
    return canReadView(session, "classes") || canReadView(session, "students");
  }

  if (viewName === "Permissions") {
    return false;
  }

  if (session?.role === "country_admin") {
    const countryFeature = VIEW_PERMISSION_FEATURES[viewName] ?? routeFeatureMap[viewName];
    if (countryFeature === "Messages" || countryFeature === "Notifications" || countryFeature === "Announcements") {
      return hasSecurityPermission(session, countryFeature, "READ");
    }
    if (
      SCHOOL_ENTITY_VIEWS.has(viewName) ||
      viewName === "establishment" ||
      viewName === "SchoolManagement" ||
      isSchoolSettingsView(viewName)
    ) {
      return false;
    }
    const feature = countryFeature;
    if (feature && !COUNTRY_SCOPE_MODULES.has(feature)) {
      return false;
    }
  }

  if (viewName === "establishment" || viewName === "SchoolManagement") {
    return hasSecurityPermission(session, "Établissements", "READ");
  }

  if (isSchoolSettingsView(viewName)) {
    if (!isSchoolSettingsOperator(session)) return false;
    return hasSecurityPermission(session, "Paramètres Établissement", "READ");
  }

  const communicationViews = new Set([
    "messages",
    "Messages",
    "notifications",
    "announcements",
    "Announcements",
    "InternalNotifications",
  ]);
  if (communicationViews.has(viewName)) {
    const feature = VIEW_PERMISSION_FEATURES[viewName] ?? routeFeatureMap[viewName];
    return Boolean(feature) && hasSecurityPermission(session, feature, "READ");
  }

  const feature = VIEW_PERMISSION_FEATURES[viewName];
  if (feature === null) return true;
  if (!feature) return hasSecurityPermission(session, routeFeatureMap[viewName], "READ");
  return hasSecurityPermission(session, feature, "READ");
}

export function canReadEntity(session: any, entity?: string) {
  if (!entity) return false;
  const view = ENTITY_VIEW_MAP[entity] ?? entity;
  if (!canReadView(session, view)) return false;
  const feature = entityFeatureMap[entity];
  return Boolean(feature) && hasSecurityPermission(session, feature, "READ");
}

export function canMutateEntity(session: any, entity: string, action: Exclude<SecurityAction, "READ">) {
  const feature = entityFeatureMap[entity];
  return Boolean(feature) && hasSecurityPermission(session, feature, action);
}

/** GET /finance/fee-grids — Frais & tarifs:READ | Paiements:READ | Impayés:READ. */
export function canReadFeeGrids(session: any): boolean {
  if (shouldDenySchoolDomain(session, "FeeGrids")) return false;
  if (isSuperAdminSessionRole(session?.role) || isSuperAdminPrincipalSession(session)) return false;
  if (isParentMobileSession(session)) return false;
  return (
    hasSecurityPermission(session, "Frais & tarifs", "READ") ||
    hasSecurityPermission(session, "Paiements", "READ") ||
    hasSecurityPermission(session, "Impayés", "READ")
  );
}

export function canReadRoute(session: any, routeName?: string) {
  if (routeName === "ParentProfile") return isParentMobileSession(session);
  if (isPedagoRoute(routeName)) return canAccessPedagoRoute(session, routeName as string);
  if (isParentMobileSession(session)) {
    if (!routeName || !PARENT_ALLOWED_ROUTES.has(routeName)) return false;
  }
  if (shouldDenySchoolDomain(session, routeName)) return false;
  if (isSuperAdminSessionRole(session?.role) || isSuperAdminPrincipalSession(session)) {
    return Boolean(routeName) && SUPER_ADMIN_ALLOWED_VIEWS.has(routeName as string);
  }
  if (routeName === "PlatformNotifications") {
    return hasPlatformBackofficePrivilege(session);
  }
  if (routeName === "FeeGrids") {
    return canReadFeeGrids(session);
  }
  if (routeName === "Exams") {
    return canReadExams(session);
  }
  if (isSchoolSettingsView(routeName)) {
    return canReadView(session, routeName);
  }
  if (routeName && canReadView(session, routeName)) return true;
  const feature = routeName ? routeFeatureMap[routeName] : undefined;
  return Boolean(feature) && hasSecurityPermission(session, feature, "READ");
}

export function matrixPermissions(access: "R" | "CRUD" | "-") {
  if (access === "-") return [];
  const actions: SecurityAction[] = access === "CRUD" ? ["READ", "CREATE", "UPDATE", "DELETE", "SUSPEND"] : ["READ"];
  return actions;
}

export { isSuperAdminRole } from "../../lib/orgHierarchy";
