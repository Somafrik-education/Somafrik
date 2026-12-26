"use strict";

/**
 * RBAC-PROFILS-01 / S1 — support des tests unitaires en mémoire.
 *
 * Le contrôle D4 (delegationGuard) refuse toute délégation lorsque les droits de
 * l'acteur ne peuvent pas être établis : rôles actifs relus dans user_roles et
 * moteur RBAC canonique. Un store mémoire isolé n'a ni l'un ni l'autre.
 * Ce module fournit le moteur canonique (FallbackRepository, matrice amorcée
 * comme au démarrage, sans données de démonstration) et inscrit les rôles des
 * acteurs dans user_roles, comme en production. Il n'assouplit rien : un acteur
 * non inscrit reste refusé.
 */

let rootPromise = null;

function getDelegationRootRepository() {
  if (!rootPromise) {
    rootPromise = (async () => {
      const previous = process.env.SOMAFRIK_SKIP_DEMO_SEED;
      process.env.SOMAFRIK_SKIP_DEMO_SEED = "1";
      try {
        const { FallbackRepository } = require("../db/fallbackRepository");
        const repo = new FallbackRepository();
        if (typeof repo.init === "function") await repo.init();
        return repo;
      } finally {
        if (previous === undefined) delete process.env.SOMAFRIK_SKIP_DEMO_SEED;
        else process.env.SOMAFRIK_SKIP_DEMO_SEED = previous;
      }
    })();
  }
  return rootPromise;
}

/**
 * Rattache le moteur canonique au store et inscrit les rôles actifs des acteurs.
 * @param {object} store createClientsMemoryStore(...)
 * @param {Array<{userId: string, roleKey: string, schoolId?: string|null}>} actors
 */
async function attachDelegationActors(store, actors = []) {
  return seedDelegationActors(store, await getDelegationRootRepository(), actors);
}

/** Variante synchrone, `root` obtenu au préalable (hook `before`). */
function seedDelegationActors(store, root, actors = []) {
  if (!root) throw new Error("seedDelegationActors : moteur RBAC canonique absent");
  if (!store.rootRepository) store.rootRepository = root;
  for (const actor of actors) {
    store._tables.userRoles.push({
      id: `delegation-actor-${actor.userId}-${actor.roleKey}-${actor.schoolId ?? "platform"}`,
      user_id: String(actor.userId),
      school_id: actor.schoolId ?? null,
      role_key: actor.roleKey,
      status: "active",
      revoked_at: null,
      granted_at: new Date(0).toISOString(),
    });
  }
  return store;
}

module.exports = { getDelegationRootRepository, attachDelegationActors, seedDelegationActors };
