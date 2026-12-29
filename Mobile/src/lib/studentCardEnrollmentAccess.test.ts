import assert from "node:assert/strict";
import test from "node:test";
import { studentCardEnrollmentAccess } from "./studentCardEnrollmentAccess";

const school = (permissions: string[]) => ({
  role: "school_admin",
  roleKey: "SCHOOL_ADMIN",
  user: { role: "school_admin", roleKey: "SCHOOL_ADMIN" },
  permissions,
});

test("NFC panel is visible and writable with canonical Élèves CRUD grant", () => {
  assert.deepEqual(studentCardEnrollmentAccess(school(["Élèves:CRUD"])), { canRead: true, canUpdate: true });
});

test("NFC panel is read-only with canonical Élèves READ grant", () => {
  assert.deepEqual(studentCardEnrollmentAccess(school(["Élèves:READ"])), { canRead: true, canUpdate: false });
});

test("NFC panel remains hidden with no Élèves grant", () => {
  assert.deepEqual(studentCardEnrollmentAccess(school(["Notes:READ"])), { canRead: false, canUpdate: false });
});

test("NFC panel remains forbidden for parent and platform superadmin despite grants", () => {
  assert.deepEqual(studentCardEnrollmentAccess({
    role: "parent_student", roleKey: "PARENT",
    permissions: ["Élèves:CRUD"],
  }), { canRead: false, canUpdate: false });
  assert.deepEqual(studentCardEnrollmentAccess({
    role: "super_admin", roleKey: "SUPER_ADMIN",
    permissions: ["ALL_PRIVILEGES"],
  }), { canRead: false, canUpdate: false });
});

test("NFC panel remains hidden for missing session", () => {
  assert.deepEqual(studentCardEnrollmentAccess(null), { canRead: false, canUpdate: false });
});

test("NFC panel never falls back to role defaults without live permissions", () => {
  assert.deepEqual(studentCardEnrollmentAccess({ role: "school_admin", roleKey: "SCHOOL_ADMIN" }), { canRead: false, canUpdate: false });
  assert.deepEqual(studentCardEnrollmentAccess(school([])), { canRead: false, canUpdate: false });
});

test("NFC panel respects current empty rights over stale nested rights", () => {
  assert.deepEqual(studentCardEnrollmentAccess({ ...school([]), user: { ...school([]).user, permissions: ["Élèves:CRUD"] } }), { canRead: false, canUpdate: false });
});

test("NFC panel accepts explicit nested rights when top-level rights are absent", () => {
  assert.deepEqual(studentCardEnrollmentAccess({ role: "school_admin", roleKey: "SCHOOL_ADMIN", user: { permissions: ["Élèves:CRUD"] } }), { canRead: true, canUpdate: true });
});

test("NFC panel denies country administrator and student even with explicit CRUD", () => {
  for (const role of ["country_admin", "student"]) {
    assert.deepEqual(studentCardEnrollmentAccess({ role, permissions: ["Élèves:CRUD"] }), { canRead: false, canUpdate: false });
  }
});
