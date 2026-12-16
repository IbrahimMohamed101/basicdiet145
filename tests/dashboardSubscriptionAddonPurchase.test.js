"use strict";

process.env.NODE_ENV = "test";

// Unit tests for the dashboard add-on purchase flow. They run without MongoDB:
// the service takes an injectable runtime, and the fake below evaluates the
// exact filters/updates the service sends (equality, $ne on arrays, $inc with
// numeric and $[identifier] paths, $push), the way a standalone mongod would.

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  buildDurationPrices,
  countInclusiveDays,
  getDashboardAddonPurchaseOptions,
  normalizePurchaseRequest,
  purchaseDashboardAddonSubscription,
} = require("../src/services/subscription/subscriptionDashboardAddonPurchaseService");

const oid = (seed) => new mongoose.Types.ObjectId(Number(seed).toString(16).padStart(24, "0"));
const same = (a, b) => String(a) === String(b);
const clone = (value) => structuredCloneSafe(value);

function structuredCloneSafe(value) {
  if (value instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(String(value));
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(structuredCloneSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, structuredCloneSafe(v)]));
  }
  return value;
}

// ----- tiny mongo-like evaluator ------------------------------------------

function valuesAtPath(doc, path) {
  const parts = path.split(".");
  let current = [doc];
  for (const part of parts) {
    const next = [];
    for (const value of current) {
      if (value === undefined || value === null) { next.push(undefined); continue; }
      if (Array.isArray(value) && !/^\d+$/.test(part)) {
        for (const item of value) next.push(item ? item[part] : undefined);
      } else {
        next.push(value[part]);
      }
    }
    current = next;
  }
  return current.flatMap((value) => (Array.isArray(value) ? value : [value]));
}

function matches(doc, filter) {
  return Object.entries(filter).every(([path, condition]) => {
    const values = valuesAtPath(doc, path);
    if (condition && typeof condition === "object" && !(condition instanceof mongoose.Types.ObjectId) && "$ne" in condition) {
      return !values.some((value) => (value === undefined || value === null
        ? condition.$ne === null || condition.$ne === undefined
        : same(value, condition.$ne)));
    }
    return values.some((value) => value !== undefined && same(value, condition));
  });
}

function applyUpdate(doc, update, { arrayFilters = [] } = {}) {
  const filterFor = (identifier) => {
    const af = arrayFilters.find((row) => Object.keys(row).some((key) => key.startsWith(`${identifier}.`)));
    return (item) => Object.entries(af).every(([key, value]) => same(item[key.slice(identifier.length + 1)], value));
  };
  for (const [path, amount] of Object.entries(update.$inc || {})) {
    const [arrayName, selector, field] = path.split(".");
    const rows = doc[arrayName];
    const targets = selector.startsWith("$[")
      ? rows.filter(filterFor(selector.slice(2, -1)))
      : [rows[Number(selector)]];
    for (const target of targets) target[field] = Number(target[field] || 0) + amount;
  }
  for (const [path, value] of Object.entries(update.$set || {})) {
    const [arrayName, index, field] = path.split(".");
    doc[arrayName][Number(index)][field] = clone(value);
  }
  for (const [path, value] of Object.entries(update.$push || {})) {
    if (!Array.isArray(doc[path])) doc[path] = [];
    doc[path].push(clone(value));
  }
}

function createFakeRuntime({ subscription, plans, prices, basePlans, stacked = false, businessDate = "2026-12-10" }) {
  const state = {
    subscription: clone(subscription),
    payments: [],
    audits: [],
    syncCalls: [],
    failNextUpdate: false,
    failSync: false,
  };
  const runtime = {
    async findSubscription(id) {
      return same(id, state.subscription._id) ? clone(state.subscription) : null;
    },
    async getBusinessDate() { return businessDate; },
    async isStackedSubscription() { return stacked; },
    async loadAddonPlans() { return clone(plans); },
    async loadAddonPlanPrices(ids) {
      return clone(prices.filter((row) => ids.some((id) => same(id, row.addonPlanId)) && row.isActive !== false));
    },
    async loadBasePlans(ids) { return clone(basePlans.filter((plan) => ids.some((id) => same(id, plan._id)))); },
    async findPaymentByKey(key) {
      return clone(state.payments.find((row) => row.operationIdempotencyKey === key) || null);
    },
    async createPayment(doc) {
      if (state.payments.some((row) => row.operationIdempotencyKey === doc.operationIdempotencyKey)) {
        const err = new Error("duplicate key");
        err.code = 11000;
        throw err;
      }
      const row = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...clone(doc) };
      state.payments.push(row);
      return clone(row);
    },
    async markPaymentApplied(id) {
      const row = state.payments.find((payment) => same(payment._id, id));
      if (row) row.applied = true;
    },
    async listPurchasePayments(subscriptionId) {
      return clone(state.payments.filter((row) => same(row.subscriptionId, subscriptionId)));
    },
    async updateSubscription(filter, update, options) {
      if (state.failNextUpdate) {
        state.failNextUpdate = false;
        throw new Error("network blip");
      }
      if (!matches(state.subscription, filter)) return null;
      applyUpdate(state.subscription, update, options);
      return clone(state.subscription);
    },
    async writeAudit(entry) { state.audits.push(entry); },
    async syncUpcomingDays(args) {
      state.syncCalls.push(args);
      if (state.failSync) throw new Error("sync failed");
      return { dayCount: 0, appliedCount: 0 };
    },
    now() { return new Date("2026-12-10T10:00:00Z"); },
  };
  return { runtime, state };
}

// ----- fixtures -----------------------------------------------------------

const SUB_ID = oid(1);
const USER_ID = oid(2);
const BASE_30 = oid(30);
const BASE_7 = oid(7);
const BASE_26 = oid(26);
const OTHER_30 = oid(31);
const SALAD = oid(100);
const JUICE = oid(101);
const SNACK = oid(102);
const ACTOR = oid(900);

const basePlans = [
  { _id: BASE_7, daysCount: 7 },
  { _id: BASE_26, daysCount: 26 },
  { _id: BASE_30, daysCount: 30 },
  { _id: OTHER_30, daysCount: 30 },
];

const plans = [
  { _id: SALAD, kind: "plan", isActive: true, billingMode: "per_day", category: "small_salad", allowanceCategory: "small_salad", maxPerDay: 2, name: { ar: "اشتراك السلطة الصغيرة", en: "Small salad" }, menuCategoryKeys: ["salads"], currency: "SAR" },
  { _id: JUICE, kind: "plan", isActive: true, billingMode: "per_day", category: "juice", maxPerDay: 1, name: { ar: "عصير", en: "Juice" }, currency: "SAR" },
  { _id: SNACK, kind: "plan", isActive: true, billingMode: "per_day", category: "snack", maxPerDay: 1, name: { ar: "سناك", en: "Snack" }, currency: "SAR" },
];

function matrix(addonPlanId, byDays) {
  const planFor = { 7: BASE_7, 26: BASE_26, 30: BASE_30 };
  return Object.entries(byDays).map(([days, priceHalala]) => ({
    addonPlanId, basePlanId: planFor[days], priceHalala, currency: "SAR", isActive: true,
  }));
}

const prices = [
  ...matrix(SALAD, { 7: 9000, 26: 16000, 30: 27000 }),
  ...matrix(JUICE, { 7: 10000, 26: 18000, 30: 30000 }),
  ...matrix(SNACK, { 7: 8000, 26: 15000, 30: 25000 }),
];

function baseSubscription(overrides = {}) {
  return {
    _id: SUB_ID,
    userId: USER_ID,
    planId: BASE_30,
    status: "active",
    validityEndDate: new Date("2026-12-30T00:00:00+03:00"),
    addonSubscriptions: [],
    addonBalance: [],
    ...overrides,
  };
}

function juiceOwned({ remainingQty = 5, consumedQty = 20, reservedQty = 0 } = {}) {
  const bucketId = oid(500);
  const purchasedQty = remainingQty + consumedQty + reservedQty;
  return {
    addonSubscriptions: [{
      addonId: JUICE, addonPlanId: JUICE, category: "juice", allowanceCategory: "juice",
      entitlementKey: `juice:${JUICE}`, balanceBucketId: bucketId, quantityPerDay: 1, purchasedDailyQty: 1,
      includedTotalQty: purchasedQty, totalHalala: 30000, maxPerDay: 1,
    }],
    addonBalance: [{
      _id: bucketId, addonId: JUICE, addonPlanId: JUICE, category: "juice", allowanceCategory: "juice",
      entitlementKey: `juice:${JUICE}`, purchasedDailyQty: 1, includedTotalQty: purchasedQty, purchasedQty,
      remainingQty, reservedQty, consumedQty, unitPriceHalala: 30000,
    }],
  };
}

function purchaseBody(overrides = {}) {
  return {
    addonPlanId: String(SALAD),
    days: 7,
    quantityPerDay: 1,
    payment: { method: "cash", collectedAmountHalala: 9000 },
    ...overrides,
  };
}

// ----- tests --------------------------------------------------------------

test("countInclusiveDays counts both ends and returns 0 for past ranges", () => {
  assert.equal(countInclusiveDays("2026-12-10", "2026-12-10"), 1);
  assert.equal(countInclusiveDays("2026-12-10", "2026-12-30"), 21);
  assert.equal(countInclusiveDays("2026-12-31", "2026-12-30"), 0);
});

test("buildDurationPrices prefers the subscription's own base plan and skips ambiguous lengths", () => {
  const basePlansById = new Map(basePlans.map((plan) => [String(plan._id), plan]));
  const rows = [
    { addonPlanId: SALAD, basePlanId: BASE_30, priceHalala: 27000 },
    { addonPlanId: SALAD, basePlanId: OTHER_30, priceHalala: 25000 },
    { addonPlanId: SALAD, basePlanId: BASE_7, priceHalala: 9000 },
  ];
  assert.deepEqual(
    buildDurationPrices({ addonPlanId: SALAD, prices: rows, basePlansById, subscriptionPlanId: BASE_30 }),
    [{ days: 7, priceHalala: 9000 }, { days: 30, priceHalala: 27000 }]
  );
  // A subscription on another plan cannot tell which 30-day price applies.
  assert.deepEqual(
    buildDurationPrices({ addonPlanId: SALAD, prices: rows, basePlansById, subscriptionPlanId: BASE_7 }),
    [{ days: 7, priceHalala: 9000 }]
  );
});

test("normalizePurchaseRequest rejects client-controlled payment fields and missing keys", () => {
  assert.throws(() => normalizePurchaseRequest(purchaseBody(), {}), { code: "IDEMPOTENCY_KEY_REQUIRED" });
  assert.throws(() => normalizePurchaseRequest(purchaseBody({ paidAt: "2026-01-01" }), { idempotencyKey: "k1" }), { code: "PAID_AT_NOT_ALLOWED" });
  assert.throws(() => normalizePurchaseRequest(purchaseBody({ payment: { method: "cash", collectedAmountHalala: 1, source: "x" } }), { idempotencyKey: "k1" }), { code: "SOURCE_NOT_ALLOWED" });
  assert.throws(() => normalizePurchaseRequest(purchaseBody({ payment: { method: "bank", collectedAmountHalala: 1 } }), { idempotencyKey: "k1" }), { code: "INVALID_PAYMENT_METHOD" });
  assert.throws(() => normalizePurchaseRequest(purchaseBody({ days: 0 }), { idempotencyKey: "k1" }), { code: "INVALID_DURATION" });
  assert.equal(normalizePurchaseRequest(purchaseBody({ payment: { method: "mada", collectedAmountHalala: 9000 } }), { idempotencyKey: "k1" }).method, "visa");
});

test("options: lists matrix durations with server-side quotes and capacity rules", async () => {
  const { runtime } = createFakeRuntime({ subscription: baseSubscription(juiceOwned()), plans, prices, basePlans });
  const data = await getDashboardAddonPurchaseOptions({ subscriptionId: SUB_ID, runtime });

  assert.equal(data.canPurchase, true);
  assert.equal(data.daysLeft, 21);
  const salad = data.addonPlans.find((row) => row.addonPlanId === String(SALAD));
  assert.deepEqual(salad.durations.map((row) => row.days), [7, 26, 30]);
  assert.deepEqual(salad.quantityChoices, [1, 2]);
  const sevenDays = salad.durations[0];
  assert.deepEqual(sevenDays.quotes.map((q) => [q.quantityPerDay, q.totalHalala, q.units, q.allowed]), [
    [1, 9000, 7, true],
    [2, 18000, 14, true],
  ]);
  // 26 salads cannot be eaten in the 21 days left.
  assert.equal(salad.durations[1].quotes[0].allowed, false);
  assert.equal(salad.durations[1].quotes[0].reason, "EXCEEDS_REMAINING_DAYS");

  const juice = data.addonPlans.find((row) => row.addonPlanId === String(JUICE));
  assert.equal(juice.owned, true);
  assert.equal(juice.quantityPerDayLocked, true);
  assert.deepEqual(juice.balance, { bucketId: String(oid(500)), purchasedQty: 25, remainingQty: 5, reservedQty: 0, consumedQty: 20 });
  // Existing 5 juices + 7 more = 12 <= 21 days left.
  assert.equal(juice.durations[0].quotes[0].balanceAfter, 12);
  assert.equal(juice.durations[0].quotes[0].allowed, true);
});

test("options: blocked for inactive and expired subscriptions", async () => {
  for (const [subscription, extra, code] of [
    [baseSubscription({ status: "canceled" }), {}, "SUBSCRIPTION_NOT_ACTIVE"],
    [baseSubscription({ validityEndDate: new Date("2026-12-01T00:00:00+03:00") }), {}, "SUBSCRIPTION_VALIDITY_ENDED"],
  ]) {
    const { runtime } = createFakeRuntime({ subscription, plans, prices, basePlans, ...extra });
    const data = await getDashboardAddonPurchaseOptions({ subscriptionId: SUB_ID, runtime });
    assert.equal(data.canPurchase, false);
    assert.equal(data.blockedReason, code);
    assert.ok(data.blockedReasonAr);
  }
});

test("options: a combined (container) subscription can buy add-ons", async () => {
  const { runtime } = createFakeRuntime({ subscription: baseSubscription(), plans, prices, basePlans, stacked: true });
  const data = await getDashboardAddonPurchaseOptions({ subscriptionId: SUB_ID, runtime });
  assert.equal(data.canPurchase, true);
  assert.equal(data.blockedReason, null);
  assert.equal(data.isStacked, true, "the read model still reports the container for the UI");
  assert.ok(data.addonPlans.length > 0);
});

test("purchase: a container purchase credits the container add-on wallet and charges once", async () => {
  const { runtime, state } = createFakeRuntime({ subscription: baseSubscription(), plans, prices, basePlans, stacked: true });
  const result = await purchaseDashboardAddonSubscription({
    subscriptionId: SUB_ID, body: purchaseBody(), idempotencyKey: "container-key-1", actorId: ACTOR, runtime,
  });

  assert.equal(result.unitsAdded, 7);
  assert.equal(result.amountHalala, 9000);
  assert.equal(result.balance.remainingQty, 7);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].status, "paid");

  const sub = state.subscription;
  assert.equal(sub.addonSubscriptions.length, 1);
  assert.equal(sub.addonBalance.length, 1);
  assert.equal(sub.addonBalance[0].remainingQty, 7);
  assert.ok(same(sub.addonBalance[0].addonPlanId, SALAD));
  assert.equal(state.syncCalls.length, 0, "container days get no upcoming-day reservation");

  // The same idempotency key never charges the container twice.
  const replay = await purchaseDashboardAddonSubscription({
    subscriptionId: SUB_ID, body: purchaseBody(), idempotencyKey: "container-key-1", actorId: ACTOR, runtime,
  });
  assert.equal(replay.idempotent, true);
  assert.equal(state.payments.length, 1);
  assert.equal(state.subscription.addonBalance[0].remainingQty, 7);
});

test("purchase: a container cannot exceed the remaining days it can consume", async () => {
  const { runtime } = createFakeRuntime({ subscription: baseSubscription(), plans, prices, basePlans, stacked: true });
  await assert.rejects(
    () => purchaseDashboardAddonSubscription({
      subscriptionId: SUB_ID,
      body: purchaseBody({ days: 30, quantityPerDay: 2, payment: { method: "cash", collectedAmountHalala: 27000 } }),
      idempotencyKey: "container-key-2",
      actorId: ACTOR,
      runtime,
    }),
    (err) => err && (err.code === "EXCEEDS_REMAINING_DAYS" || err.code === "DURATION_NOT_AVAILABLE")
  );
});

test("purchase: new add-on plan creates one entitlement, one bucket and one paid payment", async () => {
  const { runtime, state } = createFakeRuntime({ subscription: baseSubscription(), plans, prices, basePlans });
  const result = await purchaseDashboardAddonSubscription({
    subscriptionId: SUB_ID, body: purchaseBody(), idempotencyKey: "key-1", actorId: ACTOR, runtime,
  });

  assert.equal(result.idempotent, false);
  assert.equal(result.unitsAdded, 7);
  assert.equal(result.amountHalala, 9000);
  assert.equal(result.balance.remainingQty, 7);

  const sub = state.subscription;
  assert.equal(sub.addonSubscriptions.length, 1);
  assert.equal(sub.addonBalance.length, 1);
  const entitlement = sub.addonSubscriptions[0];
  const bucket = sub.addonBalance[0];
  assert.ok(same(entitlement.addonPlanId, SALAD));
  assert.equal(entitlement.entitlementKey, `small_salad:${SALAD}`);
  assert.equal(entitlement.quantityPerDay, 1);
  assert.equal(entitlement.includedTotalQty, 7);
  assert.ok(same(entitlement.balanceBucketId, bucket._id));
  assert.equal(bucket.purchasedQty, 7);
  assert.equal(bucket.remainingQty, 7);
  assert.equal(bucket.consumedQty, 0);
  assert.equal(bucket.reservedQty, 0);
  assert.equal(sub.appliedAddonPurchaseKeys.length, 1);

  assert.equal(state.payments.length, 1);
  const payment = state.payments[0];
  assert.equal(payment.type, "subscription_addon_purchase");
  assert.equal(payment.status, "paid");
  assert.equal(payment.provider, "cash");
  assert.equal(payment.source, "dashboard_subscription_cash");
  assert.equal(payment.amount, 9000);
  assert.equal(payment.applied, true);
  assert.ok(same(payment.collectedBy, ACTOR));
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0].action, "subscription_addon_purchased");
  assert.equal(state.syncCalls.length, 1);
  assert.equal(state.syncCalls[0].businessDate, "2026-12-10");
});

test("purchase: buying an owned plan tops up the same bucket at the locked daily rate", async () => {
  const { runtime, state } = createFakeRuntime({ subscription: baseSubscription(juiceOwned({ remainingQty: 5 })), plans, prices, basePlans });
  await purchaseDashboardAddonSubscription({
    subscriptionId: SUB_ID,
    body: purchaseBody({ addonPlanId: String(JUICE), quantityPerDay: undefined, payment: { method: "visa", collectedAmountHalala: 10000 } }),
    idempotencyKey: "key-juice",
    runtime,
  });
  const sub = state.subscription;
  assert.equal(sub.addonBalance.length, 1, "never a second bucket for the same plan");
  assert.equal(sub.addonBalance[0].remainingQty, 12);
  assert.equal(sub.addonBalance[0].purchasedQty, 32);
  assert.equal(sub.addonBalance[0].consumedQty, 20);
  assert.equal(sub.addonSubscriptions[0].includedTotalQty, 32);
  assert.equal(sub.addonSubscriptions[0].totalHalala, 40000);
  assert.equal(state.payments[0].provider, "manual");
  assert.equal(state.payments[0].source, "dashboard_subscription_visa");

  await assert.rejects(
    purchaseDashboardAddonSubscription({
      subscriptionId: SUB_ID,
      body: purchaseBody({ addonPlanId: String(JUICE), quantityPerDay: 2, payment: { method: "cash", collectedAmountHalala: 20000 } }),
      idempotencyKey: "key-juice-2",
      runtime,
    }),
    { code: "QUANTITY_PER_DAY_LOCKED" }
  );
});

test("purchase: same Idempotency-Key never credits twice and reports idempotent", async () => {
  const { runtime, state } = createFakeRuntime({ subscription: baseSubscription(), plans, prices, basePlans });
  const args = { subscriptionId: SUB_ID, body: purchaseBody(), idempotencyKey: "key-dup", runtime };
  await purchaseDashboardAddonSubscription(args);
  const second = await purchaseDashboardAddonSubscription(args);
  assert.equal(second.idempotent, true);
  assert.equal(state.payments.length, 1);
  assert.equal(state.subscription.addonBalance[0].remainingQty, 7);
  assert.equal(state.audits.length, 1);

  await assert.rejects(
    purchaseDashboardAddonSubscription({ ...args, body: purchaseBody({ days: 30, payment: { method: "cash", collectedAmountHalala: 27000 } }) }),
    { code: "IDEMPOTENCY_KEY_REUSED" }
  );
});

test("purchase: a crash after the payment is resumed by retrying the same key", async () => {
  const { runtime, state } = createFakeRuntime({ subscription: baseSubscription(), plans, prices, basePlans });
  state.failNextUpdate = true;
  const args = { subscriptionId: SUB_ID, body: purchaseBody(), idempotencyKey: "key-crash", runtime };
  await assert.rejects(purchaseDashboardAddonSubscription(args), /network blip/);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].applied, false);
  assert.equal(state.subscription.addonBalance.length, 0);

  const resumed = await purchaseDashboardAddonSubscription(args);
  assert.equal(resumed.idempotent, true);
  assert.equal(state.payments.length, 1);
  assert.equal(state.payments[0].applied, true);
  assert.equal(state.subscription.addonBalance[0].remainingQty, 7);
  assert.equal(state.audits.length, 1);
});

test("purchase: a failing upcoming-day sync does not fail the paid purchase", async () => {
  const { runtime, state } = createFakeRuntime({ subscription: baseSubscription(), plans, prices, basePlans });
  state.failSync = true;
  const result = await purchaseDashboardAddonSubscription({ subscriptionId: SUB_ID, body: purchaseBody(), idempotencyKey: "key-sync", runtime });
  assert.equal(result.balance.remainingQty, 7);
  assert.equal(state.payments[0].applied, true);
});

test("purchase: amount, capacity, duration and status are validated before any payment is written", async () => {
  const cases = [
    [baseSubscription(), purchaseBody({ payment: { method: "cash", collectedAmountHalala: 8000 } }), "PAYMENT_AMOUNT_MISMATCH"],
    [baseSubscription(), purchaseBody({ days: 26, payment: { method: "cash", collectedAmountHalala: 16000 } }), "EXCEEDS_REMAINING_DAYS"],
    [baseSubscription(), purchaseBody({ days: 14, payment: { method: "cash", collectedAmountHalala: 9000 } }), "DURATION_NOT_AVAILABLE"],
    [baseSubscription(), purchaseBody({ quantityPerDay: 3, payment: { method: "cash", collectedAmountHalala: 27000 } }), "INVALID_QUANTITY"],
    [baseSubscription({ status: "frozen" }), purchaseBody(), "SUBSCRIPTION_NOT_ACTIVE"],
    [baseSubscription(), purchaseBody({ addonPlanId: String(oid(999)) }), "ADDON_PLAN_NOT_FOUND"],
  ];
  for (const [subscription, body, code] of cases) {
    const { runtime, state } = createFakeRuntime({ subscription, plans, prices, basePlans });
    await assert.rejects(
      purchaseDashboardAddonSubscription({ subscriptionId: SUB_ID, body, idempotencyKey: `k-${code}`, runtime }),
      { code }
    );
    assert.equal(state.payments.length, 0, `${code} must not write a payment`);
    assert.equal(state.subscription.addonBalance.length, 0);
  }
});

test("purchase: refuses a second plan of the same allowance category", async () => {
  const otherSalad = { ...plans[0], _id: oid(103), name: { ar: "سلطة كبيرة", en: "Big salad" } };
  const subscription = baseSubscription({
    addonSubscriptions: [{ addonId: SALAD, addonPlanId: SALAD, category: "small_salad", allowanceCategory: "small_salad", quantityPerDay: 1 }],
    addonBalance: [{ _id: oid(501), addonId: SALAD, addonPlanId: SALAD, category: "small_salad", purchasedQty: 7, remainingQty: 7 }],
  });
  const { runtime, state } = createFakeRuntime({
    subscription,
    plans: [...plans, otherSalad],
    prices: [...prices, ...matrix(otherSalad._id, { 7: 9500 })],
    basePlans,
  });
  await assert.rejects(
    purchaseDashboardAddonSubscription({
      subscriptionId: SUB_ID,
      body: purchaseBody({ addonPlanId: String(otherSalad._id), payment: { method: "cash", collectedAmountHalala: 9500 } }),
      idempotencyKey: "k-cat",
      runtime,
    }),
    { code: "CATEGORY_ALREADY_OWNED" }
  );
  assert.equal(state.payments.length, 0);
});

test("purchase: binds the plan's menu products so kitchen and delivery can name the portion", async () => {
  const productA = oid(900);
  const productB = oid(901);
  const productPlans = plans.map((row) => ({ ...row, menuProductIds: [productA, productB] }));
  const snapshotCalls = [];
  const fresh = createFakeRuntime({ subscription: baseSubscription(), plans: productPlans, prices, basePlans });
  fresh.runtime.buildMenuProductsSnapshot = async (ids) => {
    snapshotCalls.push(ids.map(String));
    return ids.map((value) => ({ id: value, nameI18n: { ar: "منتج", en: "Product" } }));
  };
  await purchaseDashboardAddonSubscription({
    subscriptionId: SUB_ID, body: purchaseBody(), idempotencyKey: "key-products", runtime: fresh.runtime,
  });
  const entitlement = fresh.state.subscription.addonSubscriptions[0];
  assert.deepEqual(entitlement.menuProductIds.map(String), [String(productA), String(productB)]);
  assert.equal(entitlement.menuProductsSnapshot.length, 2);
  assert.equal(snapshotCalls.length, 1);

  // An entitlement sold before products were bound gets them on top-up.
  const owned = createFakeRuntime({
    subscription: baseSubscription(juiceOwned({ remainingQty: 5 })),
    plans: productPlans,
    prices,
    basePlans,
  });
  owned.state.subscription.addonSubscriptions[0].menuProductIds = [];
  owned.runtime.buildMenuProductsSnapshot = async (ids) => ids.map((value) => ({ id: value }));
  await purchaseDashboardAddonSubscription({
    subscriptionId: SUB_ID,
    body: purchaseBody({ addonPlanId: String(JUICE), quantityPerDay: undefined, payment: { method: "cash", collectedAmountHalala: 10000 } }),
    idempotencyKey: "key-backfill",
    runtime: owned.runtime,
  });
  const toppedUp = owned.state.subscription.addonSubscriptions[0];
  assert.deepEqual(toppedUp.menuProductIds.map(String), [String(productA), String(productB)]);
  assert.equal(toppedUp.menuProductsSnapshot.length, 2);
  assert.equal(owned.state.subscription.addonBalance[0].remainingQty, 12);

  // Snapshot failures never block a paid purchase.
  const failing = createFakeRuntime({ subscription: baseSubscription(), plans: productPlans, prices, basePlans });
  failing.runtime.buildMenuProductsSnapshot = async () => { throw new Error("catalog down"); };
  await purchaseDashboardAddonSubscription({
    subscriptionId: SUB_ID, body: purchaseBody(), idempotencyKey: "key-snapshot-fail", runtime: failing.runtime,
  });
  assert.equal(failing.state.subscription.addonSubscriptions[0].menuProductsSnapshot.length, 0);
  assert.equal(failing.state.subscription.addonSubscriptions[0].menuProductIds.length, 2);
});
