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
 *   - le marqueur de base n'est posé QUE par le bootstrap non destructif d'une base VIERGE
 *     (aucune ligne dans une table métier ; seuls les catalogues de référence posés par le boot
 *     canonique sont admis, sans rattachement établissement/pays), explicitement autorisé et dont
 *     l'identité (system_identifier, nom, oid) a été approuvée AVANT tout DDL (mode "seed") ;
 *     une base non vierge sans marqueur n'est jamais qualifiée : aucun DDL, aucune écriture ;
 *   - un marqueur dont l'identité (system_identifier, nom, oid) diffère de la base courante
 *     (copie, restauration, base homonyme recréée, autre cluster) est refusé dans TOUS les modes,
 *     avant toute écriture et avant l'activation de la GUC (DEMO_DATABASE_IDENTITY_MISMATCH) ;
 *   - session_replication_role doit valoir « origin » (sinon les triggers de garde ne
 *     s'exécutent pas) : refus sinon ;
 *   - les marqueurs d'établissement et de compte ne sont jamais déduits du school_code ni posés
 *     sur une ligne existante : uniquement pour une ligne insérée par le seed dans la même
 *     transaction (INSERT … ON CONFLICT DO NOTHING RETURNING id) ;
 *   - avant provisionnement, INSERT / UPDATE restent refusés par trigger hors transaction de seed
 *     (GUC locale et verrou consultatif) : fenêtre de bootstrap uniquement ;
 *   - après provisionnement, les tables et la fonction de garde appartiennent au rôle NOLOGIN
 *     somafrik_pedago_reset_owner. Le runtime n'a plus INSERT / UPDATE / DELETE. L'écriture passe
 *     uniquement par la capture AFTER INSERT SECURITY DEFINER, avec marqueur et ticket valide. La GUC et le verrou ne suffisent plus ;
 *   - un compte existant n'est jamais modifié : s'il porte la provenance seed, le même
 *     établissement (school_id IS NOT DISTINCT FROM, comptes plateforme compris) et le même
 *     rôle, il est réutilisé tel quel ; sinon le seed échoue (TENANT_SEED_USER_CODE_COLLISION)
 *     et sa transaction est annulée ; un compte plateforme n'admet que SUPER_ADMIN / COUNTRY_ADMIN ;
 *   - le canal reset (purge) exige la base marquée, l'identité du marqueur égale à l'identité
 *     courante et à l'identité approuvée (oid compris), vérifiées dans la transaction unique du
 *     reset avant la purge ;
 *   - objets de provenance existants : forme exacte vérifiée (colonnes, NOT NULL, PK, FK, CHECK,
 *     schéma public, propriétaire, aucune dépendance d'extension, aucune règle, aucune RLS,
 *     fonction et triggers de garde) ; aucune réparation automatique.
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
const DEMO_DATABASE_IDENTITY_MISMATCH = "DEMO_DATABASE_IDENTITY_MISMATCH";
const DEMO_BOOTSTRAP_NOT_APPROVED = "DEMO_BOOTSTRAP_NOT_APPROVED";
const DEMO_SEED_REPLICATION_ROLE_REFUSED = "DEMO_SEED_REPLICATION_ROLE_REFUSED";
const DEMO_SEED_LOCK_KEY = "somafrik:security-tenant-01:demo-seed";

/** Seuls rôles qu'un compte plateforme du seed (school_id NULL) peut porter. */
const SEED_PLATFORM_ROLES = Object.freeze(new Set(["SUPER_ADMIN", "COUNTRY_ADMIN"]));

const PROVENANCE_TABLES = Object.freeze(["demo_seed_database", "demo_seed_schools", "seed_account_provenance"]);
const GUARD_FUNCTION = "somafrik_seed_provenance_write_guard";

/**
 * Catalogues de référence posés par le boot canonique AVANT tout seed (rôles, permissions,
 * modules). Seules tables admises non vides dans une base « vierge », et seulement sans ligne
 * rattachée à un établissement ou un pays. Toute autre table publique non vide (y compris une
 * table inconnue) rend la base non vierge : fail-closed.
 */
const REFERENCE_CATALOG_TABLES = Object.freeze([
  "establishment_role_delegation_permissions",
  "establishment_role_permissions",
  "establishment_roles",
  "functional_modules",
  "role_module_permissions",
  "role_permissions",
]);

/**
 * Corps exact de la fonction de garde. Une écriture n'est admise que si la transaction a posé
 * la GUC locale ET détient le verrou consultatif transactionnel du seed (pg_locks, même backend).
 * Ni l'un ni l'autre n'est une frontière de privilèges contre un client SQL direct disposant du
 * rôle applicatif : voir P0-FIX.md § 7 ; aucune API ne les pose (test statique).
 */
const PROVENANCE_OWNER_ROLE = "somafrik_pedago_reset_owner";
const RECORD_DATABASE_FUNCTION = "somafrik_record_demo_seed_database";
const RECORD_SCHOOL_FUNCTION = "somafrik_record_demo_seed_school";
const RECORD_ACCOUNT_FUNCTION = "somafrik_record_seed_account_provenance";
const INSERT_PROVENANCE_FUNCTION = "somafrik_capture_seed_insert";

const GUARD_FUNCTION_BODY = `
DECLARE
  k bigint := pg_catalog.hashtextextended('${DEMO_SEED_LOCK_KEY}', 0);
  owner_name text;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO owner_name
    FROM pg_catalog.pg_class c
   WHERE c.oid = TG_RELID;
  IF owner_name = '${PROVENANCE_OWNER_ROLE}' THEN
    IF current_user = owner_name THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: % sur % hors canal de provenance autorisé', TG_OP, TG_TABLE_NAME
      USING ERRCODE = '42501';
  END IF;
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

// An AFTER INSERT event, not xmin (which also changes on UPDATE), is the
// evidence of creation. In the protected phase the transaction ticket is the
// only write authorization; the bootstrap phase still uses the trusted owner.
const INSERT_PROVENANCE_BODY = `
DECLARE
  protected boolean;
  k bigint := pg_catalog.hashtextextended('${DEMO_SEED_LOCK_KEY}', 0);
  live_system text;
  live_name text;
  live_oid oid;
  provenance_source text;
BEGIN
  IF TG_OP <> 'INSERT' OR TG_WHEN <> 'AFTER' OR TG_LEVEL <> 'ROW'
     OR TG_RELID NOT IN ('public.schools'::pg_catalog.regclass, 'public.users'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: événement de création invalide' USING ERRCODE = '42501';
  END IF;
  SELECT pg_catalog.pg_get_userbyid(c.relowner) = '${PROVENANCE_OWNER_ROLE}' INTO protected
    FROM pg_catalog.pg_class c WHERE c.oid = 'public.demo_seed_database'::pg_catalog.regclass;
  IF protected THEN
    IF NOT public.pedago_demo_history_reset_ticket_valid() THEN
      RETURN NEW;
    END IF;
    provenance_source := 'reset:insert';
  ELSE
    IF COALESCE(pg_catalog.current_setting('somafrik.seed_writer', true), '') <> 'on'
       OR NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks l
         WHERE l.locktype = 'advisory' AND l.pid = pg_catalog.pg_backend_pid()
           AND l.granted AND l.classid = ((k >> 32) & 4294967295)::oid
           AND l.objid = (k & 4294967295)::oid AND l.objsubid = 1
       ) THEN
      RETURN NEW;
    END IF;
    provenance_source := 'seed:insert';
  END IF;
  SELECT (SELECT system_identifier::text FROM pg_catalog.pg_control_system()),
         pg_catalog.current_database(),
         (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
    INTO live_system, live_name, live_oid;
  IF NOT EXISTS (
    SELECT 1 FROM public.demo_seed_database m
     WHERE m.system_identifier = live_system AND m.database_name = live_name AND m.database_oid = live_oid
  ) THEN
    RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: identité du marqueur invalide' USING ERRCODE = '42501';
  END IF;
  IF TG_RELID = 'public.schools'::pg_catalog.regclass THEN
    INSERT INTO public.demo_seed_schools (school_id, source) VALUES (NEW.id, provenance_source);
  ELSE
    IF NEW.school_id IS NULL THEN
      IF NEW.role IS NULL OR NEW.role NOT IN ('SUPER_ADMIN', 'COUNTRY_ADMIN') THEN
        RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: compte plateforme hors rôle seed' USING ERRCODE = '42501';
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM public.demo_seed_schools d WHERE d.school_id = NEW.school_id) THEN
      RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: établissement non marqué démo' USING ERRCODE = '42501';
    END IF;
    INSERT INTO public.seed_account_provenance (user_id, source) VALUES (NEW.id, provenance_source);
  END IF;
  RETURN NEW;
END
`;
/** nom:type:NN (NOT NULL) — forme exacte attendue, ordre des colonnes compris. */
const EXPECTED_COLUMNS = Object.freeze({
  demo_seed_database:
    "singleton:bool:NN,system_identifier:text:NN,database_name:text:NN,database_oid:oid:NN,source:text:NN,created_at:timestamptz:NN",
  demo_seed_schools: "school_id:uuid:NN,source:text:NN,created_at:timestamptz:NN",
  seed_account_provenance: "user_id:uuid:NN,source:text:NN,created_at:timestamptz:NN",
});

/**
 * Contraintes exactes attendues (type, colonnes, cible qualifiée public, actions, validation).
 * Format : table|contype|colonnes|cible|confdeltype|confupdtype|définition CHECK|validée.
 */
const EXPECTED_CONSTRAINTS = Object.freeze(
  [
    "demo_seed_database|c|singleton||||singleton|t",
    "demo_seed_database|p|singleton|||||t",
    "demo_seed_schools|f|school_id|public.schools(id)|c|a||t",
    "demo_seed_schools|p|school_id|||||t",
    "seed_account_provenance|f|user_id|public.users(id)|c|a||t",
    "seed_account_provenance|p|user_id|||||t",
  ].sort(),
);

/**
 * Migration additive (documentée, NON activée dans le boot canonique ni dans un runner) :
 * exécutée UNE fois, uniquement par le bootstrap non destructif d'une base vierge explicitement
 * autorisé et dont l'identité est approuvée (openDemoSeedScope, mode seed). Objets qualifiés
 * explicitement dans le schéma public. Jamais de CREATE OR REPLACE / DROP sur une base
 * existante : une base déjà équipée est vérifiée (forme, propriétaire), jamais réécrite.
 */
const DEMO_SEED_PROVENANCE_SCHEMA_SQL = `
CREATE TABLE public.demo_seed_database (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  system_identifier TEXT NOT NULL,
  database_name TEXT NOT NULL,
  database_oid OID NOT NULL,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE public.demo_seed_schools (
  school_id UUID PRIMARY KEY REFERENCES public.schools(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE public.seed_account_provenance (
  user_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE FUNCTION public.${GUARD_FUNCTION}()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, public, pg_temp
AS $fn$${GUARD_FUNCTION_BODY}$fn$;

${PROVENANCE_TABLES.map(
  (table) => `CREATE TRIGGER trg_${table}_write_guard
  BEFORE INSERT OR UPDATE ON public.${table}
  FOR EACH ROW EXECUTE FUNCTION public.${GUARD_FUNCTION}();`,
).join("\n\n")}

CREATE FUNCTION public.${RECORD_DATABASE_FUNCTION}(p_source text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $fn$
DECLARE
  live_system text;
  live_name text;
  live_oid oid;
BEGIN
  IF p_source IS NULL OR length(p_source) = 0 THEN
    RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: source absente' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM public.demo_seed_database) THEN
    RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: marqueur déjà posé' USING ERRCODE = '42501';
  END IF;
  SELECT (SELECT system_identifier::text FROM pg_catalog.pg_control_system()),
         pg_catalog.current_database(),
         (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
    INTO live_system, live_name, live_oid;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.demo_seed_database'::pg_catalog.regclass
      AND pg_catalog.pg_get_userbyid(c.relowner) = '${PROVENANCE_OWNER_ROLE}'
  ) THEN
    RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: marqueur verrouillé' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.demo_seed_database (system_identifier, database_name, database_oid, source)
  VALUES (live_system, live_name, live_oid, p_source);
END
$fn$;

CREATE FUNCTION public.${RECORD_SCHOOL_FUNCTION}(p_school_id uuid, p_source text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $fn$ BEGIN
  RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: provenance uniquement par INSERT réel' USING ERRCODE = '42501';
END $fn$;

CREATE FUNCTION public.${RECORD_ACCOUNT_FUNCTION}(p_user_id uuid, p_source text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $fn$ BEGIN
  RAISE EXCEPTION 'SEED_PROVENANCE_WRITE_FORBIDDEN: provenance uniquement par INSERT réel' USING ERRCODE = '42501';
END $fn$;

CREATE FUNCTION public.${INSERT_PROVENANCE_FUNCTION}()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO pg_catalog, public, pg_temp
AS $fn$${INSERT_PROVENANCE_BODY}$fn$;
REVOKE ALL ON FUNCTION public.${INSERT_PROVENANCE_FUNCTION}() FROM PUBLIC;
CREATE TRIGGER trg_demo_provenance_capture_school
  AFTER INSERT ON public.schools FOR EACH ROW EXECUTE FUNCTION public.${INSERT_PROVENANCE_FUNCTION}();
CREATE TRIGGER trg_demo_provenance_capture_user
  AFTER INSERT ON public.users FOR EACH ROW EXECUTE FUNCTION public.${INSERT_PROVENANCE_FUNCTION}();

REVOKE ALL ON FUNCTION public.${RECORD_DATABASE_FUNCTION}(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.${RECORD_SCHOOL_FUNCTION}(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.${RECORD_ACCOUNT_FUNCTION}(uuid, text) FROM PUBLIC;
`;

function scopeError(message, code, details = {}) {
  const error = new Error(`SECURITY-TENANT-01/#1219 ${code} : ${message}`);
  error.code = code;
  error.details = details;
  return error;
}

async function currentDatabaseIdentity(client) {
  const { rows } = await client.query(
    `SELECT (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS system_identifier,
            pg_catalog.current_database() AS database_name,
            (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()) AS database_oid`,
  );
  return {
    systemIdentifier: rows[0].system_identifier,
    databaseName: rows[0].database_name,
    databaseOid: rows[0].database_oid,
  };
}

/** Identité approuvée ({ systemIdentifier, database, databaseOid }) == identité courante. */
function approvalMatchesIdentity(approval, identity) {
  return Boolean(
    approval &&
      String(approval.systemIdentifier ?? "") === identity.systemIdentifier &&
      String(approval.database ?? "") === identity.databaseName &&
      String(approval.databaseOid ?? "") === identity.databaseOid,
  );
}

/**
 * Vérifie forme et provenance des objets de provenance existants, sans jamais les réparer :
 *   - tables : schéma public, table ordinaire permanente (relkind r, relpersistence p), non
 *     partitionnée ni héritée, colonnes exactes (nom, type, NOT NULL, ordre), contraintes
 *     exactes (PK, FK qualifiées public.schools/public.users ON DELETE CASCADE, CHECK),
 *     aucune règle, aucune RLS ni politique, propriétaire égal à public.users avant
 *     provisionnement ou à somafrik_pedago_reset_owner ensuite, aucune dépendance d'extension ;
 *   - fonction de garde : unique, corps exact, plpgsql, SET search_path, non SECURITY DEFINER,
 *     même propriétaire que les tables, aucune dépendance d'extension ;
 *   - fonctions d'écriture : SECURITY DEFINER, search_path fixé, même propriétaire ;
 *   - triggers : un seul BEFORE INSERT OR UPDATE FOR EACH ROW par table, nom attendu, activé
 *     en mode « origin » (O), lié à cette fonction.
 */
async function verifyDemoSeedSchema(client) {
  const problems = [];
  const usersOwner = (
    await client.query(
      `SELECT c.relowner::text AS owner FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       WHERE c.relname = 'users' AND c.relkind = 'r'`,
    )
  ).rows[0]?.owner;
  if (!usersOwner) problems.push("public.users absente");
  const schemaOwner = (
    await client.query(
      `SELECT pg_catalog.pg_get_userbyid(n.nspowner) AS owner
         FROM pg_catalog.pg_namespace n WHERE n.nspname = 'public'`,
    )
  ).rows[0]?.owner;
  const expectedOwnerName = schemaOwner === PROVENANCE_OWNER_ROLE ? PROVENANCE_OWNER_ROLE : null;
  const expectedOwner = expectedOwnerName
    ? (
        await client.query(`SELECT oid::text AS owner FROM pg_catalog.pg_roles WHERE rolname = $1`, [
          expectedOwnerName,
        ])
      ).rows[0]?.owner
    : usersOwner;
  if (!expectedOwner) problems.push("propriétaire de provenance attendu absent");

  const tables = await client.query(
    `SELECT c.relname AS table_name, c.relkind, c.relpersistence, c.relowner::text AS owner,
            c.relrowsecurity, c.relforcerowsecurity, c.relhasrules,
            (SELECT string_agg(a.attname || ':' || t.typname || CASE WHEN a.attnotnull THEN ':NN' ELSE ':N' END,
                               ',' ORDER BY a.attnum)
               FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS shape,
            EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid) AS inherits,
            EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid) AS has_policies,
            EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class = c.oid) AS has_rules,
            EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                     WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e') AS from_extension
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
     WHERE c.relname = ANY($1::text[])`,
    [PROVENANCE_TABLES],
  );
  const byTable = new Map(tables.rows.map((row) => [row.table_name, row]));
  for (const table of PROVENANCE_TABLES) {
    const row = byTable.get(table);
    if (!row) {
      problems.push(`public.${table} absente`);
      continue;
    }
    if (row.relkind !== "r") problems.push(`${table} n'est pas une table ordinaire`);
    if (row.relpersistence !== "p") problems.push(`${table} n'est pas permanente`);
    if (row.inherits) problems.push(`${table} héritée ou parente`);
    if (row.shape !== EXPECTED_COLUMNS[table]) problems.push(`${table} colonnes ${row.shape}`);
    if (row.owner !== expectedOwner) problems.push(`${table} propriétaire inattendu`);
    if (row.relrowsecurity || row.relforcerowsecurity || row.has_policies) problems.push(`${table} RLS/politique`);
    if (row.relhasrules || row.has_rules) problems.push(`${table} règle de réécriture`);
    if (row.from_extension) problems.push(`${table} appartient à une extension`);
  }

  const constraints = await client.query(
    `SELECT c.relname || '|' || k.contype::text || '|' ||
            COALESCE((SELECT string_agg(a.attname, ',' ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
                       WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)), '') || '|' ||
            COALESCE((SELECT fn.nspname || '.' || fc.relname || '(' ||
                             (SELECT string_agg(a.attname, ',' ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
                               WHERE a.attrelid = k.confrelid AND a.attnum = ANY (k.confkey)) || ')'
                        FROM pg_catalog.pg_class fc JOIN pg_catalog.pg_namespace fn ON fn.oid = fc.relnamespace
                       WHERE fc.oid = k.confrelid), '') || '|' ||
            CASE WHEN k.contype = 'f' THEN k.confdeltype::text ELSE '' END || '|' ||
            CASE WHEN k.contype = 'f' THEN k.confupdtype::text ELSE '' END || '|' ||
            CASE WHEN k.contype = 'c' THEN pg_catalog.pg_get_expr(k.conbin, k.conrelid) ELSE '' END || '|' ||
            CASE WHEN k.convalidated THEN 't' ELSE 'f' END AS signature
     FROM pg_catalog.pg_constraint k
     JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
     WHERE c.relname = ANY($1::text[]) AND k.contype <> 'n'
     ORDER BY 1`,
    [PROVENANCE_TABLES],
  );
  const actualConstraints = constraints.rows.map((row) => row.signature).sort();
  if (JSON.stringify(actualConstraints) !== JSON.stringify(EXPECTED_CONSTRAINTS)) {
    problems.push(`contraintes ${JSON.stringify(actualConstraints)}`);
  }

  const fn = await client.query(
    `SELECT p.oid::text AS oid, p.prosrc, p.prosecdef, p.proconfig, p.proowner::text AS owner, l.lanname,
            p.pronargs, p.prorettype = 'pg_catalog.trigger'::regtype AS returns_trigger,
            EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                     WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') AS from_extension
     FROM pg_catalog.pg_proc p
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
     JOIN pg_catalog.pg_language l ON l.oid = p.prolang
     WHERE p.proname = $1`,
    [GUARD_FUNCTION],
  );
  if (fn.rows.length !== 1) problems.push(`fonction de garde : ${fn.rows.length} définition(s)`);
  const guard = fn.rows[0];
  if (guard) {
    if (guard.prosrc !== GUARD_FUNCTION_BODY) problems.push("fonction de garde : corps modifié");
    if (guard.prosecdef) problems.push("fonction de garde : SECURITY DEFINER");
    if (guard.lanname !== "plpgsql") problems.push("fonction de garde : langage");
    if (Number(guard.pronargs) !== 0 || !guard.returns_trigger) problems.push("fonction de garde : signature");
    if (JSON.stringify(guard.proconfig ?? []) !== JSON.stringify(["search_path=pg_catalog, public, pg_temp"])) {
      problems.push("fonction de garde : search_path");
    }
    if (guard.owner !== expectedOwner) problems.push("fonction de garde : propriétaire inattendu");
    if (guard.from_extension) problems.push("fonction de garde : appartient à une extension");
  }
  const writers = await client.query(
    `SELECT p.proname, p.prosecdef, p.proowner::text AS owner, p.proconfig
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
      WHERE p.proname = ANY($1::text[])`,
    [[RECORD_DATABASE_FUNCTION, RECORD_SCHOOL_FUNCTION, RECORD_ACCOUNT_FUNCTION]],
  );
  if (writers.rows.length !== 3) problems.push(`fonctions d'écriture : ${writers.rows.length}`);
  for (const writer of writers.rows) {
    if (!writer.prosecdef) problems.push(`${writer.proname} : SECURITY DEFINER absent`);
    if (writer.owner !== expectedOwner) problems.push(`${writer.proname} : propriétaire inattendu`);
    if (JSON.stringify(writer.proconfig ?? []) !== JSON.stringify(["search_path=pg_catalog, public, pg_temp"])) {
      problems.push(`${writer.proname} : search_path`);
    }
  }
  const capture = await client.query(
    `SELECT p.oid::text AS oid, p.prosrc, p.prosecdef, p.proowner::text AS owner,
            p.proconfig, p.pronargs, p.prorettype = 'pg_catalog.trigger'::regtype AS returns_trigger,
            l.lanname
       FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_catalog.pg_language l ON l.oid = p.prolang
      WHERE n.nspname = 'public' AND p.proname = $1`,
    [INSERT_PROVENANCE_FUNCTION],
  );
  const captureFn = capture.rows[0];
  if (capture.rows.length !== 1 || captureFn?.prosrc !== INSERT_PROVENANCE_BODY ||
      !captureFn?.prosecdef || captureFn.owner !== expectedOwner ||
      captureFn.lanname !== "plpgsql" || Number(captureFn.pronargs) !== 0 ||
      !captureFn.returns_trigger ||
      JSON.stringify(captureFn.proconfig) !== JSON.stringify(["search_path=pg_catalog, public, pg_temp"])) {
    problems.push("fonction de capture INSERT non conforme");
  }
  const captureTriggers = await client.query(
    `SELECT c.relname, t.tgname, t.tgenabled, t.tgtype, t.tgfoid::text AS fn
       FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND t.tgname IN
        ('trg_demo_provenance_capture_school', 'trg_demo_provenance_capture_user')`,
  );
  for (const [table, name] of [["schools", "trg_demo_provenance_capture_school"], ["users", "trg_demo_provenance_capture_user"]]) {
    const matches = captureTriggers.rows.filter((r) => r.relname === table && r.tgname === name);
    if (matches.length !== 1 || matches[0].tgenabled !== "O" ||
        Number(matches[0].tgtype) !== 5 || matches[0].fn !== captureFn?.oid) {
      problems.push(`capture INSERT ${table} absente ou altérée`);
    }
  }
  const triggers = await client.query(
    `SELECT c.relname AS table_name, t.tgname, t.tgenabled, t.tgtype, t.tgfoid::text AS fn
     FROM pg_catalog.pg_trigger t
     JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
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
 * Base vierge : aucune ligne dans une table publique hors catalogues de référence du boot
 * (REFERENCE_CATALOG_TABLES), et ces catalogues sans ligne rattachée à un établissement ou un
 * pays. Lecture seule. Retourne la liste (bornée) des tables peuplées.
 */
async function inspectDatabaseVirginity(client) {
  const tables = (
    await client.query(
      `SELECT c.relname,
              EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'school_id' AND NOT a.attisdropped) AS has_school,
              EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'country_id' AND NOT a.attisdropped) AS has_country
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
       ORDER BY c.relname`,
    )
  ).rows;
  const probes = [];
  for (const table of tables) {
    const name = table.relname.replace(/"/g, '""');
    if (PROVENANCE_TABLES.includes(table.relname)) continue;
    if (REFERENCE_CATALOG_TABLES.includes(table.relname)) {
      const attached = [table.has_school && "school_id IS NOT NULL", table.has_country && "country_id IS NOT NULL"].filter(Boolean);
      if (attached.length) {
        probes.push(`SELECT '${name.replace(/'/g, "''")}'::text AS t WHERE EXISTS (SELECT 1 FROM public."${name}" WHERE ${attached.join(" OR ")})`);
      }
      continue;
    }
    probes.push(`SELECT '${name.replace(/'/g, "''")}'::text AS t WHERE EXISTS (SELECT 1 FROM public."${name}")`);
  }
  const populated = [];
  for (let index = 0; index < probes.length; index += 100) {
    const chunk = probes.slice(index, index + 100);
    const result = await client.query(chunk.join(" UNION ALL "));
    populated.push(...result.rows.map((row) => row.t));
  }
  return { virgin: populated.length === 0, populated: populated.sort().slice(0, 20) };
}

/**
 * Ouvre la portée d'écriture du seed dans la transaction courante (à appeler juste après BEGIN,
 * sur le client de la transaction). Ordre : verrou consultatif transactionnel,
 * session_replication_role, identité courante, objets, marqueur, identité du marqueur,
 * approbation ; la GUC n'est posée qu'après toutes ces vérifications et avant la première
 * écriture.
 *
 * Statuts retournés :
 *   - "demo"         : base marquée, objets conformes, identité du marqueur = identité courante ;
 *   - "bootstrapped" : base vierge équipée et marquée par cette transaction ;
 *   - "unqualified"  : aucune écriture permise (reason : not_virgin | bootstrap_not_approved |
 *                      marker_missing | mode_requires_demo). AUCUN DDL, aucune GUC.
 * Refus levés (aucune écriture, aucune GUC) : identité du marqueur ≠ identité courante (tous
 * modes), objets non conformes, session_replication_role ≠ origin, reset non approuvé.
 *
 * mode "seed"     : bootstrap d'une base vierge UNIQUEMENT si `approval` (identité approuvée :
 *                   { systemIdentifier, database, databaseOid }) = identité courante ;
 *                   y compris au démarrage du backend (runDemoSeedTransaction), dont
 *                   l'approbation est résolue par db/demoBootApproval.js — arbitrage CTO
 *                   option 2 : plus aucune exception « boot » ;
 * mode "existing" : base démo exigée telle quelle (scripts de maintenance) ;
 * mode "reset"    : base démo exigée ET identité du marqueur = identité courante = identité
 *                   approuvée (oid compris) ; sinon DEMO_RESET_TARGET_REFUSED.
 */
async function openDemoSeedScope(client, { mode = "seed", approval = null, source = "seed" } = {}) {
  if (!["seed", "existing", "reset"].includes(mode)) throw new Error(`openDemoSeedScope: mode ${mode}`);
  await client.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))", [DEMO_SEED_LOCK_KEY]);
  const replicationRole = (await client.query("SELECT pg_catalog.current_setting('session_replication_role') AS role"))
    .rows[0].role;
  if (replicationRole !== "origin") {
    throw scopeError(
      `session_replication_role=${replicationRole} : les triggers de garde ne s'exécuteraient pas. Aucune écriture.`,
      DEMO_SEED_REPLICATION_ROLE_REFUSED,
      { replicationRole },
    );
  }
  const identity = await currentDatabaseIdentity(client);
  const present = (
    await client.query(
      `SELECT count(*) FILTER (WHERE pg_catalog.to_regclass('public.' || t) IS NOT NULL)::int AS tables,
              (SELECT count(*)::int FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'public' AND p.proname = $2) AS functions
       FROM unnest($1::text[]) AS t`,
      [PROVENANCE_TABLES, GUARD_FUNCTION],
    )
  ).rows[0];

  const unqualified = (reason, extra = {}) => ({ status: "unqualified", reason, identity, identityMatches: false, ...extra });

  if (present.tables === 0 && present.functions === 0) {
    if (mode === "reset") {
      throw scopeError(
        "reset Démo refusé : la base cible ne porte pas le marqueur de propriété démo. Aucune purge, aucune écriture.",
        DEMO_RESET_TARGET_REFUSED,
        { status: "unqualified", identityMatches: false, approved: approvalMatchesIdentity(approval, identity) },
      );
    }
    if (mode === "existing") return unqualified("mode_requires_demo");
    const virginity = await inspectDatabaseVirginity(client);
    if (!virginity.virgin) return unqualified("not_virgin", { populated: virginity.populated });
    if (mode === "seed" && !approvalMatchesIdentity(approval, identity)) {
      return unqualified("bootstrap_not_approved");
    }
    await client.query(DEMO_SEED_PROVENANCE_SCHEMA_SQL);
    await verifyDemoSeedSchema(client);
    await client.query("SELECT pg_catalog.set_config('somafrik.seed_writer', 'on', true)");
    await recordDemoSeedDatabase(client, `bootstrap:${source}`);
    return { status: "bootstrapped", identity, identityMatches: true };
  }

  // Équipement partiel ou altéré : refus, jamais de réparation.
  await verifyDemoSeedSchema(client);
  const rows = (
    await client.query(
      "SELECT system_identifier, database_name, database_oid::text AS database_oid FROM public.demo_seed_database",
    )
  ).rows;
  if (rows.length !== 1) {
    if (mode === "reset") {
      throw scopeError(
        "reset Démo refusé : marqueur de propriété démo absent. Aucune purge, aucune écriture.",
        DEMO_RESET_TARGET_REFUSED,
        { status: "unqualified", identityMatches: false, approved: approvalMatchesIdentity(approval, identity) },
      );
    }
    return unqualified("marker_missing");
  }
  const marker = {
    systemIdentifier: rows[0].system_identifier,
    databaseName: rows[0].database_name,
    databaseOid: rows[0].database_oid,
  };
  const identityMatches =
    marker.systemIdentifier === identity.systemIdentifier &&
    marker.databaseName === identity.databaseName &&
    marker.databaseOid === identity.databaseOid;
  if (!identityMatches) {
    // Copie, restauration, base homonyme recréée ou autre cluster : refus dans tous les modes.
    throw scopeError(
      "le marqueur de propriété démo ne correspond pas à la base courante (copie, restauration, base " +
        "homonyme recréée ou autre cluster). Aucune écriture.",
      DEMO_DATABASE_IDENTITY_MISMATCH,
      {
        mode,
        mismatch: ["systemIdentifier", "databaseName", "databaseOid"].filter((key) => marker[key] !== identity[key]),
      },
    );
  }

  if (mode === "reset" && !approvalMatchesIdentity(approval, identity)) {
    throw scopeError(
      "reset Démo refusé : la base cible n'est pas la base Démo approuvée (identité approuvée " +
        "system_identifier/nom/oid non conforme). Aucune purge, aucune écriture.",
      DEMO_RESET_TARGET_REFUSED,
      { status: "demo", identityMatches: true, approved: false },
    );
  }

  await client.query("SELECT pg_catalog.set_config('somafrik.seed_writer', 'on', true)");
  return { status: "demo", identity, identityMatches: true };
}

// Bootstrap is the only caller allowed to create the database marker.
async function recordDemoSeedDatabase(client, source) {
  await client.query(`SELECT public.${RECORD_DATABASE_FUNCTION}($1)`, [source]);
}

// The AFTER INSERT trigger has already recorded the new row. Never insert a
// marker here (including on retry). Missing capture aborts the seed.
async function recordDemoSeedSchool(client, schoolId, source) {
  const result = await client.query("SELECT 1 FROM public.demo_seed_schools WHERE school_id = $1", [schoolId]);
  if (!result.rowCount) throw scopeError(
    `capture INSERT absente pour ${source}`, "SEED_PROVENANCE_WRITE_FORBIDDEN",
  );
}

async function recordSeedAccountProvenance(client, userId, source) {
  const result = await client.query("SELECT 1 FROM public.seed_account_provenance WHERE user_id = $1", [userId]);
  if (!result.rowCount) throw scopeError(
    `capture INSERT absente pour ${source}`, "SEED_PROVENANCE_WRITE_FORBIDDEN",
  );
}

/** Lève si la portée n'autorise aucune écriture. */
function assertDemoScopeQualified(scope, script) {
  if (scope.status === "unqualified") {
    if (scope.reason === "bootstrap_not_approved") {
      throw scopeError(
        `${script} refusé : base vierge, mais identité (system_identifier, nom, oid) non approuvée ` +
          "avant bootstrap. Aucun DDL, aucune écriture.",
        DEMO_BOOTSTRAP_NOT_APPROVED,
        { identity: { databaseName: scope.identity.databaseName } },
      );
    }
    throw scopeError(
      `${script} refusé : base non vierge sans marqueur de propriété démo (${scope.reason}). Aucun DDL, aucune écriture.`,
      DEMO_DATABASE_NOT_DEMO,
      { identity: { databaseName: scope.identity.databaseName }, reason: scope.reason },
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
    await recordDemoSeedSchool(client, inserted.id, source);
    return { id: inserted.id, created: true };
  }
  const existing = await firstRow(
    client,
    `SELECT s.id, (d.school_id IS NOT NULL) AS is_demo
     FROM public.schools s LEFT JOIN public.demo_seed_schools d ON d.school_id = s.id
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
  const row = await firstRow(client, "SELECT 1 AS ok FROM public.demo_seed_schools WHERE school_id = $1", [schoolId]);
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
     FROM public.users u LEFT JOIN public.seed_account_provenance p ON p.user_id = u.id
     WHERE u.user_code = $1
     FOR UPDATE OF u`,
    [userCode],
  );
  if (!existing) {
    const placeholders = columns.map((_, index) => `$${index + 1}`);
    const inserted = await firstRow(
      client,
      `INSERT INTO public.users (${columns.join(", ")}) VALUES (${placeholders.join(", ")})
       ON CONFLICT (user_code) DO NOTHING
       RETURNING id`,
      columns.map((column) => values[column]),
    );
    if (inserted?.id) {
      await recordSeedAccountProvenance(client, inserted.id, source);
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
  return `EXISTS (SELECT 1 FROM public.seed_account_provenance sap WHERE sap.user_id = ${alias}.id)`;
}

module.exports = {
  DEMO_BOOTSTRAP_NOT_APPROVED,
  DEMO_DATABASE_IDENTITY_MISMATCH,
  DEMO_DATABASE_NOT_DEMO,
  DEMO_SEED_REPLICATION_ROLE_REFUSED,
  EXPECTED_CONSTRAINTS,
  REFERENCE_CATALOG_TABLES,
  approvalMatchesIdentity,
  inspectDatabaseVirginity,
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
  recordSeedAccountProvenance,
  seedProvenanceScopeSql,
  upsertSeedUser,
};

