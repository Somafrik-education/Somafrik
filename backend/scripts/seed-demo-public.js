"use strict";

/**
 * Adaptateur strictement Démo publique.
 *
 * Le writer PostgreSQL historique de seed-platform-bulk.js reste inchangé :
 * on lui fournit ici le builder public DRC réduit (1 école / 10 classes /
 * 200 élèves / 20 enseignants) au lieu du catalogue de charge bulk.
 *
 * Ce script n'est jamais utilisé par PROD/PREPROD. #1219 / LOT B : il ne purge plus
 * (--fresh refusé) ; la purge du dataset public Démo n'existe que dans demo:reset
 * (reset-demo-environment.js, transaction unique). Sans --fresh : seed non destructif
 * (base vierge à l'identité approuvée ou base démo marquée).
 */
const { buildPublicDemoPlatformSeed, verifyPublicDemoSeed } = require("../lib/demoPublicPlatformSeed");

const bulkSeedModulePath = require.resolve("../lib/bulkPlatformSeed");
const publicBuilder = () => {
  const seed = buildPublicDemoPlatformSeed();
  const proof = verifyPublicDemoSeed(seed);
  console.log(`Dataset public Démo préparé : ${JSON.stringify(proof)}`);
  return seed;
};

// seed-platform-bulk.js dépend uniquement de buildBulkPlatformSeed depuis ce
// module. L'injection est locale à ce processus Node dédié, avant le require du
// writer ; aucune mutation du runtime API n'est possible.
require.cache[bulkSeedModulePath] = {
  id: bulkSeedModulePath,
  filename: bulkSeedModulePath,
  loaded: true,
  exports: { buildBulkPlatformSeed: publicBuilder },
  children: [],
  paths: [],
};

// #1219 / LOT B : signale au writer qu'il tourne pour le dataset public (refus de --fresh).
process.env.SOMAFRIK_PUBLIC_DEMO_SEED_ADAPTER = "1";
// Le writer n'exécute plus rien au simple require (SECURITY-TENANT-01 / H2) : appel explicite.
require("./seed-platform-bulk").runCli();
