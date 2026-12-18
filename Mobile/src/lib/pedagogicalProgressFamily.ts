/**
 * PEDAGO-PROGRESSION-01 / PR 2 — élève suivi par une session famille (Parent / Élève).
 * Le serveur n'accepte que l'UUID canonique de l'élève (anti-IDOR) : jamais un code ou users.id.
 */
import { familyStudentId } from "./pedagogicalProgress";

type ChildLike = Record<string, unknown> & { id?: string | null; name?: string; className?: string };

function aliasKeys(child: ChildLike): string[] {
  return ["studentUuid", "studentId", "id", "publicId", "matricule", "studentCode"]
    .map((key) => String(child[key] ?? "").trim())
    .filter(Boolean);
}

export type PedagoFamilyTarget = { studentId: string; label: string } | null;

type FamilySession = {
  role?: string;
  user?: { children?: ChildLike[] | null; linkedStudent?: Record<string, unknown> | null };
} | null | undefined;

function linkedChild(session: FamilySession, candidate?: string | null): PedagoFamilyTarget {
  const key = String(candidate ?? "").trim().toLowerCase();
  if (!session || !key) return null;
  const children = (session.user?.children ?? []) as ChildLike[];
  const child = children.find((row) => aliasKeys(row).some((alias) => alias.toLowerCase() === key));
  const id = child ? familyStudentId(child) : null;
  return child && id ? { studentId: id, label: String(child.name ?? "Élève") } : null;
}

/**
 * UUID canonique d'un élève rattaché à la session (enfant d'un parent, ou l'élève lui-même), sinon
 * null : un identifiant non rattaché n'est jamais demandé au serveur ni remplacé par un autre enfant.
 */
export function linkedFamilyStudentId(session: FamilySession, candidate?: string | null): string | null {
  if (!session) return null;
  if (session.role === "student") {
    const own = familyStudentId(session.user?.linkedStudent ?? null);
    const key = String(candidate ?? "").trim().toLowerCase();
    return own && key && own.toLowerCase() === key ? own : null;
  }
  return linkedChild(session, candidate)?.studentId ?? null;
}

/**
 * Enfant suivi : la sélection (StudentSwitcher) l'emporte ; `initialRouteStudentId` ne sert que
 * lorsqu'aucune sélection rattachée n'existe ; à défaut, le premier enfant (P1-01).
 */
export function resolvePedagoFamilyStudent(
  session: FamilySession,
  selectedStudentId?: string | null,
  initialRouteStudentId?: string | null,
): PedagoFamilyTarget {
  if (!session) return null;
  if (session.role === "student") {
    const own = familyStudentId(session.user?.linkedStudent ?? null);
    return own ? { studentId: own, label: "Moi" } : null;
  }
  const chosen = linkedChild(session, selectedStudentId) ?? linkedChild(session, initialRouteStudentId);
  if (chosen) return chosen;
  for (const child of (session.user?.children ?? []) as ChildLike[]) {
    const id = familyStudentId(child);
    if (id) return { studentId: id, label: String(child.name ?? "Élève") };
  }
  return null;
}

/**
 * Cycle de vie du `studentId` de route (notification) — P1-01 :
 * - `pending` : la route vient d'arriver ; elle désigne l'enfant affiché tant que le sélecteur global
 *   n'a pas été aligné (évite un chargement de l'enfant précédemment sélectionné) ;
 * - `done` : la route a été appliquée, ou l'utilisateur a choisi un autre enfant, ou la route ne
 *   désigne pas un enfant rattaché. Le StudentSwitcher est alors seul source de vérité.
 * Une nouvelle route (autre notification) relance un cycle.
 */
export type FamilyRouteState = { route: string; phase: "pending" | "done"; prior: string };
export const FAMILY_ROUTE_IDLE: FamilyRouteState = Object.freeze({ route: "", phase: "done", prior: "" }) as FamilyRouteState;

export function stepFamilyRoute(
  state: FamilyRouteState,
  input: { session: FamilySession; routeStudentId?: string | null; selectedStudentId?: string | null },
): FamilyRouteState {
  const route = String(input.routeStudentId ?? "").trim();
  const selectedUuid = linkedChild(input.session, input.selectedStudentId)?.studentId ?? "";
  if (route !== state.route) {
    if (!route || input.session?.role === "student") return { route, phase: "done", prior: selectedUuid };
    const routeUuid = linkedChild(input.session, route)?.studentId ?? "";
    if (!routeUuid || routeUuid === selectedUuid) return { route, phase: "done", prior: selectedUuid };
    return { route, phase: "pending", prior: selectedUuid };
  }
  if (state.phase === "done") return state;
  const routeUuid = linkedChild(input.session, route)?.studentId ?? "";
  if (!routeUuid || selectedUuid === routeUuid || selectedUuid !== state.prior) {
    return { ...state, phase: "done" };
  }
  return state;
}

/** Enfant affiché pour un état de route donné : route seulement tant qu'elle est en attente. */
export function pedagoFamilyTarget(
  session: FamilySession,
  selectedStudentId: string | null | undefined,
  routeState: FamilyRouteState,
): PedagoFamilyTarget {
  if (routeState.phase === "pending") {
    const routed = linkedChild(session, routeState.route);
    if (routed) return routed;
  }
  return resolvePedagoFamilyStudent(session, selectedStudentId, null);
}

/**
 * Détail matière famille (P1-02) : vue d'un élève, isolée par génération. Changement de cible,
 * élève non rattaché, révocation (erreur) ou perte de focus : aucune donnée obsolète conservée.
 */
export type FamilyOverviewState<T> = { scopeKey: string; overview: T | null; error: unknown; loading: boolean };

export function createFamilyOverviewLoader<T>(
  fetchOverview: (studentId: string) => Promise<T>,
  onChange: (state: FamilyOverviewState<T>) => void,
) {
  let generation = 0;
  let state: FamilyOverviewState<T> = { scopeKey: "", overview: null, error: null, loading: false };
  const emit = (next: FamilyOverviewState<T>) => {
    state = next;
    onChange(state);
  };
  return {
    /** `studentId` null = élève non rattaché : rien n'est demandé, rien n'est affiché. */
    load(sessionKey: string, studentId: string | null): Promise<void> {
      generation += 1;
      const gen = generation;
      const scopeKey = `${sessionKey}::${studentId ?? ""}`;
      emit({ scopeKey, overview: null, error: null, loading: Boolean(studentId) });
      if (!studentId) return Promise.resolve();
      return fetchOverview(studentId).then(
        (overview) => {
          if (gen === generation) emit({ scopeKey, overview, error: null, loading: false });
        },
        (error: unknown) => {
          if (gen === generation) emit({ scopeKey, overview: null, error, loading: false });
        },
      );
    },
    /** Perte de focus / démontage : requêtes en vol invalidées ET vue effacée. */
    dispose() {
      generation += 1;
      emit({ scopeKey: "", overview: null, error: null, loading: false });
    },
    getState: () => state,
  };
}

/** Vue du détail affichable seulement pour la session et l'élève rattaché actifs, sinon null. */
export function familyOverviewFor<T>(state: FamilyOverviewState<T>, sessionKey: string, studentId: string | null): T | null {
  if (!studentId) return null;
  return state.scopeKey === `${sessionKey}::${studentId}` ? state.overview : null;
}
