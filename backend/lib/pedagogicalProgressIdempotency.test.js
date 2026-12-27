"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { IdempotencyService, withIdempotency } = require("../services/idempotencyService");

test("rejeu HTTP pédagogique : cible distincte refusée sans réponse ni mutation", async () => {
  const service = new IdempotencyService({});
  let mutations = 0;
  let response;
  const call = (target, body = { percent: 20 }) => withIdempotency({
    req: { body, get: () => "pedago-target-test", app: { locals: { idempotencyService: service } } },
    res: { status: () => ({ json: (value) => { response = value; } }) },
    routeKey: "POST /api/v2/pedagogical-progress/chapters/:chapterId/progress",
    principal: { sub: "actor", schoolCode: "school" },
    requestTarget: target,
    handler: async () => ({ statusCode: 200, body: { resource: target, mutations: ++mutations } }),
  });
  await call({ chapterId: "a" });
  await call({ chapterId: "a" });
  assert.equal(response.idempotentReplay, true);
  response = undefined;
  await assert.rejects(call({ chapterId: "b" }), { statusCode: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  assert.equal(response, undefined);
  await assert.rejects(call({ chapterId: "a" }, { percent: 30 }), { statusCode: 409 });
  assert.equal(mutations, 1);
});

test("ancienne empreinte sans cible refusée sans mutation ni fuite", async () => {
  const service = new IdempotencyService({});
  const routeKey = "POST /api/v2/pedagogical-progress/chapters/:chapterId/progress";
  let mutations = 0;
  const call = (requestTarget) => withIdempotency({
    req: { body: { percent: 20 }, get: () => "legacy-target-test", app: { locals: { idempotencyService: service } } },
    res: { status: () => ({ json: () => {} }) },
    routeKey, principal: { sub: "actor", schoolCode: "school" }, requestTarget,
    handler: async () => ({ statusCode: 200, body: { mutations: ++mutations } }),
  });
  await call(undefined);
  await assert.rejects(call({ chapterId: "a" }), { statusCode: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  assert.equal(mutations, 1);
});
