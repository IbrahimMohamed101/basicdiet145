"use strict";

// Dashboard-only purchase of an add-on subscription (juice, snack, salad, ...)
// on top of an ALREADY ACTIVE base subscription, e.g. a 30-day base plan plus
// a 7-day salad subscription bought later at the restaurant counter.
//
// The purchase adds a *balance* of add-on units to the subscription. The
// existing daily add-on policy then reserves `quantityPerDay` units for each
// confirmed delivery/pickup day until the balance runs out, so the units do
// not have to be used on consecutive calendar days.
//
// Production MongoDB is a standalone server (no multi-document transactions),
// so the flow is made of idempotent, resumable steps:
//   1. a paid Payment row keyed by the request Idempotency-Key (unique index);
//   2. ONE atomic Subscription update that grows the balance and records the
//      purchase key in `appliedAddonPurchaseKeys` (guarded by `$ne`), so the
//      balance can never be credited twice;
//   3. the Payment is marked applied, an audit row is written and upcoming
//      confirmed days get their daily reservation.
// Retrying the same request with the same key resumes any unfinished step.

const crypto = require("crypto");
const mongoose = require("mongoose");

const Addon = require("../../models/Addon");
const AddonPlanPrice = require("../../models/AddonPlanPrice");
const Payment = require("../../models/Payment");
const Plan = require("../../models/Plan");
const Subscription = require("../../models/Subscription");
const SubscriptionDay = require("../../models/SubscriptionDay");
const { logger } = require("../../utils/logger");
const dateUtils = require("../../utils/date");
const { resolveSubscriptionAddonBillingMode } = require("../../utils/subscription/subscriptionCatalog");
const { normalizeSubscriptionAddonCategory } = require("./subscriptionAddonPolicyService");
const { buildAddonBalanceRowsFromEntitlements } = require("./subscriptionAddonBalanceService");

const PAYMENT_TYPE = "subscription_addon_purchase";
const OPERATION_SCOPE = "dashboard_subscription_addon_purchase";
const AUDIT_ACTION = "subscription_addon_purchased";
const SYSTEM_CURRENCY = "SAR";
const PAYMENT_METHODS = Object.freeze(["cash", "visa"]);
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_UPCOMING_DAYS_TO_SYNC = 62;
const UPCOMING_DAY_SYNC_STATUSES = ["open", "locked"];

const BLOCK_MESSAGES_AR = Object.freeze({
  SUBSCRIPTION_NOT_ACTIVE: "يجب أن يكون الاشتراك نشطًا لإضافة اشتراك إضافة.",
  SUBSCRIPTION_VALIDITY_ENDED: "انتهت صلاحية الاشتراك، لا يمكن إضافة اشتراك إضافة.",
  // Kept so older dashboard builds still receive Arabic copy for this code.
  STACKED_SUBSCRIPTION_NOT_SUPPORTED: "الاشتراكات المجمعة غير مدعومة في إضافة الاشتراكات حاليًا.",
});

const OPTION_REASON_MESSAGES_AR = Object.freeze({
  EXCEEDS_REMAINING_DAYS: "الرصيد بعد الإضافة أكبر مما يمكن استهلاكه قبل نهاية الاشتراك.",
  CATEGORY_ALREADY_OWNED: "لدى العميل اشتراك آخر من نفس النوع.",
  BALANCE_BUCKET_UNRESOLVED: "رصيد هذه الإضافة يحتاج مراجعة قبل الشراء.",
});

function clean(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

function idOf(value) {
  if (!value) return "";
  if (typeof value === "object" && value._id) return clean(value._id);
  return clean(value);
}

function toInt(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
}

function createError(code, message, status = 400, details = undefined) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  if (details !== undefined) err.details = details;
  return err;
}

function i18nName(value) {
  if (value && typeof value === "object") {
    return { ar: clean(value.ar), en: clean(value.en) };
  }
  const text = clean(value);
  return { ar: text, en: text };
}

function defaultRuntime() {
  return {
    async buildMenuProductsSnapshot(productIds) {
      const { buildMenuProductsSnapshot } = require("./subscriptionOwnedAddonSnapshotService");
      return buildMenuProductsSnapshot(productIds);
    },
    async findSubscription(subscriptionId, session = null) {
      if (!mongoose.Types.ObjectId.isValid(String(subscriptionId))) return null;
      return Subscription.findById(subscriptionId).select("+appliedAddonPurchaseKeys").session(session).lean();
    },
    async getBusinessDate() {
      const { getRestaurantBusinessDate } = require("../restaurantHoursService");
      return getRestaurantBusinessDate();
    },
    async isStackedSubscription({ userId, subscriptionId }) {
      const {
        isPersistedStackingSelectionEnabled,
      } = require("./subscriptionStackingSelectionEligibilityService");
      return isPersistedStackingSelectionEnabled({ userId, subscriptionId });
    },
    async findAddonPlan(addonPlanId) {
      if (!mongoose.Types.ObjectId.isValid(String(addonPlanId))) return null;
      return Addon.findById(addonPlanId).lean();
    },
    async loadAddonPlans() {
      return Addon.find({
        kind: "plan",
        isActive: true,
        isArchived: { $ne: true },
        archivedAt: null,
      }).sort({ sortOrder: 1, createdAt: 1 }).lean();
    },
    async loadAddonPlanPrices(addonPlanIds) {
      if (!addonPlanIds.length) return [];
      return AddonPlanPrice.find({ addonPlanId: { $in: addonPlanIds }, isActive: true }).lean();
    },
    async loadBasePlans(planIds) {
      if (!planIds.length) return [];
      return Plan.find({ _id: { $in: planIds }, isDeleted: { $ne: true } }).select("_id daysCount isActive").lean();
    },
    async findPaymentByKey(operationIdempotencyKey) {
      return Payment.findOne({ operationIdempotencyKey }).lean();
    },
    async createPayment(doc) {
      const created = await Payment.create(doc);
      return created.toObject();
    },
    async markPaymentApplied(paymentId) {
      await Payment.updateOne({ _id: paymentId, applied: { $ne: true } }, { $set: { applied: true } });
    },
    async listPurchasePayments(subscriptionId) {
      return Payment.find({ subscriptionId, type: PAYMENT_TYPE, status: { $in: ["paid", "refunded"] } })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
    },
    async updateSubscription(filter, update, options = {}) {
      return Subscription.findOneAndUpdate(filter, update, { returnDocument: "after", ...options })
        .select("+appliedAddonPurchaseKeys")
        .lean();
    },
    async writeAudit(entry) {
      const { writeAuditLog } = require("./subscriptionAuditLogService");
      return writeAuditLog(entry);
    },
    async syncUpcomingDays({ subscriptionId, businessDate }) {
      const { ensureDailyAddonDefaultsForDay } = require("./subscriptionDailyAddonService");
      const days = await SubscriptionDay.find({
        subscriptionId,
        date: { $gte: businessDate },
        status: { $in: UPCOMING_DAY_SYNC_STATUSES },
      }).sort({ date: 1 }).limit(MAX_UPCOMING_DAYS_TO_SYNC).select("_id").lean();
      let appliedCount = 0;
      for (const day of days) {
        const result = await ensureDailyAddonDefaultsForDay({ dayId: day._id });
        appliedCount += toInt(result && result.appliedCount, 0);
      }
      return { dayCount: days.length, appliedCount };
    },
    now() {
      return new Date();
    },
  };
}

function resolveRuntime(overrides) {
  return { ...defaultRuntime(), ...(overrides || {}) };
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

function resolveValidityEndDateString(subscription) {
  const raw = subscription && (subscription.validityEndDate || subscription.endDate);
  if (!raw) return null;
  return dateUtils.toKSADateString(raw);
}

function countInclusiveDays(fromDate, toDate) {
  if (!fromDate || !toDate) return 0;
  if (dateUtils.compareKSADateStrings(fromDate, toDate) > 0) return 0;
  const toUtc = (value) => {
    const [year, month, day] = String(value).split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day));
  };
  const from = toUtc(fromDate);
  const to = toUtc(toDate);
  return Math.round((to.getTime() - from.getTime()) / 86400000) + 1;
}

// Combined (container) subscriptions are supported. The add-on wallet lives on
// the container itself, so a purchase credits the same guarded addonBalance
// array the daily add-on policy already consumes. The add-on follows the whole
// container: its units are usable on any remaining day from the purchase date,
// bounded by the container's own validity window. Nothing here touches the
// entitlement batches or the extra-entitlement ledger of the container.
function resolvePurchaseBlockedReason({ subscription, businessDate }) {
  if (!subscription || clean(subscription.status) !== "active") return "SUBSCRIPTION_NOT_ACTIVE";
  const validityEnd = resolveValidityEndDateString(subscription);
  if (!validityEnd || dateUtils.compareKSADateStrings(businessDate, validityEnd) > 0) {
    return "SUBSCRIPTION_VALIDITY_ENDED";
  }
  return null;
}

function entitlementPlanId(entitlement) {
  return idOf(entitlement && (entitlement.addonPlanId || entitlement.addonId));
}

function findEntitlementForPlan(subscription, addonPlanId) {
  const rows = Array.isArray(subscription && subscription.addonSubscriptions)
    ? subscription.addonSubscriptions.filter(Boolean)
    : [];
  return rows.find((row) => entitlementPlanId(row) === String(addonPlanId)) || null;
}

function findBucketsForPlan(subscription, addonPlanId) {
  const rows = Array.isArray(subscription && subscription.addonBalance)
    ? subscription.addonBalance.filter(Boolean)
    : [];
  return rows.filter((bucket) => idOf(bucket.addonPlanId || bucket.addonId) === String(addonPlanId));
}

function resolveAllowanceCategory(plan) {
  return normalizeSubscriptionAddonCategory(plan && (plan.allowanceCategory || plan.category), { allowEmpty: true });
}

function findCategoryConflict(subscription, plan) {
  const category = resolveAllowanceCategory(plan);
  if (!category) return null;
  const rows = Array.isArray(subscription && subscription.addonSubscriptions)
    ? subscription.addonSubscriptions.filter(Boolean)
    : [];
  return rows.find((row) => entitlementPlanId(row) !== String(plan._id)
    && normalizeSubscriptionAddonCategory(row.allowanceCategory || row.category, { allowEmpty: true }) === category) || null;
}

function bucketSummary(bucket) {
  if (!bucket) return null;
  return {
    bucketId: idOf(bucket._id),
    purchasedQty: Math.max(0, toInt(bucket.purchasedQty, 0)),
    remainingQty: Math.max(0, toInt(bucket.remainingQty, 0)),
    reservedQty: Math.max(0, toInt(bucket.reservedQty, 0)),
    consumedQty: Math.max(0, toInt(bucket.consumedQty, 0)),
  };
}

// Duration options come only from the price matrix the business already
// maintains (AddonPlanPrice per base plan). The base plan's daysCount is the
// add-on subscription length (7 / 26 / 30 days in production).
function buildDurationPrices({ addonPlanId, prices, basePlansById, subscriptionPlanId }) {
  const byDays = new Map();
  for (const row of prices) {
    if (idOf(row.addonPlanId) !== String(addonPlanId)) continue;
    if (clean(row.currency || SYSTEM_CURRENCY).toUpperCase() !== SYSTEM_CURRENCY) continue;
    const basePlan = basePlansById.get(idOf(row.basePlanId));
    const days = basePlan ? toInt(basePlan.daysCount, 0) : 0;
    const priceHalala = Number(row.priceHalala);
    if (days < 1 || !Number.isSafeInteger(priceHalala) || priceHalala < 0) continue;
    if (!byDays.has(days)) byDays.set(days, []);
    byDays.get(days).push({ basePlanId: idOf(row.basePlanId), priceHalala });
  }

  const durations = [];
  for (const [days, rows] of byDays.entries()) {
    const own = rows.find((row) => row.basePlanId === String(subscriptionPlanId));
    let priceHalala = own ? own.priceHalala : null;
    if (priceHalala === null) {
      const distinct = [...new Set(rows.map((row) => row.priceHalala))];
      if (distinct.length !== 1) continue; // ambiguous price for this length: do not guess
      priceHalala = distinct[0];
    }
    durations.push({ days, priceHalala });
  }
  return durations.sort((a, b) => a.days - b.days);
}

function quoteDuration({ duration, quantityPerDay, remainingQty, daysLeft }) {
  const units = duration.days * quantityPerDay;
  const totalHalala = duration.priceHalala * quantityPerDay;
  const capacity = daysLeft * quantityPerDay;
  const balanceAfter = remainingQty + units;
  const allowed = balanceAfter <= capacity;
  return {
    days: duration.days,
    quantityPerDay,
    unitPriceHalala: duration.priceHalala,
    totalHalala,
    totalSar: totalHalala / 100,
    units,
    balanceAfter,
    capacity,
    allowed,
    reason: allowed ? null : "EXCEEDS_REMAINING_DAYS",
    reasonAr: allowed ? null : OPTION_REASON_MESSAGES_AR.EXCEEDS_REMAINING_DAYS,
  };
}

function isPurchasablePlan(plan) {
  return Boolean(plan)
    && plan.kind === "plan"
    && plan.isActive !== false
    && plan.isArchived !== true
    && resolveSubscriptionAddonBillingMode(plan, { defaultMode: "per_day" }) === "per_day"
    && clean(plan.currency || SYSTEM_CURRENCY).toUpperCase() === SYSTEM_CURRENCY;
}

function mapPurchasePayment(payment) {
  const metadata = payment && payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  return {
    paymentId: idOf(payment._id),
    status: clean(payment.status),
    applied: Boolean(payment.applied),
    amountHalala: toInt(payment.amount, 0),
    amountSar: toInt(payment.amount, 0) / 100,
    method: clean(payment.method),
    addonPlanId: clean(metadata.addonPlanId),
    addonPlanName: metadata.addonPlanName ? i18nName(metadata.addonPlanName) : null,
    category: clean(metadata.category),
    days: toInt(metadata.days, 0),
    quantityPerDay: toInt(metadata.quantityPerDay, 0),
    units: toInt(metadata.units, 0),
    collectedBy: idOf(payment.collectedBy) || null,
    paidAt: payment.paidAt || payment.createdAt || null,
  };
}

// ---------------------------------------------------------------------------
// Read model
// ---------------------------------------------------------------------------

async function loadPurchaseContext(subscriptionId, runtime) {
  const subscription = await runtime.findSubscription(subscriptionId);
  if (!subscription) throw createError("NOT_FOUND", "Subscription not found", 404);
  const businessDate = await runtime.getBusinessDate();
  const isStacked = Boolean(await runtime.isStackedSubscription({
    userId: subscription.userId,
    subscriptionId: subscription._id,
  }));
  const validityEndDate = resolveValidityEndDateString(subscription);
  const daysLeft = countInclusiveDays(businessDate, validityEndDate);
  const blockedReason = resolvePurchaseBlockedReason({ subscription, businessDate });

  const plans = (await runtime.loadAddonPlans()).filter(isPurchasablePlan);
  const prices = await runtime.loadAddonPlanPrices(plans.map((plan) => plan._id));
  const basePlanIds = [...new Set(prices.map((row) => idOf(row.basePlanId)).filter(Boolean))];
  const basePlans = await runtime.loadBasePlans(basePlanIds);
  const basePlansById = new Map(basePlans.map((plan) => [idOf(plan._id), plan]));

  return {
    subscription,
    businessDate,
    isStacked,
    validityEndDate,
    daysLeft,
    blockedReason,
    plans,
    prices,
    basePlansById,
  };
}

function buildPlanOption(context, plan) {
  const { subscription, daysLeft, prices, basePlansById } = context;
  const entitlement = findEntitlementForPlan(subscription, plan._id);
  const buckets = findBucketsForPlan(subscription, plan._id);
  const bucket = buckets.length === 1 ? buckets[0] : null;
  const categoryConflict = entitlement ? null : findCategoryConflict(subscription, plan);
  const maxPerDay = Math.max(1, toInt(plan.maxPerDay, 1));
  const ownedQuantityPerDay = entitlement
    ? Math.max(1, toInt(entitlement.quantityPerDay || entitlement.purchasedDailyQty, 1))
    : null;

  let planBlockedReason = null;
  if (entitlement && buckets.length !== 1) planBlockedReason = "BALANCE_BUCKET_UNRESOLVED";
  else if (!entitlement && buckets.length > 0) planBlockedReason = "BALANCE_BUCKET_UNRESOLVED";
  else if (categoryConflict) planBlockedReason = "CATEGORY_ALREADY_OWNED";

  const remainingQty = bucket ? Math.max(0, toInt(bucket.remainingQty, 0)) : 0;
  const durations = buildDurationPrices({
    addonPlanId: plan._id,
    prices,
    basePlansById,
    subscriptionPlanId: subscription.planId,
  });
  const quantityChoices = ownedQuantityPerDay
    ? [ownedQuantityPerDay]
    : Array.from({ length: maxPerDay }, (_, index) => index + 1);

  return {
    addonPlanId: idOf(plan._id),
    name: i18nName(plan.name),
    description: i18nName(plan.description),
    imageUrl: clean(plan.imageUrl),
    category: clean(plan.category),
    allowanceCategory: resolveAllowanceCategory(plan),
    maxPerDay,
    owned: Boolean(entitlement),
    quantityPerDayLocked: Boolean(entitlement),
    quantityPerDay: ownedQuantityPerDay || 1,
    quantityChoices,
    balance: bucketSummary(bucket),
    blockedReason: planBlockedReason,
    blockedReasonAr: planBlockedReason ? OPTION_REASON_MESSAGES_AR[planBlockedReason] : null,
    // One quote per (duration, quantityPerDay) so the UI never computes prices.
    durations: durations.map((duration) => ({
      days: duration.days,
      unitPriceHalala: duration.priceHalala,
      quotes: quantityChoices.map((quantityPerDay) => quoteDuration({
        duration,
        quantityPerDay,
        remainingQty,
        daysLeft,
      })),
    })),
  };
}

async function getDashboardAddonPurchaseOptions({ subscriptionId, runtime: runtimeOverrides = null } = {}) {
  const runtime = resolveRuntime(runtimeOverrides);
  const context = await loadPurchaseContext(subscriptionId, runtime);
  const addonPlans = context.plans
    .map((plan) => buildPlanOption(context, plan))
    .filter((option) => option.durations.length > 0 || option.owned);
  const history = await runtime.listPurchasePayments(context.subscription._id);

  return {
    subscriptionId: idOf(context.subscription._id),
    status: clean(context.subscription.status),
    businessDate: context.businessDate,
    validityEndDate: context.validityEndDate,
    daysLeft: context.daysLeft,
    isStacked: Boolean(context.isStacked),
    canPurchase: !context.blockedReason,
    blockedReason: context.blockedReason,
    blockedReasonAr: context.blockedReason ? BLOCK_MESSAGES_AR[context.blockedReason] : null,
    currency: SYSTEM_CURRENCY,
    addonPlans,
    paymentMethodOptions: [
      { method: "cash", key: "cash", label: "Cash", labelAr: "كاش" },
      { method: "visa", key: "visa", label: "Visa / Card", labelAr: "فيزا" },
    ],
    purchases: (history || []).map(mapPurchasePayment),
  };
}

// ---------------------------------------------------------------------------
// Purchase
// ---------------------------------------------------------------------------

function normalizePurchaseRequest(body = {}, { idempotencyKey } = {}) {
  const source = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const payment = source.payment && typeof source.payment === "object" && !Array.isArray(source.payment)
    ? source.payment
    : {};

  if (source.paidAt !== undefined || payment.paidAt !== undefined) {
    throw createError("PAID_AT_NOT_ALLOWED", "paidAt is set by the server", 400);
  }
  if (source.source !== undefined || payment.source !== undefined) {
    throw createError("SOURCE_NOT_ALLOWED", "payment source is set by the server", 400);
  }

  const key = clean(idempotencyKey || source.idempotencyKey);
  if (!key) {
    throw createError("IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required", 400);
  }
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH || !/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw createError("INVALID_IDEMPOTENCY_KEY", "Idempotency-Key has an invalid format", 400);
  }

  const addonPlanId = clean(source.addonPlanId);
  if (!addonPlanId || !mongoose.Types.ObjectId.isValid(addonPlanId)) {
    throw createError("INVALID_ADDON_PLAN", "addonPlanId is required", 400, { field: "addonPlanId" });
  }

  const days = Number(source.days);
  if (!Number.isInteger(days) || days < 1) {
    throw createError("INVALID_DURATION", "days must be a positive integer", 400, { field: "days" });
  }

  let quantityPerDay = null;
  if (source.quantityPerDay !== undefined && source.quantityPerDay !== null) {
    quantityPerDay = Number(source.quantityPerDay);
    if (!Number.isInteger(quantityPerDay) || quantityPerDay < 1) {
      throw createError("INVALID_QUANTITY", "quantityPerDay must be a positive integer", 400, { field: "quantityPerDay" });
    }
  }

  const rawMethod = clean(payment.method || source.paymentMethod).toLowerCase();
  let method = null;
  if (rawMethod === "cash") method = "cash";
  else if (["visa", "card", "credit_card", "credit-card", "mada"].includes(rawMethod)) method = "visa";
  if (!method) {
    throw createError("INVALID_PAYMENT_METHOD", "payment method must be cash or visa", 400, { field: "payment.method" });
  }

  const collectedAmountHalala = Number(payment.collectedAmountHalala);
  if (!Number.isSafeInteger(collectedAmountHalala) || collectedAmountHalala < 0) {
    throw createError("INVALID_COLLECTED_AMOUNT", "payment.collectedAmountHalala is required", 400, {
      field: "payment.collectedAmountHalala",
    });
  }

  return {
    idempotencyKey: key,
    addonPlanId,
    days,
    quantityPerDay,
    method,
    collectedAmountHalala,
  };
}

function hashRequest(subscriptionId, request) {
  return crypto.createHash("sha256").update(JSON.stringify({
    subscriptionId: String(subscriptionId),
    addonPlanId: request.addonPlanId,
    days: request.days,
    quantityPerDay: request.quantityPerDay,
    method: request.method,
    collectedAmountHalala: request.collectedAmountHalala,
  })).digest("hex");
}

function planMenuProductIds(plan) {
  return (Array.isArray(plan && plan.menuProductIds) ? plan.menuProductIds : [])
    .map(idOf)
    .filter((value) => mongoose.Types.ObjectId.isValid(value));
}

async function loadPlanProductsSnapshot(runtime, plan) {
  const productIds = planMenuProductIds(plan);
  if (!productIds.length || typeof runtime.buildMenuProductsSnapshot !== "function") return [];
  try {
    const rows = await runtime.buildMenuProductsSnapshot(productIds);
    return Array.isArray(rows) ? rows : [];
  } catch (_err) {
    return [];
  }
}

function operationKeyFor(subscriptionId, idempotencyKey) {
  return `dashboard-addon-purchase:${subscriptionId}:${idempotencyKey}`;
}

function buildNewEntitlement({ plan, line, basePlanId, menuProductsSnapshot = [] }) {
  const addonPlanId = plan._id;
  const allowanceCategory = resolveAllowanceCategory(plan) || "addon";
  const name = i18nName(plan.name);
  return {
    addonId: addonPlanId,
    addonPlanId,
    name: name.ar || name.en,
    addonPlanName: name.ar || name.en,
    addonPlanNameI18n: plan.name || null,
    category: plan.category,
    allowanceCategory,
    displayKey: plan.displayKey || plan.displayCategory || plan.category,
    displayCategory: plan.displayCategory || plan.displayKey || plan.category,
    entitlementKey: `${allowanceCategory}:${addonPlanId}`,
    sortOrder: Number(plan.sortOrder || 0),
    maxPerDay: Math.max(1, toInt(plan.maxPerDay, 1)),
    basePlanId,
    priceHalala: line.unitPriceHalala,
    quantityPerDay: line.quantityPerDay,
    purchasedDailyQty: line.quantityPerDay,
    includedTotalQty: line.units,
    unitPlanPriceHalala: line.unitPriceHalala,
    totalHalala: line.totalHalala,
    currency: SYSTEM_CURRENCY,
    // Same product binding as app checkout: the plan's menu products, so the
    // kitchen and delivery board can name the portion and the daily policy
    // can resolve a concrete product.
    menuProductIds: planMenuProductIds(plan),
    menuProductsSnapshot: Array.isArray(menuProductsSnapshot) ? menuProductsSnapshot : [],
    menuCategoryKeys: Array.isArray(plan.menuCategoryKeys) ? plan.menuCategoryKeys.map(String) : [],
    priceSource: "dashboard_addon_purchase",
    sourceRequestShape: { channel: "dashboard_addon_purchase", days: line.days },
  };
}

// Single atomic write. The `$ne` guard on appliedAddonPurchaseKeys and the
// `$push` of the same key happen in one document update, so a concurrent or
// retried request either applies the credit exactly once or matches nothing.
async function applyPurchaseToSubscription({ runtime, subscription, plan, line, purchaseKey }) {
  const subscriptionId = subscription._id;
  const addonPlanObjectId = plan._id;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const fresh = attempt === 0 ? subscription : await runtime.findSubscription(subscriptionId);
    if (!fresh) throw createError("NOT_FOUND", "Subscription not found", 404);
    if ((fresh.appliedAddonPurchaseKeys || []).includes(purchaseKey)) {
      return { subscription: fresh, alreadyApplied: true };
    }

    const entitlement = findEntitlementForPlan(fresh, addonPlanObjectId);
    const buckets = findBucketsForPlan(fresh, addonPlanObjectId);

    if (entitlement) {
      if (buckets.length !== 1) {
        throw createError("ADDON_BALANCE_UNRESOLVED", "The add-on balance for this plan needs review", 409);
      }
      const bucketId = buckets[0]._id;
      const entitlementIndex = fresh.addonSubscriptions.indexOf(entitlement);
      // Address the entitlement by index and pin that index in the filter, so
      // a concurrent reorder makes the update match nothing (then we re-read).
      const entitlementIdentityPath = entitlement.addonPlanId
        ? `addonSubscriptions.${entitlementIndex}.addonPlanId`
        : `addonSubscriptions.${entitlementIndex}.addonId`;
      // Entitlements created before products were bound (empty menuProductIds)
      // get the plan's products on top-up, so the kitchen can name the portion.
      const productSet = {};
      const ownsNoProducts = !(Array.isArray(entitlement.menuProductIds) && entitlement.menuProductIds.length);
      const planProductIds = ownsNoProducts ? planMenuProductIds(plan) : [];
      if (planProductIds.length) {
        productSet[`addonSubscriptions.${entitlementIndex}.menuProductIds`] = planProductIds;
        productSet[`addonSubscriptions.${entitlementIndex}.menuProductsSnapshot`] =
          await loadPlanProductsSnapshot(runtime, plan);
      }
      const updated = await runtime.updateSubscription(
        {
          _id: subscriptionId,
          status: "active",
          appliedAddonPurchaseKeys: { $ne: purchaseKey },
          "addonBalance._id": bucketId,
          [entitlementIdentityPath]: addonPlanObjectId,
        },
        {
          ...(planProductIds.length ? { $set: productSet } : {}),
          $inc: {
            "addonBalance.$[bucket].includedTotalQty": line.units,
            "addonBalance.$[bucket].purchasedQty": line.units,
            "addonBalance.$[bucket].remainingQty": line.units,
            [`addonSubscriptions.${entitlementIndex}.includedTotalQty`]: line.units,
            [`addonSubscriptions.${entitlementIndex}.totalHalala`]: line.totalHalala,
          },
          $push: { appliedAddonPurchaseKeys: purchaseKey },
        },
        { arrayFilters: [{ "bucket._id": bucketId }] }
      );
      if (updated) return { subscription: updated, alreadyApplied: false };
      continue;
    }

    if (buckets.length > 0) {
      throw createError("ADDON_BALANCE_UNRESOLVED", "The add-on balance for this plan needs review", 409);
    }

    const newEntitlement = buildNewEntitlement({
      plan,
      line,
      basePlanId: fresh.planId,
      menuProductsSnapshot: await loadPlanProductsSnapshot(runtime, plan),
    });
    const [bucketRow] = buildAddonBalanceRowsFromEntitlements([newEntitlement], { daysCount: line.days });
    if (!bucketRow) throw createError("INVALID_ADDON_PLAN", "Add-on plan cannot be credited", 422);
    const bucketId = new mongoose.Types.ObjectId();
    const bucket = {
      ...bucketRow,
      _id: bucketId,
      balanceBucketId: bucketId,
      purchasedAt: runtime.now(),
    };
    newEntitlement.balanceBucketId = bucketId;

    const updated = await runtime.updateSubscription(
      {
        _id: subscriptionId,
        status: "active",
        appliedAddonPurchaseKeys: { $ne: purchaseKey },
        "addonSubscriptions.addonPlanId": { $ne: addonPlanObjectId },
        "addonSubscriptions.addonId": { $ne: addonPlanObjectId },
        "addonBalance.addonPlanId": { $ne: addonPlanObjectId },
        "addonBalance.addonId": { $ne: addonPlanObjectId },
      },
      {
        $push: {
          addonSubscriptions: newEntitlement,
          addonBalance: bucket,
          appliedAddonPurchaseKeys: purchaseKey,
        },
      }
    );
    if (updated) return { subscription: updated, alreadyApplied: false };
    // Another request created the plan (or the status changed) in between:
    // re-read and take the top-up path once.
  }

  const latest = await runtime.findSubscription(subscriptionId);
  if (latest && (latest.appliedAddonPurchaseKeys || []).includes(purchaseKey)) {
    return { subscription: latest, alreadyApplied: true };
  }
  if (!latest || clean(latest.status) !== "active") {
    throw createError("SUBSCRIPTION_NOT_ACTIVE", "Subscription is not active", 409);
  }
  throw createError("ADDON_PURCHASE_CONFLICT", "The subscription changed while applying the purchase; retry", 409);
}

async function finalizePurchase({ runtime, payment, subscription, line, plan, actorId, businessDate, isStacked = false }) {
  await runtime.markPaymentApplied(payment._id);
  await runtime.writeAudit({
    entityType: "subscription",
    entityId: subscription._id,
    action: AUDIT_ACTION,
    actorType: "admin",
    actorId: actorId || undefined,
    note: `Add-on subscription purchased from dashboard: ${line.days} days x ${line.quantityPerDay}/day`,
    meta: {
      paymentId: idOf(payment._id),
      addonPlanId: idOf(plan._id),
      category: clean(plan.category),
      days: line.days,
      quantityPerDay: line.quantityPerDay,
      units: line.units,
      amountHalala: line.totalHalala,
      method: line.method,
    },
  });
  // Container (stacked) days: the stacking planner rewrites day.addonSelections
  // on every edit of an open day, which would drop a reservation made here while
  // the bucket keeps it reserved (a leaked unit). So no upcoming-day reservation
  // for containers; staff deduct from the delivery board once the day is locked.
  if (isStacked) return;
  try {
    await runtime.syncUpcomingDays({ subscriptionId: subscription._id, businessDate });
  } catch (err) {
    // The balance is already credited; the daily reconciler picks days up later.
    logger.warn("Dashboard add-on purchase: upcoming day sync failed", {
      subscriptionId: idOf(subscription._id),
      error: err && err.message,
    });
  }
}

// Paid add-on rows of a checkout that is stacked into an existing container
// (a second purchase or a renewal while the subscription is still active).
// They go to the container's add-on wallet through the same idempotent single
// document write as a dashboard purchase, instead of the transactional P3 extra
// wallets. `sourceKey` must be stable per payment so a retried activation
// credits each plan exactly once.
// Add-on rows can live on the activation payload (app checkout) or only on the
// checkout draft, pinned from the contract's entitlementContract (dashboard
// cashier). Read both, payload first, so no path seeds them elsewhere.
function splitCheckoutAddonRows(subscriptionPayload = {}, { draft = null } = {}) {
  const payloadRows = Array.isArray(subscriptionPayload.addonSubscriptions)
    ? subscriptionPayload.addonSubscriptions
    : [];
  const draftRows = draft && Array.isArray(draft.addonSubscriptions) ? draft.addonSubscriptions : [];
  const addonRows = payloadRows.length ? payloadRows : draftRows;
  const hasAddonBalance = Array.isArray(subscriptionPayload.addonBalance)
    && subscriptionPayload.addonBalance.length > 0;
  if (!addonRows.length && !hasAddonBalance) {
    return { subscriptionPayload, addonRows: [] };
  }
  return {
    subscriptionPayload: { ...subscriptionPayload, addonSubscriptions: [], addonBalance: [] },
    addonRows,
  };
}

// The stacked activation may also seed P3 add-on wallets from the checkout
// draft's pinned snapshot (when premium is bought too). Once add-ons go to the
// container wallet that seeding must see no add-ons, or they are credited twice.
function withoutPinnedAddons(draft) {
  if (!draft) return draft;
  const base = typeof draft.toObject === "function" ? draft.toObject() : { ...draft };
  const finalization = base.stackingFinalization;
  const pinned = finalization && finalization.extraEntitlements;
  return {
    ...base,
    addonSubscriptions: [],
    stackingFinalization: pinned
      ? { ...finalization, extraEntitlements: { ...pinned, addons: { subscriptions: [], balances: [] } } }
      : finalization,
  };
}

function checkoutRowLine(row = {}, { daysCount = 0 } = {}) {
  const quantityPerDay = Math.max(1, toInt(row.quantityPerDay || row.purchasedDailyQty, 1));
  const units = toInt(row.includedTotalQty, 0)
    || quantityPerDay * toInt(row.daysCount || daysCount, 0);
  return {
    units,
    quantityPerDay,
    days: Math.max(1, Math.round(units / quantityPerDay)),
    unitPriceHalala: toInt(row.unitPlanPriceHalala || row.priceHalala, 0),
    totalHalala: toInt(row.totalHalala, 0),
  };
}

async function creditCheckoutAddonRowsToSubscription({
  subscriptionId,
  addonRows = [],
  sourceKey,
  daysCount = 0,
  session = null,
  runtime: runtimeOverrides = null,
} = {}) {
  if (!Array.isArray(addonRows) || !addonRows.length) return { credited: 0, alreadyApplied: 0 };
  if (!clean(sourceKey)) throw createError("ADDON_CREDIT_SOURCE_REQUIRED", "A stable source key is required", 500);
  const baseRuntime = resolveRuntime(runtimeOverrides);
  // Inside a transaction the container is already written by the activation,
  // so the credit must read and write through the same session.
  const runtime = session
    ? {
      ...baseRuntime,
      findSubscription: (id) => baseRuntime.findSubscription(id, session),
      updateSubscription: (filter, update, options = {}) => baseRuntime.updateSubscription(filter, update, { ...options, session }),
    }
    : baseRuntime;
  let subscription = await runtime.findSubscription(subscriptionId);
  if (!subscription) throw createError("NOT_FOUND", "Subscription not found", 404);
  let credited = 0;
  let alreadyApplied = 0;
  for (const row of addonRows) {
    const addonPlanId = idOf(row.addonPlanId || row.addonId);
    const line = checkoutRowLine(row, { daysCount });
    if (!addonPlanId || line.units < 1) continue;
    const plan = await runtime.findAddonPlan(addonPlanId);
    if (!plan) throw createError("INVALID_ADDON_PLAN", "Add-on plan not found", 422, { addonPlanId });
    const result = await applyPurchaseToSubscription({
      runtime,
      subscription,
      plan,
      line,
      purchaseKey: `${clean(sourceKey)}:addon:${addonPlanId}`,
    });
    subscription = result.subscription;
    if (result.alreadyApplied) alreadyApplied += 1;
    else credited += 1;
  }
  return { credited, alreadyApplied, subscription };
}

function buildPurchaseResult({ payment, subscription, plan, line, idempotent }) {
  const buckets = findBucketsForPlan(subscription, plan._id);
  return {
    idempotent: Boolean(idempotent),
    subscriptionId: idOf(subscription._id),
    payment: mapPurchasePayment({ ...payment, applied: true }),
    addonPlanId: idOf(plan._id),
    days: line.days,
    quantityPerDay: line.quantityPerDay,
    unitsAdded: line.units,
    amountHalala: line.totalHalala,
    balance: bucketSummary(buckets.length === 1 ? buckets[0] : null),
  };
}

async function purchaseDashboardAddonSubscription({
  subscriptionId,
  body,
  idempotencyKey,
  actorId = null,
  runtime: runtimeOverrides = null,
} = {}) {
  const runtime = resolveRuntime(runtimeOverrides);
  const request = normalizePurchaseRequest(body, { idempotencyKey });
  const purchaseKey = operationKeyFor(subscriptionId, request.idempotencyKey);
  const requestHash = hashRequest(subscriptionId, request);

  const context = await loadPurchaseContext(subscriptionId, runtime);
  const { subscription } = context;
  const plan = context.plans.find((row) => idOf(row._id) === request.addonPlanId);

  // Resume a request that was already accepted (same key) before re-validating
  // business rules: a retry must finish the original purchase, not reject it.
  const existingPayment = await runtime.findPaymentByKey(purchaseKey);
  if (existingPayment) {
    if (clean(existingPayment.operationRequestHash) !== requestHash) {
      throw createError("IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was used for a different purchase", 409);
    }
    const resumePlan = plan || { _id: new mongoose.Types.ObjectId(request.addonPlanId), category: existingPayment.metadata && existingPayment.metadata.category };
    const resumeLine = existingPayment.metadata && existingPayment.metadata.line;
    if (!resumeLine) throw createError("ADDON_PURCHASE_CONFLICT", "Stored purchase is incomplete", 409);
    let current = subscription;
    if (!(subscription.appliedAddonPurchaseKeys || []).includes(purchaseKey)) {
      if (!plan) throw createError("ADDON_PLAN_NOT_FOUND", "Add-on plan is no longer available", 404);
      const applied = await applyPurchaseToSubscription({ runtime, subscription, plan, line: resumeLine, purchaseKey });
      current = applied.subscription;
    }
    if (!existingPayment.applied) {
      await finalizePurchase({ runtime, payment: existingPayment, subscription: current, line: resumeLine, plan: resumePlan, actorId, businessDate: context.businessDate, isStacked: Boolean(context.isStacked) });
    }
    return buildPurchaseResult({ payment: existingPayment, subscription: current, plan: resumePlan, line: resumeLine, idempotent: true });
  }

  if (context.blockedReason) {
    throw createError(context.blockedReason, BLOCK_MESSAGES_AR[context.blockedReason], 409);
  }
  if (!plan) throw createError("ADDON_PLAN_NOT_FOUND", "Add-on plan was not found or is inactive", 404);

  const option = buildPlanOption(context, plan);
  if (option.blockedReason) {
    throw createError(option.blockedReason, option.blockedReasonAr, 409);
  }
  const duration = option.durations.find((row) => row.days === request.days);
  if (!duration) {
    throw createError("DURATION_NOT_AVAILABLE", "No price is configured for this add-on duration", 422, {
      availableDays: option.durations.map((row) => row.days),
    });
  }

  const quantityPerDay = option.quantityPerDayLocked
    ? option.quantityPerDay
    : (request.quantityPerDay || 1);
  if (option.quantityPerDayLocked && request.quantityPerDay && request.quantityPerDay !== option.quantityPerDay) {
    throw createError("QUANTITY_PER_DAY_LOCKED", "Daily quantity must match the customer's current add-on subscription", 422, {
      quantityPerDay: option.quantityPerDay,
    });
  }
  const quote = duration.quotes.find((row) => row.quantityPerDay === quantityPerDay);
  if (!quote) {
    throw createError("INVALID_QUANTITY", `quantityPerDay must be between 1 and ${option.maxPerDay}`, 422, {
      maxPerDay: option.maxPerDay,
    });
  }
  if (!quote.allowed) {
    throw createError(quote.reason, quote.reasonAr, 422, {
      daysLeft: context.daysLeft,
      balanceAfter: quote.balanceAfter,
      capacity: quote.capacity,
    });
  }
  if (request.collectedAmountHalala !== quote.totalHalala) {
    throw createError("PAYMENT_AMOUNT_MISMATCH", "Collected amount does not match the add-on price", 422, {
      expectedAmountHalala: quote.totalHalala,
      collectedAmountHalala: request.collectedAmountHalala,
    });
  }

  const line = {
    days: quote.days,
    quantityPerDay: quote.quantityPerDay,
    units: quote.units,
    unitPriceHalala: quote.unitPriceHalala,
    totalHalala: quote.totalHalala,
    method: request.method,
  };

  let payment;
  try {
    payment = await runtime.createPayment({
      provider: request.method === "visa" ? "manual" : "cash",
      method: request.method,
      source: request.method === "visa" ? Payment.DASHBOARD_SUBSCRIPTION_VISA_SOURCE : Payment.DASHBOARD_SUBSCRIPTION_CASH_SOURCE,
      type: PAYMENT_TYPE,
      status: "paid",
      amount: line.totalHalala,
      currency: SYSTEM_CURRENCY,
      userId: subscription.userId,
      subscriptionId: subscription._id,
      collectedBy: actorId || undefined,
      paidAt: runtime.now(),
      applied: false,
      operationScope: OPERATION_SCOPE,
      operationIdempotencyKey: purchaseKey,
      operationRequestHash: requestHash,
      metadata: {
        recordingMode: "dashboard_manual",
        paymentMethod: request.method,
        addonPlanId: idOf(plan._id),
        addonPlanName: plan.name || null,
        category: clean(plan.category),
        days: line.days,
        quantityPerDay: line.quantityPerDay,
        units: line.units,
        businessDate: context.businessDate,
        line,
      },
    });
  } catch (err) {
    if (err && err.code === 11000) {
      // A concurrent request with the same key won the insert: resume it.
      return purchaseDashboardAddonSubscription({ subscriptionId, body, idempotencyKey, actorId, runtime: runtimeOverrides });
    }
    throw err;
  }

  const applied = await applyPurchaseToSubscription({ runtime, subscription, plan, line, purchaseKey });
  await finalizePurchase({ runtime, payment, subscription: applied.subscription, line, plan, actorId, businessDate: context.businessDate, isStacked: Boolean(context.isStacked) });
  return buildPurchaseResult({ payment, subscription: applied.subscription, plan, line, idempotent: applied.alreadyApplied });
}

module.exports = {
  creditCheckoutAddonRowsToSubscription,
  splitCheckoutAddonRows,
  withoutPinnedAddons,
  AUDIT_ACTION,
  PAYMENT_METHODS,
  PAYMENT_TYPE,
  buildDurationPrices,
  countInclusiveDays,
  getDashboardAddonPurchaseOptions,
  normalizePurchaseRequest,
  purchaseDashboardAddonSubscription,
  quoteDuration,
  resolvePurchaseBlockedReason,
};
