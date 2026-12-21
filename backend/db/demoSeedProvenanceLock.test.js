"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { grantDemoResetWipePrivileges } = require("./demoSeedProvenanceLock");

function clientFor(rows) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: sql.trim(), params });
      if (sql.includes("WITH RECURSIVE edges")) return { rows };
      return { rows: [] };
    },
  };
}

test("#1222 rev7: wipe privilege limited to the explicit FK closure and ticket-gated function", async () => {
  const client = clientFor([
    { relname: "users", nspname: "public", relkind: "r", ident: "public.users" },
    { relname: "seed_account_provenance", nspname: "public", relkind: "r", ident: "public.seed_account_provenance" },
  ]);
  await grantDemoResetWipePrivileges(client, "somafrik");
  const sql = client.calls.map((c) => c.sql).join("\n");
  assert.match(sql, /REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM somafrik_pedago_demo_reset/);
  assert.match(sql, /ALTER DEFAULT PRIVILEGES.*REVOKE TRUNCATE/);
  assert.doesNotMatch(sql, /GRANT TRUNCATE ON ALL TABLES/);
  assert.match(sql, /GRANT TRUNCATE ON TABLE public.users, public.seed_account_provenance TO somafrik_pedago_reset_owner/);
  assert.doesNotMatch(sql, /GRANT TRUNCATE[^\n]*TO somafrik_pedago_demo_reset/);
  assert.match(sql, /IF NOT public.pedago_demo_history_reset_ticket_valid\(\)/);
  assert.match(sql, /TRUNCATE TABLE ONLY public.users, ONLY public.seed_account_provenance CONTINUE IDENTITY RESTRICT/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public.somafrik_wipe_demo_dataset\(\) TO somafrik_pedago_demo_reset/);
});

test("#1222 rev7: wipe closure cannot contain approval, ticket, database marker, missing or foreign objects", async () => {
  for (const row of [
    { relname: "demo_seed_database", nspname: "public", relkind: "r", ident: "public.demo_seed_database" },
    { relname: "pedago_demo_reset_ticket", nspname: "public", relkind: "r", ident: "public.pedago_demo_reset_ticket" },
    { relname: "pedago_demo_reset_approval", nspname: "public", relkind: "r", ident: "public.pedago_demo_reset_approval" },
    { relname: "users", nspname: "private", relkind: "r", ident: "private.users" },
    { relname: null, nspname: null, relkind: null, ident: null },
  ]) {
    const client = clientFor([row]);
    await assert.rejects(grantDemoResetWipePrivileges(client, "somafrik"), /DEMO_RESET_WIPE_SCOPE_INVALID/);
    assert.ok(!client.calls.some(({ sql }) => sql.startsWith("GRANT TRUNCATE")));
  }
});

test("#1222 rev7: no id-based writer can claim an updated row", () => {
  const { DEMO_SEED_PROVENANCE_SCHEMA_SQL: sql } = require("./demoSeedProvenance");
  assert.match(sql, /AFTER INSERT ON public.schools/);
  assert.match(sql, /AFTER INSERT ON public.users/);
  assert.match(sql, /TG_OP <> 'INSERT'/);
  assert.match(sql, /IF NOT public.pedago_demo_history_reset_ticket_valid\(\)/);
  assert.doesNotMatch(sql, /\.xmin\s*=/);
  assert.equal((sql.match(/provenance uniquement par INSERT réel/g) || []).length, 2);
});
