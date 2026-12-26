"use strict";

/**
 * RBAC-PROFILS-01 / S1 — alignement de la matrice canonique SCHOOL_ADMIN
 * (arbitrage CTO : « Aligner la matrice », restreint à six droits sans conflit).
 *
 * Sous la règle D4, l'Admin School ne peut attribuer que des rôles dont il détient
 * lui-même les droits. Mesuré sur la matrice canonique de `develop`, il ne couvrait
 * aucun rôle de personnel. Ce module lui ajoute, au niveau GLOBAL uniquement, les
 * six jetons manquants sans conflit avec une règle canonique :
 *   Notes:CREATE, Notes:DELETE, Présences:CREATE, Présences:DELETE  (Enseignant…)
 *   Abonnements:READ                                                 (Secrétaire)
 *   Impayés:READ                                                     (Comptable)
 *
 * Affectations:DELETE, Enseignants:DELETE et Bulletins:DELETE ne sont PAS accordés :
 * ils restent interdits à l'Admin School (gouvernance pédagogique, bulletins C+R+U).
 * Leur délégation relève de l'autorité administrative bornée de delegationGuard
 * (SCHOOL_ADMIN_DELEGATION_AUTHORITY), qui ne confère aucun droit d'exécution.
 *
 * UNION des flags (jamais de retrait). Application UNIQUE, marquée dans
 * `rbac_bootstrap_markers` : une décision ultérieure du Superadmin (retrait d'un de
 * ces jetons, surcharge pays/établissement) n'est jamais annulée au redémarrage.
 * Les surcharges pays/établissement existantes ne sont pas touchées : elles restent
 * prioritaires et D4 s'applique alors avec elles.
 */

const { orCrud, crudEquals } = require("./planningRbacCanonical");

const SCHOOL_ADMIN_ALIGNMENT_MARKER = "rbac-profils-01-s1-school-admin-alignment";
const SCHOOL_ADMIN_ALIGNMENT_UPDATED_BY = "bootstrap-rbac-profils-01-s1";

const SCHOOL_ADMIN_DELEGATION_ALIGNMENT = Object.freeze([
  Object.freeze({ moduleKey: "grades", crud: Object.freeze({ canCreate: true, canRead: false, canUpdate: false, canDelete: true }) }),
  Object.freeze({ moduleKey: "attendance", crud: Object.freeze({ canCreate: true, canRead: false, canUpdate: false, canDelete: true }) }),
  Object.freeze({ moduleKey: "subscriptions", crud: Object.freeze({ canCreate: false, canRead: true, canUpdate: false, canDelete: false }) }),
  Object.freeze({ moduleKey: "unpaid", crud: Object.freeze({ canCreate: false, canRead: true, canUpdate: false, canDelete: false }) }),
]);

const MARKER_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS rbac_bootstrap_markers (
  marker_key TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  details JSONB
)`;

async function markerApplied(repo) {
  if (typeof repo?.query !== "function") return false;
  await repo.query(MARKER_TABLE_SQL);
  const result = await repo.query("SELECT 1 FROM rbac_bootstrap_markers WHERE marker_key = $1", [
    SCHOOL_ADMIN_ALIGNMENT_MARKER,
  ]);
  return Boolean(result?.rows?.length ?? result?.rowCount);
}

async function writeMarker(repo, changed) {
  if (typeof repo?.query !== "function") return;
  await repo.query(
    `INSERT INTO rbac_bootstrap_markers (marker_key, details)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (marker_key) DO NOTHING`,
    [SCHOOL_ADMIN_ALIGNMENT_MARKER, JSON.stringify({ changed, updatedBy: SCHOOL_ADMIN_ALIGNMENT_UPDATED_BY })],
  );
}

/**
 * Ligne posée par l'amorçage (aucune décision humaine) : complétable.
 * Une ligne modifiée par un humain (identifiant Superadmin) est respectée telle
 * quelle : l'alignement n'annule jamais un retrait explicite. D4 refuse alors les
 * attributions concernées (refus documenté, pas de dérogation).
 */
function isMachineOwnedGrant(row) {
  const actor = String(row?.updatedBy ?? "").trim();
  return !actor || actor.startsWith("bootstrap") || actor === "nfc-roles-access-01-compat";
}

async function alignSchoolAdminGrants(store) {
  let changed = 0;
  const existing = await store.listGrantsForScope({
    roleKey: "SCHOOL_ADMIN",
    scopeType: "global",
    countryId: null,
    schoolId: null,
  });
  for (const grant of SCHOOL_ADMIN_DELEGATION_ALIGNMENT) {
    const current = existing.find((row) => row.moduleKey === grant.moduleKey);
    if (current && !isMachineOwnedGrant(current)) continue;
    // Module absent (cas non observé) : une écriture sans lecture n'a pas de sens.
    const next = current ? orCrud(current, grant.crud) : { ...grant.crud, canRead: true };
    if (current && crudEquals(current, next)) continue;
    await store.upsertGrant({
      roleKey: "SCHOOL_ADMIN",
      scopeType: "global",
      countryId: null,
      schoolId: null,
      moduleKey: grant.moduleKey,
      ...next,
      updatedBy: SCHOOL_ADMIN_ALIGNMENT_UPDATED_BY,
    });
    changed += 1;
  }
  return changed;
}

/**
 * PostgreSQL : appliqué une seule fois (marqueur posé après l'union).
 * Mémoire (aucun `query`) : appliqué à chaque démarrage, l'état ne persiste pas.
 */
async function reconcileSchoolAdminDelegationAlignment(store, repo) {
  if (await markerApplied(repo)) return 0;
  const changed = await alignSchoolAdminGrants(store);
  await writeMarker(repo, changed);
  return changed;
}

module.exports = {
  SCHOOL_ADMIN_ALIGNMENT_MARKER,
  SCHOOL_ADMIN_ALIGNMENT_UPDATED_BY,
  SCHOOL_ADMIN_DELEGATION_ALIGNMENT,
  reconcileSchoolAdminDelegationAlignment,
  isMachineOwnedGrant,
};
