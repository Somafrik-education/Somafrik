/**
 * PEDAGO-PROGRESSION-01 / PR 2 — enfant suivi par le journal famille (P1-01).
 * Le `studentId` de route (notification) initialise le sélecteur global une seule fois ; ensuite le
 * StudentSwitcher est la source de vérité. Un identifiant non rattaché est ignoré.
 */
import { useRef } from "react";
import { useAuth } from "../context/AuthContext";
import { FAMILY_ROUTE_IDLE, pedagoFamilyTarget, stepFamilyRoute, type FamilyRouteState } from "./pedagogicalProgressFamily";
import { useParentStudentRouteSelection } from "./useParentStudentRouteSelection";

export function usePedagoFamilyTarget(routeStudentId?: string | null) {
  const { session, selectedStudentId } = useAuth();
  useParentStudentRouteSelection(routeStudentId);
  const routeState = useRef<FamilyRouteState>(FAMILY_ROUTE_IDLE);
  // Transition déterministe et idempotente pour des entrées identiques (re-rendus sans effet).
  routeState.current = stepFamilyRoute(routeState.current, {
    session: session as never,
    routeStudentId,
    selectedStudentId,
  });
  return pedagoFamilyTarget(session as never, selectedStudentId, routeState.current);
}
