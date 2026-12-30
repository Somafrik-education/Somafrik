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
  recognizedRoleKeys,
  catalogRoleState,
} = require("./roleArchiveGuard");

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

test("S3-FIX-01 état catalogue : actif, archivé, inconnu, ambigu, protégé", () => {
  const catalog = [
    ...CATALOG,
    { roleCode: "agent_jumeau", roleName: "Agent Jumeau", status: "active" },
    { roleCode: "AGENT_JUMEAU", roleName: "Agent jumeau bis", status: "active" },
    { roleCode: "PARENT", roleName: "Parent", status: "active" },
    { roleCode: "STUDENT", roleName: "Élève / Étudiant", status: "active" },
  ];
  assert.equal(catalogRoleState(catalog, "ACCOUNTANT"), "active");
  assert.equal(catalogRoleState(catalog, "AGENT_DOUBLE"), "active", "une seule entrée active, l'archivée ne compte pas");
  assert.equal(catalogRoleState(catalog, "PARENT"), "active");
  assert.equal(catalogRoleState(catalog, "STUDENT"), "active");
  assert.equal(catalogRoleState(catalog, "TEACHER"), "archived");
  assert.equal(catalogRoleState(catalog, "AGENT_ARCHIVÉ"), "archived");
  assert.equal(catalogRoleState(catalog, "ROLE_SANS_ENTREE"), "unknown");
  assert.equal(catalogRoleState(catalog, "SECRETARY"), "unknown", "rôle natif absent du catalogue : inconnu");
  assert.equal(catalogRoleState(catalog, "AGENT_JUMEAU"), "ambiguous");
  assert.equal(catalogRoleState(catalog, "SCHOOL_ADMIN"), "protected", "protégé : contrat propre, même archivé en base");
  assert.equal(catalogRoleState([], "SUPER_ADMIN"), "protected");
});

test("S3-FIX-01/02 moteur : seuls les rôles reconnus ou protégés ; catalogue illisible → protégés seuls", async () => {
  const repoWith = (listRoleCatalogStates) => ({ getEstablishmentRolesStore: () => ({ listRoleCatalogStates }) });
  const catalog = [...CATALOG, { roleCode: "PARENT", roleName: "Parent", status: "active" }];
  const keys = ["ACCOUNTANT", "PARENT", "TEACHER", "AGENT_ARCHIVÉ", "AGENT_DOUBLE", "ROLE_SANS_ENTREE", "SCHOOL_ADMIN", "SUPER_ADMIN"];
  const recognized = ["ACCOUNTANT", "PARENT", "AGENT_DOUBLE", "SCHOOL_ADMIN", "SUPER_ADMIN"];
  assert.deepEqual(await recognizedRoleKeys(repoWith(async () => catalog), keys), recognized);
  const protectedOnly = ["SCHOOL_ADMIN", "SUPER_ADMIN"];
  assert.deepEqual(
    await recognizedRoleKeys(repoWith(async () => {
      throw new Error("down");
    }), keys),
    protectedOnly,
    "lecture en erreur : aucun rôle archivable (natif compris)",
  );
  assert.deepEqual(await recognizedRoleKeys(repoWith(async () => null), keys), protectedOnly, "réponse invalide");
  assert.deepEqual(await recognizedRoleKeys(repoWith(undefined), keys), protectedOnly, "méthode absente");
  assert.deepEqual(await recognizedRoleKeys({}, keys), protectedOnly, "dépôt sans catalogue");
  assert.deepEqual(
    await recognizedRoleKeys({ getEstablishmentRolesStore: () => { throw new Error("boom"); } }, keys),
    protectedOnly,
    "store en erreur",
  );
  assert.deepEqual(await recognizedRoleKeys(repoWith(async () => catalog), []), []);
});

test("S3-R4 démarrage : rôle hérité désignant seulement des entrées archivées → ni blocage ni backfill", () => {
  const {
    inventoryUnknownUsersRoleSql,
    inventoryUnknownSecondaryRolesSql,
    backfillFromUsersRoleSql,
    backfillFromSecondaryRolesSql,
  } = require("../db/userRolesSchema");
  for (const sql of [inventoryUnknownUsersRoleSql(true), inventoryUnknownSecondaryRolesSql(true)]) {
    assert.match(sql, /lower\(btrim\(er\.status\)\) <> 'active'/, "entrée archivée reconnue");
    assert.match(sql, /AND NOT EXISTS \(\s*SELECT 1\s*FROM establishment_roles er\s*WHERE lower\(btrim\(er\.status\)\) = 'active'/,
      "seulement si aucune entrée active équivalente (sinon l'ambiguïté reste refusée)");
  }
  for (const sql of [backfillFromUsersRoleSql(true), backfillFromSecondaryRolesSql(true)]) {
    assert.match(sql, /IS NOT NULL\s*AND \(/, "aucune affectation écrite sans clé résolue (rôle archivé → NULL)");
  }
  assert.doesNotMatch(inventoryUnknownUsersRoleSql(false), /establishment_roles/, "sans catalogue : inchangé");
});

test("S3-FIX-03 démarrage : la clé résolue (rôle natif compris) d'un rôle archivé n'est jamais recréée", () => {
  const schema = require("../db/userRolesSchema");
  const archivedNativeRoleKeys = ["PROVISEUR", "SCHOOL_ADMIN", "INCONNU'; DROP TABLE users; --"];
  const withList = schema.backfillFromUsersRoleSql(true, { archivedNativeRoleKeys });
  // Clé et libellé natifs archivés → NULL ; rôle protégé et valeur hors liste blanche ignorés.
  assert.match(withList, /THEN CASE WHEN upper\(btrim\(u\.role\)\) IN \('PROVISEUR'\) THEN NULL/);
  assert.match(withList, /= 'PROVISEUR' THEN NULL/);
  assert.match(withList, /= 'ADMIN SCHOOL' THEN 'SCHOOL_ADMIN'/, "rôle protégé jamais neutralisé");
  assert.doesNotMatch(withList, /DROP TABLE|INCONNU/, "liste blanche : aucune valeur injectée");
  assert.match(withList, /= 'ENSEIGNANT' THEN 'TEACHER'/, "rôle natif actif inchangé");
  assert.match(schema.backfillFromSecondaryRolesSql(true, { archivedNativeRoleKeys }), /= 'PROVISEUR' THEN NULL/, "secondaires");
  // Seed déterministe (SECURITY-TENANT-01) : même résolution, périmètre scopeSql inchangé.
  const seeded = schema.seedDeterministicUserRolesSql(true, { scopeSql: "u.id = ANY($1)", archivedNativeRoleKeys });
  assert.match(seeded, /= 'PROVISEUR' THEN NULL/);
  assert.match(seeded, /AND u\.id = ANY\(\$1\)\nON CONFLICT DO NOTHING/);
  assert.match(schema.missingMappedUserRolesSql(true, { archivedNativeRoleKeys }), /= 'PROVISEUR' THEN NULL/);
  // Lecture unique au démarrage : sous-requête autonome, protégés exclus.
  assert.match(schema.ARCHIVED_NATIVE_ROLE_KEYS_SQL, /native\.role_key NOT IN \('SUPER_ADMIN', 'COUNTRY_ADMIN', 'SCHOOL_ADMIN'\)/);
  assert.match(schema.ARCHIVED_NATIVE_ROLE_KEYS_SQL, /\('PROVISEUR', 'Proviseur'\)/);
  // Appel sans liste : repli sûr évalué par la base.
  assert.match(schema.backfillFromUsersRoleSql(true), /legacy_map\.role_key IN \(\s*SELECT native\.role_key/);
  // Sans catalogue : résolution inchangée (aucune référence au catalogue).
  assert.doesNotMatch(schema.backfillFromUsersRoleSql(false), /establishment_roles|legacy_map/);
  // Affectation révoquée : jamais recréée (garde existante conservée).
  assert.match(withList, /ur_revoked\.status = 'revoked'/);
});
