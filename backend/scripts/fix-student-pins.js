/**
 * Diagnostique et répare les PIN étudiants incohérents dans PostgreSQL.
 *
 * Contexte : chaque étudiant démo doit pouvoir se connecter avec le PIN « 1234 ».
 * Le PIN de connexion est lu dans la table `users` (role STUDENT) via la jointure
 * `users.user_code = students.student_code`. Si cette ligne manque ou contient un
 * hash qui ne correspond pas à « 1234 », la connexion échoue (401).
 *
 * Ce script (établissements de démonstration uniquement, voir #1219 ci-dessous) :
 *   1) crée la ligne `users` (role STUDENT) manquante pour chaque élève ;
 *   2) réaligne le `pin_hash` sur « 1234 » pour les seuls comptes Élève créés par le seed, et
 *      uniquement dans le canal reset Démo explicitement autorisé (sinon : diagnostic seul).
 *
 * Usage :
 *   SOMAFRIK_DEMO_SEED_AUTHORIZED=true node backend/scripts/fix-student-pins.js            # applique
 *   SOMAFRIK_DEMO_SEED_AUTHORIZED=true node backend/scripts/fix-student-pins.js --dry-run  # diagnostic
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env") });
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });

const { Pool } = require("pg");
const { resolveDatabaseUrl } = require("../db/connectionConfig");
const { hashSecret, verifySecret } = require("../services/credentialService");
const { assertDemoScopeQualified, openDemoSeedScope, seedProvenanceScopeSql, upsertSeedUser } = require("../db/demoSeedProvenance");
const { assertDemoResetSafety } = require("../lib/demoResetSafety");
const { assertDemoSeedCliAllowed } = require("../lib/demoSeedPolicy");

const DEFAULT_PIN = process.env.SOMAFRIK_DEFAULT_STUDENT_PIN || "1234";
const dryRun = process.argv.includes("--dry-run");

/**
 * SECURITY-TENANT-01 / #1219 (P0) :
 *   - autorisation explicite obligatoire, même en --dry-run (jamais en production ni avec
 *     SOMAFRIK_SKIP_DEMO_SEED=true) ;
 *   - seuls les élèves des établissements marqués démo sont analysés ;
 *   - un compte manquant est créé sans écraser aucun compte existant (même user_code ailleurs :
 *     refus et annulation) ; il ne reprend pas le contact parent (identité de connexion élève) ;
 *   - un PIN n'est réaligné que sur un compte STUDENT du même établissement créé par le seed
 *     (provenance) ; un compte réel ou personnalisé n'est jamais modifié ;
 *   - toutes les écritures dans une seule transaction, sous verrou consultatif.
 */
/**
 * Canal reset explicitement autorisé (assertDemoResetSafety) : seul canal où un PIN existant
 * peut être réaligné (arbitrage CTO 7582347981 : aucune modification de compte existant hors
 * reset). Hors reset : création des comptes manquants seulement, PIN existants laissés intacts.
 */
function resolveChannel(env) {
  try {
    return { reset: true, approval: assertDemoResetSafety(env).approval };
  } catch {
    assertDemoSeedCliAllowed(env, { script: "fix-student-pins" });
    return { reset: false, approval: null };
  }
}

async function main() {
  const channel = resolveChannel(process.env);
  const pool = new Pool({ connectionString: resolveDatabaseUrl() });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // #1219 : base démo existante exigée ; en reset, identité approuvée vérifiée avant écriture.
    if (channel.reset) {
      await openDemoSeedScope(client, { mode: "reset", approval: channel.approval });
    } else {
      assertDemoScopeQualified(await openDemoSeedScope(client, { mode: "existing" }), "fix-student-pins");
    }

    const { rows: students } = await client.query(
      `SELECT st.school_id, st.student_code, st.first_name, st.last_name, st.status,
              u.id AS user_id, u.pin_hash, u.role AS user_role,
              (u.id IS NOT NULL AND ${seedProvenanceScopeSql("u")}) AS seeded
       FROM students st
       JOIN demo_seed_schools dss ON dss.school_id = st.school_id
       LEFT JOIN users u
         ON u.school_id = st.school_id AND u.user_code = st.student_code
       ORDER BY st.student_code`
    );

    const missing = [];
    const broken = [];
    const untouched = [];
    for (const row of students) {
      if (!row.user_id) {
        missing.push(row);
      } else if (!verifySecret(DEFAULT_PIN, row.pin_hash)) {
        if (row.seeded && row.user_role === "STUDENT") broken.push(row);
        else untouched.push(row);
      }
    }

    console.log(`Élèves analysés (établissements démo) : ${students.length}`);
    console.log(`  • Comptes de connexion manquants : ${missing.length}`);
    console.log(
      `  • PIN incohérents réalignables (comptes du seed) : ${broken.length}` +
        (channel.reset ? "" : " — non réalignés hors canal reset Démo"),
    );
    console.log(`  • PIN différents laissés intacts (comptes hors seed) : ${untouched.length}`);

    if (dryRun) {
      await client.query("ROLLBACK");
      console.log("Mode --dry-run : aucune modification appliquée.");
      return;
    }

    let created = 0;
    let repaired = 0;
    const pinHash = hashSecret(DEFAULT_PIN);
    for (const row of missing) {
      await upsertSeedUser(
        client,
        {
          school_id: row.school_id,
          user_code: row.student_code,
          first_name: row.first_name,
          last_name: row.last_name,
          email: "",
          phone: "",
          password_hash: null,
          pin_hash: pinHash,
          role: "STUDENT",
          status: row.status || "active",
        },
        { source: "cli:fix-student-pins" },
      );
      created += 1;
    }

    for (const row of channel.reset ? broken : []) {
      const result = await client.query(
        `UPDATE users u SET pin_hash = $1, updated_at = NOW()
         WHERE u.id = $2 AND u.school_id = $3 AND u.role = 'STUDENT' AND ${seedProvenanceScopeSql("u")}`,
        [pinHash, row.user_id, row.school_id],
      );
      repaired += result.rowCount;
    }

    await client.query("COMMIT");
    console.log(`Comptes de connexion créés : ${created}`);
    console.log(`PIN réalignés sur ${DEFAULT_PIN} : ${repaired}`);
    console.log("Correction terminée.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.code ? `${error.code}: ${error.message}` : error);
    process.exit(1);
  });
}

module.exports = { main };
