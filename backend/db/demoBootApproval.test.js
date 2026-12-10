"use strict";

/**
 * #1219 (arbitrage CTO, option 2) — helper commun d'approbation du bootstrap au démarrage.
 * Unitaire, sans base : un client factice simule l'identité serveur. Les preuves PostgreSQL
 * réelles sont dans secTenant1219P0.pg.test.js (test « option 2 »).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { DISPOSABLE_TEST_CLUSTER_ENV, poolEndpoint, resolveBootBootstrapApproval } = require("./demoBootApproval");

const SYSID = "7441234567890123456";
const URL_OK = "postgres://u:p@127.0.0.1:5442/somafrik_x_it";

function fakeClient(server = {}) {
  const queries = [];
  return {
    queries,
    async query(text) {
      queries.push(text);
      return {
        rows: [
          {
            database: "somafrik_x_it",
            database_oid: "16384",
            system_identifier: SYSID,
            addr: "127.0.0.1",
            port: "5442",
            ...server,
          },
        ],
      };
    },
  };
}

const clusterEnv = (extra = {}) => ({ NODE_ENV: "test", [DISPOSABLE_TEST_CLUSTER_ENV]: SYSID, ...extra });

test("poolEndpoint : chaîne non ambiguë seulement", () => {
  assert.deepEqual(poolEndpoint({ connectionString: URL_OK }), {
    url: URL_OK,
    host: "127.0.0.1",
    port: "5442",
    database: "somafrik_x_it",
  });
  assert.equal(poolEndpoint({ host: "127.0.0.1", database: "x" }), null, "objet sans chaîne : non approuvable");
  assert.equal(poolEndpoint(`${URL_OK}?host=10.0.0.1`), null);
  assert.equal(poolEndpoint(`${URL_OK}?dbname=autre`), null);
  assert.equal(poolEndpoint("mysql://127.0.0.1/x"), null);
  assert.equal(poolEndpoint("postgres://127.0.0.1"), null, "base absente");
});

test("cluster de test jetable approuvé : approbation = identité serveur (cluster, nom, OID)", async () => {
  const result = await resolveBootBootstrapApproval(fakeClient(), { poolConfig: URL_OK, env: clusterEnv() });
  assert.deepEqual(result, {
    approval: { systemIdentifier: SYSID, database: "somafrik_x_it", databaseOid: "16384" },
    basis: "disposable-test-cluster",
  });
});

test("aucune approbation : refus sans aucune requête", async () => {
  const client = fakeClient();
  const result = await resolveBootBootstrapApproval(client, { poolConfig: URL_OK, env: { NODE_ENV: "test" } });
  assert.deepEqual(result, { approval: null, reason: "bootstrap_not_approved" });
  assert.equal(client.queries.length, 0);
});

test("refus du cluster de test : environnement, endpoint et identité serveur", async () => {
  const cases = [
    ["system_identifier_invalid", URL_OK, clusterEnv({ [DISPOSABLE_TEST_CLUSTER_ENV]: "12ab" }), {}],
    ["node_env_not_test", URL_OK, clusterEnv({ NODE_ENV: "development" }), {}],
    ["node_env_not_test", URL_OK, clusterEnv({ NODE_ENV: "production" }), {}],
    ["endpoint_not_disposable", URL_OK, clusterEnv({ APP_ENV: "demo" }), {}],
    ["endpoint_not_disposable", URL_OK, clusterEnv({ RENDER: "true" }), {}],
    ["endpoint_not_disposable", "postgres://u:p@db.internal:5432/somafrik_x_it", clusterEnv(), {}],
    ["endpoint_not_disposable", "postgres://u:p@x.render.com:5432/somafrik_x_it", clusterEnv(), {}],
    ["endpoint_not_approvable", `${URL_OK}?host=127.0.0.1`, clusterEnv(), {}],
    ["endpoint_not_approvable", { host: "127.0.0.1", database: "somafrik_x_it" }, clusterEnv(), {}],
    ["server_address_not_local", URL_OK, clusterEnv(), { addr: "203.0.113.7" }],
    ["server_port_mismatch", URL_OK, clusterEnv(), { port: "5432" }],
    ["database_name_mismatch", URL_OK, clusterEnv(), { database: "somafrik_prod" }],
    ["database_oid_unavailable", URL_OK, clusterEnv(), { database_oid: null }],
    ["cluster_mismatch", URL_OK, clusterEnv(), { system_identifier: "1000000000000000001" }],
  ];
  for (const [reason, poolConfig, env, server] of cases) {
    const result = await resolveBootBootstrapApproval(fakeClient(server), { poolConfig, env });
    assert.deepEqual(result, { approval: null, reason: `test_cluster_refused:${reason}` }, `${reason} ${JSON.stringify(env)}`);
  }
  // Socket local (pas d'adresse serveur) : accepté.
  const socket = await resolveBootBootstrapApproval(fakeClient({ addr: null, port: null }), { poolConfig: URL_OK, env: clusterEnv() });
  assert.equal(socket.basis, "disposable-test-cluster");
});

test("approbation opérateur : complète et exacte, sinon DEMO_BOOTSTRAP_NOT_APPROVED", async () => {
  const operator = {
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: "127.0.0.1:5442/somafrik_x_it",
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: SYSID,
    SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: "16384",
  };
  const client = fakeClient();
  assert.deepEqual(await resolveBootBootstrapApproval(client, { poolConfig: URL_OK, env: operator }), {
    approval: { systemIdentifier: SYSID, database: "somafrik_x_it", databaseOid: "16384" },
    basis: "operator",
  });
  assert.equal(client.queries.length, 0, "comparaison à l'identité réelle déléguée à la portée de seed");
  const refused = [
    { SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: operator.SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET },
    { ...operator, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_TARGET: "127.0.0.1:5442/autre" },
    { ...operator, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_SYSTEM_IDENTIFIER: "x" },
    { ...operator, SOMAFRIK_DEMO_BOOTSTRAP_APPROVED_DATABASE_OID: "-1" },
  ];
  for (const env of refused) {
    await assert.rejects(
      resolveBootBootstrapApproval(fakeClient(), { poolConfig: URL_OK, env }),
      (error) => error.code === "DEMO_BOOTSTRAP_NOT_APPROVED",
      JSON.stringify(env),
    );
  }
  await assert.rejects(
    resolveBootBootstrapApproval(fakeClient(), { poolConfig: { host: "127.0.0.1" }, env: operator }),
    (error) => error.code === "DEMO_BOOTSTRAP_NOT_APPROVED",
  );
});
