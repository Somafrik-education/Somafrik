"use strict";

const fs = require("node:fs");
const path = require("node:path");

const USER_ROLES_PRELOCK_SCHEMA_SQL = [
  fs.readFileSync(path.join(__dirname, "migrations/20260820_user_roles_canonical.sql"), "utf8"),
  fs.readFileSync(path.join(__dirname, "migrations/20260821_permanent_student_identifiers.sql"), "utf8"),
  fs.readFileSync(path.join(__dirname, "migrations/20260822_school_login_code.sql"), "utf8"),
  // Schéma + triggers uniquement. Le backfill legacy est opt-in :
  // migrations/20260824_student_canonical_identifier_backfill.sql
  fs.readFileSync(path.join(__dirname, "migrations/20260823_student_canonical_identifier.sql"), "utf8"),
  // Compteur login_code établissement : (country_id, year) global.
  // Backfill rewrite opt-in : 20260825_school_login_code_seq_backfill.sql (jamais au boot).
  fs.readFileSync(path.join(__dirname, "migrations/20260825_school_login_code_country_year.sql"), "utf8"),
  // Les suffixes d'unicité du short_code restent internes ; les initiales publiques
  // conservent le segment métier tout en permettant un override sémantique contrôlé.
  fs.readFileSync(path.join(__dirname, "migrations/20260902_school_login_code_public_initials.sql"), "utf8"),
  fs.readFileSync(path.join(__dirname, "migrations/20260906_business_profile_exclusivity.sql"), "utf8"),
  fs.readFileSync(path.join(__dirname, "migrations/20260907_student_user_id.sql"), "utf8"),
  fs.readFileSync(path.join(__dirname, "migrations/20260908_student_role_lock.sql"), "utf8"),
].join("\n");

const STUDENT_ROLE_LOCK_TRIGGER_SQL = fs.readFileSync(
  path.join(__dirname, "migrations/20260909_student_role_lock_trigger.sql"),
  "utf8",
);

const USER_ROLES_SCHEMA_SQL = [USER_ROLES_PRELOCK_SCHEMA_SQL, STUDENT_ROLE_LOCK_TRIGGER_SQL].join("\n");

/**
 * RBAC-PROFILS-01 / S3 — index partiel des affectations actives par clé canonique (garde
 * d'archivage). Exécuté au démarrage APRÈS NORMALIZE_ROLE_CODE_FUNCTION_SQL et la création
 * de user_roles ; volontairement hors USER_ROLES_SCHEMA_SQL (bancs sans la fonction).
 */
const USER_ROLES_ACTIVE_NORMALIZED_KEY_INDEX_SQL = fs.readFileSync(
  path.join(__dirname, "migrations/20261230_user_roles_active_normalized_key_index.sql"),
  "utf8",
);

const USER_ROLES_MIGRATION_AMBIGUOUS = "USER_ROLES_MIGRATION_AMBIGUOUS";

const KNOWN_ROLE_KEYS_SQL = `
  'SUPER_ADMIN', 'COUNTRY_ADMIN', 'SCHOOL_ADMIN', 'PROVISEUR', 'PRINCIPAL',
  'PREFET_ETUDES', 'TEACHER', 'SECRETARY', 'ACCOUNTANT', 'PARENT', 'STUDENT', 'SUPERVISOR'
`;

const KNOWN_ROLE_LABELS_SQL = `
  'SUPER ADMINISTRATEUR SOMAFRIK', 'SUPER ADMINISTRATEUR OKAFRIK',
  'ADMIN PAYS', 'ADMIN SCHOOL', 'PROVISEUR', 'DIRECTEUR',
  'PRÉFET DES ÉTUDES', 'PREFET DES ETUDES',
  'ENSEIGNANT', 'SECRÉTAIRE', 'SECRETAIRE', 'COMPTABLE',
  'PARENT', 'ÉLÈVE / ÉTUDIANT', 'ELEVE / ETUDIANT', 'SURVEILLANT'
`;

/**
 * Équivalent SQL de normalizeRoleCode() :
 * trim, lowercase, NFD, suppression des diacritiques, non alphanumériques → `_`, trim `_`.
 * Indépendant de l'extension unaccent.
 */
const NORMALIZE_ROLE_CODE_FUNCTION_SQL = `
CREATE OR REPLACE FUNCTION somafrik_normalize_role_code(src text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path TO pg_catalog, public, pg_temp
AS $$
  SELECT CASE
    WHEN src IS NULL OR btrim(src) = '' THEN ''
    ELSE regexp_replace(
      regexp_replace(
        regexp_replace(
          normalize(lower(btrim(src)), NFD),
          '[' || chr(768) || '-' || chr(879) || ']',
          '',
          'g'
        ),
        '[^a-z0-9]+',
        '_',
        'g'
      ),
      '^_+|_+$',
      '',
      'g'
    )
  END;
$$;
`;

function staticLabelMapSql(legacyExpr) {
  const value = `upper(btrim(${legacyExpr}))`;
  return `
    WHEN ${value} = 'SUPER ADMINISTRATEUR SOMAFRIK' THEN 'SUPER_ADMIN'
    WHEN ${value} = 'SUPER ADMINISTRATEUR OKAFRIK' THEN 'SUPER_ADMIN'
    WHEN ${value} = 'ADMIN PAYS' THEN 'COUNTRY_ADMIN'
    WHEN ${value} = 'ADMIN SCHOOL' THEN 'SCHOOL_ADMIN'
    WHEN ${value} = 'PROVISEUR' THEN 'PROVISEUR'
    WHEN ${value} = 'DIRECTEUR' THEN 'PRINCIPAL'
    WHEN ${value} = 'PRÉFET DES ÉTUDES' THEN 'PREFET_ETUDES'
    WHEN ${value} = 'PREFET DES ETUDES' THEN 'PREFET_ETUDES'
    WHEN ${value} = 'ENSEIGNANT' THEN 'TEACHER'
    WHEN ${value} = 'SECRÉTAIRE' THEN 'SECRETARY'
    WHEN ${value} = 'SECRETAIRE' THEN 'SECRETARY'
    WHEN ${value} = 'COMPTABLE' THEN 'ACCOUNTANT'
    WHEN ${value} = 'PARENT' THEN 'PARENT'
    WHEN ${value} = 'ÉLÈVE / ÉTUDIANT' THEN 'STUDENT'
    WHEN ${value} = 'ELEVE / ETUDIANT' THEN 'STUDENT'
    WHEN ${value} = 'SURVEILLANT' THEN 'SUPERVISOR'
`;
}

function isStaticKnownRoleSql(expr) {
  return `(
    upper(btrim(${expr})) IN (${KNOWN_ROLE_KEYS_SQL})
    OR upper(btrim(${expr})) IN (${KNOWN_ROLE_LABELS_SQL})
  )`;
}

function catalogUniqueMatchSql(legacyExpr, schoolIdExpr = "u.school_id") {
  return `(
    ${schoolIdExpr} IS NOT NULL
    AND (
      SELECT COUNT(*)::int
      FROM establishment_roles er
      WHERE lower(btrim(er.status)) = 'active'
        AND lower(btrim(er.scope)) = 'school'
        AND (
          somafrik_normalize_role_code(er.role_code) = somafrik_normalize_role_code(${legacyExpr})
          OR somafrik_normalize_role_code(er.role_name) = somafrik_normalize_role_code(${legacyExpr})
        )
    ) = 1
  )`;
}

/**
 * RBAC-PROFILS-01 / S3 — rôle hérité désignant UNIQUEMENT des entrées archivées du catalogue
 * (aucune entrée active équivalente, quelle que soit sa portée). Ce n'est pas un rôle inconnu :
 * le démarrage n'est pas bloqué, et aucun backfill ne le recrée (sa clé résolue est NULL ;
 * le moteur de droits l'écarte). Une ambiguïté réelle (entrée active non unique ou d'une autre
 * portée) reste refusée par l'inventaire.
 */
function catalogArchivedOnlyMatchSql(legacyExpr) {
  return `(
    EXISTS (
      SELECT 1
      FROM establishment_roles er
      WHERE lower(btrim(er.status)) <> 'active'
        AND (
          somafrik_normalize_role_code(er.role_code) = somafrik_normalize_role_code(${legacyExpr})
          OR somafrik_normalize_role_code(er.role_name) = somafrik_normalize_role_code(${legacyExpr})
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM establishment_roles er
      WHERE lower(btrim(er.status)) = 'active'
        AND (
          somafrik_normalize_role_code(er.role_code) = somafrik_normalize_role_code(${legacyExpr})
          OR somafrik_normalize_role_code(er.role_name) = somafrik_normalize_role_code(${legacyExpr})
        )
    )
  )`;
}

function catalogRoleCodeSql(legacyExpr, schoolIdExpr = "u.school_id") {
  return `(
    CASE
      WHEN ${schoolIdExpr} IS NULL THEN NULL
      ELSE (
        SELECT MIN(er.role_code)
        FROM establishment_roles er
        WHERE lower(btrim(er.status)) = 'active'
          AND lower(btrim(er.scope)) = 'school'
          AND (
            somafrik_normalize_role_code(er.role_code) = somafrik_normalize_role_code(${legacyExpr})
            OR somafrik_normalize_role_code(er.role_name) = somafrik_normalize_role_code(${legacyExpr})
          )
      )
    END
  )`;
}

/** Nom canonique au catalogue de chaque rôle natif (miroir de canonicalSystemRoles). */
const NATIVE_ROLE_CATALOG_NAMES = Object.freeze({
  SUPER_ADMIN: "Super Administrateur Somafrik",
  COUNTRY_ADMIN: "Admin Pays",
  SCHOOL_ADMIN: "Admin School",
  PROVISEUR: "Proviseur",
  PREFET_ETUDES: "Préfet des études",
  PRINCIPAL: "Directeur",
  SECRETARY: "Secrétaire",
  TEACHER: "Enseignant",
  PARENT: "Parent",
  STUDENT: "Élève / Étudiant",
  ACCOUNTANT: "Comptable",
  SUPERVISOR: "Surveillant",
});
const PROTECTED_ROLE_KEYS_SQL = "'SUPER_ADMIN', 'COUNTRY_ADMIN', 'SCHOOL_ADMIN'";

/**
 * RBAC-PROFILS-01 / S3 (S3-FIX-03) — vrai si la clé résolue désigne au catalogue uniquement
 * des entrées archivées (par sa clé ou, pour un rôle natif, par son nom canonique). Les rôles
 * système protégés ne sont jamais archivables : jamais concernés.
 */
function catalogArchivedRoleKeySql(keyExpr) {
  const nameCase = `CASE ${keyExpr} ${Object.entries(NATIVE_ROLE_CATALOG_NAMES)
    .map(([key, name]) => `WHEN '${key}' THEN '${name.replace(/'/g, "''")}'`)
    .join(" ")} END`;
  const wanted = `somafrik_normalize_role_code(${keyExpr}), somafrik_normalize_role_code(${nameCase})`;
  const designates = `(somafrik_normalize_role_code(er.role_code) IN (${wanted})
          OR somafrik_normalize_role_code(er.role_name) IN (${wanted}))`;
  return `(
    ${keyExpr} NOT IN (${PROTECTED_ROLE_KEYS_SQL})
    AND EXISTS (SELECT 1 FROM establishment_roles er WHERE lower(btrim(er.status)) <> 'active' AND ${designates})
    AND NOT EXISTS (SELECT 1 FROM establishment_roles er WHERE lower(btrim(er.status)) = 'active' AND ${designates})
  )`;
}

/**
 * Clé canonique d'un rôle hérité (users.role, secondaryRoles). S3-FIX-03 : catalogue présent,
 * une clé désignant seulement des entrées archivées (rôle natif compris, résolu avant le
 * catalogue) devient NULL : aucun backfill, aucun seed ne recrée une affectation archivée.
 */
function mapLegacyRoleKeySql(legacyExpr, catalogAvailable) {
  const catalogElse = catalogAvailable ? catalogRoleCodeSql(legacyExpr) : "NULL";
  const resolved = `CASE
    WHEN upper(btrim(${legacyExpr})) IN (${KNOWN_ROLE_KEYS_SQL}) THEN upper(btrim(${legacyExpr}))
    ${staticLabelMapSql(legacyExpr)}
    ELSE ${catalogElse}
  END`;
  if (!catalogAvailable) return resolved;
  return `(
    SELECT CASE WHEN legacy_map.role_key IS NOT NULL AND ${catalogArchivedRoleKeySql("legacy_map.role_key")} THEN NULL
                ELSE legacy_map.role_key END
    FROM (SELECT (${resolved}) AS role_key) AS legacy_map
  )`;
}

function inventoryUnknownUsersRoleSql(catalogAvailable) {
  const catalogOk = catalogAvailable
    ? `AND NOT ${catalogUniqueMatchSql("u.role")}\n  AND NOT ${catalogArchivedOnlyMatchSql("u.role")}`
    : "";
  return `
SELECT u.id::text AS user_id, u.user_code, u.role
FROM users u
WHERE u.role IS NOT NULL
  AND btrim(u.role) <> ''
  AND NOT ${isStaticKnownRoleSql("u.role")}
  ${catalogOk}
ORDER BY u.user_code
LIMIT 50
`;
}

function inventoryUnknownSecondaryRolesSql(catalogAvailable) {
  const catalogOk = catalogAvailable
    ? `AND NOT ${catalogUniqueMatchSql("elem")}\n  AND NOT ${catalogArchivedOnlyMatchSql("elem")}`
    : "";
  return `
SELECT u.id::text AS user_id, u.user_code, elem AS secondary_role
FROM users u
CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE
    WHEN jsonb_typeof(COALESCE(u.profile_payload, '{}'::jsonb)->'secondaryRoles') = 'array'
      THEN u.profile_payload->'secondaryRoles'
    ELSE '[]'::jsonb
  END
) AS elem
WHERE btrim(elem) <> ''
  AND NOT ${isStaticKnownRoleSql("elem")}
  ${catalogOk}
ORDER BY u.user_code
LIMIT 50
`;
}

function linkedActiveStudentExistsSql(userIdExpr) {
  return `EXISTS (
    SELECT 1
    FROM students st
    WHERE NULLIF(to_jsonb(st)->>'user_id', '') = (${userIdExpr})::text
      AND COALESCE(NULLIF(to_jsonb(st)->>'status', ''), 'active')
        NOT IN ('inactive', 'deleted', 'archived', 'closed', 'transferred')
  )`;
}

function deterministicUserRolePredicateSql(mappedRole) {
  return `
  (${mappedRole}) IS NOT NULL
  AND (
    (${mappedRole}) = 'STUDENT'
    OR NOT ${linkedActiveStudentExistsSql("u.id")}
  )`;
}

/**
 * SEC-RBAC-REVOKE-01 — `user_roles` est la source de vérité des attributions.
 * Une ligne révoquée pour (utilisateur, établissement, rôle) est une décision
 * explicite : aucun chemin de boot ne la renverse à partir des données
 * héritées (`users.role`, `profile_payload.secondaryRoles`). Seul un nouvel
 * octroi via l'API (grantUserRole) peut réactiver ce rôle.
 * Les index uniques ne portent que sur les lignes actives : sans ce prédicat,
 * `ON CONFLICT DO NOTHING` ne voit pas la révocation.
 */
function notExplicitlyRevokedSql(userIdExpr, schoolIdExpr, roleKeyExpr) {
  return `NOT EXISTS (
    SELECT 1
    FROM user_roles ur_revoked
    WHERE ur_revoked.user_id = ${userIdExpr}
      AND ur_revoked.school_id IS NOT DISTINCT FROM ${schoolIdExpr}
      AND upper(ur_revoked.role_key) = upper(${roleKeyExpr})
      AND ur_revoked.status = 'revoked'
  )`;
}

function backfillFromUsersRoleSql(catalogAvailable) {
  const mappedRole = mapLegacyRoleKeySql("u.role", catalogAvailable);
  return `
INSERT INTO user_roles (user_id, school_id, role_key, granted_at, status)
SELECT
  u.id,
  u.school_id,
  ${mappedRole},
  COALESCE(u.created_at, NOW()),
  'active'
FROM users u
WHERE u.role IS NOT NULL AND btrim(u.role) <> ''
  AND (${mappedRole}) IS NOT NULL
  AND (
    (${mappedRole}) = 'STUDENT'
    OR NOT ${linkedActiveStudentExistsSql("u.id")}
  )
  AND ${notExplicitlyRevokedSql("u.id", "u.school_id", `(${mappedRole})`)}
ON CONFLICT DO NOTHING
`;
}

/**
 * Seed / bootstrap : écrit uniquement les rôles déterministes.
 * Un libellé non canonique (ex. rôle démo sans correspondance catalogue) est ignoré,
 * jamais deviné. school_id = users.school_id (NULL pour un rôle plateforme).
 */
function seedDeterministicUserRolesSql(catalogAvailable, { scopeSql = null } = {}) {
  const mappedRole = mapLegacyRoleKeySql("u.role", catalogAvailable);
  // #1219 : le seed démo borne l'écriture aux comptes dont il est la source (provenance).
  const scope = scopeSql ? `\n  AND ${scopeSql}` : "";
  return `
INSERT INTO user_roles (user_id, school_id, role_key, granted_at, status)
SELECT
  u.id,
  u.school_id,
  ${mappedRole},
  COALESCE(u.created_at, NOW()),
  'active'
FROM users u
WHERE u.role IS NOT NULL AND btrim(u.role) <> ''
  AND ${deterministicUserRolePredicateSql(mappedRole)}
  AND ${notExplicitlyRevokedSql("u.id", "u.school_id", `(${mappedRole})`)}${scope}
ON CONFLICT DO NOTHING
`;
}

function missingMappedUserRolesSql(catalogAvailable, { scopeSql = null } = {}) {
  const mappedRole = mapLegacyRoleKeySql("u.role", catalogAvailable);
  const scope = scopeSql ? `\n  AND ${scopeSql}` : "";
  return `
SELECT u.id::text AS user_id, u.user_code, u.role, (${mappedRole}) AS role_key
FROM users u
WHERE u.role IS NOT NULL AND btrim(u.role) <> ''
  AND ${deterministicUserRolePredicateSql(mappedRole)}
  AND NOT EXISTS (
    SELECT 1
    FROM user_roles ur
    WHERE ur.user_id = u.id
      AND ur.role_key = (${mappedRole})
      AND ur.status = 'active'
      AND ur.revoked_at IS NULL
      AND ur.school_id IS NOT DISTINCT FROM u.school_id
  )
  -- Un rôle explicitement révoqué n'est pas « manquant » : le boot ne doit ni
  -- le recréer ni échouer à cause de lui.
  AND ${notExplicitlyRevokedSql("u.id", "u.school_id", `(${mappedRole})`)}${scope}
ORDER BY u.user_code
LIMIT 50
`;
}

function backfillFromSecondaryRolesSql(catalogAvailable) {
  const mappedRole = mapLegacyRoleKeySql("elem", catalogAvailable);
  return `
INSERT INTO user_roles (user_id, school_id, role_key, granted_at, status)
SELECT
  u.id,
  u.school_id,
  ${mappedRole},
  COALESCE(u.created_at, NOW()),
  'active'
FROM users u
CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE
    WHEN jsonb_typeof(COALESCE(u.profile_payload, '{}'::jsonb)->'secondaryRoles') = 'array'
      THEN u.profile_payload->'secondaryRoles'
    ELSE '[]'::jsonb
  END
) AS elem
WHERE btrim(elem) <> ''
  AND (${mappedRole}) IS NOT NULL
  AND (
    (${mappedRole}) = 'STUDENT'
    OR NOT ${linkedActiveStudentExistsSql("u.id")}
  )
  AND ${notExplicitlyRevokedSql("u.id", "u.school_id", `(${mappedRole})`)}
ON CONFLICT DO NOTHING
`;
}

const INVENTORY_UNKNOWN_USERS_ROLE_SQL = inventoryUnknownUsersRoleSql(false);
const INVENTORY_UNKNOWN_SECONDARY_ROLES_SQL = inventoryUnknownSecondaryRolesSql(false);
const BACKFILL_FROM_USERS_ROLE_SQL = backfillFromUsersRoleSql(false);
const BACKFILL_FROM_SECONDARY_ROLES_SQL = backfillFromSecondaryRolesSql(false);

module.exports = {
  USER_ROLES_ACTIVE_NORMALIZED_KEY_INDEX_SQL,
  USER_ROLES_PRELOCK_SCHEMA_SQL,
  STUDENT_ROLE_LOCK_TRIGGER_SQL,
  USER_ROLES_SCHEMA_SQL,
  USER_ROLES_MIGRATION_AMBIGUOUS,
  KNOWN_ROLE_KEYS_SQL,
  KNOWN_ROLE_LABELS_SQL,
  NORMALIZE_ROLE_CODE_FUNCTION_SQL,
  INVENTORY_UNKNOWN_USERS_ROLE_SQL,
  INVENTORY_UNKNOWN_SECONDARY_ROLES_SQL,
  BACKFILL_FROM_USERS_ROLE_SQL,
  BACKFILL_FROM_SECONDARY_ROLES_SQL,
  isStaticKnownRoleSql,
  catalogUniqueMatchSql,
  catalogRoleCodeSql,
  inventoryUnknownUsersRoleSql,
  inventoryUnknownSecondaryRolesSql,
  linkedActiveStudentExistsSql,
  backfillFromUsersRoleSql,
  backfillFromSecondaryRolesSql,
  seedDeterministicUserRolesSql,
  missingMappedUserRolesSql,
  notExplicitlyRevokedSql,
};
