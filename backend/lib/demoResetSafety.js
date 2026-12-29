const DEMO_RESET_AUTHORIZATION_ENV = "SOMAFRIK_DEMO_RESET_AUTHORIZED";
const DEMO_RESET_APPROVED_TARGET_ENV = "SOMAFRIK_DEMO_RESET_APPROVED_TARGET";
const DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER_ENV = "SOMAFRIK_DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER";
const DEMO_RESET_APPROVED_DATABASE_OID_ENV = "SOMAFRIK_DEMO_RESET_APPROVED_DATABASE_OID";
const DEMO_BOOTSTRAP_APPROVED_TARGET_ENV = "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET";
const DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER_ENV = "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER";
const DEMO_BOOTSTRAP_APPROVED_DATABASE_OID_ENV = "SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID";

function resetRefusal(message) {
  const error = new Error(`Reset Démo refusé : ${message}`);
  error.code = "DEMO_RESET_NOT_AUTHORIZED";
  return error;
}

/** Endpoint exact host:port/base d'une URL PostgreSQL (port 5432 par défaut). */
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

/**
 * Garde du canal reset Démo (SECURITY-TENANT-01 / #1219, arbitrage CTO 7582347981).
 * APP_ENV, confirmation et sous-chaîne d'URL restent exigés mais ne suffisent plus :
 *   - autorisation explicite distincte du reset (SOMAFRIK_DEMO_RESET_AUTHORIZED=true), distincte
 *     aussi de l'autorisation du seed non destructif ;
 *   - jamais en production (NODE_ENV=production) ;
 *   - endpoint exact approuvé (host:port/base, sans paramètre host/port/dbname d'URL) ;
 *   - identifiant système du cluster ET oid de la base approuvés, vérifiés ensuite côté serveur, avec le marqueur
 *     persistant de propriété démo, DANS la transaction et AVANT toute purge
 *     (openDemoSeedScope mode "reset").
 * Synchrone : n'ouvre aucune connexion.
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

  const approval = readApprovedIdentity(env, parsed, {
    targetEnv: DEMO_RESET_APPROVED_TARGET_ENV,
    systemIdentifierEnv: DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER_ENV,
    databaseOidEnv: DEMO_RESET_APPROVED_DATABASE_OID_ENV,
    refusal: resetRefusal,
  });

  return { databaseUrl, marker, endpoint: approval.endpoint, approval: approval.identity };
}

/** URL PostgreSQL non ambiguë (aucun paramètre host/hostaddr/port/dbname/service). */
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

/**
 * Identité approuvée indépendamment : endpoint exact host:port/base, identifiant système du
 * cluster et oid de la base. Les trois sont exigés ; la comparaison avec la base réelle a lieu
 * côté serveur, dans la transaction (openDemoSeedScope).
 */
function readApprovedIdentity(env, parsed, { targetEnv, systemIdentifierEnv, databaseOidEnv, refusal }) {
  const endpoint = databaseEndpoint(parsed);
  const approvedTarget = String(env[targetEnv] ?? "").trim().toLowerCase();
  if (!approvedTarget) {
    throw refusal(`${targetEnv}=<host:port/base> approuvé requis.`);
  }
  if (approvedTarget !== endpoint) {
    throw refusal(`DATABASE_URL ne désigne pas l'endpoint approuvé (${targetEnv}).`);
  }
  const systemIdentifier = String(env[systemIdentifierEnv] ?? "").trim();
  if (!/^[0-9]{6,20}$/.test(systemIdentifier)) {
    throw refusal(`${systemIdentifierEnv} (identifiant système du cluster approuvé) requis.`);
  }
  const databaseOid = String(env[databaseOidEnv] ?? "").trim();
  if (!/^[0-9]{1,10}$/.test(databaseOid)) {
    throw refusal(`${databaseOidEnv} (oid de la base approuvée) requis.`);
  }
  return {
    endpoint,
    identity: { systemIdentifier, database: endpoint.slice(endpoint.indexOf("/") + 1), databaseOid },
  };
}

function bootstrapRefusal(message) {
  const error = new Error(`Bootstrap Démo refusé : ${message}`);
  error.code = "DEMO_BOOTSTRAP_NOT_APPROVED";
  return error;
}

/**
 * #1219 — identité approuvée exigée AVANT le bootstrap d'une base vierge et son DDL.
 * `required: false` : retourne null si aucune variable d'approbation n'est posée (le bootstrap
 * sera alors refusé par openDemoSeedScope) ; une approbation partielle ou incohérente est
 * toujours refusée. Synchrone : n'ouvre aucune connexion.
 */
function resolveDemoBootstrapApproval(env = process.env, { required = true } = {}) {
  const keys = [
    DEMO_BOOTSTRAP_APPROVED_TARGET_ENV,
    DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER_ENV,
    DEMO_BOOTSTRAP_APPROVED_DATABASE_OID_ENV,
  ];
  if (!required && keys.every((key) => !String(env[key] ?? "").trim())) return null;
  const databaseUrl = String(env.DATABASE_URL ?? "").trim();
  if (!databaseUrl) throw bootstrapRefusal("DATABASE_URL explicite obligatoire.");
  const parsed = parseUnambiguousPostgresUrl(databaseUrl, bootstrapRefusal);
  return readApprovedIdentity(env, parsed, {
    targetEnv: DEMO_BOOTSTRAP_APPROVED_TARGET_ENV,
    systemIdentifierEnv: DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER_ENV,
    databaseOidEnv: DEMO_BOOTSTRAP_APPROVED_DATABASE_OID_ENV,
    refusal: bootstrapRefusal,
  }).identity;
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
  DEMO_BOOTSTRAP_APPROVED_DATABASE_OID_ENV,
  DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER_ENV,
  DEMO_BOOTSTRAP_APPROVED_TARGET_ENV,
  DEMO_RESET_APPROVED_DATABASE_OID_ENV,
  DEMO_RESET_APPROVED_SYSTEM_IDENTIFIER_ENV,
  DEMO_RESET_APPROVED_TARGET_ENV,
  DEMO_RESET_AUTHORIZATION_ENV,
  assertDemoResetSafety,
  databaseEndpoint,
  parseUnambiguousPostgresUrl,
  resolveDemoBootstrapApproval,
  scrubCredentialFields,
  hardenBackOfficeCredentials,
};
