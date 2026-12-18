"use strict";

/**
 * Gardes du canal reset Démo.
 *
 * PEDAGO-DEMO-RESET-01 / rév. 2 — aligné sur les mécanismes d'identité de
 * SECURITY-TENANT-01 / #1222 (sans importer le schéma de provenance) :
 *   - APP_ENV / confirmation / marqueur d'URL restent exigés mais ne suffisent plus ;
 *   - autorisation explicite distincte (SOMAFRIK_DEMO_RESET_AUTHORIZED=true) ;
 *   - identité approuvée {endpoint host:port/base, system_identifier, database_oid}
 *     vérifiée ensuite côté serveur (live) avant toute purge pédagogique.
 */

const DEMO_RESET_AUTHORIZATION_ENV = "SOMAFRIK_DEMO_RESET_AUTHORIZED";
const DEMO_RESET_APPROVED_TARGET_ENV = "SOMAFRIK_DEMO_RESET_APPROVED_TARGET";
const DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER_ENV = "SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER";
const DEMO_RESET_APPROVED_DATABASE_OID_ENV = "SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID";

function resetRefusal(message) {
  const error = new Error(`Reset Démo refusé : ${message}`);
  error.code = "DEMO_RESET_NOT_AUTHORIZED";
  return error;
}

function databaseEndpoint(parsed) {
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port = parsed.port || "5432";
  let database;
  try {
    database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  } catch {
    database = "";
  }
  return `${host}:${port}/${database}`;
}

function parseUnambiguousPostgresUrl(databaseUrl, refusal) {
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw refusal("DATABASE_URL invalide.");
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
    throw refusal("seule une URL PostgreSQL est acceptée.");
  }
  for (const key of parsed.searchParams.keys()) {
    if (["host", "hostaddr", "port", "dbname", "service"].includes(key.toLowerCase())) {
      throw refusal(`paramètre d'URL « ${key} » interdit (endpoint ambigu).`);
    }
  }
  return parsed;
}

function readApprovedIdentity(env, parsed, refusal) {
  const endpoint = databaseEndpoint(parsed);
  const approvedTarget = String(env[DEMO_RESET_APPROVED_TARGET_ENV] ?? "").trim().toLowerCase();
  if (!approvedTarget) {
    throw refusal(`${DEMO_RESET_APPROVED_TARGET_ENV}=<host:port/base> approuvé requis.`);
  }
  if (approvedTarget !== endpoint) {
    throw refusal(`DATABASE_URL ne désigne pas l'endpoint approuvé (${DEMO_RESET_APPROVED_TARGET_ENV}).`);
  }
  const systemIdentifier = String(env[DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER_ENV] ?? "").trim();
  if (!/^[0-9]{6,20}$/.test(systemIdentifier)) {
    throw refusal(`${DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER_ENV} (identifiant système du cluster approuvé) requis.`);
  }
  const databaseOid = String(env[DEMO_RESET_APPROVED_DATABASE_OID_ENV] ?? "").trim();
  if (!/^[0-9]{1,10}$/.test(databaseOid)) {
    throw refusal(`${DEMO_RESET_APPROVED_DATABASE_OID_ENV} (oid de la base approuvée) requis.`);
  }
  const database = endpoint.slice(endpoint.indexOf("/") + 1);
  return {
    endpoint,
    identity: { systemIdentifier, database, databaseOid },
  };
}

/**
 * Garde synchrone du reset Démo (aucune connexion). L'identité live est confrontée
 * à `approval` côté serveur avant TRUNCATE pédagogique.
 */
function assertDemoResetSafety(env = process.env) {
  if (String(env.NODE_ENV ?? "").trim().toLowerCase() === "production") {
    throw resetRefusal("jamais avec NODE_ENV=production.");
  }

  const appEnv = String(env.APP_ENV ?? "").trim();
  if (appEnv !== "demo") {
    throw resetRefusal(`APP_ENV=demo requis (reçu: ${appEnv || "vide"}).`);
  }

  if (String(env.SOMAFRIK_SKIP_DEMO_SEED ?? "").trim() !== "true") {
    throw resetRefusal("SOMAFRIK_SKIP_DEMO_SEED=true est obligatoire.");
  }

  const confirmation = String(env.SOMAFRIK_DEMO_RESET_CONFIRM ?? "").trim();
  if (confirmation !== "RESET_DEMO_DATA") {
    throw resetRefusal("SOMAFRIK_DEMO_RESET_CONFIRM=RESET_DEMO_DATA requis.");
  }

  if (String(env[DEMO_RESET_AUTHORIZATION_ENV] ?? "") !== "true") {
    throw resetRefusal(`${DEMO_RESET_AUTHORIZATION_ENV}=true requis (autorisation distincte du reset).`);
  }

  const databaseUrl = String(env.DATABASE_URL ?? "").trim();
  if (!databaseUrl) {
    throw resetRefusal("DATABASE_URL Démo explicite obligatoire.");
  }

  const parsed = parseUnambiguousPostgresUrl(databaseUrl, resetRefusal);

  const marker = String(env.SOMAFRIK_DEMO_DATABASE_URL_MARKER ?? "").trim();
  if (marker.length < 8) {
    throw resetRefusal("SOMAFRIK_DEMO_DATABASE_URL_MARKER doit contenir au moins 8 caractères.");
  }
  if (!databaseUrl.includes(marker)) {
    throw resetRefusal("DATABASE_URL ne contient pas le marqueur de base Démo attendu.");
  }

  const { endpoint, identity } = readApprovedIdentity(env, parsed, resetRefusal);

  return { databaseUrl, marker, endpoint, approval: identity };
}

function scrubCredentialFields(value) {
  if (Array.isArray(value)) return value.map(scrubCredentialFields);
  if (!value || typeof value !== "object") return value;

  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (["password", "pin", "passwordHash", "pinHash", "temporaryPassword"].includes(key)) {
      continue;
    }
    result[key] = scrubCredentialFields(child);
  }
  return result;
}

function hardenBackOfficeCredentials(payload, secretHash) {
  const hash = String(secretHash ?? "").trim();
  if (!hash) {
    throw new Error("Durcissement Démo refusé : hash de credential obligatoire.");
  }

  const scrubbed = scrubCredentialFields(payload);
  if (!scrubbed || typeof scrubbed !== "object" || Array.isArray(scrubbed)) {
    throw new Error("Durcissement Démo refusé : snapshot BackOffice invalide.");
  }

  return {
    ...scrubbed,
    users: Array.isArray(scrubbed.users)
      ? scrubbed.users.map((user) => ({
          ...user,
          passwordHash: hash,
          pinHash: hash,
        }))
      : [],
  };
}

module.exports = {
  assertDemoResetSafety,
  scrubCredentialFields,
  hardenBackOfficeCredentials,
  DEMO_RESET_AUTHORIZATION_ENV,
  DEMO_RESET_APPROVED_TARGET_ENV,
  DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER_ENV,
  DEMO_RESET_APPROVED_DATABASE_OID_ENV,
  databaseEndpoint,
  parseUnambiguousPostgresUrl,
};
