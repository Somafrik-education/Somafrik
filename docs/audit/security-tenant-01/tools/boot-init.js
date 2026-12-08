"use strict";
/**
 * SECURITY-TENANT-01 / LOT 0 — exécute repository.init() (boot applicatif du schéma) sur une base JETABLE locale.
 * Garde : hôte loopback, base somafrik_tenant01_*, NODE_ENV ≠ production, RENDER absent.
 * Usage : DATABASE_URL=postgres://…@127.0.0.1:5432/somafrik_tenant01_x node tools/boot-init.js
 * Sortie : "BOOT_OK" (code 0) ou "BOOT_FAIL <code> <message>" (code 1).
 */
const path = require("path");

const url = new URL(String(process.env.DATABASE_URL ?? ""));
if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) throw new Error("T01_GUARD : hôte non local.");
if (!/^\/somafrik_tenant01_[a-z0-9_]+$/.test(url.pathname)) throw new Error("T01_GUARD : base non jetable.");
if (String(process.env.NODE_ENV ?? "").toLowerCase() === "production" || process.env.RENDER) {
  throw new Error("T01_GUARD : environnement de production.");
}

const backend = path.resolve(__dirname, "../../../../backend");
const { createPostgresRepository } = require(path.join(backend, "db/repositoryFactory"));

(async () => {
  const repo = createPostgresRepository(process.env.DATABASE_URL);
  try {
    await repo.init();
    console.log("BOOT_OK");
  } catch (error) {
    console.log(`BOOT_FAIL ${error?.code ?? "-"} ${String(error?.message ?? error).split("\n")[0]}`);
    process.exitCode = 1;
  } finally {
    await repo.pool.end().catch(() => {});
  }
})();
