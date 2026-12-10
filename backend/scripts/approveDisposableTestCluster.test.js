"use strict";

/**
 * #1219 (option 2 CTO) — l'étape CI d'approbation du cluster de test jetable refuse, AVANT
 * toute connexion, tout contexte qui n'est pas un job CI sur service PostgreSQL éphémère local :
 * hors GitHub Actions, NODE_ENV ≠ test, URL distante / de fournisseur / ambiguë, APP_ENV
 * préproduction / production / démo, service Render. Rien n'est écrit sur stdout en cas de
 * refus (aucune variable ajoutée à $GITHUB_ENV).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SCRIPT = path.join(__dirname, "approve-disposable-test-cluster.js");
const LOCAL = "postgres://127.0.0.1:5432/postgres";

function run(env) {
  const clean = { PATH: process.env.PATH, ...env };
  for (const [key, value] of Object.entries(clean)) if (value === undefined) delete clean[key];
  return spawnSync(process.execPath, [SCRIPT], { env: clean, encoding: "utf8", timeout: 20000 });
}

const CI = { GITHUB_ACTIONS: "true", NODE_ENV: "test", DATABASE_URL: LOCAL };

test("refus avant connexion : contexte non CI ou base non jetable locale", () => {
  const cases = [
    [{ ...CI, GITHUB_ACTIONS: undefined }, /réservé aux jobs CI/],
    [{ ...CI, NODE_ENV: "development" }, /NODE_ENV=test requis/],
    [{ ...CI, NODE_ENV: "production" }, /NODE_ENV=test requis/],
    [{ ...CI, DATABASE_URL: undefined }, /DATABASE_URL illisible/],
    [{ ...CI, DATABASE_URL: "postgres://db.example.org:5432/somafrik" }, /hôte non local/],
    [{ ...CI, DATABASE_URL: "postgres://x.oregon-postgres.render.com:5432/somafrik" }, /fournisseur/],
    [{ ...CI, DATABASE_URL: "postgres://pooler.supabase.com:6543/postgres" }, /fournisseur/],
    [{ ...CI, DATABASE_URL: `${LOCAL}?host=10.1.2.3` }, /paramètre host non local/],
    [{ ...CI, DATABASE_URL: `${LOCAL}?hostaddr=203.0.113.9` }, /paramètre hostaddr non local/],
    [{ ...CI, APP_ENV: "preproduction" }, /APP_ENV=preproduction/],
    [{ ...CI, APP_ENV: "production" }, /APP_ENV=production/],
    [{ ...CI, APP_ENV: "demo" }, /APP_ENV=demo/],
    [{ ...CI, RENDER: "true" }, /service Render/],
  ];
  for (const [env, pattern] of cases) {
    const result = run(env);
    assert.equal(result.status, 1, `${JSON.stringify(env)} : ${result.stderr}`);
    assert.equal(result.stdout, "", "aucune variable émise vers $GITHUB_ENV");
    assert.match(result.stderr, pattern, result.stderr);
  }
});
