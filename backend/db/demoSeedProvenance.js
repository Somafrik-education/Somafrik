"use strict";

/**
 * SECURITY-TENANT-01 / #1219 (P0) — provenance des écritures du seed démo.
 *
 * Deux tables additives :
 *   - demo_seed_schools        : établissements créés par un seed démo (marqueur dédié) ;
 *   - seed_account_provenance  : comptes `users` créés par un seed démo.
 *
 * Règles :
 *   - le marqueur n'est JAMAIS déduit du school_code et n'est JAMAIS posé sur un établissement
 *     ou un compte existant : il n'est écrit que pour une ligne insérée dans la même transaction
 *     par le seed (INSERT … ON CONFLICT DO NOTHING RETURNING id) ;
 *   - INSERT / UPDATE sur ces tables sont refusés par trigger hors d'une transaction de seed
 *     ayant posé `SET LOCAL somafrik.seed_writer = 'on'` (aucune API scolaire ne le pose) ;
 *     DELETE reste permis (ON DELETE CASCADE depuis schools / users) ;
 *   - un compte existant n'est jamais modifié : s'il porte la provenance seed, le même
 *     établissement (school_id IS NOT DISTINCT FROM, comptes plateforme compris) et le même
 *     rôle, il est réutilisé tel quel ; sinon le seed échoue (TENANT_SEED_USER_CODE_COLLISION)
 *     et sa transaction est annulée.
 *
 * Le DDL n'est pas ajouté au boot canonique : il n'est exécuté que paresseusement, dans une
 * transaction de seed explicitement autorisée (base jetable de démo / CI). La migration
 * additive correspondante est documentée, non activée :
 * docs/audit/security-tenant-01/1219/P0-FIX.md.
 */

const TENANT_SEED_USER_CODE_COLLISION = "TENANT_SEED_USER_CODE_COLLISION";
const TENANT_SEED_SCHOOL_NOT_DEMO = "TENANT_SEED_SCHOOL_NOT_DEMO";
const DEMO_SEED_LOCK_KEY = "somafrik:security-tenant-01:demo-seed";

const DEMO_SEED_PROVENANCE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS demo_seed_schools (
  school_id UUID PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS seed_account_provenance (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION somafrik_seed_provenance_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF COALESCE(current_setting('somafrik.seed_writer', true), '') <> 'on' THEN
    RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: % sur % hors transaction de seed démo', TG_OP, TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS trg_demo_seed_schools_write_guard ON demo_seed_schools;
CREATE TRIGGER trg_demo_seed_schools_write_guard
  BEFORE INSERT OR UPDATE ON demo_seed_schools
  FOR EACH ROW EXECUTE FUNCTION somafrik_seed_provenance_write_guard();

DROP TRIGGER IF EXISTS trg_seed_account_provenance_write_guard ON seed_account_provenance;
CREATE TRIGGER trg_seed_account_provenance_write_guard
  BEFORE INSERT OR UPDATE ON seed_account_provenance
  FOR EACH ROW EXECUTE FUNCTION somafrik_seed_provenance_write_guard();
`;

/**
 * Ouvre la portée d'écriture du seed dans la transaction courante : verrou consultatif
 * transactionnel (sérialise boot et CLI concurrents), DDL paresseux, GUC locale.
 * À appeler juste après BEGIN, sur le client de la transaction.
 */
async function openDemoSeedScope(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [DEMO_SEED_LOCK_KEY]);
  await client.query(DEMO_SEED_PROVENANCE_SCHEMA_SQL);
  await client.query("SELECT set_config('somafrik.seed_writer', 'on', true)");
}

async function firstRow(client, sql, params) {
  const result = await client.query(sql, params);
  return result.rows[0] ?? null;
}

function collisionError(message, code, details) {
  const error = new Error(`SECURITY-TENANT-01/#1219 : ${message}`);
  error.code = code;
  error.details = details;
  return error;
}

/**
 * Crée l'établissement du seed ou réutilise un établissement déjà marqué démo.
 * Un établissement existant non marqué (même code) n'est ni modifié ni marqué : refus.
 * `insertSql` doit être un INSERT … ON CONFLICT (school_code) DO NOTHING RETURNING id.
 */
async function insertOrReuseDemoSchool(client, { insertSql, params, schoolCode, source }) {
  const inserted = await firstRow(client, insertSql, params);
  if (inserted?.id) {
    await client.query("INSERT INTO demo_seed_schools (school_id, source) VALUES ($1, $2)", [inserted.id, source]);
    return { id: inserted.id, created: true };
  }
  const existing = await firstRow(
    client,
    `SELECT s.id, (d.school_id IS NOT NULL) AS is_demo
     FROM schools s LEFT JOIN demo_seed_schools d ON d.school_id = s.id
     WHERE s.school_code = $1
     FOR UPDATE OF s`,
    [schoolCode],
  );
  if (existing?.id && existing.is_demo) {
    return { id: existing.id, created: false };
  }
  throw collisionError(
    `schools.school_code=${JSON.stringify(String(schoolCode))} existe déjà et n'est pas un établissement de démonstration. ` +
      "Seed refusé : aucun marquage, aucune modification de l'établissement existant.",
    TENANT_SEED_SCHOOL_NOT_DEMO,
    { schoolCode },
  );
}

/** Lève si l'établissement n'est pas marqué démo. Ne marque jamais. */
async function assertDemoSchool(client, schoolId, context = "") {
  if (!schoolId) {
    throw collisionError(
      `établissement absent pour un compte rattaché à un établissement (${context}). ` +
        "Seed refusé : aucun compte établissement n'est créé sans établissement de démonstration.",
      TENANT_SEED_SCHOOL_NOT_DEMO,
      { context },
    );
  }
  const row = await firstRow(client, "SELECT 1 AS ok FROM demo_seed_schools WHERE school_id = $1", [schoolId]);
  if (!row) {
    throw collisionError(
      `l'établissement ${schoolId} n'est pas un établissement de démonstration (${context}). Seed refusé.`,
      TENANT_SEED_SCHOOL_NOT_DEMO,
      { schoolId, context },
    );
  }
}

const USER_COLUMNS = new Set([
  "school_id",
  "user_code",
  "first_name",
  "last_name",
  "email",
  "phone",
  "password_hash",
  "pin_hash",
  "role",
  "status",
  "last_login_at",
  "must_change_password",
]);

/**
 * Upsert sûr d'un compte du seed.
 *   - insertion si user_code libre, puis provenance ;
 *   - sinon : compte existant verrouillé, accepté UNIQUEMENT s'il porte la provenance seed, le même
 *     établissement (NULL compris) et le même rôle ; il n'est alors pas modifié (établissement,
 *     rôle, PIN, mot de passe, e-mail, téléphone et statut préservés) ;
 *   - toute autre situation lève TENANT_SEED_USER_CODE_COLLISION.
 * `platform: true` autorise school_id NULL (comptes plateforme) ; sinon l'établissement doit
 * être marqué démo.
 */
async function upsertSeedUser(client, values, { source, platform = false } = {}) {
  const columns = Object.keys(values);
  for (const column of columns) {
    if (!USER_COLUMNS.has(column)) throw new Error(`upsertSeedUser: colonne non autorisée ${column}`);
  }
  const userCode = String(values.user_code ?? "").trim();
  if (!userCode) throw new Error("upsertSeedUser: user_code obligatoire");
  const schoolId = values.school_id ?? null;
  if (platform) {
    if (schoolId !== null) {
      throw new Error(`upsertSeedUser: compte plateforme ${userCode} avec school_id`);
    }
  } else {
    await assertDemoSchool(client, schoolId, `users.user_code=${userCode}`);
  }

  // Lecture d'abord (sous le verrou consultatif du seed) : un compte existant n'est jamais
  // ré-inséré, ce qui évite aussi les effets de bord des triggers BEFORE INSERT (compteurs).
  const existing = await firstRow(
    client,
    `SELECT u.id, u.school_id, u.role, (p.user_id IS NOT NULL) AS seeded
     FROM users u LEFT JOIN seed_account_provenance p ON p.user_id = u.id
     WHERE u.user_code = $1
     FOR UPDATE OF u`,
    [userCode],
  );
  if (!existing) {
    const placeholders = columns.map((_, index) => `$${index + 1}`);
    const inserted = await firstRow(
      client,
      `INSERT INTO users (${columns.join(", ")}) VALUES (${placeholders.join(", ")})
       ON CONFLICT (user_code) DO NOTHING
       RETURNING id`,
      columns.map((column) => values[column]),
    );
    if (inserted?.id) {
      await client.query("INSERT INTO seed_account_provenance (user_id, source) VALUES ($1, $2)", [inserted.id, source]);
      return { id: inserted.id, created: true };
    }
    // Insertion concurrente hors verrou du seed (API) : jamais adoptée.
    throw collisionError(
      `users.user_code=${JSON.stringify(userCode)} créé concurremment hors du seed démo. Seed refusé.`,
      TENANT_SEED_USER_CODE_COLLISION,
      { userCode, reason: "concurrent_insert" },
    );
  }

  const sameSchool = String(existing.school_id ?? "") === String(schoolId ?? "");
  const sameRole = String(existing.role ?? "") === String(values.role ?? "");
  if (existing.seeded && sameSchool && sameRole) {
    return { id: existing.id, created: false };
  }
  throw collisionError(
    `users.user_code=${JSON.stringify(userCode)} existe déjà hors du seed démo ` +
      "(provenance, établissement ou rôle différent). Seed refusé : aucune modification du compte existant.",
    TENANT_SEED_USER_CODE_COLLISION,
    { userCode, reason: !existing.seeded ? "not_seed_account" : !sameSchool ? "school_mismatch" : "role_mismatch" },
  );
}

/** Prédicat SQL : le compte `alias` porte la provenance du seed démo. */
function seedProvenanceScopeSql(alias = "u") {
  return `EXISTS (SELECT 1 FROM seed_account_provenance sap WHERE sap.user_id = ${alias}.id)`;
}

module.exports = {
  DEMO_SEED_LOCK_KEY,
  DEMO_SEED_PROVENANCE_SCHEMA_SQL,
  TENANT_SEED_SCHOOL_NOT_DEMO,
  TENANT_SEED_USER_CODE_COLLISION,
  assertDemoSchool,
  insertOrReuseDemoSchool,
  openDemoSeedScope,
  seedProvenanceScopeSql,
  upsertSeedUser,
};
