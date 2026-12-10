/** Désactive le rechargement automatique des données de démonstration (backend/data.js). */

let demoSeedIntegrityPrepared = false;

function isProductionEnvironment(env = process.env) {
  return env.NODE_ENV === "production";
}

function normalizeDemoRole(role) {
  return String(role ?? "")
    .trim()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toUpperCase();
}

/**
 * Les comptes Élève du seed ne peuvent pas être insérés dans `users` avant les
 * lignes `students` : le trigger d'identité lève STUDENT_CANONICAL_IDENTIFIER_REQUIRED.
 * `ensureStudentUsers()` les crée ensuite depuis le matricule PostgreSQL.
 */
function isStudentDemoAccount(user) {
  const normalized = normalizeDemoRole(user?.role);
  return normalized === "STUDENT" || normalized === "ELEVE / ETUDIANT";
}

/**
 * Identité de connexion du compte élève (users.email / users.phone).
 * Le contact parent (students.parent_email / parent_phone) n'est pas une
 * identité de login élève : le recopier viole uq_users_school_email/phone
 * dès qu'un compte Parent occupe déjà le même couple établissement+email.
 */
function resolveStudentDemoLoginIdentity(student, userAccounts = []) {
  const keys = new Set(
    [student?.matricule, student?.publicId, student?.loginCode, student?.identifier]
      .map((value) => String(value ?? "").trim())
      .filter(Boolean),
  );
  if (!keys.size) {
    return { email: "", phone: "" };
  }
  const match = (Array.isArray(userAccounts) ? userAccounts : []).find(
    (user) => isStudentDemoAccount(user) && keys.has(String(user.publicId ?? "").trim()),
  );
  return {
    email: String(match?.email ?? "").trim(),
    phone: String(match?.phone ?? "").trim(),
  };
}

function prepareDemoSeedIntegrity() {
  if (demoSeedIntegrityPrepared) return;

  // Normalisation paresseuse : elle n'est exécutée que lorsque le seed est autorisé.
  // Le tableau est muté en place car postgresRepository conserve la même référence
  // de module `backend/data.js` pendant tout le bootstrap.
  const seedData = require("../data");
  const { buildDemoSubscriptions } = require("./demoSeedSubscriptions");
  const normalizedSubscriptions = buildDemoSubscriptions({
    subscriptions: seedData.subscriptions,
    platformSchools: seedData.platformSchools,
    countries: seedData.countries,
  });

  seedData.subscriptions.splice(
    0,
    seedData.subscriptions.length,
    ...normalizedSubscriptions,
  );
  const { applySuperadminSeedSecrets } = require("./superadminSeedSecret");
  applySuperadminSeedSecrets(seedData);
  const { materializeAccountSecretHashes } = require("../services/credentialService");
  for (const user of seedData.userAccounts ?? []) {
    materializeAccountSecretHashes(user);
  }
  demoSeedIntegrityPrepared = true;
}

function shouldSeedDemoData(env = process.env) {
  if (env.SOMAFRIK_SKIP_DEMO_SEED === "true") {
    return false;
  }
  if (isProductionEnvironment(env)) {
    return false;
  }
  prepareDemoSeedIntegrity();
  return true;
}

/**
 * SECURITY-TENANT-01 / #1219 (P0) — écriture du seed démo dans PostgreSQL.
 *
 * `shouldSeedDemoData` ne décrit que l'activation des fixtures démo (dépôt mémoire de
 * secours, jamais en production). L'écriture dans une base PostgreSQL est désormais
 * refusée par défaut : elle exige une autorisation explicite
 * `SOMAFRIK_DEMO_SEED_AUTHORIZED=true`, et reste interdite si `NODE_ENV=production` ou
 * `SOMAFRIK_SKIP_DEMO_SEED=true`, même autorisée. Une base vierge n'est jamais une
 * autorisation suffisante : aucune heuristique sur le contenu de la base n'intervient ici.
 */
const DEMO_SEED_AUTHORIZATION_ENV = "SOMAFRIK_DEMO_SEED_AUTHORIZED";

function demoSeedPostgresRefusal(env = process.env) {
  if (isProductionEnvironment(env)) return "NODE_ENV=production";
  if (env.SOMAFRIK_SKIP_DEMO_SEED === "true") return "SOMAFRIK_SKIP_DEMO_SEED=true";
  if (env[DEMO_SEED_AUTHORIZATION_ENV] !== "true") {
    return `${DEMO_SEED_AUTHORIZATION_ENV}=true absent`;
  }
  return null;
}

function shouldWriteDemoSeedToPostgres(env = process.env) {
  if (demoSeedPostgresRefusal(env)) return false;
  return shouldSeedDemoData(env);
}

/**
 * Garde des scripts CLI d'alimentation démo (seed-platform-bulk, migrate-test-data,
 * fix-student-pins). Même règle que le boot. Seule exception : le reset Démo contrôlé
 * (reset-demo-environment.js), déjà gardé par assertDemoResetSafety (APP_ENV=demo,
 * SOMAFRIK_SKIP_DEMO_SEED=true pour l'API, confirmation explicite, marqueur d'URL), qui
 * passe `allowDemoReset: true` pour le seul writer bulk en mode --fresh.
 */
function assertDemoSeedCliAllowed(env = process.env, { allowDemoReset = false, script = "seed" } = {}) {
  if (allowDemoReset) {
    const { assertDemoResetSafety } = require("./demoResetSafety");
    try {
      assertDemoResetSafety(env);
      return { channel: "demo-reset" };
    } catch {
      // Pas un reset Démo contrôlé : la règle générale s'applique.
    }
  }
  const refusal = demoSeedPostgresRefusal(env);
  if (refusal) {
    const error = new Error(
      `SECURITY-TENANT-01/#1219 : ${script} refusé (${refusal}). ` +
        `L'écriture du seed démo exige ${DEMO_SEED_AUTHORIZATION_ENV}=true, hors production et sans SOMAFRIK_SKIP_DEMO_SEED=true.`,
    );
    error.code = "DEMO_SEED_NOT_AUTHORIZED";
    throw error;
  }
  return { channel: "authorized" };
}

function assertProductionSecurityConfiguration(env = process.env) {
  if (!isProductionEnvironment(env)) {
    return;
  }

  if (env.SOMAFRIK_SKIP_DEMO_SEED !== "true") {
    throw new Error(
      "Configuration de production invalide : SOMAFRIK_SKIP_DEMO_SEED=true est obligatoire pour empêcher la création des comptes de démonstration.",
    );
  }

  // S2.2 — aucun fallback mémoire / seed « best effort » en production.
  if (env.SOMAFRIK_DB_REQUIRED === "false") {
    throw new Error(
      "Configuration de production invalide : SOMAFRIK_DB_REQUIRED=false est interdit (PostgreSQL obligatoire, aucun fallback mémoire).",
    );
  }

  const { assertProductionSuperadminSecret } = require("./superadminSeedSecret");
  assertProductionSuperadminSecret(env);
}

module.exports = {
  isProductionEnvironment,
  isStudentDemoAccount,
  resolveStudentDemoLoginIdentity,
  shouldSeedDemoData,
  shouldWriteDemoSeedToPostgres,
  demoSeedPostgresRefusal,
  assertDemoSeedCliAllowed,
  DEMO_SEED_AUTHORIZATION_ENV,
  assertProductionSecurityConfiguration,
};
