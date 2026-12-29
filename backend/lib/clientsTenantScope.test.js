"use strict";

const assert = require("node:assert/strict");
const { createClientsMemoryStore } = require("../db/clientsMemoryStore");
const { CLIENTS_ERROR } = require("./clientsManagement");

function buildStore() {
  return createClientsMemoryStore({
    platformSchools: [
      { id: "school-cd", code: "CD-2026-0001", name: "Institut CD", countryId: "country-cd", countryCode: "CD", country: "RDC" },
      { id: "school-bi", code: "BI-2026-0001", name: "Institut BI", countryId: "country-bi", countryCode: "BI", country: "Burundi" },
    ],
  });
}

async function expectRejection(promise, { status, code }) {
  try {
    await promise;
    throw new Error(`Expected rejection ${code || status}`);
  } catch (error) {
    assert.equal(error.statusCode, status, error.message);
    if (code) assert.equal(error.code, code, error.message);
  }
}

async function main() {
  // RBAC-PROFILS-01 / S1 : D4 relit les rôles actifs des acteurs en base.
  const { attachDelegationActors } = require("./delegationTestRepository");
  const store = await attachDelegationActors(buildStore(), [
    { userId: "super", roleKey: "SUPER_ADMIN", schoolId: null },
    { userId: "admin-pays", roleKey: "COUNTRY_ADMIN", schoolId: null },
  ]);
  const superAdmin = {
    sub: "super",
    role: "Super Administrateur Somafrik",
    schoolCode: "*",
    identifier: "superadmin",
  };
  const countryAdmin = {
    sub: "admin-pays",
    role: "Admin Pays",
    countryCode: "CD",
    schoolCode: "*",
    identifier: "admin-rdc",
  };
  const auditMeta = { ipAddress: "127.0.0.1", userAgent: "tenant-scope-test" };

  const nominal = await store.provisionUser(
    {
      firstName: "Grace",
      lastName: "Ndayishimiye",
      email: "grace.bi@test.local",
      schoolCode: "BI-2026-0001",
      countryCode: "BI",
      roleKey: "SCHOOL_ADMIN",
    },
    superAdmin,
    auditMeta,
  );
  assert.equal(nominal.schoolCode, "BI-2026-0001");
  assert.equal(nominal.countryCode, "BI");
  assert.ok((nominal.roleKeys || []).includes("SCHOOL_ADMIN"));
  const roleRow = store._tables.userRoles.find(
    (row) => row.user_id === nominal.id && row.role_key === "SCHOOL_ADMIN" && row.status === "active",
  );
  assert.equal(roleRow?.school_id, "school-bi");
  const persisted = await store.getUserById(nominal.id);
  assert.equal(persisted.school_id, "school-bi");
  assert.equal(persisted.country_code, "BI");

  await expectRejection(
    store.createUser(
      {
        firstName: "Wrong",
        lastName: "Tenant",
        email: "wrong.tenant@test.local",
        schoolCode: "CD-2026-0001",
        countryCode: "BI",
      },
      superAdmin,
      auditMeta,
    ),
    { status: 409, code: CLIENTS_ERROR.SCHOOL_COUNTRY_MISMATCH },
  );

  const unscoped = await store.createUser(
    {
      firstName: "Global",
      lastName: "Identity",
      email: "global.identity@test.local",
      countryCode: "BI",
    },
    superAdmin,
    auditMeta,
  );
  const unscopedRow = await store.getUserById(unscoped.id);
  assert.equal(unscoped.schoolId ?? unscopedRow.school_id ?? null, null);
  assert.notEqual(unscopedRow.country_code, "CD");
  await expectRejection(
    store.grantUserRole(unscoped.id, { role: "Admin School" }, superAdmin, auditMeta),
    { status: 403, code: CLIENTS_ERROR.TENANT_MISMATCH },
  );

  const countryIdentity = await store.provisionUser(
    {
      firstName: "Amina",
      lastName: "Pays",
      email: "amina.pays@test.local",
      countryCode: "BI",
      countryScope: "BI",
      roleKey: "COUNTRY_ADMIN",
    },
    superAdmin,
    auditMeta,
  );
  assert.ok((countryIdentity.roleKeys || []).includes("COUNTRY_ADMIN"));

  await expectRejection(
    store.createUser(
      {
        firstName: "No",
        lastName: "School",
        email: "country.noschool@test.local",
      },
      countryAdmin,
      auditMeta,
    ),
    { status: 400, code: CLIENTS_ERROR.INVALID_TENANT_SCOPE },
  );

  const countryScoped = await store.createUser(
    {
      firstName: "Patrick",
      lastName: "School",
      email: "patrick.school@test.local",
      schoolCode: "CD-2026-0001",
    },
    countryAdmin,
    auditMeta,
  );
  assert.equal(countryScoped.schoolCode, "CD-2026-0001");

  const biAdmin = {
    sub: nominal.id,
    role: "Admin School",
    schoolCode: "BI-2026-0001",
    countryCode: "BI",
    identifier: "admin-bi",
  };
  await expectRejection(
    store.createUser(
      {
        firstName: "Kept",
        lastName: "Burundi",
        email: "kept.bi@test.local",
        schoolCode: "CD-2026-0001",
      },
      biAdmin,
      auditMeta,
    ),
    { status: 403, code: CLIENTS_ERROR.TENANT_MISMATCH },
  );

  const cdVictim = await store.createUser(
    {
      firstName: "Victim",
      lastName: "CD",
      email: "victim.cd@test.local",
      schoolCode: "CD-2026-0001",
    },
    superAdmin,
    auditMeta,
  );
  await expectRejection(
    store.updateUser(cdVictim.id, { firstName: "Hacked" }, biAdmin, auditMeta),
    { status: 403, code: CLIENTS_ERROR.TENANT_MISMATCH },
  );

  console.log("clientsTenantScope.test.js OK");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
