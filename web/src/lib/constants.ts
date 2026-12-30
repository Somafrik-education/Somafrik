/** Intervalle de synchronisation automatique avec le backend (5 minutes). */
export const SYNC_INTERVAL_MS = 5 * 60 * 1000;

export const CRUD_ACTIONS = [
  { key: "READ", label: "Lire" },
  { key: "CREATE", label: "Créer" },
  { key: "UPDATE", label: "Modifier" },
  { key: "DELETE", label: "Supprimer" },
  { key: "SUSPEND", label: "Suspendre" },
] as const;

/**
 * Réexposition contrôlée du menu / de la route Web `/planning`.
 * Le garde `canReadView("planning")` reste branché : false masque encore le module.
 * RBAC `Planning de cours:READ` + schoolOnly restent exigés. Salles / remplacements / Mobile hors lot.
 */
export const PLANNING_WEB_UI_ENABLED = true;

// view -> fonctionnalité requise (null = toujours accessible)
export const VIEW_PERMISSION_FEATURES: Record<string, string | null> = {
  overview: null,
  establishment: null,
  configuration: "Paramètres Établissement",
  countries: "Pays",
  educationReference: "Référentiels pédagogiques",
  schools: "Établissements",
  subscriptions: "Abonnements",
  mySubscription: "Mon abonnement",
  notifications: "Notifications",
  contacts: "Contacts",
  relations: "Relations",
  users: "Utilisateurs",
  reports: "Rapports",
  permissions: "Droits par rôle",
  chartSettings: "Paramètres graphiques",
  academicSettings: "Paramètres Établissement",
  bulletinDesign: "Conception bulletins",
  reportCardConfiguration: "Conception bulletins",
  students: "Élèves",
  teachers: "Enseignants",
  classes: "Classes",
  courses: "Matières",
  assignments: "Affectations",
  planning: "Planning de cours",
  payments: "Paiements",
  fees: "Frais & tarifs",
  unpaid: "Impayés",
  announcements: "Announcements",
  messages: "Messages",
  presences: "Présences",
  notes: "Notes",
  exams: "Examens",
  bulletins: "Bulletins",
  documents: "Documents",
  pedagogicalProgress: "Progression pédagogique",
  pedagogicalValidation: "Progression pédagogique — Valider",
  classJournal: "Progression pédagogique",
  pedagogicalProgressSettings: "Paramètres Établissement",
};

/** Domaines métier du menu, dans l'ordre du cycle de vie d'un établissement. */
export type NavGroup =
  | "dashboard"
  | "plateforme"
  | "etablissement"
  | "pedagogie"
  | "finances"
  | "communication"
  | "administration"
  | "parametres";

export interface NavItem {
  view: string;
  path: string;
  label: string;
  group: NavGroup;
  /** Si true, visible uniquement pour les rôles internes établissement */
  schoolOnly?: boolean;
}

/** Ordre d'affichage des sections + intitulé du bandeau (le dashboard n'a pas d'en-tête). */
export const NAV_GROUP_ORDER: { group: NavGroup; label: string }[] = [
  { group: "plateforme", label: "Paramétrage plateforme" },
  { group: "etablissement", label: "Établissement" },
  { group: "pedagogie", label: "Pédagogie" },
  { group: "finances", label: "Finances" },
  { group: "communication", label: "Communication" },
  { group: "administration", label: "Administration" },
  { group: "parametres", label: "Paramètres" },
];

export const PARENT_NAV_GROUP_ORDER: { group: NavGroup; label: string }[] = [
  { group: "pedagogie", label: "Suivi scolaire" },
  { group: "finances", label: "Frais & paiements" },
  { group: "communication", label: "Communication" },
];

export const PARENT_NAV_ITEMS: NavItem[] = [
  { view: "overview", path: "/tableau-de-bord", label: "Accueil", group: "dashboard" },
  { view: "parentProfile", path: "/mon-profil", label: "Mon profil", group: "dashboard" },
  { view: "presences", path: "/presences", label: "Présences", group: "pedagogie" },
  { view: "notes", path: "/notes", label: "Notes", group: "pedagogie" },
  { view: "bulletins", path: "/bulletins", label: "Bulletins", group: "pedagogie" },
  { view: "classJournal", path: "/journal-de-classe", label: "Journal de classe", group: "pedagogie" },
  { view: "payments", path: "/finances/paiements", label: "Frais & paiements", group: "finances" },
  { view: "messages", path: "/messages", label: "Messages", group: "communication" },
  { view: "announcements", path: "/annonces", label: "Annonces", group: "communication" },
];

export const NAV_ITEMS: NavItem[] = [
  // Tableau de bord (vue synthétique selon le rôle)
  { view: "overview", path: "/tableau-de-bord", label: "Tableau de bord", group: "dashboard" },

  // Paramétrage plateforme (Super Admin / Admin Pays)
  { view: "countries", path: "/pays", label: "Pays", group: "plateforme" },
  { view: "educationReference", path: "/referentiels-pedagogiques", label: "Référentiels pédagogiques", group: "plateforme" },
  { view: "schools", path: "/etablissements", label: "Établissements", group: "plateforme" },
  { view: "subscriptions", path: "/abonnements", label: "Abonnements", group: "plateforme" },

  // Mon établissement (Classes, Affectations, Élèves, Enseignants, Contacts, Parents & élèves)
  { view: "establishment", path: "/etablissement", label: "Mon établissement", group: "etablissement", schoolOnly: true },

  // Pédagogie : enseigner puis évaluer
  { view: "planning", path: "/planning", label: "Planning de cours", group: "pedagogie", schoolOnly: true },
  { view: "pedagogicalProgress", path: "/progression-pedagogique", label: "Progression pédagogique", group: "pedagogie", schoolOnly: true },
  { view: "classJournal", path: "/journal-de-classe", label: "Journal de classe", group: "pedagogie" },
  { view: "presences", path: "/presences", label: "Appels & présences", group: "pedagogie", schoolOnly: true },
  { view: "notes", path: "/notes", label: "Notes & évaluations", group: "pedagogie", schoolOnly: true },
  { view: "exams", path: "/examens", label: "Examens", group: "pedagogie", schoolOnly: true },
  { view: "bulletins", path: "/bulletins", label: "Bulletins", group: "pedagogie", schoolOnly: true },

  // Finances (module à onglets : Paiements, Frais, Impayés)
  { view: "payments", path: "/finances", label: "Finances", group: "finances", schoolOnly: true },

  // Communication : Messages, Annonces et Notifications sont accessibles via les icônes
  // en haut à droite (voir Topbar), pas dans le menu latéral.

  // Administration (module à onglets : Utilisateurs, Rôles et droits, Documents, Conformité)
  { view: "users", path: "/administration", label: "Administration", group: "administration" },

  // Paramètres (module à onglets : Établissement, Graphiques, Conception bulletins)
  { view: "settings", path: "/parametres", label: "Paramètres", group: "parametres" },
];

export const MVP_COVERAGE = [
  ["Authentification par établissement", "Web / Mobile", "Couvert", "P0"],
  ["Établissements SaaS", "Plateforme", "Couvert", "P0"],
  ["Utilisateurs et permissions", "Plateforme / Mobile", "Couvert", "P0"],
  ["Élèves", "Web / Mobile", "Couvert", "P0"],
  ["Classes et enseignants", "Web / Mobile", "Couvert", "P0"],
  ["Présences et appels", "Web / Mobile", "Couvert", "P0"],
  ["Notes simples", "Web / Mobile", "Couvert", "P0"],
  ["Paiements scolaires", "Web / Mobile", "Couvert", "P0"],
  ["Notifications", "Web / Mobile", "Couvert", "P1"],
  ["Tableaux de bord", "Web / Mobile", "Couvert", "P1"],
  ["Super administrateur / Administrateur pays", "Plateforme", "Couvert", "P1"],
  ["Séparation de données", "SaaS", "Couvert", "P0"],
].map(([module, scope, status, priority]) => ({ module, scope, status, priority }));
