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

export function resolvePedagoFamilyStudent(
  session: { role?: string; user?: { children?: ChildLike[] | null; linkedStudent?: Record<string, unknown> | null } } | null | undefined,
  selectedStudentId?: string | null,
  routeStudentId?: string | null,
): PedagoFamilyTarget {
  if (!session) return null;
  if (session.role === "student") {
    const own = familyStudentId(session.user?.linkedStudent ?? null);
    return own ? { studentId: own, label: "Moi" } : null;
  }
  const children = (session.user?.children ?? []) as ChildLike[];
  const wanted = [routeStudentId, selectedStudentId].map((value) => String(value ?? "").trim().toLowerCase()).filter(Boolean);
  for (const key of wanted) {
    const child = children.find((row) => aliasKeys(row).some((alias) => alias.toLowerCase() === key));
    const id = child ? familyStudentId(child) : null;
    if (child && id) return { studentId: id, label: String(child.name ?? "Élève") };
  }
  for (const child of children) {
    const id = familyStudentId(child);
    if (id) return { studentId: id, label: String(child.name ?? "Élève") };
  }
  return null;
}
