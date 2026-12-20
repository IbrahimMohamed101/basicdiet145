"use strict";

process.env.NODE_ENV = "test";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const {
  applyPaidDraftToSubscriptionStackTransactional,
} = require("../src/services/subscription/subscriptionStackingPaidDraftOrchestratorService");
const {
  creditCheckoutAddonRowsToSubscription,
  splitCheckoutAddonRows,
} = require("../src/services/subscription/subscriptionDashboardAddonPurchaseService");

const oid = () => new mongoose.Types.ObjectId();

function addonRow(addonPlanId) {
  return {
    addonId: addonPlanId,
    addonPlanId,
    quantityPerDay: 1,
    includedTotalQty: 7,
    priceHalala: 1000,
    totalHalala: 7000,
  };
}

function standaloneFixture({ creditFails = false } = {}) {
  const userId = oid();
  const container = { _id: oid(), userId };
  const draft = { _id: oid(), userId, status: "pending_payment", addonSubscriptions: [{ addonPlanId: "x" }] };
  const payment = { _id: oid(), userId, status: "paid" };
  const planId = String(oid());
  const calls = [];
  const runtime = {
    buildActivationPayload: async () => ({
      subscriptionPayload: {
        selectedMealsPerDay: 2,
        addonSubscriptions: [addonRow(planId)],
        addonBalance: [{ addonPlanId: planId, remainingQty: 7 }],
      },
    }),
    extraActivationEnabledForUser: () => false,
    acquireStandaloneLease: async () => container,
    releaseStandaloneLease: async () => { calls.push("release"); },
    prepareStandalonePayment: async () => payment,
    activateStandalone: async (args) => {
      calls.push("activate");
      assert.deepEqual(args.draft.addonSubscriptions, []);
      assert.deepEqual(args.subscriptionPayload.addonSubscriptions, []);
      assert.deepEqual(args.subscriptionPayload.addonBalance, []);
      assert.equal(args.seedExtraWallets, false, "add-ons alone never need P3 extra wallets");
      return {
        outcome: "stacked_into_existing_container",
        container,
        purchaseBatch: { _id: oid() },
      };
    },
    materializeDaysStandalone: async () => { calls.push("days"); return { requestedCount: 7 }; },
    creditAddonRows: async (args) => {
      calls.push("credit");
      assert.equal(String(args.subscriptionId), String(container._id));
      assert.equal(args.addonRows.length, 1);
      assert.equal(args.sourceKey, `stacking-checkout:${payment._id}`);
      if (creditFails) throw new Error("boom");
      return { credited: 1 };
    },
    completeStandalone: async () => { calls.push("complete"); },
  };
  return { draft, payment, container, runtime, calls };
}

test("stacked checkout: add-ons are split off and credited to the container wallet before completion", async () => {
  const { draft, payment, container, runtime, calls } = standaloneFixture();
  const result = await applyPaidDraftToSubscriptionStackTransactional({
    draft,
    payment,
    businessDate: "2026-12-20",
    expectedParentSubscriptionId: container._id,
    session: null,
    runtime,
  });
  assert.equal(result.outcome, "stacked_into_existing_container");
  assert.deepEqual(calls, ["activate", "days", "credit", "complete", "release"]);
});

test("stacked checkout: a failed credit leaves the draft open for the idempotent retry", async () => {
  const { draft, payment, container, runtime, calls } = standaloneFixture({ creditFails: true });
  await assert.rejects(
    applyPaidDraftToSubscriptionStackTransactional({
      draft,
      payment,
      businessDate: "2026-12-20",
      expectedParentSubscriptionId: container._id,
      session: null,
      runtime,
    }),
    /boom/
  );
  assert.ok(!calls.includes("complete"));
  assert.ok(calls.includes("release"));
});

test("splitCheckoutAddonRows keeps payloads without add-ons untouched", () => {
  const payload = { selectedMealsPerDay: 2, addonSubscriptions: [] };
  const split = splitCheckoutAddonRows(payload);
  assert.equal(split.subscriptionPayload, payload);
  assert.deepEqual(split.addonRows, []);
});

function walletRuntime() {
  const planId = oid();
  const state = {
    sub: {
      _id: oid(),
      status: "active",
      planId: oid(),
      addonSubscriptions: [],
      addonBalance: [],
      appliedAddonPurchaseKeys: [],
    },
    writes: 0,
  };
  const runtime = {
    findSubscription: async () => JSON.parse(JSON.stringify(state.sub)),
    findAddonPlan: async (id) => (String(id) === String(planId)
      ? { _id: planId, name: { ar: "سلطة", en: "Salad" }, category: "salad", maxPerDay: 1, menuProductIds: [] }
      : null),
    buildMenuProductsSnapshot: async () => [],
    updateSubscription: async (filter, update) => {
      const key = update.$push && update.$push.appliedAddonPurchaseKeys;
      if (state.sub.appliedAddonPurchaseKeys.includes(key)) return null;
      state.writes += 1;
      if (update.$push.addonSubscriptions) {
        state.sub.addonSubscriptions.push(update.$push.addonSubscriptions);
        state.sub.addonBalance.push(update.$push.addonBalance);
      }
      state.sub.appliedAddonPurchaseKeys.push(key);
      return JSON.parse(JSON.stringify(state.sub));
    },
    now: () => new Date("2026-12-20T10:00:00Z"),
  };
  return { planId, state, runtime };
}

test("credit: creates the container wallet bucket once per payment, retries are no-ops", async () => {
  const { planId, state, runtime } = walletRuntime();
  const args = {
    subscriptionId: state.sub._id,
    addonRows: [addonRow(String(planId))],
    sourceKey: "stacking-checkout:p1",
    runtime,
  };
  const first = await creditCheckoutAddonRowsToSubscription(args);
  assert.equal(first.credited, 1);
  assert.equal(state.sub.addonBalance.length, 1);
  assert.equal(state.sub.addonBalance[0].remainingQty, 7);
  assert.equal(state.sub.addonSubscriptions[0].quantityPerDay, 1);

  const retry = await creditCheckoutAddonRowsToSubscription(args);
  assert.equal(retry.credited, 0);
  assert.equal(retry.alreadyApplied, 1);
  assert.equal(state.writes, 1, "a retried activation must not credit twice");
});

test("credit: an unknown add-on plan fails loudly instead of losing paid units", async () => {
  const { state, runtime } = walletRuntime();
  await assert.rejects(
    creditCheckoutAddonRowsToSubscription({
      subscriptionId: state.sub._id,
      addonRows: [addonRow(String(oid()))],
      sourceKey: "stacking-checkout:p2",
      runtime,
    }),
    (err) => err.code === "INVALID_ADDON_PLAN"
  );
});

test("preflight: add-ons alone pass for a customer with an active subscription even without the P3 rollout", async () => {
  const {
    createStackingCheckoutPreflightWrapper,
  } = require("../src/services/subscription/subscriptionStackingCheckoutPreflightService");
  let received = null;
  const wrapper = createStackingCheckoutPreflightWrapper(
    async (_u, _k, _b, _l, runtime) => { received = runtime; return { ok: true }; },
    {
      globallyEnabled: () => true,
      writeEnabledForUser: () => true,
      resolveQuote: async () => ({ addonSubscriptions: [{ addonPlanId: "addon-1", quantityPerDay: 1 }] }),
      findExistingDraft: async () => null,
      findActiveContainer: async () => ({ _id: oid() }),
      extraActivationEnabledForUser: () => false,
      extraSelectionEnabledForUser: () => false,
    }
  );
  const result = await wrapper("user-1", "addon-only", {}, "ar");
  assert.equal(result.ok, true);
  assert.ok(received.stackingFinalizationIntent, "goes to the additive (stacked) finalization");
});

test("preflight: premium on a stacked checkout is still refused without the P3 rollout", async () => {
  const {
    createStackingCheckoutPreflightWrapper,
  } = require("../src/services/subscription/subscriptionStackingCheckoutPreflightService");
  const wrapper = createStackingCheckoutPreflightWrapper(async () => ({ ok: true }), {
    globallyEnabled: () => true,
    writeEnabledForUser: () => true,
    resolveQuote: async () => ({ premiumItems: [{ premiumKey: "salmon", qty: 1 }] }),
    findExistingDraft: async () => null,
    findActiveContainer: async () => ({ _id: oid() }),
    extraActivationEnabledForUser: () => false,
    extraSelectionEnabledForUser: () => false,
  });
  await assert.rejects(wrapper("user-1", "premium", {}, "ar"), (err) => err.code === "STACKING_PURCHASE_EXTRAS_NOT_READY");
});

test("withoutPinnedAddons: the pinned P3 snapshot keeps premium and loses add-ons", () => {
  const { withoutPinnedAddons } = require("../src/services/subscription/subscriptionDashboardAddonPurchaseService");
  const draft = {
    _id: "d1",
    addonSubscriptions: [{ addonPlanId: "a" }],
    stackingFinalization: {
      mode: "dashboard_additive",
      extraEntitlements: {
        version: 1,
        premium: [{ premiumKey: "salmon" }],
        addons: { subscriptions: [{ addonPlanId: "a" }], balances: [{ addonPlanId: "a" }] },
      },
    },
  };
  const stripped = withoutPinnedAddons(draft);
  assert.deepEqual(stripped.addonSubscriptions, []);
  assert.deepEqual(stripped.stackingFinalization.extraEntitlements.addons, { subscriptions: [], balances: [] });
  assert.equal(stripped.stackingFinalization.extraEntitlements.premium.length, 1);
  assert.equal(stripped.stackingFinalization.mode, "dashboard_additive");
  assert.equal(draft.addonSubscriptions.length, 1, "the original draft is not mutated");
});

test("split: cashier add-ons pinned only on the draft (entitlementContract) are found", () => {
  const draftRow = { addonPlanId: "a1", quantityPerDay: 1 };
  const split = splitCheckoutAddonRows({ selectedMealsPerDay: 1 }, { draft: { addonSubscriptions: [draftRow] } });
  assert.deepEqual(split.addonRows, [draftRow]);
  assert.deepEqual(split.subscriptionPayload.addonSubscriptions, []);
});

test("credit: a row without includedTotalQty uses quantityPerDay x daysCount", async () => {
  const { planId, state, runtime } = walletRuntime();
  await creditCheckoutAddonRowsToSubscription({
    subscriptionId: state.sub._id,
    addonRows: [{ addonPlanId: String(planId), quantityPerDay: 1 }],
    sourceKey: "dashboard-stack:x",
    daysCount: 7,
    runtime,
  });
  assert.equal(state.sub.addonBalance[0].remainingQty, 7);
});

test("stacked checkout with a transaction: add-ons are credited inside the session, not seeded as P3", async () => {
  const userId = oid();
  const container = { _id: oid(), userId };
  const draft = { _id: oid(), userId, daysCount: 7, addonSubscriptions: [{ addonPlanId: "x" }] };
  const payment = { _id: oid(), userId, status: "paid" };
  const session = { supportsTransactions: true, inTransaction: () => true };
  const calls = [];
  await applyPaidDraftToSubscriptionStackTransactional({
    draft,
    payment,
    businessDate: "2026-12-20",
    expectedParentSubscriptionId: container._id,
    session,
    runtime: {
      buildActivationPayload: async () => ({
        subscriptionPayload: { selectedMealsPerDay: 1, addonSubscriptions: [addonRow("p1")] },
      }),
      extraActivationEnabledForUser: () => false,
      activateIntoContainer: async (args) => {
        calls.push("activate");
        assert.deepEqual(args.subscriptionPayload.addonSubscriptions, []);
        assert.deepEqual(args.draft.addonSubscriptions, []);
        return { outcome: "stacked_into_existing_container", container, purchaseBatch: { _id: oid() } };
      },
      materializeDays: async () => { calls.push("days"); return { requestedCount: 7 }; },
      creditAddonRows: async (args) => {
        calls.push("credit");
        assert.equal(args.session, session);
        assert.equal(args.addonRows.length, 1);
        assert.equal(args.daysCount, 7);
      },
    },
  });
  assert.deepEqual(calls, ["activate", "days", "credit"]);
});
