import type { SessionUser, UserAccount } from "../types";
import { canManageUserAccount } from "./userAccounts";
import { isPendingValidationStatus } from "./orgHierarchy";
import { PLANNING_WEB_UI_ENABLED, VIEW_PERMISSION_FEATURES } from "./constants";
import { getInternalRoleDefaults } from "./internalRoleDefaults";
import { isInternalSchoolRole, isParentRole, normalize, isSchoolAdminRole } from "./format";
import { canSchoolAdminMutateTeachers } from "./pedagogyGovernance";
import {
  isSuperAdminRole,
  COUNTRY_ADMIN_ROLE,
  SUPERADMIN_MANAGED_ROLES,
} from "./orgHierarchy";
import {
  isEstablishmentOperationalRole,
  COUNTRY_SCOPE_MODULES,
  normalizeManagedRolePermissions,
} from "./roleGovernance";
import { SCHOOL_ENTITY_SIDEBAR_VIEWS } from "./entityModules";
import {
  isSuperAdminAllowedFeature,
  isSuperAdminAllowedView,
} from "./superAdminAccess";
import {
  isPlatformCommunicationFeature,
  isPlatformCommunicationUser,
} from "./establishmentCommunication";
import { isStudentRole, isWebSchoolDomainFeature, shouldDenyWebSchoolDomain } from "./webSchoolDomainDeny";

const SCHOOL_ADMIN_FORBIDDEN_FEATURES = new Set(["Établissements", "Abonnements"]);

/** Rôles habilités à gérer le répertoire de contacts (CRM) sans entrée explicite dans la matrice. */
const CONTACT_MANAGER_ROLES = new Set([
  "admin school",
  "directeur",
  "directeur adjoint",
  "proviseur",
  "prefet des etudes",
  "secretaire",
]);

/** Accès CRM établissement (liste blanche legacy). */
export function canManageContactsByRole(role?: string): boolean {
  if (!role) return false;
  if (isSuperAdminRole(role)) return true;
  if (role === COUNTRY_ADMIN_ROLE) return true;
  if (isSchoolAdminRole(role)) return true;
  return CONTACT_MANAGER_ROLES.has(normalize(role));
}

/** Accès au module Contacts : matrice Superadmin + rôles CRM établissement. */
export function canManageContacts(ctx: PermissionContext): boolean {
  return (
    hasPermissionForFeature(ctx, "Contacts", "READ") ||
    hasPermissionForFeature(ctx, "Relations", "READ") ||
    canManageContactsByRole(ctx.user?.role)
  );
}

function hasContactsModulePermission(
  ctx: PermissionContext,
  feature: "Contacts" | "Relations",
  action: string,
): boolean {
  if (hasPermissionForFeature(ctx, feature, action)) return true;
  if (canManageContactsByRole(ctx.user?.role)) return true;
  return false;
}

/** Droits effectifs d'une entité (ex. contact Enseignant = union Contacts + Enseignants). */
export function getEntityFeaturePermissions(
  ctx: PermissionContext,
  moduleKey: string,
  feature: string,
  context: { contactType?: string } = {},
): FeaturePermissions {
  if (moduleKey === "contacts" && normalize(context.contactType) === "enseignant") {
    return {
      canRead:
        hasBackOfficePermission(ctx, "Contacts", "READ") ||
        hasBackOfficePermission(ctx, "Enseignants", "READ"),
      canCreate:
        hasBackOfficePermission(ctx, "Contacts", "CREATE") ||
        hasBackOfficePermission(ctx, "Enseignants", "CREATE"),
      canUpdate:
        hasBackOfficePermission(ctx, "Contacts", "UPDATE") ||
        hasBackOfficePermission(ctx, "Enseignants", "UPDATE"),
      canDelete:
        hasBackOfficePermission(ctx, "Contacts", "DELETE") ||
        hasBackOfficePermission(ctx, "Enseignants", "DELETE"),
      canSuspend:
        hasBackOfficePermission(ctx, "Contacts", "SUSPEND") ||
        hasBackOfficePermission(ctx, "Enseignants", "SUSPEND"),
    };
  }

  return getFeaturePermissions(ctx, feature);
}

export function canAccessSchoolBackOffice(role?: string): boolean {
  if (isSuperAdminRole(role)) return false;
  return isInternalSchoolRole(role);
}

export interface PermissionContext {
  user: SessionUser | null;
  rolePermissions: Record<string, string[]>;
  permissionsReady?: boolean;
  permissionsBootstrap?: "idle" | "loading" | "ready" | "error";
  permissionsBootstrapError?: string | null;
}

export interface FeaturePermissions {
  canRead: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canSuspend: boolean;
}

/** Union des droits du compte et de la matrice Super Admin pour le rôle courant. */
export function resolveEffectivePermissions(
  role: string | undefined,
  userPermissions: string[] | undefined,
  rolePermissions: Record<string, string[]>,
): string[] {
  if (Array.isArray(userPermissions)) {
    const merged = [...userPermissions];
    if (isSuperAdminRole(role) && !merged.includes("ALL_PRIVILEGES")) {
      merged.push("ALL_PRIVILEGES");
    }
    if (role === COUNTRY_ADMIN_ROLE) {
      return merged.filter((permission) => permission !== "Pays:CREATE" && permission !== "Pays:DELETE");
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
  if (role === COUNTRY_ADMIN_ROLE) {
    return merged.filter(
      (permission) => permission !== "Pays:CREATE" && permission !== "Pays:DELETE",
    );
  }
  return merged;
}

export function getCurrentRolePermissions(ctx: PermissionContext): string[] {
  return resolveEffectivePermissions(ctx.user?.role, ctx.user?.permissions, ctx.rolePermissions);
}

/**
 * Correspondance UI avec reportCardHttpActor.resolveReportCardActorFromPrincipal :
 * REPORT_CARD_PUBLISH est un droit interne calculé à partir des permissions
 * effectives Bulletins:UPDATE ou « Valider bulletins », pas un jeton de session.
 * Le serveur effectue toujours l'autorisation finale.
 */
export function canPublishOfficialReportCard(ctx: PermissionContext): boolean {
  if (!ctx.permissionsReady || !ctx.user || isSuperAdminRole(ctx.user.role)) return false;
  const role = String(ctx.user.role ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (role.includes("parent") || role.includes("eleve") || role.includes("student")) return false;
  return hasBackOfficePermission(ctx, "Bulletins", "UPDATE") ||
    getCurrentRolePermissions(ctx).includes("Valider bulletins");
}

/** Superadmin, ou jeton effectif classes / affectations (révocations explicites honorées). */
export function canAssignClassHeadTeacher(ctx: PermissionContext): boolean {
  if (!ctx.user) return false;
  if (isSuperAdminRole(ctx.user.role)) return true;
  return (
    hasBackOfficePermission(ctx, "Classes", "UPDATE") ||
    hasBackOfficePermission(ctx, "Affectations", "CREATE") ||
    hasBackOfficePermission(ctx, "Affectations", "UPDATE")
  );
}

const COUNTRY_PRIVILEGE_FEATURES = new Set(["pays", "etablissements", "abonnements", "utilisateurs", "rapports", "referentiels pedagogiques"]);

function countryPrivilegeAllowsRead(normalizedFeature: string): boolean {
  return COUNTRY_PRIVILEGE_FEATURES.has(normalizedFeature);
}

function matchesPresenceLegacyPermission(normalizedPermission: string, action: string): boolean {
  if (!normalizedPermission.includes("appel")) return false;
  if (action === "READ") return true;
  if (normalizedPermission.includes("gerer")) return true;
  return action === "CREATE" || action === "UPDATE";
}

function permissionMatchesFeature(
  normalizedPermission: string,
  normalizedFeature: string,
  action: string,
): boolean {
  if (normalizedPermission === "country-privileges") {
    return action === "READ" && countryPrivilegeAllowsRead(normalizedFeature);
  }
  if (normalizedPermission === "all-privileges") {
    return true;
  }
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
  if (!featureTokens.some((token) => normalizedPermission.includes(token))) {
    return false;
  }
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
      normalizedPermission.includes("communications") ||
      normalizedPermission.includes("appel")
    );
  }
  return (
    normalizedPermission.includes(normalize(action)) ||
    normalizedPermission.includes("gerer") ||
    normalizedPermission.includes("crud") ||
    (action === "CREATE" && normalizedPermission.includes("ajouter"))
  );
}

function hasGranularPermission(permissions: Set<string>, feature: string, action: string): boolean {
  if (permissions.has(`${feature}:${action}`)) return true;
  if (permissions.has(`${feature}:CRUD`)) return true;
  if (action === "READ" && (permissions.has(`${feature}:READ`) || permissions.has(`${feature}:R`))) {
    return true;
  }
  return false;
}

function hasLegacyPermission(permissions: Set<string>, feature: string, action: string): boolean {
  const normalizedFeature = normalize(feature);
  return [...permissions].some((permission) =>
    permissionMatchesFeature(normalize(permission), normalizedFeature, action),
  );
}

function hasPrivilegeBundlePermission(
  permissions: Set<string>,
  feature: string,
  action: string,
): boolean {
  if (permissions.has("ALL_PRIVILEGES")) return true;
  if (permissions.has("COUNTRY_PRIVILEGES") && action === "READ") {
    return countryPrivilegeAllowsRead(normalize(feature));
  }
  return false;
}

function hasPermissionForFeature(
  ctx: PermissionContext,
  feature: string,
  action: string,
): boolean {
  const permissions = new Set(getCurrentRolePermissions(ctx));

  if (hasGranularPermission(permissions, feature, action)) return true;
  if (hasLegacyPermission(permissions, feature, action)) return true;
  if (hasPrivilegeBundlePermission(permissions, feature, action)) return true;
  return false;
}

export function canDesignBulletins(ctx: PermissionContext): boolean {
  return isSuperAdminRole(ctx.user?.role);
}

export function canManageRolePermissions(ctx: PermissionContext): boolean {
  return isSuperAdminRole(ctx.user?.role);
}

function superAdminAllowsFeature(features: string | (string | null)[] | null, action: string): boolean {
  const featureList = Array.isArray(features) ? features : [features];
  if (featureList.includes("Messages")) return false;
  if (featureList.includes("Droits par rôle")) return action === "READ" || action === "UPDATE";
  if (featureList.includes("Paramètres graphiques")) return true;
  return featureList.every((feature) => isSuperAdminAllowedFeature(feature));
}

/** Configuration académique établissement (niveaux, classes, matières…). */
export function canManageEstablishmentSettings(ctx: PermissionContext): boolean {
  if (!ctx.user) return false;
  if (isSuperAdminRole(ctx.user.role)) return true;
  // Parmi les rôles de l'établissement, seul l'Admin School peut paramétrer.
  return isSchoolAdminRole(ctx.user.role) && hasBackOfficePermission(ctx, "Paramètres Établissement", "UPDATE");
}

export function getFeaturePermissions(ctx: PermissionContext, feature: string): FeaturePermissions {
  return {
    canRead: hasBackOfficePermission(ctx, feature, "READ"),
    canCreate: hasBackOfficePermission(ctx, feature, "CREATE"),
    canUpdate: hasBackOfficePermission(ctx, feature, "UPDATE"),
    canDelete: hasBackOfficePermission(ctx, feature, "DELETE"),
    canSuspend: hasBackOfficePermission(ctx, feature, "SUSPEND"),
  };
}

/** Faire l'appel = création ou mise à jour des présences (legacy « Faire appel » inclus). */
export function canManagePresences(ctx: PermissionContext): boolean {
  return (
    hasBackOfficePermission(ctx, "Présences", "UPDATE") ||
    hasBackOfficePermission(ctx, "Présences", "CREATE")
  );
}

/** Saisie notes = upsert POST /api/notes (CREATE ou UPDATE). */
export function canManageNotes(ctx: PermissionContext): boolean {
  return (
    hasBackOfficePermission(ctx, "Notes", "UPDATE") ||
    hasBackOfficePermission(ctx, "Notes", "CREATE")
  );
}

/** Liaison parent : jetons établissement uniquement — pas SUPER_ADMIN / COUNTRY_ADMIN. */
export function canLinkParent(ctx: PermissionContext): boolean {
  if (!ctx.user) return false;
  if (isSuperAdminRole(ctx.user.role) || ctx.user.role === COUNTRY_ADMIN_ROLE) return false;
  const tokens = getCurrentRolePermissions(ctx).map((permission) => normalize(permission));
  return tokens.some(
    (permission) =>
      permission === normalize("Gérer utilisateurs") ||
      permission === normalize("Relations:CREATE"),
  );
}

/** Archivage relation : rôles établissement uniquement. */
export function canArchiveParentRelation(ctx: PermissionContext): boolean {
  if (!ctx.user) return false;
  if (isSuperAdminRole(ctx.user.role) || ctx.user.role === COUNTRY_ADMIN_ROLE) return false;
  if (canLinkParent(ctx)) return true;
  const tokens = getCurrentRolePermissions(ctx).map((permission) => normalize(permission));
  return tokens.some((permission) => permission === normalize("Relations:UPDATE"));
}

/** Admin établissement et rôles habilités peuvent réinitialiser un mot de passe utilisateur. */
export function canResetUserPassword(ctx: PermissionContext): boolean {
  if (!ctx.user) return false;
  if (isSuperAdminRole(ctx.user.role)) return true;
  if (hasBackOfficePermission(ctx, "Utilisateurs", "UPDATE")) return true;
  return getCurrentRolePermissions(ctx).some((permission) => {
    const token = normalize(permission);
    return token === normalize("Gérer utilisateurs") || token === normalize("COUNTRY_PRIVILEGES");
  });
}

export function canResetTargetUserPassword(
  ctx: PermissionContext,
  target: UserAccount,
): boolean {
  if (!canResetUserPassword(ctx)) return false;
  if (isPendingValidationStatus(target.validationStatus ?? target.status)) {
    return isSuperAdminRole(ctx.user?.role);
  }
  if (isSuperAdminRole(ctx.user?.role)) {
    return canManageUserAccount(ctx.user, target, "UPDATE");
  }
  return canManageUserAccount(ctx.user, target, "UPDATE");
}

export function hasBackOfficePermission(
  ctx: PermissionContext,
  features: string | (string | null)[] | null,
  action: string = "READ",
): boolean {
  if (!ctx.user) return false;
  const featureList = Array.isArray(features) ? features : [features];
  if (
    shouldDenyWebSchoolDomain(ctx.user) &&
    featureList.some((feature) => isWebSchoolDomainFeature(feature))
  ) {
    return false;
  }
  if (featureList.includes("Messages") && isPlatformCommunicationUser(ctx)) {
    return false;
  }
  if (isSuperAdminRole(ctx.user.role)) {
    return superAdminAllowsFeature(features, action);
  }

  const normalizedAction = action === "R" ? "READ" : action;

  if (
    isPlatformCommunicationUser(ctx) &&
    featureList.some((feature) => isPlatformCommunicationFeature(feature))
  ) {
    return true;
  }

  if (featureList.includes("Contacts")) {
    return hasContactsModulePermission(ctx, "Contacts", normalizedAction);
  }
  if (featureList.includes("Relations")) {
    return hasContactsModulePermission(ctx, "Relations", normalizedAction);
  }

  if (
    isSchoolAdminRole(ctx.user.role) &&
    featureList.some((feature) => feature === "Enseignants") &&
    !canSchoolAdminMutateTeachers(normalizedAction) &&
    !hasPermissionForFeature(ctx, "Enseignants", normalizedAction)
  ) {
    return false;
  }

  if (
    isInternalSchoolRole(ctx.user.role) &&
    featureList.some((feature) => feature && SCHOOL_ADMIN_FORBIDDEN_FEATURES.has(feature))
  ) {
    return false;
  }

  if (featureList.includes("Droits par rôle")) return canManageRolePermissions(ctx);
  if (featureList.includes("Paramètres graphiques")) return canManageRolePermissions(ctx);
  if (featureList.includes("Conception bulletins")) {
    return false;
  }

  if (
    ctx.user?.role === COUNTRY_ADMIN_ROLE &&
    featureList.some((feature) => feature === "Pays") &&
    (normalizedAction === "CREATE" || normalizedAction === "DELETE")
  ) {
    return false;
  }

  return featureList.some((feature) => {
    if (!feature) return true;
    return hasPermissionForFeature(ctx, feature, normalizedAction);
  });
}

/**
 * PEDAGO-PROGRESSION-01 — vues du module. Superadmin / Admin Pays : aucun accès (le serveur refuse
 * aussi). Famille (Parent / Élève) : uniquement le journal de classe, en lecture. Personnel :
 * progression (enseignant / direction), validation (jeton dédié), paramétrage (Admin School).
 */
const PEDAGOGICAL_PROGRESS_VIEWS = new Set([
  "pedagogicalProgress",
  "pedagogicalValidation",
  "classJournal",
  "pedagogicalProgressSettings",
]);

/**
 * Jeton explicite du module (miroir de pedagogicalProgressRbacPolicy) : ni ALL_PRIVILEGES ni
 * COUNTRY_PRIVILEGES n'ouvrent la progression pédagogique, côté serveur comme côté interface.
 */
export function hasPedagoPermission(ctx: PermissionContext, feature: string, action: string): boolean {
  if (!ctx.user || isSuperAdminRole(ctx.user.role) || ctx.user.role === COUNTRY_ADMIN_ROLE) return false;
  if (shouldDenyWebSchoolDomain(ctx.user)) return false;
  return getCurrentRolePermissions(ctx).includes(`${feature}:${action}`);
}

function canReadPedagogicalProgressView(ctx: PermissionContext, viewName: string): boolean {
  const role = ctx.user?.role;
  if (!ctx.user || isSuperAdminRole(role) || role === COUNTRY_ADMIN_ROLE) return false;
  if (shouldDenyWebSchoolDomain(ctx.user)) return false;
  const family = isParentRole(role) || isStudentRole(role);
  if (viewName === "classJournal") {
    return family && hasPedagoPermission(ctx, "Progression pédagogique", "READ");
  }
  if (family) return false;
  if (viewName === "pedagogicalProgressSettings") {
    return isSchoolAdminRole(role) && hasPedagoPermission(ctx, "Paramètres Établissement", "READ");
  }
  if (viewName === "pedagogicalValidation") {
    return hasPedagoPermission(ctx, "Progression pédagogique — Valider", "READ");
  }
  return (
    hasPedagoPermission(ctx, "Progression pédagogique", "READ") ||
    hasPedagoPermission(ctx, "Progression pédagogique — Valider", "READ")
  );
}

export function canReadView(ctx: PermissionContext, viewName: string): boolean {
  if (viewName === "parentProfile") return isParentRole(ctx.user?.role);
  if (viewName === "planning" && !PLANNING_WEB_UI_ENABLED) {
    return false;
  }
  if (viewName === "messages" && isPlatformCommunicationUser(ctx)) {
    return false;
  }
  if (viewName === "dataExport") {
    if (shouldDenyWebSchoolDomain(ctx.user)) return false;
    if (!isSchoolAdminRole(ctx.user?.role)) return false;
    const permissions = getCurrentRolePermissions(ctx);
    return (
      permissions.includes("Paramètres Établissement:READ") ||
      permissions.includes("Paramètres Établissement:UPDATE")
    );
  }
  // Accès au hub Paramètres : Super Admin, Admin School (établissement) et Admin Pays.
  // Le détail des cartes/pages reste filtré par les vues dédiées (configuration, subscriptions…).
  if (viewName === "settings") {
    return (
      isSuperAdminRole(ctx.user?.role) ||
      isSchoolAdminRole(ctx.user?.role) ||
      ctx.user?.role === COUNTRY_ADMIN_ROLE
    );
  }
  if (isSuperAdminRole(ctx.user?.role)) {
    return isSuperAdminAllowedView(viewName);
  }
  if (PEDAGOGICAL_PROGRESS_VIEWS.has(viewName)) {
    return canReadPedagogicalProgressView(ctx, viewName);
  }
  if (viewName === "overview") return true;
  if (viewName === "permissions") {
    return canManageRolePermissions(ctx);
  }
  if (viewName === "chartSettings") {
    return canManageRolePermissions(ctx);
  }
  if (viewName === "mySubscription") {
    if (isSuperAdminRole(ctx.user?.role)) return false;
    return isSchoolAdminRole(ctx.user?.role);
  }
  if (viewName === "bulletinDesign" || viewName === "reportCardConfiguration") {
    return canDesignBulletins(ctx);
  }
  if (viewName === "contacts") {
    return hasBackOfficePermission(ctx, "Contacts", "READ");
  }
  if (viewName === "relations") {
    if (isSuperAdminRole(ctx.user?.role) || ctx.user?.role === COUNTRY_ADMIN_ROLE) return false;
    return hasBackOfficePermission(ctx, "Relations", "READ");
  }
  if (viewName === "messages") {
    // Messages et notifications établissement : aucun accès implicite par rôle.
    // La vue et son GET suivent la permission effective :READ.
    return hasBackOfficePermission(ctx, "Messages", "READ");
  }
  if (
    (viewName === "notifications" || viewName === "announcements") &&
    isPlatformCommunicationUser(ctx)
  ) {
    return true;
  }
  if (ctx.user?.role === COUNTRY_ADMIN_ROLE) {
    if (SCHOOL_ENTITY_SIDEBAR_VIEWS.has(viewName) || viewName === "establishment" || viewName === "configuration") {
      return false;
    }
    const feature = VIEW_PERMISSION_FEATURES[viewName];
    if (feature && !COUNTRY_SCOPE_MODULES.has(feature)) {
      return false;
    }
  }
  if (viewName === "establishment") {
    return isInternalSchoolRole(ctx.user?.role);
  }
  if (viewName === "configuration") {
    // Le paramétrage d'un établissement est réservé au Super Admin (plateforme)
    // et, parmi les rôles internes, au seul Admin School.
    if (isSuperAdminRole(ctx.user?.role)) return true;
    return isSchoolAdminRole(ctx.user?.role);
  }
  if (viewName === "announcements") {
    return hasBackOfficePermission(ctx, "Announcements", "READ");
  }
  if (viewName === "notifications") {
    return hasBackOfficePermission(ctx, VIEW_PERMISSION_FEATURES[viewName] ?? null, "READ");
  }
  return hasBackOfficePermission(ctx, VIEW_PERMISSION_FEATURES[viewName] ?? null, "READ");
}

export type ViewAccessAction = "READ" | "CREATE" | "UPDATE" | "DELETE";

/**
 * Accès route : READ = canReadView ; CREATE/UPDATE/DELETE exigent aussi le jeton
 * métier de la vue (ex. Bulletins:CREATE pour /bulletins/modele).
 */
export function canAccessView(
  ctx: PermissionContext,
  viewName: string,
  action: ViewAccessAction = "READ",
): boolean {
  if (!canReadView(ctx, viewName)) return false;
  if (action === "READ") return true;
  const feature = VIEW_PERMISSION_FEATURES[viewName];
  if (!feature) return false;
  return hasBackOfficePermission(ctx, feature, action);
}

export function hasSchoolPilotageAccess(ctx: PermissionContext): boolean {
  if (isSuperAdminRole(ctx.user?.role)) return false;
  const schoolFeatures = [
    "Utilisateurs",
    "Classes",
    "Élèves",
    "Enseignants",
    "Affectations",
    "Présences",
    "Notes",
    "Bulletins",
    "Paiements",
    "Messages",
    "Documents",
    "Rapports",
  ];
  return (
    isInternalSchoolRole(ctx.user?.role) &&
    schoolFeatures.some((feature) => hasBackOfficePermission(ctx, feature, "READ"))
  );
}

export function getSuperadminManagedRoles(): string[] {
  return [...SUPERADMIN_MANAGED_ROLES];
}

export function getPermissionRoles(): string[] {
  return getSuperadminManagedRoles();
}

export function mergeSuperadminRolePermissions(
  current: Record<string, string[]>,
  requested: Record<string, string[]>,
): Record<string, string[]> {
  const next = { ...current };
  for (const role of SUPERADMIN_MANAGED_ROLES) {
    if (Array.isArray(requested[role])) {
      next[role] = normalizeManagedRolePermissions(role, requested[role]);
    }
  }
  return next;
}

export function isLocalManagedRole(role?: string): boolean {
  return isEstablishmentOperationalRole(role);
}
