"use strict";

process.env.NODE_ENV = "test";

const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

require("../src/services/installSubscriptionDailyAddonPolicy");
const Subscription = require("../src/models/Subscription");
const SubscriptionDay = require("../src/models/SubscriptionDay");
const SubscriptionDailyAddonOperation = require("../src/models/SubscriptionDailyAddonOperation");
const closure = require("../src/services/installSubscriptionAddonReservationClosure");
const {
  buildDeliveryAddonSummaries,
  canRoleDeduct,
  deductDeliveryAddon,
} = require("../src/services/dashboard/deliveryAddonDeductionService");
const { getTodayKSADate } = require("../src/utils/date");

const oid = () => new mongoose.Types.ObjectId();
const today = getTodayKSADate();
const id = (value) => String(value || "");

// A 7-day snack add-on sold later from the dashboard: entitlement without
// menu products (the shape production already holds) and its own bucket.
async function fixture({ status = "in_preparation", remaining = 7, date = today, quantityPerDay = 1 } = {}) {
  const planId = oid();
  const bucketId = oid();
  const sub = await Subscription.create({
    userId: oid(), planId: oid(), status: "active",
    startDate: new Date("2026-01-01T00:00:00Z"),
    endDate: new Date("2027-06-01T00:00:00Z"),
    validityEndDate: new Date("2027-06-01T00:00:00Z"),
    selectedMealsPerDay: 1, totalMeals: 30, remainingMeals: 30,
    deliveryMode: "delivery", deliveryWindow: "10:00-12:00",
    addonSubscriptions: [{
      addonId: planId, addonPlanId: planId,
      addonPlanName: "اشتراك السناك", addonPlanNameI18n: { ar: "اشتراك السناك", en: "Snack" },
      category: "snack", allowanceCategory: "snack",
      entitlementKey: "snack:" + id(planId), balanceBucketId: bucketId,
      quantityPerDay, purchasedDailyQty: quantityPerDay,
      maxPerDay: quantityPerDay, includedTotalQty: 7,
      menuProductIds: [],
      priceSource: "dashboard_addon_purchase",
    }],
    addonBalance: [{
      _id: bucketId, balanceBucketId: bucketId, addonId: planId, addonPlanId: planId,
      entitlementKey: "snack:" + id(planId),
      category: "snack", allowanceCategory: "snack",
      includedTotalQty: 7, purchasedQty: 7, remainingQty: remaining,
      reservedQty: 0, consumedQty: 7 - remaining,
      unitPriceHalala: 0,
    }],
  });
  const day = await SubscriptionDay.create({
    subscriptionId: sub._id, date, status,
    plannerState: "confirmed", planningState: "confirmed",
    plannerVersion: "v1", plannerRevisionHash: "deduction-fixture",
    mealSlots: [], addonSelections: [],
  });
  return { sub, day, bucketId, planId };
}

async function balance(subId, bucketId) {
  const s = await Subscription.findById(subId).lean();
  const b = s.addonBalance.find((x) => id(x._id) === id(bucketId));
  return [b.remainingQty, b.reservedQty, b.consumedQty];
}

async function summaryFor(f, role = "restaurant") {
  const [sub, day] = await Promise.all([
    Subscription.findById(f.sub._id).lean(),
    SubscriptionDay.findById(f.day._id).lean(),
  ]);
  return buildDeliveryAddonSummaries(sub, day, { today, role })[0];
}

function args(f, role = "restaurant") {
  return { dayId: id(f.day._id), balanceBucketId: id(f.bucketId), role, today };
}

async function expectRejection(fn, code) {
  await assert.rejects(fn, (e) => e && e.code === code, "Expected " + code);
}

async function run() {
  const mongod = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongod.getUri(), { dbName: "delivery-addon-deduct-" + Date.now() });
    await Promise.all([Subscription.init(), SubscriptionDay.init(), SubscriptionDailyAddonOperation.init()]);

    // Roles: branch operators may deduct; unknown roles may not.
    assert.equal(canRoleDeduct("restaurant"), true);
    assert.equal(canRoleDeduct("cashier"), true);
    assert.equal(canRoleDeduct("courier"), true);
    assert.equal(canRoleDeduct("superadmin"), true);
    assert.equal(canRoleDeduct("unknown"), false);

    // Summary shows the snack subscription and allows a deduction.
    const normal = await fixture();
    let summary = await summaryFor(normal);
    assert.equal(summary.label, "اشتراك السناك");
    assert.equal(summary.totalQty, 7);
    assert.equal(summary.remainingQty, 7);
    assert.equal(summary.canDeduct, true);

    // Concurrent clicks deduct exactly one portion.
    const results = await Promise.all(Array.from({ length: 5 }, () => deductDeliveryAddon(args(normal))));
    assert(results.every((r) => r.deducted || r.alreadyDeducted));
    assert.deepEqual(await balance(normal.sub._id, normal.bucketId), [6, 0, 1]);
    summary = await summaryFor(normal);
    assert.equal(summary.todayConsumedQty, 1);
    assert.equal(summary.canDeduct, false);
    assert.equal(summary.blockReason, "ALREADY_DEDUCTED_TODAY");

    // Replaying is idempotent; delivery fulfillment does not charge again.
    const replay = await deductDeliveryAddon(args(normal));
    assert.equal(replay.alreadyDeducted, true);
    await closure.consumeSubscriptionAddonReservationsForDay({ dayId: normal.day._id });
    assert.deepEqual(await balance(normal.sub._id, normal.bucketId), [6, 0, 1], "fulfillment must not deduct twice");

    // Auto-reserved portion (policy ran first) is consumed, not double-reserved.
    const reservedFirst = await fixture({ status: "locked" });
    const dailyAddonService = require("../src/services/subscription/subscriptionDailyAddonService");
    await dailyAddonService.ensureDailyAddonDefaultsForDay({ dayId: reservedFirst.day._id });
    assert.deepEqual(await balance(reservedFirst.sub._id, reservedFirst.bucketId), [6, 1, 0]);
    await deductDeliveryAddon(args(reservedFirst, "courier"));
    assert.deepEqual(await balance(reservedFirst.sub._id, reservedFirst.bucketId), [6, 0, 1]);

    // Two portions per day: two deductions in one click, never a third.
    const double = await fixture({ quantityPerDay: 2 });
    const twice = await deductDeliveryAddon(args(double));
    assert.equal(twice.deductedQty, 2);
    assert.deepEqual(await balance(double.sub._id, double.bucketId), [5, 0, 2]);

    // Empty balance.
    const empty = await fixture({ remaining: 0 });
    summary = await summaryFor(empty);
    assert.equal(summary.blockReason, "NO_ADDON_BALANCE");
    await expectRejection(() => deductDeliveryAddon(args(empty)), "NO_ADDON_BALANCE");

    // Only today's deliveries.
    const future = await fixture({ date: "2027-01-02", status: "open" });
    await expectRejection(() => deductDeliveryAddon(args(future)), "NOT_TODAY");
    assert.deepEqual(await balance(future.sub._id, future.bucketId), [7, 0, 0]);

    // Delivered/canceled days are not deductible by staff.
    const delivered = await fixture({ status: "fulfilled" });
    await expectRejection(() => deductDeliveryAddon(args(delivered)), "DAY_NOT_DEDUCTIBLE");

    // Container (stacked) days: the add-on wallet lives on the container itself,
    // so staff can deduct there too. Premium-only extra selections belong to a
    // different ledger and do not block an add-on deduction.
    const stacked = await fixture();
    await SubscriptionDay.updateOne(
      { _id: stacked.day._id },
      {
        $set: {
          stackingExtraSelectionState: {
            version: "subscription_stacking.extra_selection.v1",
            lifecycleStatus: "reserved",
            entries: [{ kind: "premium", identityKey: "premium:large_salad" }],
          },
        },
      }
    );
    const stackedSummary = await summaryFor(stacked);
    assert.equal(stackedSummary.canDeduct, true, "container day with premium-only extra state stays deductible");
    const stackedDeduct = await deductDeliveryAddon(args(stacked));
    assert.equal(stackedDeduct.deducted, true);
    assert.deepEqual(await balance(stacked.sub._id, stacked.bucketId), [6, 0, 1]);
    const stackedReplay = await deductDeliveryAddon(args(stacked));
    assert.equal(stackedReplay.alreadyDeducted, true);
    assert.deepEqual(await balance(stacked.sub._id, stacked.bucketId), [6, 0, 1], "replay on a container must not double deduct");

    // A day whose add-on portion is already owned by the stacking extra ledger
    // stays out of reach of the legacy wallet deduction.
    const stackedAddon = await fixture();
    await SubscriptionDay.updateOne(
      { _id: stackedAddon.day._id },
      {
        $set: {
          stackingExtraSelectionState: {
            version: "subscription_stacking.extra_selection.v1",
            lifecycleStatus: "reserved",
            entries: [{ kind: "addon", identityKey: "addon:juice" }],
          },
        },
      }
    );
    await expectRejection(() => deductDeliveryAddon(args(stackedAddon)), "STACKING_EXTRA_MANAGED_SEPARATELY");
    assert.deepEqual(await balance(stackedAddon.sub._id, stackedAddon.bucketId), [7, 0, 0]);

    // Role guard inside the service.
    await expectRejection(() => deductDeliveryAddon(args(normal, "unknown")), "FORBIDDEN");

    console.log("PASS: delivery add-on deduction (roles, idempotency, no double charge, gates, containers)");
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
}

run().catch((e) => {
  console.error(e.stack || e.message);
  process.exitCode = 1;
});
