const mongoose = require("mongoose");

const Subscription = require("../models/Subscription");
const SubscriptionDay = require("../models/SubscriptionDay");
const CheckoutDraft = require("../models/CheckoutDraft");
const { resolveMealsPerDay } = require("../utils/subscription/subscriptionDaySelectionSync");
const { recomputePlannerMetaFromSlots, projectMaterializedAndLegacyForExistingSlots } = require("./subscription/mealSlotPlannerService");
const { writeLog } = require("../utils/log");
const { logger } = require("../utils/logger");
const subscriptionActivationService = require("./subscription/subscriptionActivationService");
const { settlePaidPremiumExtraDayPayment } = require("./subscription/premiumExtraDayPaymentService");
const { getPaymentMetadata } = require("./subscription/subscriptionCheckoutHelpers");
const { applyCommercialStateToDay } = require("./subscription/subscriptionDayCommercialStateService");
const { isPaymentSuperseded } = require("./subscription/subscriptionDayPaymentLifecycleService");
const { assertSubscriptionActive } = require("./subscription/subscriptionDateRangeHelperService");

const SUPPORTED_PHASE1_SHARED_PAYMENT_TYPES = new Set([
  "subscription_activation",
  "subscription_renewal",
  "premium_extra_day",
  "day_planning_payment",
  "one_time_addon_day_planning",
  "one_time_addon",
  "custom_salad_day",
  "custom_meal_day",
]);

function defaultRuntime() {
  return {
    async findSubscriptionById(subscriptionId, { session } = {}) { return Subscription.findById(subscriptionId).session(session); },
    async findDraftById(draftId, { session } = {}) { return CheckoutDraft.findById(draftId).session(session); },
    async findDraftForPayment(payment, { session } = {}) {
      const metadata = metadataOf(payment);
      const candidates = [];
      if (isValidObjectId(metadata.draftId)) candidates.push({ _id: metadata.draftId });
      if (isValidObjectId(payment && payment.checkoutDraftId)) {
        candidates.push({ _id: payment.checkoutDraftId });
      }
      if (payment && payment._id) candidates.push({ paymentId: payment._id });
      if (payment && payment.providerInvoiceId) {
        candidates.push({ providerInvoiceId: String(payment.providerInvoiceId) });
      }
      if (!candidates.length) return null;
      return CheckoutDraft.findOne({ $or: candidates }).sort({ createdAt: -1 }).session(session);
    },
    async repairDraftPaymentLink({ draft, payment, session }) {
      draft.paymentId = payment._id;
      if (payment.providerInvoiceId) draft.providerInvoiceId = payment.providerInvoiceId;
      await draft.save({ session });
      payment.metadata = Object.assign({}, payment.metadata || {}, {
        draftId: String(draft._id),
      });
      payment.checkoutDraftId = draft._id;
      await payment.save({ session });
      return { draft, payment };
    },
    async findOpenDayAndAddAddon({ subscriptionId, date, addonId, session }) {
      return SubscriptionDay.findOneAndUpdate({ subscriptionId, date, status: "open" }, { $addToSet: { addonsOneTime: addonId } }, { returnDocument: "after", session });
    },
    async findDayStatus({ subscriptionId, date, session }) { return SubscriptionDay.findOne({ subscriptionId, date }, { status: 1 }).session(session).lean(); },
    async findDay({ subscriptionId, date, session }) { return SubscriptionDay.findOne({ subscriptionId, date }).session(session); },
    async findDayById(dayId, { session } = {}) { return SubscriptionDay.findById(dayId).session(session); },
    async createDay(payload, { session } = {}) { const created = await SubscriptionDay.create([payload], { session }); return created[0]; },
    async writeLog(payload) { await writeLog(payload); },
    finalizeSubscriptionDraftPaymentFlow: (...args) =>
      subscriptionActivationService.finalizeSubscriptionDraftPaymentFlow(...args),
  };
}

function metadataOf(payment) {
  return getPaymentMetadata(payment);
}

function isValidObjectId(value) {
  return Boolean(value) && mongoose.Types.ObjectId.isValid(String(value));
}

function normalizeOneTimeAddonSnapshotKey(item = {}) {
  const addonId = String(item.addonId || "");
  const unitPriceHalala = Number(item.priceHalala !== undefined ? item.priceHalala : item.unitPriceHalala || 0);
  const currency = String(item.currency || "").toUpperCase();
  return `${addonId}::${unitPriceHalala}::${currency}`;
}

function normalizeOneTimeAddonSelectionId(item = {}) {
  const rawId = item.addonSelectionId || item.selectionId || item._id || item.id || "";
  return rawId ? String(rawId) : "";
}

function isSelectionPaidByPayment(selection = {}, payment) {
  return Boolean(
    selection
      && selection.source === "paid"
      && selection.paymentId
      && payment
      && payment._id
      && String(selection.paymentId) === String(payment._id)
  );
}

function matchesOneTimeAddonSnapshotItem(selection = {}, snapshot = {}, payment) {
  const snapshotSelectionId = normalizeOneTimeAddonSelectionId(snapshot);
  const persistedSelectionId = normalizeOneTimeAddonSelectionId(selection);
  const sourceMatches = selection.source === "pending_payment" || isSelectionPaidByPayment(selection, payment);
  if (!sourceMatches) return false;
  if (snapshotSelectionId && persistedSelectionId) {
    return snapshotSelectionId === persistedSelectionId;
  }
  return normalizeOneTimeAddonSnapshotKey(selection) === normalizeOneTimeAddonSnapshotKey(snapshot);
}

function matchOneTimeAddonSnapshotSelections({ day, payment, expectedSelections }) {
  const selections = Array.isArray(day && day.addonSelections) ? day.addonSelections : [];
  const matchedIndexes = new Set();
  const pendingIndexes = new Set();
  let alreadyPaidCount = 0;

  for (const snapshot of expectedSelections) {
    let matchedIndex = -1;
    for (let index = 0; index < selections.length; index += 1) {
      if (matchedIndexes.has(index)) continue;
      if (matchesOneTimeAddonSnapshotItem(selections[index], snapshot, payment)) {
        matchedIndex = index;
        break;
      }
    }
    if (matchedIndex < 0) {
      return { valid: false, reason: "payment_snapshot_mismatch" };
    }
    matchedIndexes.add(matchedIndex);
    if (selections[matchedIndex].source === "pending_payment") {
      pendingIndexes.add(matchedIndex);
    } else {
      alreadyPaidCount += 1;
    }
  }

  return {
    valid: true,
    matchedIndexes,
    pendingIndexes,
    alreadyPaidCount,
  };
}

function normalizeNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isValidOneTimeAddonSnapshotItem(item = {}) {
  if (!item || typeof item !== "object") return false;
  const hasPrice = item.priceHalala !== undefined || item.unitPriceHalala !== undefined;
  return Boolean(
    item.addonId
      && hasPrice
      && Number.isFinite(Number(item.priceHalala !== undefined ? item.priceHalala : item.unitPriceHalala))
      && String(item.currency || "").trim()
  );
}

function hasValidOneTimeAddonSnapshotMetadata(items) {
  return Array.isArray(items) && items.every((item) => isValidOneTimeAddonSnapshotItem(item));
}

function sumOneTimeAddonSnapshot(items = []) {
  return (Array.isArray(items) ? items : []).reduce(
    (sum, item) => sum + normalizeNumber(item && (item.priceHalala !== undefined ? item.priceHalala : item.unitPriceHalala)),
    0
  );
}

function normalizePremiumSnapshotKey(item = {}) {
  const slotIndex = normalizeNumber(item.slotIndex);
  const slotKey = String(item.slotKey || "");
  const premiumKey = String(item.premiumKey || "");
  const unitExtraFeeHalala = normalizeNumber(item.unitExtraFeeHalala || item.premiumExtraFeeHalala || 0);
  return `${slotIndex}::${slotKey}::${premiumKey}::${unitExtraFeeHalala}`;
}

function buildPremiumSnapshotCountMap(items = []) {
  return (Array.isArray(items) ? items : []).reduce((map, item) => {
    const key = normalizePremiumSnapshotKey(item);
    map.set(key, (map.get(key) || 0) + 1);
    return map;
  }, new Map());
}

function sumPremiumSnapshot(items = []) {
  return (Array.isArray(items) ? items : []).reduce(
    (sum, item) => sum + normalizeNumber(item && (item.unitExtraFeeHalala !== undefined ? item.unitExtraFeeHalala : item.premiumExtraFeeHalala)),
    0
  );
}

function validatePendingPremiumSnapshot({ day, expectedSelections, expectedAmountHalala = null }) {
  if (!Array.isArray(expectedSelections)) return { valid: true, skipped: true };

  const expectedAmount = sumPremiumSnapshot(expectedSelections);
  if (
    expectedAmountHalala !== null
    && expectedAmountHalala !== undefined
    && expectedAmount !== normalizeNumber(expectedAmountHalala)
  ) {
    return { valid: false, reason: "payment_snapshot_mismatch" };
  }

  const expectedSnapshotMap = buildPremiumSnapshotCountMap(expectedSelections);
  const pendingSlots = (Array.isArray(day && day.mealSlots) ? day.mealSlots : [])
    .filter((slot) => slot && slot.isPremium && slot.premiumSource === "pending_payment");
  const pendingMap = buildPremiumSnapshotCountMap(pendingSlots);

  for (const [key, count] of expectedSnapshotMap.entries()) {
    if ((pendingMap.get(key) || 0) < count) {
      return { valid: false, reason: "payment_snapshot_mismatch" };
    }
  }

  return { valid: true, premiumSelectionsSettled: expectedSelections.length };
}

async function settlePaidOneTimeAddonSelections({
  day,
  payment,
  expectedSelections,
  expectedAmountHalala = null,
  session,
}) {
  if (!day || !payment || !hasValidOneTimeAddonSnapshotMetadata(expectedSelections)) {
    return { applied: false, reason: "invalid_addon_metadata" };
  }

  const expectedAmount = sumOneTimeAddonSnapshot(expectedSelections);
  if (
    expectedAmountHalala !== null
    && expectedAmountHalala !== undefined
    && expectedAmount !== normalizeNumber(expectedAmountHalala)
  ) {
    return { applied: false, reason: "payment_snapshot_mismatch" };
  }

  const pendingSelections = (day.addonSelections || []).filter(s => s.source === "pending_payment");
  if (pendingSelections.length === 0) {
    const alreadySettledMatch = matchOneTimeAddonSnapshotSelections({ day, payment, expectedSelections });
    if (!alreadySettledMatch.valid) return { applied: false, reason: alreadySettledMatch.reason };
    return { applied: true, alreadySettled: true, addonSelectionsSettled: 0 };
  }

  const matchResult = matchOneTimeAddonSnapshotSelections({ day, payment, expectedSelections });
  if (!matchResult.valid) return { applied: false, reason: matchResult.reason };
  const matchedIndexes = matchResult.pendingIndexes;
  if (matchedIndexes.size === 0) {
    return { applied: true, alreadySettled: true, addonSelectionsSettled: 0 };
  }

  const paidAt = payment.paidAt || new Date();
  day.addonSelections = (day.addonSelections || []).map((selection, index) => {
    const plainSelection = selection && typeof selection.toObject === "function"
      ? selection.toObject()
      : { ...selection };
    if (matchedIndexes.has(index)) {
      return {
        ...plainSelection,
        source: "paid",
        paidAt,
        consumedAt: plainSelection.consumedAt || paidAt,
        paymentId: payment._id,
      };
    }
    return plainSelection;
  });

  const settledState = applyCommercialStateToDay(day.toObject ? day.toObject() : day);
  day.plannerRevisionHash = settledState.plannerRevisionHash;
  day.premiumExtraPayment = settledState.premiumExtraPayment;
  day.markModified("addonSelections");
  await day.save({ session });
  return { applied: true, addonSelectionsSettled: matchedIndexes.size };
}

async function maybeWriteWebhookLog({ source, entityType, entityId, action, meta }, runtime) {
  if (source !== "webhook") return;
  await runtime.writeLog({ entityType, entityId, action, byRole: "system", meta });
}

async function applyOneTimeAddonPayment({ payment, session, source = "system" }, runtimeOverrides = null) {
  const runtime = runtimeOverrides || defaultRuntime();
  const metadata = metadataOf(payment);
  if (!isValidObjectId(metadata.subscriptionId) || !metadata.addonId || !metadata.date) return { applied: false, reason: "invalid_metadata" };

  const updatedDay = await runtime.findOpenDayAndAddAddon({ subscriptionId: metadata.subscriptionId, date: metadata.date, addonId: metadata.addonId, session });
  if (updatedDay) {
    await maybeWriteWebhookLog({ source, entityType: "subscription_day", entityId: updatedDay._id, action: "one_time_addon_webhook", meta: { addonId: metadata.addonId, date: metadata.date, paymentId: payment.providerPaymentId || payment.providerInvoiceId || String(payment._id) } }, runtime);
    return { applied: true, dayId: String(updatedDay._id) };
  }

  const dayCheck = await runtime.findDayStatus({ subscriptionId: metadata.subscriptionId, date: metadata.date, session });
  if (!dayCheck) return { applied: false, reason: "day_not_found" };
  return { applied: false, reason: `day_not_open:${dayCheck.status}` };
}

async function applyCustomSaladDayPayment({ payment, session, source = "system" }, runtimeOverrides = null) {
  const runtime = runtimeOverrides || defaultRuntime();
  const metadata = metadataOf(payment);
  const snapshot = metadata.snapshot;
  if (!isValidObjectId(metadata.subscriptionId) || !metadata.date || !snapshot) return { applied: false, reason: "invalid_metadata" };

  const existingDay = await runtime.findDay({ subscriptionId: metadata.subscriptionId, date: metadata.date, session });
  let updatedDay;
  if (!existingDay) {
    updatedDay = await runtime.createDay({ subscriptionId: metadata.subscriptionId, date: metadata.date, status: "open", customSalads: [snapshot] }, { session });
  } else if (existingDay.status === "open") {
    existingDay.customSalads = existingDay.customSalads || [];
    existingDay.customSalads.push(snapshot);
    await existingDay.save({ session });
    updatedDay = existingDay;
  } else {
    return { applied: false, reason: `day_not_open:${existingDay.status}` };
  }

  await maybeWriteWebhookLog({ source, entityType: "subscription_day", entityId: updatedDay._id, action: "custom_salad_day_webhook", meta: { date: metadata.date, paymentId: payment.providerPaymentId || payment.providerInvoiceId || String(payment._id) } }, runtime);
  return { applied: true, dayId: String(updatedDay._id) };
}

async function applyCustomMealDayPayment({ payment, session, source = "system" }, runtimeOverrides = null) {
  const runtime = runtimeOverrides || defaultRuntime();
  const metadata = metadataOf(payment);
  const snapshot = metadata.snapshot;
  if (!isValidObjectId(metadata.subscriptionId) || !metadata.date || !snapshot) return { applied: false, reason: "invalid_metadata" };

  const existingDay = await runtime.findDay({ subscriptionId: metadata.subscriptionId, date: metadata.date, session });
  let updatedDay;
  if (!existingDay) {
    updatedDay = await runtime.createDay({ subscriptionId: metadata.subscriptionId, date: metadata.date, status: "open", customMeals: [snapshot] }, { session });
  } else if (existingDay.status === "open") {
    existingDay.customMeals = existingDay.customMeals || [];
    existingDay.customMeals.push(snapshot);
    await existingDay.save({ session });
    updatedDay = existingDay;
  } else {
    return { applied: false, reason: `day_not_open:${existingDay.status}` };
  }

  await maybeWriteWebhookLog({ source, entityType: "subscription_day", entityId: updatedDay._id, action: "custom_meal_day_webhook", meta: { date: metadata.date, paymentId: payment.providerPaymentId || payment.providerInvoiceId || String(payment._id) } }, runtime);
  return { applied: true, dayId: String(updatedDay._id) };
}

async function applyOneTimeAddonDayPlanningPayment({ payment, session, source = "system" }, runtimeOverrides = null) {
  const runtime = runtimeOverrides || defaultRuntime();
  const metadata = metadataOf(payment);
  if (!isValidObjectId(metadata.subscriptionId) || !metadata.date || !Array.isArray(metadata.oneTimeAddonSelections)) {
    return { applied: false, reason: "invalid_metadata" };
  }

  const subscription = await runtime.findSubscriptionById(metadata.subscriptionId, { session });
  if (!subscription) return { applied: false, reason: "subscription_not_found" };

  // Phase 5B: ensure subscription is active and date is within range before applying payment side effects
  try {
    assertSubscriptionActive(subscription, metadata.date);
  } catch (err) {
    // Map throw-based guard errors into payment application result shape
    const reasonCode = err.code || "SUBSCRIPTION_NOT_ACTIVE";
    return { applied: false, reason: String(reasonCode).toLowerCase() };
  }

  let day = isValidObjectId(metadata.dayId) ? await runtime.findDayById(metadata.dayId, { session }) : await runtime.findDay({ subscriptionId: metadata.subscriptionId, date: metadata.date, session });
  if (!day) return { applied: false, reason: "day_not_found" };
  if (String(day.subscriptionId) !== String(subscription._id)) return { applied: false, reason: "day_subscription_mismatch" };
  if (String(day.date) !== String(metadata.date)) return { applied: false, reason: "day_date_mismatch" };
  if (day.status !== "open") return { applied: false, reason: `day_not_open:${day.status}` };

  const addonResult = await settlePaidOneTimeAddonSelections({
    day,
    payment,
    expectedSelections: metadata.oneTimeAddonSelections,
    expectedAmountHalala: metadata.totalHalala,
    session,
  });
  if (addonResult.alreadySettled) return { applied: false, reason: "no_pending_one_time_addons" };
  if (!addonResult.applied) return addonResult;
  
  await maybeWriteWebhookLog({ source, entityType: "subscription_day", entityId: day._id, action: "one_time_addon_day_planning_webhook", meta: { date: metadata.date, paymentId: payment.providerPaymentId || payment.providerInvoiceId || String(payment._id) } }, runtime);
  return { applied: true, dayId: String(day._id), addonSelectionsSettled: addonResult.addonSelectionsSettled };
}

async function applyPremiumExtraDayPayment({ payment, session, source = "system" }, runtimeOverrides = null) {
  const runtime = runtimeOverrides || defaultRuntime();
  const metadata = metadataOf(payment);
  if (!isValidObjectId(metadata.subscriptionId) || !metadata.date) {
    return { applied: false, reason: "invalid_metadata" };
  }

  const subscription = await runtime.findSubscriptionById(metadata.subscriptionId, { session });
  if (!subscription) return { applied: false, reason: "subscription_not_found" };

  const day = isValidObjectId(metadata.dayId)
    ? await runtime.findDayById(metadata.dayId, { session })
    : await runtime.findDay({ subscriptionId: metadata.subscriptionId, date: metadata.date, session });
  if (!day) return { applied: false, reason: "day_not_found" };
  if (String(day.subscriptionId) !== String(subscription._id)) return { applied: false, reason: "day_subscription_mismatch" };
  if (String(day.date) !== String(metadata.date)) return { applied: false, reason: "day_date_mismatch" };

  return settlePaidPremiumExtraDayPayment({
    subscription,
    day,
    payment,
    session,
    userId: payment && payment.userId ? payment.userId : null,
    logDate: metadata.date,
    writeLogFn: source === "webhook"
      ? async (payload) => runtime.writeLog({ ...payload, byRole: "system" })
      : null,
  });
}

async function applyUnifiedDayPlanningPayment({ payment, session, source = "system", allowAppliedReconciliation = false }, runtimeOverrides = null) {
  const runtime = runtimeOverrides || defaultRuntime();
  if (isPaymentSuperseded(payment)) {
    return { applied: false, reason: "payment_superseded" };
  }
  const metadata = metadataOf(payment);
  if (!isValidObjectId(metadata.subscriptionId) || !metadata.date) {
    return { applied: false, reason: "invalid_metadata" };
  }

  const subscription = await runtime.findSubscriptionById(metadata.subscriptionId, { session });
  if (!subscription) return { applied: false, reason: "subscription_not_found" };

  const day = isValidObjectId(metadata.dayId)
    ? await runtime.findDayById(metadata.dayId, { session })
    : await runtime.findDay({ subscriptionId: metadata.subscriptionId, date: metadata.date, session });
  if (!day) return { applied: false, reason: "day_not_found" };
  if (String(day.subscriptionId) !== String(subscription._id)) return { applied: false, reason: "day_subscription_mismatch" };
  if (String(day.date) !== String(metadata.date)) return { applied: false, reason: "day_date_mismatch" };
  if (day.status !== "open") return { applied: false, reason: `day_not_open:${day.status}` };

  const currentRevisionHash = applyCommercialStateToDay(day.toObject ? day.toObject() : day).plannerRevisionHash;
  if (metadata.revisionHash && String(metadata.revisionHash) !== String(currentRevisionHash)) {
    if (!allowAppliedReconciliation) {
      return { applied: false, reason: "revision_mismatch" };
    }
  }

  const results = [];
  if (Number(metadata.premiumAmountHalala || 0) > 0) {
    const hasPendingPremium = (Array.isArray(day.mealSlots) ? day.mealSlots : [])
      .some((slot) => slot && slot.isPremium && slot.premiumSource === "pending_payment");
    if (hasPendingPremium) {
      const premiumSnapshotResult = validatePendingPremiumSnapshot({
        day,
        expectedSelections: metadata.premiumSelections,
        expectedAmountHalala: metadata.premiumAmountHalala,
      });
      if (!premiumSnapshotResult.valid) {
        return { applied: false, reason: premiumSnapshotResult.reason || "payment_snapshot_mismatch" };
      }

      const premiumResult = await settlePaidPremiumExtraDayPayment({
        subscription,
        day,
        payment,
        session,
        userId: payment && payment.userId ? payment.userId : null,
        logDate: metadata.date,
        writeLogFn: source === "webhook"
          ? async (payload) => runtime.writeLog({ ...payload, byRole: "system" })
          : null,
      });
      if (!premiumResult.applied) return premiumResult;
      results.push({
        ...premiumResult,
        premiumSelectionsSettled: premiumSnapshotResult.premiumSelectionsSettled,
        premiumSnapshotValidated: !premiumSnapshotResult.skipped,
      });
    } else if (allowAppliedReconciliation) {
      results.push({ applied: true, alreadySettled: true, premiumSelectionsSettled: 0 });
    } else {
      return { applied: false, reason: "payment_snapshot_mismatch" };
    }
  }

  if (Number(metadata.addonsAmountHalala || 0) > 0) {
    if (!Array.isArray(metadata.oneTimeAddonSelections)) {
      return { applied: false, reason: "invalid_addon_metadata" };
    }

    const addonResult = await settlePaidOneTimeAddonSelections({
      day,
      payment,
      expectedSelections: metadata.oneTimeAddonSelections,
      expectedAmountHalala: metadata.addonsAmountHalala,
      session,
    });
    if (!addonResult.applied) return addonResult;
    results.push(addonResult);
  }

  const anyApplied = results.some((result) => result && result.applied);
  if (!anyApplied) return { applied: false, reason: "nothing_to_settle" };
  return { applied: true, results };
}

async function applySubscriptionActivationPayment({ payment, session, source = "system" }, runtimeOverrides = null) {
  const runtime = runtimeOverrides
    ? { ...defaultRuntime(), ...runtimeOverrides }
    : defaultRuntime();
  const draft = await runtime.findDraftForPayment(payment, { session });
  if (!draft) return { applied: false, reason: "draft_not_found" };
  if (String(draft.userId || "") !== String(payment.userId || "")) {
    return { applied: false, reason: "draft_user_mismatch" };
  }
  const expectedAmount = Number(
    draft.breakdown && draft.breakdown.totalHalala !== undefined
      ? draft.breakdown.totalHalala
      : payment.amount
  );
  if (Number.isFinite(expectedAmount) && expectedAmount !== Number(payment.amount)) {
    return { applied: false, reason: "draft_amount_mismatch" };
  }
  const draftCurrency = String(
    draft.breakdown && draft.breakdown.currency || payment.currency || "SAR"
  ).toUpperCase();
  if (draftCurrency !== String(payment.currency || "SAR").toUpperCase()) {
    return { applied: false, reason: "draft_currency_mismatch" };
  }
  await runtime.repairDraftPaymentLink({ draft, payment, session });
  return runtime.finalizeSubscriptionDraftPaymentFlow({ draft, payment, session });
}

async function applyPaymentSideEffects({ payment, session, source = "system", allowAppliedReconciliation = false }, runtimeOverrides = null) {
  if (!payment || !payment.type) {
    logger.warn("applyPaymentSideEffects failed: invalid payment", { paymentId: payment && payment._id ? String(payment._id) : null, source });
    return { applied: false, reason: "invalid_payment" };
  }

  let result;
  switch (String(payment.type)) {
    case "subscription_activation":
    case "subscription_renewal":
      result = await applySubscriptionActivationPayment({ payment, session, source }, runtimeOverrides);
      break;
    case "premium_extra_day":
      result = await applyPremiumExtraDayPayment({ payment, session, source }, runtimeOverrides);
      break;
    case "day_planning_payment":
      result = await applyUnifiedDayPlanningPayment({ payment, session, source, allowAppliedReconciliation }, runtimeOverrides);
      break;
    case "one_time_addon_day_planning":
      result = await applyOneTimeAddonDayPlanningPayment({ payment, session, source }, runtimeOverrides);
      break;
    case "one_time_addon":
      result = await applyOneTimeAddonPayment({ payment, session, source }, runtimeOverrides);
      break;
    case "custom_salad_day":
      result = await applyCustomSaladDayPayment({ payment, session, source }, runtimeOverrides);
      break;
    case "custom_meal_day":
      result = await applyCustomMealDayPayment({ payment, session, source }, runtimeOverrides);
      break;
    default:
      result = { applied: false, reason: "unsupported_payment_type" };
  }

  if (result && !result.applied) {
    logger.warn("Payment side effects not applied", { paymentId: String(payment._id), type: payment.type, reason: result.reason, source });
  }
  return result;
}

module.exports = {
  SUPPORTED_PHASE1_SHARED_PAYMENT_TYPES,
  applyOneTimeAddonDayPlanningPayment,
  applyPremiumExtraDayPayment,
  applyUnifiedDayPlanningPayment,
  applyOneTimeAddonPayment,
  applyCustomSaladDayPayment,
  applyCustomMealDayPayment,
  applySubscriptionActivationPayment,
  applyPaymentSideEffects,
};
