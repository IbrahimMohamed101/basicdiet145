"use strict";

// Delivery board view of a subscription's add-on balances (snacks, juice,
// salad, ...) plus an explicit staff "deduct today's portion" action.
//
// The daily add-on policy already reserves one portion per eligible day and
// consumes it when the day is fulfilled. The staff deduction consumes the very
// same reservation (same allocation key), so a later delivery never charges
// the balance a second time. No multi-document transactions: every balance
// move is a single atomic, idempotent update on the subscription bucket.

const mongoose = require("mongoose");
const Subscription = require("../../models/Subscription");
const SubscriptionDay = require("../../models/SubscriptionDay");
const SubscriptionDailyAddonOperation = require("../../models/SubscriptionDailyAddonOperation");
const dailyAddonService = require("../subscription/subscriptionDailyAddonService");
const { resolveEffectiveFulfillmentMode } = require("../subscription/subscriptionFulfillmentPolicyService");
const { explainSubscriptionCurrentState } = require("../subscription/subscriptionCurrentResolverService");
const { dashboardRoleHasPermission } = require("../../constants/dashboardRoles");
const { getTodayKSADate } = require("../../utils/date");
const { findUniqueBucket } = require("./deliveryAddonPreparationService");

const DEDUCT_ROLES = Object.freeze(["admin", "courier", "kitchen", "restaurant", "cashier"]);
const DEDUCTIBLE_DAY_STATUSES = new Set([
  "open",
  "locked",
  "in_preparation",
  "ready_for_delivery",
  "out_for_delivery",
]);

const BLOCK_REASON_AR = Object.freeze({
  NOT_TODAY: "الخصم متاح لطلب اليوم فقط",
  DAY_NOT_DEDUCTIBLE: "حالة الطلب لا تسمح بالخصم",
  SUBSCRIPTION_NOT_CURRENT: "الاشتراك خارج فترة الصلاحية",
  NOT_DELIVERY: "الطلب ليس توصيلًا",
  STACKING_EXTRA_MANAGED_SEPARATELY: "إضافات الحاوية لها معالجة مستقلة",
  ADDON_BALANCE_MISSING: "رصيد الإضافة غير متاح — يحتاج مراجعة",
  ALREADY_DEDUCTED_TODAY: "تم خصم حصة اليوم",
  NO_ADDON_BALANCE: "رصيد الإضافة انتهى",
  ROLE_NOT_ALLOWED: "صلاحيتك لا تسمح بالخصم",
  CONTAINER_DAY_NOT_LOCKED: "اشتراك مجمع: الخصم متاح بعد قفل طلب اليوم",
});

function id(value) {
  return value == null ? "" : String(value);
}

function int(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function localized(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      ar: String(value.ar || value.en || "").trim(),
      en: String(value.en || value.ar || "").trim(),
    };
  }
  const text = typeof value === "string" ? value.trim() : "";
  return { ar: text, en: text };
}

function serviceError(code, message, status = 409) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function canRoleDeduct(role) {
  const normalized = String(role || "").trim().toLowerCase();
  if (normalized === "superadmin") return true;
  return dashboardRoleHasPermission(normalized, DEDUCT_ROLES);
}

function bucketSelections(day, bucketId) {
  return (Array.isArray(day && day.addonSelections) ? day.addonSelections : [])
    .filter(Boolean)
    .filter((selection) => id(selection.balanceBucketId) === bucketId)
    .filter((selection) => ["subscription", "wallet"].includes(String(selection.source || "")));
}

// A stacked day can be deductible: the container-level add-on wallet is a plain
// counter on the subscription and the staff deduction is a single guarded
// update. Only days whose add-on portions are already owned by the stacking
// extra ledger (P3) stay out of reach, because that ledger consumes the same
// units through its own transactional path. Premium-only P3 state does not
// block an add-on deduction: it is a different ledger and different documents.
function hasStackingExtraAddonSelections(day) {
  const state = day && day.stackingExtraSelectionState;
  if (!state || typeof state !== "object" || Array.isArray(state)) return false;
  const entries = Array.isArray(state.entries) ? state.entries : [];
  return entries.some((entry) => (
    String(entry && entry.kind || "").trim().toLowerCase() === "addon"
  ));
}

function countState(selections, state) {
  return selections
    .filter((selection) => String(selection.addonSettlementState || "") === state)
    .reduce((sum, selection) => sum + Math.max(1, int(selection.qty || selection.quantity || 1)), 0);
}

function resolveDayGate({ subscription, day, today, stacked = false }) {
  if (!day || day.date !== today) return "NOT_TODAY";
  if (!subscription || !explainSubscriptionCurrentState(subscription, today).eligible) {
    return "SUBSCRIPTION_NOT_CURRENT";
  }
  if (resolveEffectiveFulfillmentMode({ subscription, day, date: day.date }) !== "delivery") {
    return "NOT_DELIVERY";
  }
  if (hasStackingExtraAddonSelections(day)) return "STACKING_EXTRA_MANAGED_SEPARATELY";
  if (!DEDUCTIBLE_DAY_STATUSES.has(String(day.status || "open"))) return "DAY_NOT_DEDUCTIBLE";
  // Container days can still be edited by the customer while open, and the
  // stacking planner rewrites day.addonSelections on every edit. A reservation
  // made on an open container day could be dropped while the bucket keeps it.
  if (stacked && String(day.status || "open") === "open") return "CONTAINER_DAY_NOT_LOCKED";
  return null;
}

function buildPlanRows(subscription, day, { today = getTodayKSADate(), role = "", stacked = false } = {}) {
  const entitlements = Array.isArray(subscription && subscription.addonSubscriptions)
    ? subscription.addonSubscriptions.filter(Boolean)
    : [];
  const dayGate = resolveDayGate({ subscription, day, today, stacked });
  const roleAllowed = canRoleDeduct(role);

  return entitlements.map((entitlement) => {
    const bucket = findUniqueBucket(subscription, entitlement);
    const bucketId = bucket ? id(bucket._id || bucket.balanceBucketId) : "";
    const quantityPerDay = Math.max(1, int(entitlement.purchasedDailyQty || entitlement.quantityPerDay || 1));
    const selections = bucketId ? bucketSelections(day, bucketId) : [];
    const todayReservedQty = countState(selections, "reserved");
    const todayConsumedQty = countState(selections, "consumed");
    const remainingQty = bucket ? int(bucket.remainingQty) : 0;
    const labelI18n = localized(
      entitlement.addonPlanNameI18n
      || entitlement.addonPlanName
      || entitlement.name
      || entitlement.displayCategory
      || entitlement.category
    );

    let blockReason = dayGate;
    if (!blockReason && !bucket) blockReason = "ADDON_BALANCE_MISSING";
    if (!blockReason && todayConsumedQty >= quantityPerDay) blockReason = "ALREADY_DEDUCTED_TODAY";
    if (!blockReason && todayReservedQty < 1 && remainingQty < 1) blockReason = "NO_ADDON_BALANCE";
    if (!blockReason && !roleAllowed) blockReason = "ROLE_NOT_ALLOWED";

    return {
      addonPlanId: id(entitlement.addonPlanId || entitlement.addonId) || null,
      balanceBucketId: bucketId || null,
      label: labelI18n.ar || labelI18n.en || "إضافة",
      labelI18n,
      category: String(entitlement.displayCategory || entitlement.category || ""),
      quantityPerDay,
      totalQty: bucket ? int(bucket.purchasedQty || bucket.includedTotalQty) : 0,
      remainingQty,
      reservedQty: bucket ? int(bucket.reservedQty) : 0,
      consumedQty: bucket ? int(bucket.consumedQty) : 0,
      todayReservedQty,
      todayConsumedQty,
      canDeduct: blockReason === null,
      blockReason,
      blockReasonAr: blockReason ? BLOCK_REASON_AR[blockReason] || "" : null,
    };
  });
}

function buildDeliveryAddonSummaries(subscription, day, options = {}) {
  return buildPlanRows(subscription, day, options).filter((row) => row.balanceBucketId || row.totalQty > 0);
}

async function markSelectionConsumed({ dayId, selection, actorId, role }) {
  const now = new Date();
  await SubscriptionDay.updateOne(
    {
      _id: dayId,
      addonSelections: {
        $elemMatch: { dailyAllocationKey: selection.dailyAllocationKey, addonSettlementState: "reserved" },
      },
    },
    {
      $set: {
        "addonSelections.$.addonSettlementState": "consumed",
        "addonSelections.$.consumedAt": now,
        "addonSelections.$.settledAt": now,
        "addonSelections.$.settlementReason": "staff_deducted",
        "addonSelections.$.deductedBy": actorId ? id(actorId) : "",
        "addonSelections.$.deductedByRole": String(role || ""),
      },
    }
  );
  await SubscriptionDailyAddonOperation.updateOne(
    { subscriptionDayId: dayId, allocationKey: selection.dailyAllocationKey },
    { $set: { status: "consumed", consumedAt: now } }
  );
}

async function isContainerSubscription(subscription) {
  if (!subscription) return false;
  const {
    isPersistedStackingSelectionEnabled,
  } = require("../subscription/subscriptionStackingSelectionEligibilityService");
  return Boolean(await isPersistedStackingSelectionEnabled({
    userId: subscription.userId,
    subscriptionId: subscription._id,
  }));
}

async function deductDeliveryAddon({
  dayId,
  balanceBucketId,
  role,
  actorId = null,
  today = getTodayKSADate(),
} = {}) {
  if (!canRoleDeduct(role)) {
    throw serviceError("FORBIDDEN", "Your role cannot deduct add-on balances", 403);
  }
  if (![dayId, balanceBucketId].every((value) => mongoose.isValidObjectId(value))) {
    throw serviceError("INVALID_REQUEST", "Valid day and balance bucket IDs are required", 400);
  }

  const day = await SubscriptionDay.findById(dayId).lean();
  if (!day) throw serviceError("DAY_NOT_FOUND", "Subscription day not found", 404);
  const subscription = await Subscription.findById(day.subscriptionId).lean();
  const stacked = await isContainerSubscription(subscription);
  const gate = resolveDayGate({ subscription, day, today, stacked });
  if (gate) throw serviceError(gate, BLOCK_REASON_AR[gate] || "Add-on cannot be deducted");

  const bucketKey = id(balanceBucketId);
  const before = buildPlanRows(subscription, day, { today, role, stacked })
    .find((row) => row.balanceBucketId === bucketKey);
  if (!before) throw serviceError("ADDON_BALANCE_MISSING", BLOCK_REASON_AR.ADDON_BALANCE_MISSING, 404);
  if (before.todayConsumedQty >= before.quantityPerDay) {
    return { deducted: false, alreadyDeducted: true, plan: before };
  }

  // Make sure today's portion is reserved by the daily policy (same allocation
  // key the delivery fulfillment would consume), then consume that reservation.
  await dailyAddonService.ensureDailyAddonDefaultsForDay({ dayId: day._id });
  const reservedDay = await SubscriptionDay.findById(day._id).lean();
  const reserved = bucketSelections(reservedDay, bucketKey)
    .filter((selection) => String(selection.addonSettlementState || "") === "reserved")
    .filter((selection) => id(selection.dailyAllocationKey));

  // Re-count on the fresh day: a concurrent click may already have consumed
  // today's portion between our first read and now.
  const consumedNow = countState(bucketSelections(reservedDay, bucketKey), "consumed");
  const remainingToday = Math.max(0, before.quantityPerDay - consumedNow);
  const toConsume = reserved.slice(0, remainingToday);
  if (!toConsume.length) {
    if (consumedNow >= before.quantityPerDay || consumedNow > before.todayConsumedQty) {
      const latestSubscription = await Subscription.findById(subscription._id).lean();
      return {
        deducted: false,
        alreadyDeducted: true,
        deductedQty: 0,
        plan: buildPlanRows(latestSubscription, reservedDay, { today, role, stacked })
          .find((row) => row.balanceBucketId === bucketKey) || null,
      };
    }
    throw serviceError("NO_ADDON_BALANCE", BLOCK_REASON_AR.NO_ADDON_BALANCE);
  }

  let consumedCount = 0;
  for (const selection of toConsume) {
    const result = await dailyAddonService.consumeBalanceAllocation({
      subscriptionId: subscription._id,
      bucketId: selection.balanceBucketId,
      allocationKey: selection.dailyAllocationKey,
    });
    if (!result.consumed) {
      throw serviceError("ADDON_DEDUCTION_CONFLICT", "Add-on balance changed; reload and try again");
    }
    if (!result.idempotent) consumedCount += 1;
    await markSelectionConsumed({ dayId: day._id, selection, actorId, role });
  }

  const [latestDay, latestSubscription] = await Promise.all([
    SubscriptionDay.findById(day._id).lean(),
    Subscription.findById(subscription._id).lean(),
  ]);
  return {
    deducted: consumedCount > 0,
    alreadyDeducted: consumedCount === 0,
    deductedQty: consumedCount,
    plan: buildPlanRows(latestSubscription, latestDay, { today, role, stacked })
      .find((row) => row.balanceBucketId === bucketKey) || null,
  };
}

module.exports = {
  BLOCK_REASON_AR,
  DEDUCT_ROLES,
  DEDUCTIBLE_DAY_STATUSES,
  buildDeliveryAddonSummaries,
  canRoleDeduct,
  deductDeliveryAddon,
  isContainerSubscription,
};
