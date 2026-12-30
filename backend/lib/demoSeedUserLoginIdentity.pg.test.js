"use strict";

/**
 * RED/GREEN — boot officiel PostgreSQL + seed démo.
 *
 * Reproduction P0 audit #748 :
 *   base neuve → init schéma → seed démo officiel → 23505 / uq_users_school_email
 *
 * Avant correctif : repo.init() lève PostgreSQL 23505 (contrainte uq_users_school_email).
 * Après correctif : boot + second boot sans violation, aucun doublon school_id+email.
 *
 * Hors périmètre : bootstrap-e2e-superadmin, backoffice_state, E2E métier.
 */

const assert = require("node:assert/strict");
const { Pool } = require("pg");
const { createPostgresRepository } = require("../db/repositoryFactory");
const { inventoryUsersLoginIdentityDuplicates } = require("./usersLoginIdentity");

const DATABASE_URL = String(process.env.DATABASE_URL ?? "").trim();
const IT_DATABASE = String(process.env.SOMAFRIK_DEMO_SEED_IT_DATABASE ?? "somafrik_demo_seed_uniqueness_it")
  .trim()
  .replace(/[^a-zA-Z0-9_]/g, "");
const SKIP_IT_DATABASE = String(
  process.env.SOMAFRIK_DEMO_SEED_SKIP_IT_DATABASE ?? "somafrik_demo_seed_skip_it",
)
  .trim()
  .replace(/[^a-zA-Z0-9_]/g, "");

function withDatabaseName(databaseUrl, databaseName) {
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

async function recreateIsolatedDatabase(databaseUrl, databaseName) {
  const maintenance = new Pool({ connectionString: withDatabaseName(databaseUrl, "postgres") });
  try {
    const existing = await maintenance.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName]);
    if (existing.rowCount) {
      await maintenance.query(
        `SELECT pg_terminate_backend(pid)
         FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [databaseName],
      );
      await maintenance.query(`DROP DATABASE ${databaseName}`);
    }
    await maintenance.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await maintenance.end();
  }
  return withDatabaseName(databaseUrl, databaseName);
}

async function inventoryUsers(connectionString) {
  const pool = new Pool({ connectionString });
  try {
    const inventoryState = await inventoryUsersLoginIdentityDuplicates({
      one: async (sql, params) => (await pool.query(sql, params)).rows[0] ?? null,
      all: async (sql, params) => (await pool.query(sql, params)).rows,
    });
    const rows = await pool.query(
      `SELECT s.school_code,
              u.role,
              lower(trim(u.email)) AS email_normalized,
              COUNT(*)::int AS count
       FROM users u
       LEFT JOIN schools s ON s.id = u.school_id
       WHERE u.email IS NOT NULL AND trim(u.email) <> ''
         AND COALESCE(u.status, 'active') NOT IN ('deleted', 'archived')
       GROUP BY s.school_code, u.role, lower(trim(u.email))
       ORDER BY s.school_code NULLS FIRST, u.role, email_normalized`,
    );
    return {
      duplicateGroups: Number(inventoryState.duplicateGroups ?? 0),
      inventory: rows.rows,
    };
  } finally {
    await pool.end();
  }
}

function isUsersSchoolEmailUniquenessViolation(error) {
  return (
    String(error?.code ?? "") === "23505" &&
    String(error?.constraint ?? "").includes("uq_users_school_email")
  );
}

const BOOTSTRAP_APPROVAL_KEYS = [
  "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET",
  "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER",
  "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID",
];

/**
 * #1219 (option 2 CTO) : le démarrage ne bootstrape une base vierge qu'avec une approbation
 * indépendante. Ce test approuve explicitement SA base jetable (endpoint exact, identifiant
 * système du cluster et OID lus avant le démarrage), comme un opérateur.
 */
async function approvedBootstrapEnv(connectionString) {
  const parsed = new URL(connectionString);
  const pool = new Pool({ connectionString });
  try {
    const { rows } = await pool.query(
      `SELECT current_database() AS database,
              (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,
              (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid`,
    );
    return {
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: `${parsed.hostname}:${parsed.port || "5432"}/${rows[0].database}`,
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: rows[0].system_identifier,
      SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: rows[0].database_oid,
    };
  } finally {
    await pool.end();
  }
}

async function bootOfficialSeed(connectionString, { allowNonUniquenessFailure = false } = {}) {
  const previousSkip = process.env.SOMAFRIK_SKIP_DEMO_SEED;
  const previousAuthorized = process.env.SOMAFRIK_DEMO_SEED_AUTHORIZED;
  const previousApproval = Object.fromEntries(BOOTSTRAP_APPROVAL_KEYS.map((key) => [key, process.env[key]]));
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "false";
  // #1219 : le seed PostgreSQL exige un consentement explicite ; ce test l'accorde
  // uniquement pour sa base jetable, puis restaure la valeur précédente.
  process.env.SOMAFRIK_DEMO_SEED_AUTHORIZED = "true";
  Object.assign(process.env, await approvedBootstrapEnv(connectionString));
  const repo = createPostgresRepository(connectionString);
  try {
    await repo.init();
    return { ok: true };
  } catch (error) {
    if (isUsersSchoolEmailUniquenessViolation(error)) {
      throw error;
    }
    if (!allowNonUniquenessFailure) {
      throw error;
    }
    return {
      ok: false,
      code: error.code ?? null,
      message: error.message,
    };
  } finally {
    await repo.close();
    if (previousSkip === undefined) {
      delete process.env.SOMAFRIK_SKIP_DEMO_SEED;
    } else {
      process.env.SOMAFRIK_SKIP_DEMO_SEED = previousSkip;
    }
    if (previousAuthorized === undefined) {
      delete process.env.SOMAFRIK_DEMO_SEED_AUTHORIZED;
    } else {
      process.env.SOMAFRIK_DEMO_SEED_AUTHORIZED = previousAuthorized;
    }
    for (const [key, value] of Object.entries(previousApproval)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function bootSkipSeed(connectionString) {
  const previousSkip = process.env.SOMAFRIK_SKIP_DEMO_SEED;
  process.env.SOMAFRIK_SKIP_DEMO_SEED = "true";
  const repo = createPostgresRepository(connectionString);
  try {
    await repo.init();
  } finally {
    await repo.close();
    if (previousSkip === undefined) {
      delete process.env.SOMAFRIK_SKIP_DEMO_SEED;
    } else {
      process.env.SOMAFRIK_SKIP_DEMO_SEED = previousSkip;
    }
  }
}

async function main() {
  if (!DATABASE_URL) {
    console.log("demoSeedUserLoginIdentity.pg.test.js: SKIP (DATABASE_URL absent)");
    return;
  }

  const isolatedUrl = await recreateIsolatedDatabase(DATABASE_URL, IT_DATABASE);
  const firstBoot = await bootOfficialSeed(isolatedUrl);
  assert.equal(firstBoot.ok, true, "premier boot officiel seed démo");

  const first = await inventoryUsers(isolatedUrl);
  assert.equal(first.duplicateGroups, 0, "aucun doublon school_id + email après seed officiel");
  assert.ok(first.inventory.length > 0, "le seed officiel doit créer des comptes users");
  assert.ok(
    first.inventory.some((row) => row.role === "PARENT" && row.email_normalized === "parent.dupont@example.com"),
    "le parent démo conserve parent.dupont@example.com",
  );
  assert.ok(
    first.inventory.some((row) => row.role === "STUDENT" && row.email_normalized === "jean.dupont@example.com"),
    "l'élève démo conserve jean.dupont@example.com",
  );
  assert.equal(
    first.inventory.filter((row) => row.email_normalized === "parent.dupont@example.com").length,
    1,
    "parent.dupont@example.com n'est porté que par un compte",
  );

  const secondBoot = await bootOfficialSeed(isolatedUrl, { allowNonUniquenessFailure: true });
  if (!secondBoot.ok) {
    assert.notEqual(secondBoot.code, "23505", "second boot : pas de 23505 users");
    console.log("second boot anomalie hors unicité users (laissée intacte)", {
      code: secondBoot.code,
      message: secondBoot.message,
    });
  }
  const second = await inventoryUsers(isolatedUrl);
  assert.equal(second.duplicateGroups, 0, "second boot : aucun doublon school_id + email");
  assert.equal(second.inventory.length, first.inventory.length, "second boot : pas de users supplémentaires");

  const skipUrl = await recreateIsolatedDatabase(DATABASE_URL, SKIP_IT_DATABASE);
  await bootSkipSeed(skipUrl);
  const skipped = await inventoryUsers(skipUrl);
  assert.equal(skipped.duplicateGroups, 0, "skip-demo-seed : aucun doublon");
  assert.equal(
    skipped.inventory.some((row) => row.email_normalized === "parent.dupont@example.com"),
    false,
    "skip-demo-seed : le parent démo n'est pas créé",
  );

  console.log("demoSeedUserLoginIdentity.pg.test.js OK");
  console.log(
    JSON.stringify(
      {
        officialUsers: first.inventory.length,
        secondBootUsers: second.inventory.length,
        skipDemoUsers: skipped.inventory.length,
        inventory: first.inventory,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error("demoSeedUserLoginIdentity.pg.test.js FAIL");
  console.error({
    code: error.code,
    constraint: error.constraint,
    detail: error.detail,
    message: error.message,
  });
  process.exit(1);
});
