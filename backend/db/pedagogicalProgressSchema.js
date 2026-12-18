"use strict";

// PEDAGO-PROGRESSION-01 / PR 1 — une source SQL unique pour la migration et le démarrage.
// Additive et idempotente : réappliquée à chaque démarrage sans effet sur les données.
const fs = require("node:fs");
const path = require("node:path");

// Chemins absolus (lecture indépendante du répertoire courant).
const PEDAGOGICAL_PROGRESS_MIGRATION_FILE = path.join(__dirname, "migrations", "20261216_pedagogical_progress.sql");
const PEDAGOGICAL_PROGRESS_ROLLBACK_FILE = path.join(__dirname, "migrations", "20261216_pedagogical_progress.rollback.sql");
const PEDAGOGICAL_PROGRESS_PREFLIGHT_FILE = path.join(__dirname, "migrations", "20261216_pedagogical_progress.preflight.sql");

const PEDAGOGICAL_PROGRESS_SCHEMA_SQL = fs.readFileSync(PEDAGOGICAL_PROGRESS_MIGRATION_FILE, "utf8");

const PEDAGOGICAL_PROGRESS_TABLES = Object.freeze([
  "pedago_class_settings",
  "pedago_programs",
  "pedago_chapters",
  "pedago_progress_events",
  "pedago_validation_decisions",
]);

module.exports = {
  PEDAGOGICAL_PROGRESS_SCHEMA_SQL,
  PEDAGOGICAL_PROGRESS_MIGRATION_FILE,
  PEDAGOGICAL_PROGRESS_ROLLBACK_FILE,
  PEDAGOGICAL_PROGRESS_PREFLIGHT_FILE,
  PEDAGOGICAL_PROGRESS_TABLES,
};
