"use strict";

/**
 * RBAC-PROFILS-01 / S3 — archivage et révocation des rôles (unitaire, sans base).
 * Le comportement réel (HTTP, PostgreSQL jetable, concurrence, redémarrage) est prouvé par
 * rbacProfilsRoleArchive.http.pg.test.js.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createEstablishmentRolesPgStore,
  COUNT_ACTIVE_ROLE_ASSIGNMENTS_SQL,
  ROLE_ASSIGNMENT_PREREQUISITES_SQL,
} = require("../db/establishmentRolesPgStore");
const { createEstablishmentRolesMemoryStore } = require("../db/establishmentRolesMemoryStore");
const { archiveRole } = require("./establishmentRolesService");
const {
  isArchivedRoleKey,
  withoutArchivedRoleKeys,
  assertCatalogRoleStillGrantable,
} = require("./roleArchiveGuard");
const { isKnownRoleKey } = require("./userRoleLifecycle");

const ROLE = { roleCode: "delegue_de_classe", roleName: "Délégué de classe" };
const SUPER = { role: "Super Administrateur Somafrik", roleKeys: ["SUPER_ADMIN"], sub: "u-super" };
const isUnavailable = (error) => error?.statusCode === 503 && error?.code === "ROLE_ASSIGNMENTS_UNAVAILABLE";

function pgStoreWith({ prerequisites = { user_roles: true, normalize_fn: true }, count, prerequisitesError, countError } = {}) {
  const calls = [];
  const one = async (sql, params) => {
    calls.push({ sql, params });
    if (sql === ROLE_ASSIGNMENT_PREREQUISITES_SQL) {
      if (prerequisitesError) throw prerequisitesError;
      return prerequisites;
    }
    if (sql === COUNT_ACTIVE_ROLE_ASSIGNMENTS_SQL) {
      if (countError) throw countError;
      return count;
    }
    throw new Error(`requête inattendue : ${sql}`);
  };
  const all = async () => {
    throw new Error("aucune lecture de toutes les affectations n'est attendue");
  };
  return { store: createEstablishmentRolesPgStore({ one, all, query: one }), calls };
}

test("S3-R1 comptage filtré et agrégé dans PostgreSQL, prédicats de l'index partiel", async () => {
  const { store, calls } = pgStoreWith({ count: { active_assignments: 4, schools: 2, platform_assignments: 1, active_rows: 5 } });
  assert.deepEqual(await store.countActiveAssignmentsForRole(ROLE), {
    activeAssignments: 4,
    schools: 2,
    platformAssignments: 1,
    activeRows: 5,
  });
  assert.deepEqual(calls.find((call) => call.sql === COUNT_ACTIVE_ROLE_ASSIGNMENTS_SQL).params, ["delegue_de_classe", "Délégué de classe"]);
  assert.match(COUNT_ACTIVE_ROLE_ASSIGNMENTS_SQL, /somafrik_normalize_role_code\(ur\.role_key\)\s*=\s*ANY/);
  assert.match(COUNT_ACTIVE_ROLE_ASSIGNMENTS_SQL, /ur\.status = 'active'/);
  assert.match(COUNT_ACTIVE_ROLE_ASSIGNMENTS_SQL, /ur\.revoked_at IS NULL/);
  assert.doesNotMatch(COUNT_ACTIVE_ROLE_ASSIGNMENTS_SQL, /school_id\s*=\s*\$/, "aucun filtre d'établissement : catalogue commun");
  const { USER_ROLES_ACTIVE_NORMALIZED_KEY_INDEX_SQL } = require("../db/userRolesSchema");
  assert.match(USER_ROLES_ACTIVE_NORMALIZED_KEY_INDEX_SQL, /CREATE INDEX IF NOT EXISTS idx_user_roles_active_normalized_key/);
  assert.match(USER_ROLES_ACTIVE_NORMALIZED_KEY_INDEX_SQL, /\(somafrik_normalize_role_code\(role_key\)\)/);
  assert.match(USER_ROLES_ACTIVE_NORMALIZED_KEY_INDEX_SQL, /WHERE status = 'active' AND revoked_at IS NULL/);
});

test("S3-R1 comptage fail-closed : prérequis absents, lecture en échec, résultat invalide ou incohérent", async () => {
  const cases = [
    pgStoreWith({ prerequisites: { user_roles: false, normalize_fn: true } }),
    pgStoreWith({ prerequisites: { user_roles: true, normalize_fn: false } }),
    pgStoreWith({ prerequisites: null }),
    pgStoreWith({ prerequisitesError: new Error("down") }),
    pgStoreWith({ countError: new Error("timeout") }),
    pgStoreWith({ count: null }),
    pgStoreWith({ count: { active_assignments: "x", schools: 0, platform_assignments: 0, active_rows: 0 } }),
    pgStoreWith({ count: { active_assignments: -1, schools: 0, platform_assignments: 0, active_rows: 0 } }),
    pgStoreWith({ count: { active_assignments: 2, schools: 1, platform_assignments: 0, active_rows: 1 } }),
    pgStoreWith({ count: { active_assignments: 1, schools: 2, platform_assignments: 0, active_rows: 2 } }),
  ];
  for (const { store } of cases) await assert.rejects(store.countActiveAssignmentsForRole(ROLE), isUnavailable);
  const { store } = pgStoreWith({ count: { active_assignments: 0, schools: 0, platform_assignments: 0, active_rows: 0 } });
  await assert.rejects(store.countActiveAssignmentsForRole({ roleCode: "", roleName: "" }), isUnavailable);
});

function archiveRepo(store) {
  const audits = [];
  const repo = {
    getEstablishmentRolesStore: () => store,
    createTxScope: () => repo,
    withTransaction: async (fn) => fn({}),
    recordAudit: async (entry) => audits.push(entry),
  };
  return { repo, audits };
}

function fakeStore({ status = "active", count, countError, withGuard = true } = {}) {
  const state = { archived: false };
  const role = { id: "r1", roleCode: "delegue", roleName: "Délégué", status, permissions: [], delegationPermissions: [] };
  const store = {
    getRoleById: async () => role,
    archiveRole: async () => {
      state.archived = true;
      return { ...role, status: "archived" };
    },
  };
  if (withGuard) {
    store.lockRoleForArchive = async () => role;
    store.countActiveAssignmentsForRole = async () => {
      if (countError) throw countError;
      return count;
    };
  }
  return { store, state };
}

test("S3-R1 archiveRole : rôle attribué → 409, rien d'archivé, refus audité sans identifiant", async () => {
  const { store, state } = fakeStore({ count: { activeAssignments: 3, schools: 2, platformAssignments: 0, activeRows: 3 } });
  const { repo, audits } = archiveRepo(store);
  await assert.rejects(archiveRole(repo, "r1", SUPER, {}), (error) =>
    error.statusCode === 409
    && error.code === "ROLE_HAS_ACTIVE_ASSIGNMENTS"
    && error.details.activeAssignments === 3
    && error.details.schools === 2);
  assert.equal(state.archived, false);
  assert.deepEqual(audits.map((entry) => entry.action), ["ROLE_ARCHIVE_REFUSED"]);
  assert.equal(audits[0].newValue.activeAssignments, 3);
});

test("S3-R1 archiveRole : aucune affectation → archivé et audité", async () => {
  const { store, state } = fakeStore({ count: { activeAssignments: 0, schools: 0, platformAssignments: 0, activeRows: 0 } });
  const { repo, audits } = archiveRepo(store);
  const saved = await archiveRole(repo, "r1", SUPER, {});
  assert.equal(saved.status, "archived");
  assert.equal(state.archived, true);
  assert.deepEqual(audits.map((entry) => entry.action), ["ROLE_ARCHIVE"]);
});

test("S3-R1 archiveRole fail-closed : comptage indisponible ou store sans garde → 503, rien d'archivé", async () => {
  for (const options of [
    { countError: Object.assign(new Error("indisponible"), { statusCode: 503, code: "ROLE_ASSIGNMENTS_UNAVAILABLE" }) },
    { withGuard: false },
  ]) {
    const { store, state } = fakeStore(options);
    const { repo, audits } = archiveRepo(store);
    await assert.rejects(archiveRole(repo, "r1", SUPER, {}), isUnavailable);
    assert.equal(state.archived, false);
    assert.deepEqual(audits, []);
  }
});

test("S3-R1 mode mémoire : même règle ; source d'affectations absente → 503", async () => {
  const rows = [
    { user_id: "u1", school_id: "s1", role_key: "DÉLÉGUÉ_DE_CLASSE", status: "active", revoked_at: null },
    { user_id: "u1", school_id: "s1", role_key: "delegue_de_classe", status: "active", revoked_at: null },
    { user_id: "u2", school_id: "s2", role_key: "DELEGUE_DE_CLASSE", status: "revoked", revoked_at: "2026-01-01" },
    { user_id: "u3", school_id: null, role_key: "DELEGUE_DE_CLASSE", status: "active", revoked_at: null },
    { user_id: "u4", school_id: "s1", role_key: "TEACHER", status: "active", revoked_at: null },
  ];
  const store = createEstablishmentRolesMemoryStore({ roles: [ROLE], listUserRoleRows: async () => rows });
  const [role] = await store.listRoles();
  assert.deepEqual(await store.countActiveAssignmentsForRole(role), {
    activeAssignments: 2,
    schools: 1,
    platformAssignments: 1,
    activeRows: 3,
  });
  const withoutSource = createEstablishmentRolesMemoryStore({ roles: [ROLE] });
  await assert.rejects(withoutSource.countActiveAssignmentsForRole((await withoutSource.listRoles())[0]), isUnavailable);
  const failing = createEstablishmentRolesMemoryStore({ roles: [ROLE], listUserRoleRows: async () => null });
  await assert.rejects(failing.countActiveAssignmentsForRole((await failing.listRoles())[0]), isUnavailable);
});

test("S3-R1 dépôt mémoire complet : l'Enseignant attribué n'est pas archivable", async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  try {
    const { FallbackRepository } = require("../db/fallbackRepository");
    const repo = new FallbackRepository();
    const roles = await repo.getEstablishmentRolesStore().listRoles();
    const teacher = roles.find((role) => role.roleName === "Enseignant");
    const usage = await repo.getEstablishmentRolesStore().countActiveAssignmentsForRole(teacher);
    assert.ok(usage.activeAssignments > 0, "pré-requis : jeu mémoire avec un Enseignant attribué");
    await assert.rejects(repo.archiveEstablishmentRole(teacher.id, SUPER, {}), (error) =>
      error.statusCode === 409 && error.code === "ROLE_HAS_ACTIVE_ASSIGNMENTS");
    const after = (await repo.getEstablishmentRolesStore().listRoles({ includeArchived: true })).find((role) => role.id === teacher.id);
    assert.equal(after.status, "active");
  } finally {
    process.env.NODE_ENV = previous;
  }
});

const CATALOG = [
  { roleCode: "agent_archive", roleName: "Agent Archivé", status: "archived" },
  { roleCode: "agent_double", roleName: "Agent Double", status: "archived" },
  { roleCode: "AGENT_DOUBLE", roleName: "Agent double", status: "active" },
  { roleCode: "TEACHER", roleName: "Enseignant", status: "archived" },
  { roleCode: "SCHOOL_ADMIN", roleName: "Admin School", status: "archived" },
  { roleCode: "ACCOUNTANT", roleName: "Comptable", status: "active" },
];

test("S3-R2 rôle archivé : écarté (personnalisé ou natif) ; actif, absent ou protégé : conservé", () => {
  assert.equal(isArchivedRoleKey(CATALOG, "AGENT_ARCHIVÉ"), true);
  assert.equal(isArchivedRoleKey(CATALOG, "agent_archive"), true);
  assert.equal(isArchivedRoleKey(CATALOG, "TEACHER"), true);
  assert.equal(isArchivedRoleKey(CATALOG, "ENSEIGNANT"), true);
  assert.equal(isArchivedRoleKey(CATALOG, "AGENT_DOUBLE"), false, "une entrée active équivalente subsiste");
  assert.equal(isArchivedRoleKey(CATALOG, "ACCOUNTANT"), false);
  assert.equal(isArchivedRoleKey(CATALOG, "ROLE_SANS_ENTREE"), false, "rôle sans entrée : comportement existant");
  assert.equal(isArchivedRoleKey(CATALOG, "SCHOOL_ADMIN"), false, "rôle système protégé jamais écarté");
});

test("S3-R2 moteur : catalogue relu ; illisible → rôles personnalisés écartés, natifs conservés", async () => {
  const repoWith = (listRoleCatalogStates) => ({ getEstablishmentRolesStore: () => ({ listRoleCatalogStates }) });
  const keys = ["ACCOUNTANT", "TEACHER", "AGENT_ARCHIVÉ", "AGENT_DOUBLE", "SCHOOL_ADMIN"];
  assert.deepEqual(await withoutArchivedRoleKeys(repoWith(async () => CATALOG), keys, { isKnownRoleKey }), [
    "ACCOUNTANT",
    "AGENT_DOUBLE",
    "SCHOOL_ADMIN",
  ]);
  assert.deepEqual(
    await withoutArchivedRoleKeys(repoWith(async () => {
      throw new Error("down");
    }), keys, { isKnownRoleKey }),
    ["ACCOUNTANT", "TEACHER", "SCHOOL_ADMIN"],
  );
  assert.deepEqual(await withoutArchivedRoleKeys({}, keys, { isKnownRoleKey }), keys, "dépôt sans catalogue : inchangé");
});

test("S3-R3 octroi revérifié sous verrou : archivé → 409 ; personnalisé hors règle → 409 ; natif sans entrée → admis", async () => {
  const txWith = (rows) => {
    const seen = [];
    return {
      seen,
      lockCatalogRoleForGrant: async (keys) => {
        seen.push(keys);
        return rows;
      },
    };
  };
  const inactive = (error) => error.statusCode === 409 && error.code === "ROLE_INACTIVE";
  await assert.rejects(assertCatalogRoleStillGrantable(txWith(CATALOG), "AGENT_ARCHIVÉ", { isKnownRoleKey }), inactive);
  await assert.rejects(assertCatalogRoleStillGrantable(txWith(CATALOG), "TEACHER", { isKnownRoleKey }), inactive);
  await assert.rejects(assertCatalogRoleStillGrantable(txWith([]), "ROLE_SANS_ENTREE", { isKnownRoleKey }), inactive);
  await assert.rejects(
    assertCatalogRoleStillGrantable(txWith([{ roleCode: "agent_pays", roleName: "Agent pays", status: "active", scope: "country" }]), "AGENT_PAYS", { isKnownRoleKey }),
    inactive,
  );
  await assertCatalogRoleStillGrantable(
    txWith([{ roleCode: "agent_ok", roleName: "Agent OK", status: "active", scope: "school" }]),
    "AGENT_OK",
    { isKnownRoleKey },
  );
  await assertCatalogRoleStillGrantable(txWith(CATALOG), "ACCOUNTANT", { isKnownRoleKey });
  await assertCatalogRoleStillGrantable(txWith([]), "SUPERVISOR", { isKnownRoleKey });
  const tx = txWith(CATALOG);
  await assertCatalogRoleStillGrantable(tx, "TEACHER", { isKnownRoleKey }).catch(() => {});
  assert.deepEqual(tx.seen[0], ["TEACHER", "Enseignant"], "verrou posé sur la clé et le libellé");
  await assert.rejects(assertCatalogRoleStillGrantable({}, "AGENT_OK", { isKnownRoleKey }), (error) => error.statusCode === 503);
  await assertCatalogRoleStillGrantable({}, "TEACHER", { isKnownRoleKey });
});
