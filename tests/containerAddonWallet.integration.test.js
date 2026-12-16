"use strict";

// End-to-end contract for the container (combined subscription) add-on wallet:
// a real dashboard purchase credits the container's own addonBalance array, and
// staff can deduct today's portion from the delivery board. Runs against a real
// MongoDB (memory server) with the real models and the real daily add-on policy.

process.env.NODE_ENV = "test";
// Production runs with the whole stacking rollout on; test the same way.
for (const flag of [
  "SUBSCRIPTION_STACKING_SHADOW_ENABLED",
  "SUBSCRIPTION_STACKING_READ_ENABLED",
  "SUBSCRIPTION_STACKING_WRITE_ENABLED",
  "SUBSCRIPTION_STACKING_ALLOW_ALL_USERS",
  "SUBSCRIPTION_STACKING_EXTRA_ACTIVATION_ENABLED",
  "SUBSCRIPTION_STACKING_EXTRA_SELECTION_ENABLED",
]) process.env[flag] = "true";

const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

require("../src/services/installSubscriptionDailyAddonPolicy");

const Addon = require("../src/models/Addon");
const AddonPlanPrice = require("../src/models/AddonPlanPrice");
const Payment = require("../src/models/Payment");
const Plan = require("../src/models/Plan");
const Subscription = require("../src/models/Subscription");
const SubscriptionDay = require("../src/models/SubscriptionDay");
const SubscriptionEntitlementBatch = require("../src/models/SubscriptionEntitlementBatch");

const {
  getDashboardAddonPurchaseOptions,
  purchaseDashboardAddonSubscription,
} = require("../src/services/subscription/subscriptionDashboardAddonPurchaseService");
const {
  buildDeliveryAddonSummaries,
  deductDeliveryAddon,
} = require("../src/services/dashboard/deliveryAddonDeductionService");
const { getTodayKSADate } = require("../src/utils/date");

const oid = () => new mongoose.Types.ObjectId();
const id = (value) => String(value || "");
const today = getTodayKSADate();

function addDaysISO(dateString, days) {
  const [year, month, day] = dateString.split("-").map(Number);
  const base = new Date(Date.UTC(year, month - 1, day));
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

function toDate(dateString) {
  return new Date(`${dateString}T00:00:00+03:00`);
}

// The container: one Subscription holding a persisted purchase batch (that is
// what makes it a combined subscription) and no add-on wallet yet.
async function containerFixture({ daysLeft = 30, dayStatus = "locked" } = {}) {
  const userId = oid();
  const basePlanId = oid();
  const validityEnd = addDaysISO(today, daysLeft - 1);
  const subscription = await Subscription.create({
    userId,
    planId: basePlanId,
    status: "active",
    startDate: toDate(today),
    endDate: toDate(validityEnd),
    validityEndDate: toDate(validityEnd),
    selectedMealsPerDay: 1,
    totalMeals: daysLeft,
    remainingMeals: daysLeft,
    deliveryMode: "delivery",
    deliveryWindow: "10:00-12:00",
    addonSubscriptions: [],
    addonBalance: [],
    appliedAddonPurchaseKeys: [],
  });
  await SubscriptionEntitlementBatch.create({
    userId,
    containerSubscriptionId: subscription._id,
    planId: basePlanId,
    sourceKey: `test:${id(subscription._id)}:first`,
    sourceType: "dashboard",
    requestedStartDate: toDate(today),
    effectiveStartDate: toDate(today),
    endDate: toDate(validityEnd),
    validityEndDate: toDate(validityEnd),
    daysCount: daysLeft,
    mealsPerDay: 1,
    proteinGrams: 100,
    totalMeals: daysLeft,
    remainingMeals: daysLeft,
    status: "active",
    applicationState: "applied",
    appliedAt: new Date(),
  });
  const day = await SubscriptionDay.create({
    subscriptionId: subscription._id,
    date: today,
    status: dayStatus,
    plannerState: "confirmed",
    planningState: "confirmed",
    plannerVersion: "v1",
    plannerRevisionHash: "container-wallet-fixture",
    mealSlots: [],
    addonSelections: [],
  });
  return { userId, subscription, day, basePlanId, validityEnd };
}

async function seedAddonPlan({ days, priceHalala }) {
  const basePlanId = oid();
  await Plan.create({
    _id: basePlanId,
    name: { ar: `باقة ${days} يوم`, en: `${days} day plan` },
    daysCount: days,
    mealsPerDay: 1,
    proteinGrams: 100,
    priceHalala,
    isActive: true,
    currency: "SAR",
  });
  const addonPlan = await Addon.create({
    name: { ar: "اشتراك السناك", en: "Snack subscription" },
    priceHalala,
    kind: "plan",
    type: "subscription",
    billingMode: "per_day",
    category: "snack",
    isActive: true,
    isArchived: false,
    archivedAt: null,
    currency: "SAR",
    menuProductIds: [],
  });
  await AddonPlanPrice.create({
    addonPlanId: addonPlan._id,
    basePlanId,
    priceHalala,
    currency: "SAR",
    isActive: true,
  });
  return { addonPlan, basePlanId };
}

function runtimeAt(fixedNow) {
  return {
    getBusinessDate: async () => today,
    now: () => fixedNow,
  };
}

async function wallet(subscriptionId) {
  const fresh = await Subscription.findById(subscriptionId).select("+appliedAddonPurchaseKeys").lean();
  const bucket = (fresh.addonBalance || [])[0] || null;
  return {
    subscription: fresh,
    bucket,
    counters: bucket
      ? [bucket.remainingQty, bucket.reservedQty, bucket.consumedQty]
      : null,
  };
}

async function run() {
  const mongod = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongod.getUri(), { dbName: "container-addon-wallet-" + Date.now() });
    await Promise.all([
      Addon.init(),
      AddonPlanPrice.init(),
      Payment.init(),
      Plan.init(),
      Subscription.init(),
      SubscriptionDay.init(),
      SubscriptionEntitlementBatch.init(),
    ]);

    const { addonPlan } = await seedAddonPlan({ days: 30, priceHalala: 27000 });
    const container = await containerFixture({ daysLeft: 30 });
    const runtime = runtimeAt(new Date());

    // 1) The read model no longer blocks a combined subscription.
    const options = await getDashboardAddonPurchaseOptions({
      subscriptionId: container.subscription._id,
      runtime,
    });
    assert.equal(options.canPurchase, true);
    assert.equal(options.isStacked, true, "with the production stacking rollout this is a container");
    const planOption = options.addonPlans.find((row) => id(row.addonPlanId) === id(addonPlan._id));
    assert.ok(planOption, "the add-on plan must be offered on the container");
    const duration = planOption.durations.find((row) => row.days === 30);
    assert.ok(duration, "the 30-day price must be offered");
    assert.equal(duration.quotes[0].allowed, true);

    // 2) Buying it credits the container's own wallet, not a batch ledger.
    const purchase = await purchaseDashboardAddonSubscription({
      subscriptionId: container.subscription._id,
      body: {
        addonPlanId: id(addonPlan._id),
        days: 30,
        quantityPerDay: 1,
        payment: { method: "cash", collectedAmountHalala: 27000 },
      },
      idempotencyKey: "container-wallet-1",
      actorId: oid(),
      runtime,
    });
    assert.equal(purchase.unitsAdded, 30);
    assert.equal(purchase.amountHalala, 27000);

    const afterPurchase = await wallet(container.subscription._id);
    assert.equal(afterPurchase.subscription.addonSubscriptions.length, 1);
    assert.equal(afterPurchase.bucket.purchasedQty, 30);
    // Containers get no upcoming-day reservation (the stacking planner would
    // drop it on the next edit while the bucket keeps it): the full 30 stay free.
    assert.deepEqual(afterPurchase.counters, [30, 0, 0], "no reservation on container days at purchase");
    const dayAfterPurchase = await SubscriptionDay.findById(container.day._id).lean();
    assert.equal((dayAfterPurchase.addonSelections || []).length, 0, "purchase writes nothing on container days");
    const paid = await Payment.find({ subscriptionId: container.subscription._id, type: "subscription_addon_purchase" }).lean();
    assert.equal(paid.length, 1);
    assert.equal(paid[0].status, "paid");
    assert.equal(paid[0].applied, true);

    // No entitlement batch was created by the add-on purchase.
    const batches = await SubscriptionEntitlementBatch.find({ containerSubscriptionId: container.subscription._id }).lean();
    assert.equal(batches.length, 1, "the add-on must not create a batch");

    // 3) The delivery board shows the container add-on and allows a deduction.
    const [sub, day] = await Promise.all([
      Subscription.findById(container.subscription._id).lean(),
      SubscriptionDay.findById(container.day._id).lean(),
    ]);
    const summary = buildDeliveryAddonSummaries(sub, day, { today, role: "cashier" })[0];
    assert.equal(summary.totalQty, 30);
    assert.equal(summary.canDeduct, true, "a container day is deductible");

    const bucketId = id(afterPurchase.bucket._id);
    const first = await deductDeliveryAddon({
      dayId: id(container.day._id),
      balanceBucketId: bucketId,
      role: "cashier",
      today,
    });
    assert.equal(first.deducted, true);
    assert.equal(first.deductedQty, 1);

    const afterDeduct = await wallet(container.subscription._id);
    const [remaining, reserved, consumed] = afterDeduct.counters;
    assert.equal(consumed, 1, "one portion consumed");
    assert.deepEqual(afterDeduct.counters, [29, 0, 1]);
    assert.equal(remaining + reserved + consumed, 30, "the wallet stays conserved");

    // 4) A replay never deducts twice.
    const replay = await deductDeliveryAddon({
      dayId: id(container.day._id),
      balanceBucketId: bucketId,
      role: "cashier",
      today,
    });
    assert.equal(replay.alreadyDeducted, true);
    const afterReplay = await wallet(container.subscription._id);
    assert.equal(afterReplay.counters[2], 1, "replay must not consume a second portion");

    // 5) Same idempotency key never charges the container twice.
    const replayedPurchase = await purchaseDashboardAddonSubscription({
      subscriptionId: container.subscription._id,
      body: {
        addonPlanId: id(addonPlan._id),
        days: 30,
        quantityPerDay: 1,
        payment: { method: "cash", collectedAmountHalala: 27000 },
      },
      idempotencyKey: "container-wallet-1",
      actorId: oid(),
      runtime,
    });
    assert.equal(replayedPurchase.idempotent, true);
    const payments = await Payment.find({ subscriptionId: container.subscription._id, type: "subscription_addon_purchase" }).lean();
    assert.equal(payments.length, 1, "one payment only");

    // 6) A container with two packages and a shorter window still enforces the
    //    capacity guard from the container's own validity end.
    const shortContainer = await containerFixture({ daysLeft: 5 });
    await assert.rejects(
      () => purchaseDashboardAddonSubscription({
        subscriptionId: shortContainer.subscription._id,
        body: {
          addonPlanId: id(addonPlan._id),
          days: 30,
          quantityPerDay: 1,
          payment: { method: "cash", collectedAmountHalala: 27000 },
        },
        idempotencyKey: "container-wallet-2",
        actorId: oid(),
        runtime,
      }),
      (err) => err && err.code === "EXCEEDS_REMAINING_DAYS"
    );
    const untouched = await wallet(shortContainer.subscription._id);
    assert.equal(untouched.subscription.addonBalance.length, 0, "a refused purchase writes nothing");

    // 7) An open container day (still editable by the customer) is not deductible.
    const openContainer = await containerFixture({ daysLeft: 30, dayStatus: "open" });
    await purchaseDashboardAddonSubscription({
      subscriptionId: openContainer.subscription._id,
      body: {
        addonPlanId: id(addonPlan._id),
        days: 30,
        quantityPerDay: 1,
        payment: { method: "cash", collectedAmountHalala: 27000 },
      },
      idempotencyKey: "container-wallet-open",
      actorId: oid(),
      runtime,
    });
    const openWallet = await wallet(openContainer.subscription._id);
    assert.deepEqual(openWallet.counters, [30, 0, 0]);
    const [openSub, openDay] = await Promise.all([
      Subscription.findById(openContainer.subscription._id).lean(),
      SubscriptionDay.findById(openContainer.day._id).lean(),
    ]);
    const openSummary = buildDeliveryAddonSummaries(openSub, openDay, { today, role: "cashier", stacked: true })[0];
    assert.equal(openSummary.canDeduct, false);
    assert.equal(openSummary.blockReason, "CONTAINER_DAY_NOT_LOCKED");
    await assert.rejects(
      () => deductDeliveryAddon({
        dayId: id(openContainer.day._id),
        balanceBucketId: id(openWallet.bucket._id),
        role: "cashier",
        today,
      }),
      (err) => err && err.code === "CONTAINER_DAY_NOT_LOCKED"
    );
    assert.deepEqual((await wallet(openContainer.subscription._id)).counters, [30, 0, 0]);

    console.log("PASS: container add-on wallet (purchase, capacity, deduct, replay, no double charge)");
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
}

run().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
