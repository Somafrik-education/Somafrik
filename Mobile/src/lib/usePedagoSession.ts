/**
 * PEDAGO-PROGRESSION-01 / PR 2 — session du module : droits explicites et périmètre d'outbox.
 */
import { useMemo } from "react";
import { useAuth } from "../context/AuthContext";
import { hasPedagoPermission, type SecurityAction } from "../domain/security/permissions";

export const PEDAGO_FEATURE = "Progression pédagogique";
export const PEDAGO_VALIDATION_FEATURE = "Progression pédagogique — Valider";

export function pedagoOutboxSession(session: any): { userId: string; schoolScope: string } {
  return {
    userId: String(session?.user?.id ?? ""),
    schoolScope: String(session?.school?.code ?? session?.user?.schoolCode ?? "").toUpperCase(),
  };
}

export function usePedagoSession() {
  const { session } = useAuth();
  return useMemo(() => {
    const can = (feature: string, action: SecurityAction) => hasPedagoPermission(session, feature, action);
    return {
      session,
      outbox: pedagoOutboxSession(session),
      can,
      canCreate: can(PEDAGO_FEATURE, "CREATE"),
      canUpdate: can(PEDAGO_FEATURE, "UPDATE"),
      canArchive: can(PEDAGO_FEATURE, "DELETE"),
      canDecide: can(PEDAGO_VALIDATION_FEATURE, "CREATE"),
      canValidateRead: can(PEDAGO_VALIDATION_FEATURE, "READ"),
    };
  }, [session]);
}
