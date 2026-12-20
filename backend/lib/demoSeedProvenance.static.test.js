"use strict";

/**
 * SECURITY-TENANT-01 / #1219 — preuve statique (arbitrage CTO 7582347981) : aucun chemin API ne
 * pose la GUC du seed, ne prend son verrou, n'ouvre sa portée ni n'écrit les tables de
 * provenance / le marqueur de propriété démo. La GUC et le verrou ne sont pas une frontière de
 * privilèges contre un client SQL direct ; ce test borne en revanche le code du dépôt.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..", "..");
const SCAN_DIRS = ["backend", "scripts"];

function listSources() {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(c|m)?js$/.test(entry.name) && !/\.test\.(c|m)?js$/.test(entry.name)) files.push(full);
    }
  };
  for (const dir of SCAN_DIRS) walk(path.join(ROOT, dir));
  return files.map((file) => path.relative(ROOT, file).split(path.sep).join("/"));
}

const SOURCES = listSources();
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const filesMatching = (pattern) => SOURCES.filter((file) => pattern.test(read(file))).sort();

const PROVENANCE_MODULE = "backend/db/demoSeedProvenance.js";
const SEED_CLIS = [
  "backend/scripts/demo-bootstrap-database.js",
  "backend/scripts/fix-student-pins.js",
  "backend/scripts/migrate-test-data.js",
  "backend/scripts/repair-demo-role-memberships.js",
  "backend/scripts/reset-demo-environment.js",
  "backend/scripts/seed-platform-bulk.js",
];

test("#1219 GUC somafrik.seed_writer posée uniquement par le module de provenance", () => {
  assert.deepEqual(filesMatching(/set_config\(\s*'somafrik\.seed_writer'/), [PROVENANCE_MODULE]);
  assert.deepEqual(filesMatching(/SET\s+(LOCAL\s+)?somafrik\.seed_writer/i), []);
});

test("#1219 verrou consultatif du seed pris uniquement par le module de provenance", () => {
  assert.deepEqual(filesMatching(/security-tenant-01:demo-seed/), [PROVENANCE_MODULE]);
});

test("#1219 openDemoSeedScope appelé seulement par le boot de seed et les CLI démo", () => {
  // Le module de provenance contient la définition (`async function openDemoSeedScope(client, …)`).
  const callers = filesMatching(/openDemoSeedScope\(\s*client/);
  assert.deepEqual(callers, [PROVENANCE_MODULE, "backend/db/postgresRepository.js", ...SEED_CLIS].sort());
  const repo = read("backend/db/postgresRepository.js");
  assert.equal((repo.match(/openDemoSeedScope\(/g) || []).length, 1, "un seul appel dans le dépôt PostgreSQL");
  const body = repo.slice(repo.indexOf("async runDemoSeedTransaction()"));
  assert.ok(body.slice(0, 1200).includes("openDemoSeedScope("), "l'appel est dans runDemoSeedTransaction");
  assert.equal((repo.match(/this\.runDemoSeedTransaction\(\)/g) || []).length, 1, "un seul point d'entrée");
  assert.match(repo, /if \(shouldWriteDemoSeedToPostgres\(\)\) \{\s*await this\.runDemoSeedTransaction\(\);/);
  // Arbitrage CTO option 2 : plus aucun mode « boot » (bootstrap sans approbation) ; le
  // démarrage passe par le mode "seed" avec l'approbation résolue par demoBootApproval.
  assert.deepEqual(filesMatching(/mode:\s*"boot"/), []);
  const seedTx = body.slice(0, body.indexOf("\n  }\n"));
  assert.match(seedTx, /resolveBootBootstrapApproval\(client, \{ poolConfig: this\.poolConfig \}\)/);
  assert.match(seedTx, /openDemoSeedScope\(client, \{ mode: "seed", approval: boot\.approval, source: "boot" \}\)/);
  const provenance = read(PROVENANCE_MODULE);
  assert.match(provenance, /if \(!\["seed", "existing", "reset"\]\.includes\(mode\)\)/);
});

test("#1219 LOT B : le reset Démo est une transaction unique, sans sous-processus ni crochet hors tests", () => {
  const reset = read("backend/scripts/reset-demo-environment.js");
  assert.doesNotMatch(reset, /child_process|spawnSync|execFile/, "aucun sous-processus");
  assert.equal((reset.match(/client\.query\("BEGIN"\)/g) || []).length, 2, "verifyResetTarget (lecture) + transaction unique");
  assert.equal((reset.match(/client\.query\("COMMIT"\)/g) || []).length, 1, "un seul COMMIT");
  const main = reset.slice(reset.indexOf("async function main()"));
  assert.doesNotMatch(main.slice(0, main.indexOf("\n}\n")), /hooks|afterStep/, "main ne passe aucun crochet");
  assert.doesNotMatch(reset, /process\.env\.[A-Z_]*HOOK|process\.env\.[A-Z_]*FAIL/, "aucun crochet piloté par l'environnement");
  for (const file of ["backend/lib/demoCanonicalPlanningSeed.js", "backend/lib/demoShowcaseDataSeed.js"]) {
    const source = read(file);
    for (const writer of ["writeDemoCanonicalPlanning", "writeDemoShowcaseData"]) {
      if (!source.includes(`async function ${writer}(`)) continue;
      const body = source.slice(source.indexOf(`async function ${writer}(`));
      const end = body.indexOf("\n}\n");
      assert.doesNotMatch(body.slice(0, end), /BEGIN|COMMIT|ROLLBACK|new Pool/, `${writer} n'ouvre ni ne valide de transaction`);
    }
  }
  const bulk = read("backend/scripts/seed-platform-bulk.js");
  const writer = bulk.slice(bulk.indexOf("async function writePlatformSeed("));
  assert.doesNotMatch(writer.slice(0, writer.indexOf("\n}\n")), /BEGIN|COMMIT|ROLLBACK/, "writePlatformSeed sans transaction propre");
});

test("#1219 écritures des tables de provenance et du marqueur : module de provenance et seed du dépôt seulement", () => {
  const writers = filesMatching(
    /(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(\s+TABLE)?)\s+(public\.)?(demo_seed_database|demo_seed_schools|seed_account_provenance)\b/i,
  );
  assert.deepEqual(writers, ["backend/db/demoSeedProvenance.js"]);
  const provenance = read(PROVENANCE_MODULE);
  assert.match(provenance, /AFTER INSERT ON public\.schools/);
  assert.match(provenance, /AFTER INSERT ON public\.users/);
  assert.match(provenance, /pedago_demo_history_reset_ticket_valid\(\)/);
  assert.doesNotMatch(provenance, /\.xmin\s*=/);
  assert.match(read("backend/db/demoSeedProvenanceLock.js"), /REVOKE TRUNCATE ON ALL TABLES/);
  assert.doesNotMatch(read("backend/db/demoSeedProvenanceLock.js"), /GRANT TRUNCATE ON ALL TABLES/);
  assert.match(read("backend/db/demoSeedProvenanceLock.js"), /DEMO_RESET_WIPE_TICKET_REQUIRED/);
  assert.match(read("backend/db/demoSeedProvenanceLock.js"), /REVOKE ALL ON FUNCTION \$\{fn\} FROM \$\{grantee\}/);
  const repo = read("backend/db/postgresRepository.js");
  assert.match(repo, /recordSeedAccountProvenance\(this, row\.id, "boot:ensureStudentUsers"\)/);
  assert.doesNotMatch(repo, /INSERT\s+INTO\s+seed_account_provenance\b/);
});

test("#1219 aucune route, aucun service, aucun serveur ne référence la provenance du seed", () => {
  const offenders = filesMatching(/seed_writer|demo_seed_database|demo_seed_schools|seed_account_provenance|openDemoSeedScope/)
    .filter((file) => !file.startsWith("backend/scripts/") && file !== PROVENANCE_MODULE)
    .filter((file) => !["backend/db/postgresRepository.js", "backend/db/userRolesSchema.js", "backend/db/demoSeedProvenanceLock.js"].includes(file))
    // mentions en commentaire de la politique (aucune requête)
    .filter((file) => !["backend/lib/demoSeedPolicy.js", "backend/lib/demoResetSafety.js"].includes(file));
  assert.deepEqual(offenders, []);
  for (const file of ["backend/lib/demoSeedPolicy.js", "backend/lib/demoResetSafety.js"]) {
    assert.doesNotMatch(read(file), /\.query\(/, `${file} n'exécute aucune requête`);
  }
});

