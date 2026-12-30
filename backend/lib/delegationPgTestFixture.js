"use strict";

/**
 * RBAC-PROFILS-01 / S1 — fixture PostgreSQL commune aux tests d'intégration qui
 * attribuent, retirent ou provisionnent des rôles.
 *
 * La règle D4 (delegationGuard) relit, dans la transaction de l'écriture, les rôles
 * vivants de l'acteur (`user_roles`) et la matrice canonique (catalogue
 * `establishment_roles`, `role_module_permissions`). Un acteur inséré directement
 * dans `users`, sans ces données, est refusé en fail-closed — comme en production.
 * Cette fixture installe donc le schéma et la matrice canoniques (même amorçage que
 * le serveur) et donne à chaque acteur son rôle vivant. Elle n'accorde aucun droit
 * hors de la matrice canonique et ne modifie aucune assertion des tests.
 */

const { ESTABLISHMENT_ROLES_SCHEMA_SQL } = require("../db/establishmentRolesSchema");
const { FUNCTIONAL_RBAC_SCHEMA_SQL } = require("../db/functionalRbacSchema");
const { createEstablishmentRolesPgStore } = require("../db/establishmentRolesPgStore");
const { ensureFunctionalRbacBootstrap } = require("./functionalRbacService");

function poolRepository(pool) {
  const repo = {
    query: (sql, params) => pool.query(sql, params),
    one: async (sql, params) => (await pool.query(sql, params)).rows[0] ?? null,
    all: async (sql, params) => (await pool.query(sql, params)).rows,
  };
  repo.getEstablishmentRolesStore = () => createEstablishmentRolesPgStore(repo);
  return repo;
}

/** Schéma + matrice canoniques (idempotent, rejouable). */
async function installCanonicalRbac(pool) {
  await pool.query(ESTABLISHMENT_ROLES_SCHEMA_SQL);
  await pool.query(FUNCTIONAL_RBAC_SCHEMA_SQL);
  await ensureFunctionalRbacBootstrap(poolRepository(pool));
}

/**
 * Rôle vivant de chaque acteur : `{ userId, roleKey, schoolId }` (schoolId null pour
 * un rôle plateforme). Idempotent.
 */
async function grantLiveActorRoles(pool, actors) {
  for (const actor of actors) {
    await pool.query(
      `INSERT INTO user_roles (user_id, role_key, school_id, status)
       SELECT $1::uuid, $2::text, $3::uuid, 'active'
       WHERE NOT EXISTS (
         SELECT 1 FROM user_roles
         WHERE user_id = $1::uuid AND role_key = $2::text AND status = 'active' AND revoked_at IS NULL
       )`,
      [actor.userId, actor.roleKey, actor.schoolId ?? null],
    );
  }
}

/**
 * Compte acteur réel (une session porte toujours l'identifiant d'un compte) avec
 * son rôle vivant. `schoolId` null pour un rôle plateforme. Renvoie l'id.
 */
async function createLiveActor(pool, { userCode, email, roleLabel, roleKey, schoolId = null, profilePayload = null }) {
  const inserted = await pool.query(
    `INSERT INTO users (school_id, user_code, first_name, last_name, email, role, status, profile_payload)
     VALUES ($1::uuid, $2::text, 'Acteur', $2::text, $3::text, $4::text, 'active', $5::jsonb)
     RETURNING id`,
    [schoolId, userCode, email, roleLabel, JSON.stringify(profilePayload ?? {})],
  );
  const userId = inserted.rows[0].id;
  await grantLiveActorRoles(pool, [{ userId, roleKey, schoolId }]);
  return userId;
}

async function prepareDelegationPgFixture(pool, actors = []) {
  await installCanonicalRbac(pool);
  await grantLiveActorRoles(pool, actors);
}

module.exports = { installCanonicalRbac, grantLiveActorRoles, createLiveActor, prepareDelegationPgFixture };
