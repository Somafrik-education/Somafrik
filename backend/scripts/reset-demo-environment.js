"use strict";

/**
 * Reset contrôlé du dataset public Démo — SECURITY-TENANT-01 / #1219 (LOT B, mandat CTO
 * « Correction des derniers blocages P0 »).
 *
 * UNE transaction PostgreSQL couvre, dans l'ordre : vérification de la base Démo approuvée
 * (verrou consultatif, session_replication_role, marqueur persistant, identité courante =
 * identité du marqueur = identité approuvée, oid compris), purge, seed public, abonnement,
 * planning canonique, données de démonstration, durcissement des identifiants et validation
 * finale du dataset. Tout échec, à n'importe quelle étape, annule l'ensemble (ROLLBACK) : la
 * base revient à son état antérieur complet. Aucun sous-processus, aucune seconde connexion.
 */
const { Pool } = require("pg");
const { hashSecret } = require("../services/credentialService");
const {
  assertDemoResetSafety,
  hardenBackOfficeCredentials,
} = require("../lib/demoResetSafety");
const { resolveDemoInternalSeedPin } = require("../lib/demoGatewayPolicy");
const {
  writeDemoCanonicalPlanning,
} = require("../lib/demoCanonicalPlanningSeed");
const { writeDemoShowcaseData } = require("../lib/demoShowcaseDataSeed");
const {
  buildPublicDemoPlatformSeed,
  verifyPublicDemoSeed,
} = require("../lib/demoPublicPlatformSeed");
const {
  openDemoSeedScope,
  seedProvenanceScopeSql,
} = require("../db/demoSeedProvenance");
const { writePlatformSeed } = require("./seed-platform-bulk");

const PUBLIC_DEMO_LOGIN_CODE = "CD-IN-26-001";
const PUBLIC_DEMO_SUBSCRIPTION_START = "01-09-2026";
const PUBLIC_DEMO_SUBSCRIPTION_END = "31-12-2099";

/**
 * #1219 : vérifie, dans une transaction et sous le verrou du seed, que la cible est la base Démo
 * approuvée (marqueur persistant de propriété démo, identité courante, identité approuvée).
 * Aucune écriture (ROLLBACK). Contrôle préalable fail-fast ; la transaction unique du reset
 * revérifie elle-même avant la purge.
 */
async function verifyResetTarget(databaseUrl, approval) {
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const scope = await openDemoSeedScope(client, { mode: "reset", approval });
    await client.query("ROLLBACK");
    return scope;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

/** Durcissement des identifiants : comptes du seed (provenance) et snapshot BackOffice. */
async function hardenDemoCredentials(client, internalSeedPin) {
  const secretHash = hashSecret(internalSeedPin);
  const users = await client.query(
    `UPDATE users u
     SET password_hash = $1, pin_hash = $1, updated_at = NOW()
     WHERE u.status = 'active'
       AND ${seedProvenanceScopeSql("u")}
     RETURNING u.id`,
    [secretHash],
  );

  const state = await client.query(
    `SELECT state_payload
     FROM backoffice_state
     WHERE state_key = 'default'
     FOR UPDATE`,
  );
  if (state.rows[0]?.state_payload) {
    const hardenedPayload = hardenBackOfficeCredentials(
      state.rows[0].state_payload,
      secretHash,
    );
    await client.query(
      `UPDATE backoffice_state
       SET state_payload = $1::jsonb, updated_at = NOW()
       WHERE state_key = 'default'`,
      [JSON.stringify(hardenedPayload)],
    );
  }
  return { rotatedUsers: users.rowCount };
}

function patchEffectiveDemoSubscriptionState(payload = {}) {
  const next = payload && typeof payload === "object" ? { ...payload } : {};
  const schools = Array.isArray(next.schools)
    ? next.schools.map((row) => ({ ...row }))
    : [];
  const subscriptions = Array.isArray(next.subscriptions)
    ? next.subscriptions.map((row) => ({ ...row }))
    : [];

  const schoolIndexes = [];
  schools.forEach((school, index) => {
    const identities = [school?.loginCode, school?.publicId, school?.code]
      .map((value) =>
        String(value ?? "")
          .trim()
          .toUpperCase(),
      )
      .filter(Boolean);
    if (identities.includes(PUBLIC_DEMO_LOGIN_CODE)) schoolIndexes.push(index);
  });

  if (schoolIndexes.length !== 1) {
    throw new Error(
      `PUBLIC_DEMO_EFFECTIVE_SCHOOL_NOT_FOUND:${schoolIndexes.length}`,
    );
  }

  const schoolIndex = schoolIndexes[0];
  const schoolCode = String(schools[schoolIndex]?.code ?? "").trim();
  schools[schoolIndex] = {
    ...schools[schoolIndex],
    subscriptionPlan: "Essentiel",
    subscriptionStartDate: PUBLIC_DEMO_SUBSCRIPTION_START,
    subscriptionEndDate: PUBLIC_DEMO_SUBSCRIPTION_END,
    validationStatus: "Validé",
    subscriptionStatus: "À jour",
  };

  const subscriptionIndexes = [];
  subscriptions.forEach((subscription, index) => {
    const subscriptionSchoolCode = String(
      subscription?.schoolCode ?? "",
    ).trim();
    if (
      subscriptionSchoolCode === schoolCode ||
      subscriptionSchoolCode === PUBLIC_DEMO_LOGIN_CODE
    ) {
      subscriptionIndexes.push(index);
    }
  });

  if (subscriptionIndexes.length !== 1) {
    throw new Error(
      `PUBLIC_DEMO_EFFECTIVE_SUBSCRIPTION_NOT_FOUND:${subscriptionIndexes.length}`,
    );
  }

  const subscriptionIndex = subscriptionIndexes[0];
  subscriptions[subscriptionIndex] = {
    ...subscriptions[subscriptionIndex],
    plan: "Essentiel",
    status: "Actif",
    paymentStatus: "À jour",
    startDate: PUBLIC_DEMO_SUBSCRIPTION_START,
    endDate: PUBLIC_DEMO_SUBSCRIPTION_END,
  };

  return {
    payload: { ...next, schools, subscriptions },
    schoolCode,
    schools: schoolIndexes.length,
    subscriptions: subscriptionIndexes.length,
  };
}

function verifyEffectiveDemoSubscriptionState(payload = {}) {
  const schools = Array.isArray(payload?.schools) ? payload.schools : [];
  const subscriptions = Array.isArray(payload?.subscriptions)
    ? payload.subscriptions
    : [];
  const school = schools.find((row) =>
    [row?.loginCode, row?.publicId]
      .map((value) =>
        String(value ?? "")
          .trim()
          .toUpperCase(),
      )
      .includes(PUBLIC_DEMO_LOGIN_CODE),
  );
  const schoolCode = String(school?.code ?? "").trim();
  const subscription = subscriptions.find((row) => {
    const subscriptionSchoolCode = String(row?.schoolCode ?? "").trim();
    return (
      subscriptionSchoolCode === schoolCode ||
      subscriptionSchoolCode === PUBLIC_DEMO_LOGIN_CODE
    );
  });

  return Boolean(
    school &&
    school.subscriptionPlan === "Essentiel" &&
    school.subscriptionStartDate === PUBLIC_DEMO_SUBSCRIPTION_START &&
    school.subscriptionEndDate === PUBLIC_DEMO_SUBSCRIPTION_END &&
    school.validationStatus === "Validé" &&
    school.subscriptionStatus === "À jour" &&
    subscription &&
    subscription.plan === "Essentiel" &&
    subscription.status === "Actif" &&
    subscription.paymentStatus === "À jour" &&
    subscription.startDate === PUBLIC_DEMO_SUBSCRIPTION_START &&
    subscription.endDate === PUBLIC_DEMO_SUBSCRIPTION_END,
  );
}

async function keepPublicDemoSubscriptionActive(client) {
  const result = await client.query(
    `UPDATE subscriptions sub
       SET status = 'active',
           start_date = DATE '2026-09-01',
           end_date = DATE '2099-12-31',
           updated_at = NOW()
       FROM schools s
       WHERE sub.school_id = s.id
         AND s.login_code = $1
       RETURNING sub.id, TO_CHAR(sub.end_date, 'YYYY-MM-DD') AS end_date, sub.status`,
    [PUBLIC_DEMO_LOGIN_CODE],
  );
  if (result.rowCount !== 1) {
    throw new Error(`PUBLIC_DEMO_SUBSCRIPTION_NOT_FOUND:${result.rowCount}`);
  }

  const state = await client.query(
    `SELECT state_payload
       FROM backoffice_state
       WHERE state_key = 'default'
       FOR UPDATE`,
  );
  if (!state.rows[0]?.state_payload) {
    throw new Error("PUBLIC_DEMO_EFFECTIVE_STATE_MISSING");
  }
  const patchedState = patchEffectiveDemoSubscriptionState(
    state.rows[0].state_payload,
  );
  await client.query(
    `UPDATE backoffice_state
       SET state_payload = $1::jsonb, updated_at = NOW()
       WHERE state_key = 'default'`,
    [JSON.stringify(patchedState.payload)],
  );

  return {
    subscriptions: result.rowCount,
    status: result.rows[0].status,
    endDate: result.rows[0].end_date,
    effectiveSchools: patchedState.schools,
    effectiveSubscriptions: patchedState.subscriptions,
  };
}

async function verifyDataset(client) {
  const result = await client.query(
    `SELECT
         (SELECT COUNT(*)::int FROM countries) AS countries,
         (SELECT COUNT(*)::int FROM countries WHERE iso_code = 'CD') AS cd_countries,
         (SELECT COUNT(*)::int FROM schools) AS schools,
         (SELECT COUNT(*)::int FROM schools WHERE login_code = 'CD-IN-26-001') AS public_demo_schools,
         (SELECT COUNT(*)::int
            FROM subscriptions sub
            JOIN schools s ON s.id = sub.school_id
           WHERE s.login_code = 'CD-IN-26-001'
             AND sub.status = 'active'
             AND sub.end_date >= CURRENT_DATE) AS valid_demo_subscriptions,
         (SELECT COUNT(*)::int FROM classes) AS classes,
         (SELECT COUNT(*)::int FROM students) AS students,
         (SELECT COUNT(*)::int FROM teachers) AS teachers,
         (SELECT COUNT(*)::int FROM teacher_assignments WHERE status = 'active') AS teacher_assignments,
         (SELECT COUNT(*)::int FROM payments) AS payments,
         (SELECT COUNT(*)::int FROM student_fee_obligations WHERE archived_at IS NULL) AS student_fee_obligations,
         (SELECT COUNT(*)::int FROM payment_allocations WHERE reversed_at IS NULL) AS payment_allocations,
         (SELECT COUNT(*)::int FROM report_cards WHERE status <> 'archived') AS report_cards,
         (SELECT COUNT(*)::int FROM course_schedule_weekly_slots WHERE status = 'active') AS course_schedule_weekly_slots,
         (SELECT COUNT(*)::int FROM users WHERE role IN ('SUPER_ADMIN','COUNTRY_ADMIN')) AS privileged_users,
         (SELECT COUNT(*)::int FROM users WHERE COALESCE(phone, '') <> '') AS users_with_phone,
         (SELECT COUNT(*)::int FROM users WHERE COALESCE(email, '') <> '' AND email NOT LIKE '%@demo.somafrik.invalid') AS users_with_external_email,
         (SELECT COUNT(*)::int FROM students WHERE COALESCE(parent_phone, '') <> '') AS students_with_parent_phone,
         (SELECT COUNT(*)::int FROM students WHERE COALESCE(parent_email, '') <> '' AND parent_email NOT LIKE '%@demo.somafrik.invalid') AS students_with_external_parent_email,
         (SELECT COUNT(*)::int FROM schools WHERE COALESCE(phone, '') <> '' OR COALESCE(email, '') NOT LIKE '%@demo.somafrik.invalid') AS schools_with_external_contact`,
  );
  const counts = result.rows[0];
  const state = await client.query(
    `SELECT state_payload
       FROM backoffice_state
       WHERE state_key = 'default'`,
  );
  counts.effective_demo_subscription_state =
    verifyEffectiveDemoSubscriptionState(state.rows[0]?.state_payload) ? 1 : 0;

  const invalidShape =
    !counts ||
    counts.countries !== 1 ||
    counts.cd_countries !== 1 ||
    counts.schools !== 1 ||
    counts.public_demo_schools !== 1 ||
    counts.valid_demo_subscriptions !== 1 ||
    counts.effective_demo_subscription_state !== 1 ||
    counts.classes !== 10 ||
    counts.students !== 200 ||
    counts.teachers !== 20 ||
    counts.teacher_assignments < 40 ||
    counts.payments !== 200 ||
    counts.student_fee_obligations !== 400 ||
    counts.payment_allocations < 1 ||
    counts.report_cards !== 200 ||
    counts.course_schedule_weekly_slots < 40 ||
    counts.privileged_users !== 0 ||
    counts.users_with_phone !== 0 ||
    counts.users_with_external_email !== 0 ||
    counts.students_with_parent_phone !== 0 ||
    counts.students_with_external_parent_email !== 0 ||
    counts.schools_with_external_contact !== 0;

  if (invalidShape) {
    throw new Error(
      `Dataset public Démo invalide : ${JSON.stringify(counts || {})}`,
    );
  }
  return counts;
}

const RESET_STEPS = Object.freeze([
  "scope",
  "purge",
  "seed",
  "subscription",
  "planning",
  "showcase",
  "hardening",
  "validation",
]);

/**
 * Reset Démo en UNE transaction. `hooks.afterStep(step, client)` (appelants en processus
 * uniquement : tests d'atomicité ; aucune variable d'environnement, aucune entrée CLI) est
 * invoqué à la fin de chaque étape, dans la transaction, avant COMMIT.
 */
async function runDemoResetTransaction({
  databaseUrl,
  approval,
  internalSeedPin,
  hooks = {},
  log = console.log,
}) {
  const afterStep =
    typeof hooks.afterStep === "function" ? hooks.afterStep : async () => {};
  const pool = new Pool({ connectionString: databaseUrl });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const scope = await openDemoSeedScope(client, { mode: "reset", approval });
    await afterStep("scope", client);

    const seed = buildPublicDemoPlatformSeed();
    log(
      `Dataset public Démo préparé : ${JSON.stringify(verifyPublicDemoSeed(seed))}`,
    );
    await writePlatformSeed(client, seed, {
      fresh: true,
      log,
      approval,
      afterPurge: () => afterStep("purge", client),
    });
    await afterStep("seed", client);

    const subscription = await keepPublicDemoSubscriptionActive(client);
    await afterStep("subscription", client);
    const planning = await writeDemoCanonicalPlanning(client);
    await afterStep("planning", client);
    const showcase = await writeDemoShowcaseData(client);
    await afterStep("showcase", client);
    const hardening = await hardenDemoCredentials(client, internalSeedPin);
    await afterStep("hardening", client);
    const counts = await verifyDataset(client);
    await afterStep("validation", client);

    await client.query("COMMIT");
    return { scope, subscription, planning, showcase, hardening, counts };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const { databaseUrl, approval, endpoint } = assertDemoResetSafety(
    process.env,
  );
  const internalSeedPin = resolveDemoInternalSeedPin(process.env);

  // #1219 : base Démo approuvée vérifiée AVANT toute purge (fail-fast ; revérifiée dans la
  // transaction unique du reset).
  const target = await verifyResetTarget(databaseUrl, approval);
  console.log(
    `Base Démo approuvée vérifiée : ${endpoint} (statut ${target.status}).`,
  );

  console.log("Reset contrôlé du dataset public Démo (transaction unique)…");
  const { subscription, planning, showcase, hardening, counts } =
    await runDemoResetTransaction({
      databaseUrl,
      approval,
      internalSeedPin,
    });
  console.log(
    `Abonnement public Démo actif : ${JSON.stringify(subscription)}.`,
  );
  console.log(`Planning Démo canonique : ${JSON.stringify(planning)}.`);
  console.log(`Showcase Démo canonique : ${JSON.stringify(showcase)}.`);
  console.log(`Credentials Démo durcis : ${hardening.rotatedUsers} comptes.`);
  console.log(`Dataset public Démo vérifié : ${JSON.stringify(counts)}`);
  console.log("Reset Démo validé et committé en une transaction.");
  console.log(
    "Rappel : seul le port public de la passerelle Démo doit être publié.",
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}

module.exports = {
  RESET_STEPS,
  hardenDemoCredentials,
  runDemoResetTransaction,
  verifyResetTarget,
  keepPublicDemoSubscriptionActive,
  patchEffectiveDemoSubscriptionState,
  verifyDataset,
  verifyEffectiveDemoSubscriptionState,
};
