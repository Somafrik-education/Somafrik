#!/usr/bin/env node
"use strict";

/**
 * SECURITY-TENANT-01 / #1219 (arbitrage CTO, option 2) — étape CI en lecture seule.
 *
 * Lit l'identifiant système du service PostgreSQL ÉPHÉMÈRE du job et l'écrit sur stdout sous
 * la forme `SOMAFRIK_TEST_DISPOSABLE_CLUSTER_SYSTEM_IDENTIFIER=<id>`, à ajouter à
 * $GITHUB_ENV. C'est l'approbation indépendante, limitée à ce cluster, du bootstrap Démo des
 * bases de tests jetables au démarrage du backend (db/demoBootApproval.js), qui revérifie
 * NODE_ENV=test, l'endpoint loopback, le nom et l'OID de chaque base avant tout DDL.
 *
 * Refus (code 1, rien sur stdout) : hors GitHub Actions, NODE_ENV ≠ test, URL non
 * locale/jetable (disposableTestDatabaseGuard), adresse serveur non locale. Aucune écriture :
 * transaction READ ONLY.
 */

const { Client } = require("pg");
const {
  assertDisposableLocalDatabaseUrl,
  isLoopbackOrPrivateAddress,
} = require("../lib/disposableTestDatabaseGuard");
const { DISPOSABLE_TEST_CLUSTER_ENV } = require("../db/demoBootApproval");

function refuse(message) {
  console.error(`approve-disposable-test-cluster : refus — ${message}`);
  process.exit(1);
}

async function main(env = process.env) {
  if (env.GITHUB_ACTIONS !== "true") refuse("réservé aux jobs CI à service PostgreSQL éphémère.");
  if (String(env.NODE_ENV ?? "").trim().toLowerCase() !== "test") refuse("NODE_ENV=test requis.");
  const databaseUrl = String(env.DATABASE_URL ?? "").trim();
  try {
    assertDisposableLocalDatabaseUrl(databaseUrl, env);
  } catch (error) {
    refuse(error.message);
  }
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const { rows } = await client.query(
      `SELECT (SELECT system_identifier::text FROM pg_catalog.pg_control_system()) AS id,
              pg_catalog.host(pg_catalog.inet_server_addr()) AS addr`,
    );
    await client.query("ROLLBACK");
    const { id, addr } = rows[0] ?? {};
    if (addr != null && !isLoopbackOrPrivateAddress(addr)) refuse("adresse serveur non locale.");
    if (!/^[0-9]{6,20}$/.test(String(id ?? ""))) refuse("identifiant système illisible.");
    process.stdout.write(`${DISPOSABLE_TEST_CLUSTER_ENV}=${id}\n`);
    console.error("approve-disposable-test-cluster : cluster éphémère du job approuvé (lecture seule).");
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((error) => refuse(error.message));
}

module.exports = { main };
