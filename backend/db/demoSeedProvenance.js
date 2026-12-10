"use strict";

/**
 * SECURITY-TENANT-01 / #1219 (P0) — provenance des écritures du seed démo.
 *
 * Trois tables additives :
 *   - demo_seed_database       : marqueur persistant de propriété démo de la BASE (une ligne,
 *                                liée à l'identifiant système du cluster, au nom et à l'oid) ;
 *   - demo_seed_schools        : établissements créés par un seed démo ;
 *   - seed_account_provenance  : comptes `users` créés par un seed démo.
 *
 * Règles :
 *   - le marqueur de base n'est posé QUE par le bootstrap non destructif d'une base vierge
 *     (aucun établissement, aucun compte) explicitement autorisé ; une base non vierge sans
 *     marqueur n'est jamais qualifiée : aucun DDL, aucune écriture ;
 *   - les marqueurs d'établissement et de compte ne sont jamais déduits du school_code ni posés
 *     sur une ligne existante : uniquement pour une ligne insérée par le seed dans la même
 *     transaction (INSERT … ON CONFLICT DO NOTHING RETURNING id) ;
 *   - INSERT / UPDATE sur ces tables sont refusés par trigger sauf dans une transaction qui détient
 *     le verrou consultatif du seed ET a posé la GUC locale du seed (openDemoSeedScope) ;
 *     DELETE reste permis (ON DELETE CASCADE, purge du reset) ;
 *   - un compte existant n'est jamais modifié : s'il porte la provenance seed, le même
 *     établissement (school_id IS NOT DISTINCT FROM, comptes plateforme compris) et le même
 *     rôle, il est réutilisé tel quel ; sinon le seed échoue (TENANT_SEED_USER_CODE_COLLISION)
 *     et sa transaction est annulée ; un compte plateforme n'admet que SUPER_ADMIN / COUNTRY_ADMIN ;
 *   - le canal reset (purge) exige la base marquée, l'identité du marqueur égale à l'identité
 *     courante et à l'identité approuvée, vérifiées dans la transaction avant la purge.
 *
 * Le DDL n'est pas ajouté au boot canonique ni à un runner de migration : migration additive
 * documentée, NON activée (docs/audit/security-tenant-01/1219/P0-FIX.md § 3).
 */

const TENANT_SEED_USER_CODE_COLLISION = "TENANT_SEED_USER_CODE_COLLISION";
const TENANT_SEED_SCHOOL_NOT_DEMO = "TENANT_SEED_SCHOOL_NOT_DEMO";
const TENANT_SEED_PLATFORM_ROLE_REFUSED = "TENANT_SEED_PLATFORM_ROLE_REFUSED";
const DEMO_DATABASE_NOT_DEMO = "DEMO_DATABASE_NOT_DEMO";
const DEMO_SEED_SCHEMA_INVALID = "DEMO_SEED_SCHEMA_INVALID";
const DEMO_RESET_TARGET_REFUSED = "DEMO_RESET_TARGET_REFUSED";
const DEMO_SEED_LOCK_KEY = "somafrik:security-tenant-01:demo-seed";

/** Seuls rôles qu'un compte plateforme du seed (school_id NULL) peut porter. */
const SEED_PLATFORM_ROLES = Object.freeze(new Set(["SUPER_ADMIN", "COUNTRY_ADMIN"]));

const PROVENANCE_TABLES = Object.freeze(["demo_seed_database", "demo_seed_schools", "seed_account_provenance"]);
const GUARD_FUNCTION = "somafrik_seed_provenance_write_guard";

/**
 * Corps exact de la fonction de garde. Une écriture n'est admise que si la transaction a posé
 * la GUC locale ET détient le verrou consultatif transactionnel du seed (pg_locks, même backend).
 * Ni l'un ni l'autre n'est une frontière de privilèges contre un client SQL direct disposant du
 * rôle applicatif : voir P0-FIX.md § 7 ; aucune API ne les pose (test statique).
 */
const GUARD_FUNCTION_BODY = `
DECLARE
  k bigint := pg_catalog.hashtextextended('${DEMO_SEED_LOCK_KEY}', 0);
BEGIN
  IF COALESCE(pg_catalog.current_setting('somafrik.seed_writer', true), '') <> 'on'
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_locks l
       WHERE l.locktype = 'advisory'
         AND l.pid = pg_catalog.pg_backend_pid()
         AND l.granted
         AND l.classid = ((k >> 32) & 4294967295)::oid
         AND l.objid = (k & 4294967295)::oid
         AND l.objsubid = 1
     ) THEN
    RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: % sur % hors transaction de seed démo', TG_OP, TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
`;

const EXPECTED_COLUMNS = Object.freeze({
  demo_seed_database:
    "singleton:bool,system_identifier:text,database_name:text,database_oid:oid,source:text,created_at:timestamptz",
  demo_seed_schools: "school_id:uuid,source:text,created_at:timestamptz",
  seed_account_provenance: "user_id:uuid,source:text,created_at:timestamptz",
});

/**
 * Migration additive (documentée, NON activée dans le boot canonique ni dans un runner) :
 * exécutée UNE fois, uniquement par le bootstrap non destructif d'une base vierge explicitement
 * autorisé (openDemoSeedScope, mode seed). Jamais de CREATE OR REPLACE / DROP sur une base
 * existante : une base déjà équipée est vérifiée (forme, propriétaire), jamais réécrite.
 */
const DEMO_SEED_PROVENANCE_SCHEMA_SQL = `
CREATE TABLE demo_seed_database (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  system_identifier TEXT NOT NULL,
  database_name TEXT NOT NULL,
  database_oid OID NOT NULL,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE demo_seed_schools (
  school_id UUID PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE seed_account_provenance (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE FUNCTION ${GUARD_FUNCTION}()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $fn$${GUARD_FUNCTION_BODY}$fn$;

${PROVENANCE_TABLES.map(
  (table) => `CREATE TRIGGER trg_${table}_write_guard
  BEFORE INSERT OR UPDATE ON ${table}
  FOR EACH ROW EXECUTE FUNCTION ${GUARD_FUNCTION}();`,
).join("\n\n")}
`;

function scopeError(message, code, details = {}) {
  const error = new Error(`SECURITY-TENANT-01/#1219 ${code} : ${message}`);
  error.code = code;
  error.details = details;
  return error;
}

async function currentDatabaseIdentity(client) {
  const { rows } = await client.query(
    `SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,
            current_database() AS database_name,
            (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid`,
  );
  return {
    systemIdentifier: rows[0].system_identifier,
    databaseName: rows[0].database_name,
    databaseOid: rows[0].database_oid,
  };
}

/**
 * Vérifie forme et provenance des objets de provenance existants : colonnes exactes, fonction de
 * garde au corps attendu (SET search_path, non SECURITY DEFINER), un seul trigger BEFORE
 * INSERT OR UPDATE FOR EACH ROW actif par table, même propriétaire que `users`.
 */
async function verifyDemoSeedSchema(client) {
  const problems = [];
  const columns = await client.query(
    `SELECT c.relname AS table_name,
            string_agg(a.attname || ':' || t.typname, ',' ORDER BY a.attnum) AS shape,
            c.relowner::text AS owner, c.relkind
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     JOIN pg_type t ON t.oid = a.atttypid
     WHERE c.relname = ANY($1::text[])
     GROUP BY c.relname, c.relowner, c.relkind`,
    [PROVENANCE_TABLES],
  );
  const usersOwner = (await client.query(`SELECT relowner::text AS owner FROM pg_class WHERE oid = 'public.users'::regclass`))
    .rows[0].owner;
  const byTable = new Map(columns.rows.map((row) => [row.table_name, row]));
  for (const table of PROVENANCE_TABLES) {
    const row = byTable.get(table);
    if (!row) problems.push(`${table} absente`);
    else {
      if (row.relkind !== "r") problems.push(`${table} n'est pas une table`);
      if (row.shape !== EXPECTED_COLUMNS[table]) problems.push(`${table} colonnes ${row.shape}`);
      if (row.owner !== usersOwner) problems.push(`${table} propriétaire différent de users`);
    }
  }
  const fn = await client.query(
    `SELECT p.oid::text AS oid, p.prosrc, p.prosecdef, p.proconfig, p.proowner::text AS owner, l.lanname
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
     JOIN pg_language l ON l.oid = p.prolang
     WHERE p.proname = $1`,
    [GUARD_FUNCTION],
  );
  if (fn.rows.length !== 1) problems.push(`fonction de garde : ${fn.rows.length} définition(s)`);
  const guard = fn.rows[0];
  if (guard) {
    if (guard.prosrc !== GUARD_FUNCTION_BODY) problems.push("fonction de garde : corps modifié");
    if (guard.prosecdef) problems.push("fonction de garde : SECURITY DEFINER");
    if (guard.lanname !== "plpgsql") problems.push("fonction de garde : langage");
    if (JSON.stringify(guard.proconfig ?? []) !== JSON.stringify(["search_path=pg_catalog, public, pg_temp"])) {
      problems.push("fonction de garde : search_path");
    }
    if (guard.owner !== usersOwner) problems.push("fonction de garde : propriétaire différent de users");
  }
  const triggers = await client.query(
    `SELECT c.relname AS table_name, t.tgname, t.tgenabled, t.tgtype, t.tgfoid::text AS fn
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
     WHERE NOT t.tgisinternal AND c.relname = ANY($1::text[])`,
    [PROVENANCE_TABLES],
  );
  for (const table of PROVENANCE_TABLES) {
    const rows = triggers.rows.filter((row) => row.table_name === table);
    const ok =
      rows.length === 1 &&
      rows[0].tgname === `trg_${table}_write_guard` &&
      rows[0].tgenabled === "O" &&
      // ROW (1) | BEFORE (2) | INSERT (4) | UPDATE (16)
      Number(rows[0].tgtype) === 23 &&
      guard &&
      rows[0].fn === guard.oid;
    if (!ok) problems.push(`${table} : trigger de garde absent, désactivé ou modifié`);
  }
  if (problems.length) {
    throw scopeError(
      `objets de provenance du seed non conformes (${problems.join(" ; ")}). Aucune écriture, aucune réparation automatique.`,
      DEMO_SEED_SCHEMA_INVALID,
      { problems },
    );
  }
}

/**
 * Ouvre la portée d'écriture du seed dans la transaction courante (à appeler juste après BEGIN,
 * sur le client de la transaction). Verrou consultatif transactionnel d'abord.
 *
 * Statuts :
 *   - "demo"         : base portant le marqueur de propriété démo et des objets conformes ;
 *   - "bootstrapped" : base vierge (aucun établissement, aucun compte) équipée et marquée par
 *                      cette transaction (mode "seed" uniquement : bootstrap non destructif) ;
 *   - "unqualified"  : base non vierge sans marqueur. AUCUN DDL, aucune GUC : l'appelant
 *                      n'écrit rien.
 * mode "seed"     : bootstrap vierge permis ;
 * mode "existing" : base démo exigée telle quelle (scripts de maintenance) ;
 * mode "reset"    : base démo exigée ET identité du marqueur = identité courante = identité
 *                   approuvée (approval : { systemIdentifier, database }) ; sinon refus.
 */
async function openDemoSeedScope(client, { mode = "seed", approval = null, source = "seed" } = {}) {
  if (!["seed", "existing", "reset"].includes(mode)) throw new Error(`openDemoSeedScope: mode ${mode}`);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [DEMO_SEED_LOCK_KEY]);
  const identity = await currentDatabaseIdentity(client);
  const present = (
    await client.query(
      `SELECT count(*) FILTER (WHERE to_regclass('public.' || t) IS NOT NULL)::int AS tables,
              (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'public' AND p.proname = $2) AS functions
       FROM unnest($1::text[]) AS t`,
      [PROVENANCE_TABLES, GUARD_FUNCTION],
    )
  ).rows[0];

  let status;
  let marker = null;
  if (present.tables === 0 && present.functions === 0) {
    const virgin = (
      await client.query(
        "SELECT NOT EXISTS (SELECT 1 FROM schools) AND NOT EXISTS (SELECT 1 FROM users) AS virgin",
      )
    ).rows[0].virgin;
    if (!virgin || mode !== "seed") {
      status = "unqualified";
    } else {
      await client.query(DEMO_SEED_PROVENANCE_SCHEMA_SQL);
      await verifyDemoSeedSchema(client);
      await client.query("SELECT set_config('somafrik.seed_writer', 'on', true)");
      await client.query(
        `INSERT INTO demo_seed_database (system_identifier, database_name, database_oid, source)
         VALUES ($1, $2, $3::oid, $4)`,
        [identity.systemIdentifier, identity.databaseName, identity.databaseOid, `bootstrap:${source}`],
      );
      marker = { ...identity };
      status = "bootstrapped";
    }
  } else {
    // Équipement partiel ou altéré : refus, jamais de réparation.
    await verifyDemoSeedSchema(client);
    const row = (
      await client.query(
        "SELECT system_identifier, database_name, database_oid::text AS database_oid FROM demo_seed_database",
      )
    ).rows;
    if (row.length !== 1) {
      status = "unqualified";
    } else {
      marker = {
        systemIdentifier: row[0].system_identifier,
        databaseName: row[0].database_name,
        databaseOid: row[0].database_oid,
      };
      status = "demo";
    }
  }

  const identityMatches =
    Boolean(marker) &&
    marker.systemIdentifier === identity.systemIdentifier &&
    marker.databaseName === identity.databaseName &&
    marker.databaseOid === identity.databaseOid;

  if (mode === "reset") {
    const approved =
      approval &&
      String(approval.systemIdentifier ?? "") === identity.systemIdentifier &&
      String(approval.database ?? "") === identity.databaseName;
    if (status !== "demo" || !identityMatches || !approved) {
      throw scopeError(
        "reset Démo refusé : la base cible n'est pas la base Démo approuvée " +
          `(marqueur ${status === "demo" ? "présent" : "absent"}, identité du marqueur ${identityMatches ? "conforme" : "non conforme"}, ` +
          `approbation ${approved ? "conforme" : "non conforme"}). Aucune purge, aucune écriture.`,
        DEMO_RESET_TARGET_REFUSED,
        { status, identityMatches, approved: Boolean(approved) },
      );
    }
  }

  if (status !== "unqualified" && status !== "bootstrapped") {
    await client.query("SELECT set_config('somafrik.seed_writer', 'on', true)");
  }
  return { status, identity, identityMatches };
}

/** Lève si la portée n'autorise aucune écriture (base non vierge et non marquée démo). */
function assertDemoScopeQualified(scope, script) {
  if (scope.status === "unqualified") {
    throw scopeError(
      `${script} refusé : base non vierge sans marqueur de propriété démo. Aucun DDL, aucune écriture.`,
      DEMO_DATABASE_NOT_DEMO,
      { identity: { databaseName: scope.identity.databaseName } },
    );
  }
  return scope;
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
    if (!SEED_PLATFORM_ROLES.has(String(values.role ?? ""))) {
      throw collisionError(
        `compte plateforme ${JSON.stringify(userCode)} avec le rôle ${JSON.stringify(String(values.role ?? ""))} non autorisé ` +
          `(rôles plateforme du seed : ${[...SEED_PLATFORM_ROLES].join(", ")}). Seed refusé.`,
        TENANT_SEED_PLATFORM_ROLE_REFUSED,
        { userCode, role: String(values.role ?? "") },
      );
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
  DEMO_DATABASE_NOT_DEMO,
  DEMO_RESET_TARGET_REFUSED,
  DEMO_SEED_LOCK_KEY,
  DEMO_SEED_PROVENANCE_SCHEMA_SQL,
  DEMO_SEED_SCHEMA_INVALID,
  GUARD_FUNCTION_BODY,
  PROVENANCE_TABLES,
  SEED_PLATFORM_ROLES,
  TENANT_SEED_PLATFORM_ROLE_REFUSED,
  TENANT_SEED_SCHOOL_NOT_DEMO,
  TENANT_SEED_USER_CODE_COLLISION,
  assertDemoSchool,
  assertDemoScopeQualified,
  currentDatabaseIdentity,
  verifyDemoSeedSchema,
  insertOrReuseDemoSchool,
  openDemoSeedScope,
  seedProvenanceScopeSql,
  upsertSeedUser,
};
