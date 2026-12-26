"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PARENTS, FKS, summarizeReadiness } = require("./tenantIntegrityFinal");

const rows = () => [
  { kind: "environment", name: "session_replication_role", state: "ready" },
  ...PARENTS.map(([,name]) => ({ kind: "parent_key", name, state: "ready" })),
  ...FKS.map(([, , ,name]) => ({ kind: "foreign_key", name, state: "ready" })),
];

test("FINAL-INTEGRITY: exactement cinq clés parentes et huit FK", () => {
  assert.equal(PARENTS.length, 5);
  assert.equal(FKS.length, 8);
  assert.equal(new Set(FKS.map(x => x[3])).size, 8);
  assert.deepEqual(summarizeReadiness(rows()), {ready:true,code:null,issues:[]});
});
test("FINAL-INTEGRITY: état absent, altéré ou inconnu = non prêt", () => {
  for (const state of ["absent","not_valid","ri_bad","unmarked_or_foreign","foreign","invalid","not_origin"]) {
    const data=rows();data[0].state=state;
    assert.equal(summarizeReadiness(data).ready,false,state);
    assert.equal(summarizeReadiness(data).code,"TENANT_INTEGRITY_NOT_READY");
  }
  assert.equal(summarizeReadiness([]).ready,false);
  assert.equal(summarizeReadiness(rows().slice(1)).ready,false);
  assert.equal(summarizeReadiness([...rows(),rows()[0]]).ready,false);
  assert.equal(summarizeReadiness([...rows(),{kind:"other",name:"other",state:"ready"}]).ready,false);
});
