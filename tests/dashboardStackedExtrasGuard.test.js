"use strict";

process.env.NODE_ENV = "test";

// Unit tests for the dashboard guard that keeps paid add-ons and premium meals
// out of a package that is being added to a customer's current balance. They
// run without MongoDB: the middleware factory takes an injectable runtime.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  STACKING_CREATE_EXTRAS_CODE,
  STACKING_CREATE_EXTRAS_MESSAGE_AR,
  STACKING_DASHBOARD_MUTATION_CODE,
  blocksStackedExtras,
  createDashboardSubscriptionStackingWriteGuard,
} = require("../src/middleware/dashboardSubscriptionStackingWriteGuard");

const CREATE_PATH = "/api/dashboard/subscriptions";
const QUOTE_PATH = "/api/dashboard/subscriptions/quote";

function request({ method = "POST", path = CREATE_PATH, body = {} } = {}) {
  return { method, originalUrl: path, url: path, body };
}

function createResponse() {
  const captured = { statusCode: null, body: null };
  const res = {
    status(code) {
      captured.statusCode = code;
      return res;
    },
    json(body) {
      captured.body = body;
      return res;
    },
  };
  return { res, captured };
}

function createNext() {
  const calls = [];
  const next = (error) => calls.push(error === undefined ? null : error);
  return { next, calls };
}

function guardWith({ batch = null } = {}) {
  return createDashboardSubscriptionStackingWriteGuard({
    findBatchOwner: async () => batch,
  });
}

async function run(middleware, req) {
  const { res, captured } = createResponse();
  const { next, calls } = createNext();
  await middleware(req, res, next);
  return { ...captured, nextCalls: calls };
}

const addonRow = { addonPlanId: "64b7f0000000000000000001", quantityPerDay: 1 };
const premiumRow = { premiumKey: "large_salad", qty: 2 };

test("create: add-ons with a package added to the current balance go through (container wallet)", async () => {
  const result = await run(guardWith(), request({
    body: { subscriptionMode: "stack_into_current", addons: [addonRow] },
  }));

  assert.equal(result.statusCode, null);
  assert.deepEqual(result.nextCalls, [null]);
});

test("create: premium meals with a package added to the current balance are refused", async () => {
  const result = await run(guardWith(), request({
    body: { subscriptionMode: "stack_into_current", premiumItems: [premiumRow] },
  }));

  assert.equal(result.statusCode, 409);
  assert.equal(result.body.error.code, STACKING_CREATE_EXTRAS_CODE);
  assert.equal(result.body.error.premiumItems, 1);
  assert.equal(result.nextCalls.length, 0);
});

test("create: both extras are counted and reported together", async () => {
  const result = await run(guardWith(), request({
    body: {
      subscriptionMode: "stack_into_current",
      addons: [addonRow, addonRow],
      premiumItems: [premiumRow],
    },
  }));

  assert.equal(result.statusCode, 409);
  assert.equal(result.body.error.addons, 2);
  assert.equal(result.body.error.premiumItems, 1);
});

test("create: the guard reads the mode the form auto-selects for an active customer", async () => {
  // The cashier form defaults to stack_into_current as soon as the customer
  // already owns an active subscription, so the automatic case is an ordinary
  // body field and must be caught here.
  assert.deepEqual(
    blocksStackedExtras(request({
      body: { subscriptionMode: "stack_into_current", addons: [addonRow] },
    })),
    null,
    "add-ons alone are credited to the container wallet"
  );
  assert.deepEqual(
    blocksStackedExtras(request({
      body: { subscriptionMode: "stack_into_current", premiumItems: [premiumRow] },
    })),
    { addons: 0, premiumItems: 1 }
  );
  assert.equal(
    blocksStackedExtras(request({ body: { subscriptionMode: "standalone", addons: [addonRow] } })),
    null
  );
});

test("create: a stacked package without extras still goes through", async () => {
  const result = await run(guardWith(), request({
    body: { subscriptionMode: "stack_into_current", addons: [], premiumItems: [] },
  }));

  assert.equal(result.statusCode, null);
  assert.deepEqual(result.nextCalls, [null]);
});

test("create: a standalone package with add-ons still goes through", async () => {
  const result = await run(guardWith(), request({
    body: { subscriptionMode: "standalone", addons: [addonRow], premiumItems: [premiumRow] },
  }));

  assert.equal(result.statusCode, null);
  assert.deepEqual(result.nextCalls, [null]);
});

test("quote: premium with a stacked package is refused before the cashier collects money", async () => {
  const result = await run(guardWith(), request({
    path: QUOTE_PATH,
    body: { subscriptionMode: "stack_into_current", premiumItems: [premiumRow] },
  }));

  assert.equal(result.statusCode, 409);
  assert.equal(result.body.error.code, STACKING_CREATE_EXTRAS_CODE);
  assert.equal(result.nextCalls.length, 0);
});

test("quote: a standalone quote with add-ons is untouched", async () => {
  const result = await run(guardWith(), request({
    path: QUOTE_PATH,
    body: { subscriptionMode: "standalone", addons: [addonRow] },
  }));

  assert.equal(result.statusCode, null);
  assert.deepEqual(result.nextCalls, [null]);
});

test("reads are never blocked by the new rule", async () => {
  const result = await run(guardWith(), request({
    method: "GET",
    path: CREATE_PATH,
    body: { subscriptionMode: "stack_into_current", addons: [addonRow] },
  }));

  assert.equal(result.statusCode, null);
  assert.deepEqual(result.nextCalls, [null]);
});

test("the previous container write guard still blocks the paths it blocked before", async () => {
  const subscriptionId = "64b7f0000000000000000099";
  const batch = { userId: "u1", containerSubscriptionId: subscriptionId };

  // manual-deduction and quick-day-deduction are stacking-aware writes the
  // guard lets through on purpose. That behaviour must not change here.
  const allowed = await run(guardWith({ batch }), request({
    path: `/api/dashboard/subscriptions/${subscriptionId}/manual-deduction`,
    body: { meals: 1 },
  }));
  assert.equal(allowed.statusCode, null);
  assert.deepEqual(allowed.nextCalls, [null]);

  const blocked = await run(guardWith({ batch }), request({
    path: `/api/dashboard/subscriptions/${subscriptionId}/extend`,
    body: {},
  }));
  assert.equal(blocked.statusCode, 503);
  assert.equal(blocked.body.error.code, STACKING_DASHBOARD_MUTATION_CODE);
  assert.equal(blocked.nextCalls.length, 0);
});

test("a create for a customer who owns batches is not blocked by the old rule", async () => {
  const subscriptionId = "64b7f0000000000000000098";
  const result = await run(
    guardWith({ batch: { userId: "u1", containerSubscriptionId: subscriptionId } }),
    request({ path: CREATE_PATH, body: { subscriptionMode: "stack_into_current", addons: [] } })
  );

  assert.equal(result.statusCode, null);
  assert.deepEqual(result.nextCalls, [null]);
});

test("a container's add-on purchase is allowed (container wallet)", async () => {
  const result = await run(guardWith({ batch: { userId: "u1", containerSubscriptionId: "6b0c9695df8711a77392926c" } }), request({
    path: "/api/dashboard/subscriptions/6b0c9695df8711a77392926c/addon-purchases",
    body: { addonPlanId: "64b7f0000000000000000001", days: 7, quantityPerDay: 1 },
  }));
  assert.equal(result.statusCode, null);
  assert.deepEqual(result.nextCalls, [null]);
});

test("other container mutations are still blocked", async () => {
  const result = await run(guardWith({ batch: { userId: "u1", containerSubscriptionId: "6b0c9695df8711a77392926c" } }), request({
    path: "/api/dashboard/subscriptions/6b0c9695df8711a77392926c/freeze",
    body: {},
  }));
  assert.equal(result.statusCode, 503);
});
