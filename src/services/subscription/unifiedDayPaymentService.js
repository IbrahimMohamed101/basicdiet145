const mongoose = require("mongoose");

const Subscription = require("../../models/Subscription");
const SubscriptionDay = require("../../models/SubscriptionDay");
const Payment = require("../../models/Payment");
const {
  linkPaymentToAllocations,
  markPaidFunding,
  reserveDayEntitlements,
  transitionAllocation,
  validatePaymentAllocations,
} = require("./subscriptionMealEntitlementService");
const { logger } = require("../../utils/logger");
const { buildPaymentDescription } = require("../../utils/subscription/subscriptionWriteLocalization");
const {
  buildPaymentRedirectContext,
  normalizeProviderPaymentStatus,
  pickProviderInvoicePayment,
} = require("../paymentProviderMetadataService");
const {
  buildPaymentMetadataWithInitiationFields,
  buildProviderInvoicePayload,
  serializeCheckoutPayment,
} = require("./subscriptionPaymentPayloadService");
const { getPaymentMetadata } = require("./subscriptionCheckoutHelpers");
const { buildErrorResult, buildSuccessResult, resolveNonCheckoutIdempotency } = require("./subscriptionNonCheckoutPaymentService");
const {
  applyCommercialStateToDay,
  finalizeDayCommercialStateForPersistence,
} = require("./subscriptionDayCommercialStateService");
const {
  buildSupersededPaymentErrorDetails,
  isPaymentSuperseded,
} = require("./subscriptionDayPaymentLifecycleService");
const {
  assertSubscriptionDayModifiable,
  localizePolicyErrorMessage,
} = require("./subscriptionDayModificationPolicyService");
const {
  assertSubscriptionActiveAndOwned,
} = require("./subscriptionDateRangeHelperService");
const {
  hasPendingOrUnpaidPayment,
  hasSupersededPayment,
} = require("./subscriptionDayLockService");
const {
  guardToErrorResult,
} = require("./subscriptionGuardAdapter");

const SYSTEM_CURRENCY = "SAR";
const UNIFIED_DAY_PAYMENT_TYPE = "day_planning_payment";
const FINAL_PAYMENT_STATUSES = new Set(["paid", "failed", "canceled", "expired", "refunded"]);
const TERMINAL_NON_PAYABLE_STATUSES = new Set(["failed", "canceled", "expired", "refunded"]);

function normalizeNumber(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeCurrencyValue(value) {
  return String(value || SYSTEM_CURRENCY).trim().toUpperCase();
}

function getUpdateMatchedCount(result) {
  if (!result) return 0;
  if (typeof result.matchedCount === "number") return result.matchedCount;
  if (typeof result.n === "number") return result.n;
  if (typeof result.modifiedCount === "number" && result.modifiedCount > 0) return result.modifiedCount;
  if (typeof result.nModified === "number" && result.nModified > 0) return result.nModified;
  return 0;
}

function getUpdateModifiedCount(result) {
  if (!result) return 0;
  if (typeof result.modifiedCount === "number") return result.modifiedCount;
  if (typeof result.nModified === "number") return result.nModified;
  return 0;
}

function isDayLinkedToPayment(day, payment, expectedRevisionHash) {
  const premiumExtraPayment = day && day.premiumExtraPayment ? day.premiumExtraPayment : {};
  return Boolean(
    premiumExtraPayment.status === "pending"
    && String(premiumExtraPayment.paymentId || "") === String(payment && payment._id ? payment._id : "")
    && String(premiumExtraPayment.providerInvoiceId || "") === String(payment && payment.providerInvoiceId ? payment.providerInvoiceId : "")
    && String(premiumExtraPayment.revisionHash || "") === String(expectedRevisionHash || "")
  );
}

async function markPaymentInitiationFailed(payment, reason) {
  if (!payment || !payment._id) return;
  await Payment.updateOne(
    { _id: payment._id },
    {
      $set: {
        status: "failed",
        applied: false,
        metadata: Object.assign({}, payment.metadata || {}, {
          initiationFailureReason: reason,
        }),
      },
    }
  );
}

async function releasePaymentInitiationReservations({
  subscriptionId,
  entitlementReservation,
  reason,
  newlyReservedOnly = false,
}) {
  const rawKeys = newlyReservedOnly
    ? entitlementReservation && entitlementReservation.newlyReservedKeys
    : entitlementReservation && entitlementReservation.allocationKeys;
  const allocationKeys = [...new Set((Array.isArray(rawKeys) ? rawKeys : [])
    .map((key) => String(key || ""))
    .filter(Boolean))];

  let releasedCount = 0;
  for (const allocationKey of allocationKeys) {
    try {
      const result = await transitionAllocation({
        subscriptionId,
        allocationKey,
        toState: "released",
      });
      if (result.changed) releasedCount += 1;
    } catch (err) {
      logger.error("Unified day payment initiation: entitlement release failed", {
        subscriptionId: String(subscriptionId || ""),
        allocationKey,
        reason,
        code: err.code || "ENTITLEMENT_RELEASE_FAILED",
        error: err.message,
      });
    }
  }
  return releasedCount;
}

function buildPendingPremiumSnapshot(day) {
  const pending = (Array.isArray(day && day.mealSlots) ? day.mealSlots : [])
    .filter((slot) => slot && slot.isPremium && slot.premiumSource === "pending_payment");

  const premiumSelections = pending.map((slot) => ({
    slotIndex: normalizeNumber(slot.slotIndex),
    slotKey: slot.slotKey ? String(slot.slotKey) : "",
    selectionType: slot.selectionType ? String(slot.selectionType) : "",
    proteinId: slot.proteinId ? String(slot.proteinId) : null,
    premiumKey: slot.premiumKey ? String(slot.premiumKey) : null,
    unitExtraFeeHalala: normalizeNumber(slot.premiumExtraFeeHalala),
    currency: SYSTEM_CURRENCY,
  }));

  return {
    premiumSelections,
    extraPremiumCount: premiumSelections.length,
    premiumAmountHalala: premiumSelections.reduce((sum, item) => sum + normalizeNumber(item.unitExtraFeeHalala), 0),
    currency: SYSTEM_CURRENCY,
  };
}

function buildPendingAddonSnapshot(day) {
  const pending = (Array.isArray(day && day.addonSelections) ? day.addonSelections : [])
    .filter((selection) => selection && selection.source === "pending_payment");

  const oneTimeAddonSelections = pending.map((item) => ({
    addonSelectionId: item._id ? String(item._id) : null,
    addonId: String(item.addonId),
    name: item.name,
    category: item.category,
    priceHalala: normalizeNumber(item.priceHalala),
    currency: normalizeCurrencyValue(item.currency),
    source: "pending_payment",
  }));

  return {
    oneTimeAddonSelections,
    oneTimeAddonCount: oneTimeAddonSelections.length,
    addonsAmountHalala: oneTimeAddonSelections.reduce((sum, item) => sum + normalizeNumber(item.priceHalala), 0),
    currency: oneTimeAddonSelections[0] && oneTimeAddonSelections[0].currency
      ? oneTimeAddonSelections[0].currency
      : SYSTEM_CURRENCY,
  };
}

function buildUnifiedPaymentContractFields({ day, payment = null, providerInvoice = null }) {
  const derivedDay = applyCommercialStateToDay(day || {});
  const metadata = getPaymentMetadata(payment);
  const paymentId = payment && payment._id ? String(payment._id) : null;
  const premiumAmountHalala = normalizeNumber(
    metadata.premiumAmountHalala !== undefined
      ? metadata.premiumAmountHalala
      : derivedDay.premiumExtraPayment?.amountHalala
  );
  const addonsAmountHalala = normalizeNumber(metadata.addonsAmountHalala);
  const totalHalala = normalizeNumber(
    metadata.totalHalala !== undefined
      ? metadata.totalHalala
      : payment && payment.amount
  );
  const paymentUrl = metadata.paymentUrl || providerInvoice?.url || "";

  return {
    paymentId,
    payment_id: paymentId,
    status: payment && payment.status ? String(payment.status) : null,
    requiresPayment: Boolean(derivedDay.paymentRequirement?.requiresPayment),
    premiumAmountHalala,
    addonsAmountHalala,
    totalHalala,
    plannerRevisionHash: derivedDay.plannerRevisionHash || metadata.revisionHash || "",
    paymentUrl,
    payment_url: paymentUrl,
  };
}

function buildUnifiedPaymentPayload({ subscription, day, payment, providerInvoice = null }) {
  const derivedDay = applyCommercialStateToDay(day || {});
  const metadata = getPaymentMetadata(payment);
  const paymentStatus = payment && payment.status ? payment.status : null;
  return {
    ...buildUnifiedPaymentContractFields({ day: derivedDay, payment, providerInvoice }),
    subscriptionId: String(subscription._id),
    dayId: day && day._id ? String(day._id) : null,
    date: day && day.date ? day.date : null,
    paymentStatus,
    applied: Boolean(payment && payment.applied),
    isFinal: FINAL_PAYMENT_STATUSES.has(paymentStatus),
    premiumSummary: derivedDay.premiumSummary,
    premiumExtraPayment: derivedDay.premiumExtraPayment,
    addonSelections: Array.isArray(day && day.addonSelections) ? day.addonSelections : [],
    paymentRequirement: derivedDay.paymentRequirement,
    commercialState: derivedDay.commercialState,
    providerInvoice: buildProviderInvoicePayload(providerInvoice, payment, metadata.paymentUrl || ""),
    payment: serializeCheckoutPayment(payment),
  };
}

function buildVerifyLogContext({ subscriptionId, date, paymentId, userId, payment = null, day = null, providerInvoice = null, providerPayment = null }) {
  const metadata = getPaymentMetadata(payment);
  const derivedDay = day ? applyCommercialStateToDay(day) : null;
  return {
    subscriptionId: String(subscriptionId || ""),
    date: String(date || ""),
    paymentId: String(paymentId || ""),
    userId: String(userId || ""),
    paymentType: payment && payment.type ? String(payment.type) : null,
    paymentStatus: payment && payment.status ? String(payment.status) : null,
    paymentUserId: payment && payment.userId ? String(payment.userId) : null,
    paymentSubscriptionId: payment && payment.subscriptionId ? String(payment.subscriptionId) : null,
    paymentDayId: metadata.dayId ? String(metadata.dayId) : null,
    paymentDate: metadata.date ? String(metadata.date) : null,
    providerInvoiceId: payment && payment.providerInvoiceId ? String(payment.providerInvoiceId) : null,
    providerPaymentId: payment && payment.providerPaymentId ? String(payment.providerPaymentId) : null,
    responseProviderInvoiceId: providerInvoice && providerInvoice.id ? String(providerInvoice.id) : null,
    responseProviderPaymentId: providerPayment && providerPayment.id ? String(providerPayment.id) : null,
    dayId: day && day._id ? String(day._id) : null,
    daySubscriptionId: day && day.subscriptionId ? String(day.subscriptionId) : null,
    dayDate: day && day.date ? String(day.date) : null,
    paymentRequirement: derivedDay ? derivedDay.paymentRequirement : null,
    commercialState: derivedDay ? derivedDay.commercialState : null,
  };
}

async function resolvePaymentDayOrError({ subscriptionId, date, payment, metadata }) {
  const day = metadata.dayId && mongoose.Types.ObjectId.isValid(String(metadata.dayId))
    ? await SubscriptionDay.findById(metadata.dayId).lean()
    : await SubscriptionDay.findOne({ subscriptionId, date }).lean();

  if (!day) return { ok: false, result: buildErrorResult(404, "NOT_FOUND", "Day not found") };
  if (String(day.subscriptionId || "") !== String(subscriptionId)) {
    return { ok: false, day, result: buildErrorResult(409, "MISMATCH", "Payment day mismatch") };
  }
  if (String(day.date || "") !== String(date)) {
    return { ok: false, day, result: buildErrorResult(409, "MISMATCH", "Payment day mismatch") };
  }
  if (metadata.subscriptionId && String(metadata.subscriptionId) !== String(subscriptionId)) {
    return { ok: false, day, result: buildErrorResult(409, "MISMATCH", "Payment subscription mismatch") };
  }
  if (metadata.dayId && String(day._id) !== String(metadata.dayId)) {
    return { ok: false, day, result: buildErrorResult(409, "MISMATCH", "Payment day mismatch") };
  }
  if (payment && payment.subscriptionId && String(payment.subscriptionId) !== String(subscriptionId)) {
    return { ok: false, day, result: buildErrorResult(409, "MISMATCH", "Payment subscription mismatch") };
  }

  return { ok: true, day };
}

function buildTerminalPaymentError(payment, providerStatus = null) {
  const status = String(providerStatus || (payment && payment.status) || "").trim();
  const code = status === "expired" ? "PAYMENT_EXPIRED" : "PAYMENT_NOT_PAYABLE";
  const message = status === "expired" ? "Payment expired" : "Day payment is not payable";
  return buildErrorResult(409, code, message, {
    paymentId: payment && payment._id ? String(payment._id) : null,
    paymentStatus: status || null,
    providerInvoiceStatus: providerStatus || null,
    isFinal: true,
  });
}

function buildSupersededPaymentError(payment) {
  return buildErrorResult(409, "DAY_PAYMENT_REVISION_MISMATCH", "Planner changed since payment creation", buildSupersededPaymentErrorDetails(payment));
}

async function createUnifiedDayPaymentFlow({
  subscriptionId,
  date,
  userId,
  lang,
  headers = {},
  body = {},
  runtime,
  ensureActiveFn,
}) {
  try {
    const sub = await Subscription.findById(subscriptionId);
    if (!sub) return buildErrorResult(404, "NOT_FOUND", "Subscription not found");

    // Phase 5B: Use adapter to convert throw-based guard to result-based error
    const guardError = guardToErrorResult(
      () => assertSubscriptionActiveAndOwned({ subscription: sub, userId, date }),
      buildErrorResult
    );
    if (guardError) return guardError;

    const day = await SubscriptionDay.findOne({ subscriptionId, date });
    if (!day) return buildErrorResult(404, "NOT_FOUND", "Day not found");

    try {
      await assertSubscriptionDayModifiable({ subscription: sub, day, date });
    } catch (err) {
      return buildErrorResult(err.status || 400, err.code || "INVALID_DATE", localizePolicyErrorMessage(err, lang), err.details);
    }

    // Phase 5: Pending/unpaid or superseded payments do NOT lock payment creation
    const hasPendingPayment = hasPendingOrUnpaidPayment(day);
    const hasSuperseded = hasSupersededPayment(day);
    if (!hasPendingPayment && !hasSuperseded) {
      if (day.status !== "open") return buildErrorResult(409, "LOCKED", "Day is locked");
    }

    const derivedDay = await finalizeDayCommercialStateForPersistence(day);
    const requirement = derivedDay.paymentRequirement || {};
    if (!requirement.requiresPayment || !requirement.canCreatePayment) {
      return buildErrorResult(409, "DAY_PAYMENT_NOT_REQUIRED", "This day has no payable pending amount", requirement);
    }

    if (
      body
      && body.plannerRevisionHash !== undefined
      && String(body.plannerRevisionHash || "") !== String(derivedDay.plannerRevisionHash)
    ) {
      return buildErrorResult(409, "DAY_PAYMENT_REVISION_MISMATCH", "Planner changed since payment creation", {
        expectedPlannerRevisionHash: derivedDay.plannerRevisionHash,
        receivedPlannerRevisionHash: String(body.plannerRevisionHash || ""),
      });
    }

    const premiumSnapshot = buildPendingPremiumSnapshot(derivedDay);
    const premiumAmountHalala = premiumSnapshot.premiumAmountHalala;
    const addonSnapshot = buildPendingAddonSnapshot(derivedDay);
    const addonsAmountHalala = addonSnapshot.addonsAmountHalala;
    const totalHalala = premiumAmountHalala + addonsAmountHalala;
    if (totalHalala <= 0) {
      return buildErrorResult(409, "DAY_PAYMENT_NOT_REQUIRED", "This day has no payable pending amount", requirement);
    }

    let entitlementReservation = { allocationKeys: [], newlyReservedKeys: [] };
    if (premiumSnapshot.extraPremiumCount > 0) {
      try {
        entitlementReservation = await reserveDayEntitlements({
          subscriptionId: sub._id,
          day: derivedDay,
        });
      } catch (err) {
        return buildErrorResult(err.status || 422, err.code || "INSUFFICIENT_CREDITS", err.message || "Not enough credits");
      }
    }

    const appUrl = process.env.APP_URL || "https://example.com";
    const redirectContext = buildPaymentRedirectContext({
      appUrl,
      paymentType: UNIFIED_DAY_PAYMENT_TYPE,
      subscriptionId: String(sub._id),
      dayId: String(day._id),
      date: String(day.date),
      successUrl: body && body.successUrl,
      backUrl: body && body.backUrl,
    });

    const idempotency = await resolveNonCheckoutIdempotency({
      headers,
      body,
      userId,
      operationScope: UNIFIED_DAY_PAYMENT_TYPE,
      effectivePayload: {
        subscriptionId: String(sub._id),
        dayId: String(day._id),
        date: String(day.date),
        plannerRevisionHash: derivedDay.plannerRevisionHash,
        totalHalala,
      },
      fallbackResponseShape: UNIFIED_DAY_PAYMENT_TYPE,
      runtime,
    });
    if (!idempotency.ok) {
      await releasePaymentInitiationReservations({
        subscriptionId: sub._id,
        entitlementReservation,
        reason: "idempotency_rejected",
        newlyReservedOnly: true,
      });
      return idempotency;
    }
    if (!idempotency.shouldContinue) {
      const reusedPayment = await runtime.findReusableInitiatedPaymentByHash({
        userId,
        operationScope: UNIFIED_DAY_PAYMENT_TYPE,
        operationRequestHash: idempotency.operationRequestHash,
      });
      if (!reusedPayment) {
        await releasePaymentInitiationReservations({
          subscriptionId: sub._id,
          entitlementReservation,
          reason: "idempotency_reuse_missing",
          newlyReservedOnly: true,
        });
        return idempotency;
      }

      const metadata = getPaymentMetadata(reusedPayment);
      const publicPaymentId = String(reusedPayment._id);
      return buildSuccessResult(200, {
        ...buildUnifiedPaymentPayload({
          subscription: sub,
          day,
          payment: reusedPayment,
        }),
        paymentId: publicPaymentId,
        payment_id: publicPaymentId,
        paymentUrl: metadata.paymentUrl || "",
        payment_url: metadata.paymentUrl || "",
        invoice_id: reusedPayment.providerInvoiceId,
        providerInvoiceId: reusedPayment.providerInvoiceId,
        totalHalala: reusedPayment.amount,
        plannerRevisionHash: derivedDay.plannerRevisionHash,
      });
    }

    const providerInvoiceMetadata = {
      type: UNIFIED_DAY_PAYMENT_TYPE,
      subscriptionId: String(sub._id),
      userId: String(userId),
      dayId: String(day._id),
      date: String(day.date),
      revisionHash: derivedDay.plannerRevisionHash,
      premiumAmountHalala,
      addonsAmountHalala,
      totalHalala,
      extraPremiumCount: premiumSnapshot.extraPremiumCount,
      oneTimeAddonCount: addonSnapshot.oneTimeAddonCount,
      currency: SYSTEM_CURRENCY,
      redirectToken: redirectContext.token,
      baseAllocationKeys: entitlementReservation.allocationKeys,
    };

    const paymentDbMetadata = {
      ...providerInvoiceMetadata,
      premiumSelections: premiumSnapshot.premiumSelections,
      oneTimeAddonSelections: addonSnapshot.oneTimeAddonSelections,
    };

    let invoice;
    try {
      invoice = await runtime.createInvoice({
        amount: totalHalala,
        description: buildPaymentDescription("mealPlannerPayment", lang, {
          count: premiumSnapshot.extraPremiumCount
            + addonSnapshot.oneTimeAddonCount,
        }),
        callbackUrl: `${appUrl}/api/webhooks/moyasar`,
        successUrl: redirectContext.providerSuccessUrl,
        backUrl: redirectContext.providerCancelUrl,
        metadata: providerInvoiceMetadata,
      });
    } catch (err) {
      await releasePaymentInitiationReservations({
        subscriptionId: sub._id,
        entitlementReservation,
        reason: "provider_invoice_creation_failed",
      });
      logger.error("Unified day payment initiation: createInvoice failed", { error: err.message, subscriptionId, date });
      return buildErrorResult(err.status || 502, "PAYMENT_PROVIDER_ERROR", "Failed to create payment provider invoice");
    }

    const invoiceCurrency = normalizeCurrencyValue(invoice.currency || SYSTEM_CURRENCY);
    if (invoiceCurrency !== SYSTEM_CURRENCY) {
      await releasePaymentInitiationReservations({
        subscriptionId: sub._id,
        entitlementReservation,
        reason: "provider_invoice_currency_mismatch",
      });
      return buildErrorResult(500, "CONFIG", `Invoice currency must use ${SYSTEM_CURRENCY}`);
    }

    let payment;
    try {
      payment = await runtime.createPayment({
        provider: "moyasar",
        type: UNIFIED_DAY_PAYMENT_TYPE,
        status: "initiated",
        amount: totalHalala,
        currency: invoiceCurrency,
        userId,
        subscriptionId: sub._id,
        providerInvoiceId: invoice.id,
        metadata: buildPaymentMetadataWithInitiationFields(paymentDbMetadata, {
          paymentUrl: invoice.url,
          responseShape: UNIFIED_DAY_PAYMENT_TYPE,
          totalHalala,
          redirectContext,
        }),
        ...(idempotency.idempotencyKey
          ? {
            operationScope: UNIFIED_DAY_PAYMENT_TYPE,
            operationIdempotencyKey: idempotency.idempotencyKey,
            operationRequestHash: idempotency.operationRequestHash,
          }
          : {}),
      });
    } catch (err) {
      await releasePaymentInitiationReservations({
        subscriptionId: sub._id,
        entitlementReservation,
        reason: "payment_persistence_failed",
      });
      logger.error("Unified day payment initiation: createPayment failed", { error: err.message, code: err.code, subscriptionId, date });
      return buildErrorResult(500, "PAYMENT_PERSISTENCE_ERROR", "Failed to record payment initiation");
    }

    const paymentId = payment && payment._id ? payment._id : payment && payment.id ? payment.id : null;
    if (!paymentId) {
      await releasePaymentInitiationReservations({
        subscriptionId: sub._id,
        entitlementReservation,
        reason: "payment_identifier_missing",
      });
      return buildErrorResult(500, "PAYMENT_PERSISTENCE_ERROR", "Failed to record payment initiation");
    }
    if (entitlementReservation.allocationKeys.length) {
      try {
        await linkPaymentToAllocations({
          subscriptionId: sub._id,
          allocationKeys: entitlementReservation.allocationKeys,
          paymentId,
        });
      } catch (err) {
        await releasePaymentInitiationReservations({
          subscriptionId: sub._id,
          entitlementReservation,
          reason: "payment_allocation_link_failed",
        });
        await markPaymentInitiationFailed(payment, "payment_allocation_link_failed");
        logger.error("Unified day payment initiation: allocation link failed", { error: err.message, subscriptionId, date });
        return buildErrorResult(500, "PAYMENT_PERSISTENCE_ERROR", "Failed to link payment to reserved meal entitlement");
      }
    }
    if (premiumAmountHalala > 0 || addonsAmountHalala > 0) {
      let dayUpdateResult;
      try {
        const updateDoc = {
          $set: {
            plannerRevisionHash: derivedDay.plannerRevisionHash,
          }
        };

        if (premiumAmountHalala > 0) {
          updateDoc.$set["premiumExtraPayment.status"] = "pending";
          updateDoc.$set["premiumExtraPayment.revisionHash"] = derivedDay.plannerRevisionHash;
          updateDoc.$set["premiumExtraPayment.paymentId"] = paymentId;
          updateDoc.$set["premiumExtraPayment.providerInvoiceId"] = invoice.id;
          updateDoc.$set["premiumExtraPayment.createdAt"] = (derivedDay.premiumExtraPayment && derivedDay.premiumExtraPayment.createdAt) || new Date();
          updateDoc.$set["premiumExtraPayment.amountHalala"] = premiumAmountHalala;
          updateDoc.$set["premiumExtraPayment.extraPremiumCount"] = premiumSnapshot.extraPremiumCount;
          updateDoc.$set["premiumExtraPayment.currency"] = invoiceCurrency;
          updateDoc.$set["premiumExtraPayment.reused"] = false;
        }

        if (addonsAmountHalala > 0) {
          const existingAddonSelections = Array.isArray(day.addonSelections) ? day.addonSelections : [];
          updateDoc.$set.addonSelections = existingAddonSelections.map(sel => {
            if (sel && sel.source === "pending_payment") {
              const plainSel = sel.toObject ? sel.toObject() : sel;
              return {
                ...plainSel,
                paymentId,
                providerInvoiceId: invoice.id,
              };
            }
            return sel.toObject ? sel.toObject() : sel;
          });
        }

        dayUpdateResult = await SubscriptionDay.updateOne(
          { _id: day._id, status: "open" },
          updateDoc
        );
      } catch (err) {
        await releasePaymentInitiationReservations({
          subscriptionId: sub._id,
          entitlementReservation,
          reason: "subscription_day_update_failed",
        });
        logger.error("Unified day payment initiation: day update failed", { error: err.message, subscriptionId, date });
        await markPaymentInitiationFailed(payment, "subscription_day_update_failed");
        return buildErrorResult(500, "PAYMENT_PERSISTENCE_ERROR", "Failed to link payment to meal planner day");
      }

      const matchedCount = getUpdateMatchedCount(dayUpdateResult);
      const modifiedCount = getUpdateModifiedCount(dayUpdateResult);
      if (matchedCount === 0) {
        await releasePaymentInitiationReservations({
          subscriptionId: sub._id,
          entitlementReservation,
          reason: "subscription_day_not_open",
        });
        await markPaymentInitiationFailed(payment, "subscription_day_not_open");
        return buildErrorResult(409, "LOCKED", "Day is locked");
      }
      if (modifiedCount === 0) {
        const latestDay = await SubscriptionDay.findById(day._id).lean();
        if (!isDayLinkedToPayment(latestDay, payment, derivedDay.plannerRevisionHash)) {
          await releasePaymentInitiationReservations({
            subscriptionId: sub._id,
            entitlementReservation,
            reason: "subscription_day_link_not_persisted",
          });
          await markPaymentInitiationFailed(payment, "subscription_day_update_failed");
          return buildErrorResult(500, "PAYMENT_PERSISTENCE_ERROR", "Failed to link payment to meal planner day");
        }
      }
    }

    const responseDay = await SubscriptionDay.findById(day._id).lean();
    const responseDerivedDay = applyCommercialStateToDay(responseDay || derivedDay);
    const publicPaymentId = paymentId ? String(paymentId) : null;
    return buildSuccessResult(201, {
      ...buildUnifiedPaymentContractFields({ day: responseDerivedDay, payment, providerInvoice: invoice }),
      payment_id: publicPaymentId,
      paymentId: publicPaymentId,
      status: payment.status,
      requiresPayment: Boolean(responseDerivedDay.paymentRequirement?.requiresPayment),
      paymentUrl: invoice.url,
      payment_url: invoice.url,
      invoice_id: invoice.id,
      providerInvoiceId: invoice.id,
      totalHalala,
      premiumAmountHalala,
      addonsAmountHalala,
      currency: invoiceCurrency,
      plannerRevisionHash: responseDerivedDay.plannerRevisionHash,
      paymentRequirement: responseDerivedDay.paymentRequirement,
      commercialState: responseDerivedDay.commercialState,
    });
  } catch (err) {
    logger.error("Unified day payment initiation: unexpected error", {
      error: err.message,
      stack: err.stack,
      subscriptionId,
      date,
    });
    if (err.status && err.code) return buildErrorResult(err.status, err.code, err.message);
    return buildErrorResult(500, "INTERNAL", "Unified day payment initiation failed");
  }
}

async function verifyUnifiedDayPaymentFlow({
  subscriptionId,
  date,
  paymentId,
  userId,
  getInvoiceFn,
  startSessionFn,
  applyPaymentSideEffectsFn,
}) {
  const sub = await Subscription.findById(subscriptionId).lean();
  if (!sub) return buildErrorResult(404, "NOT_FOUND", "Subscription not found");

  // Phase 5B: Use adapter to convert throw-based guard to result-based error
  const guardError = guardToErrorResult(
    () => assertSubscriptionActiveAndOwned({ subscription: sub, userId, date }),
    buildErrorResult
  );
  if (guardError) return guardError;

  const payment = await Payment.findOne({
    _id: paymentId,
    subscriptionId,
    userId,
    type: UNIFIED_DAY_PAYMENT_TYPE,
  }).lean();
  if (!payment) return buildErrorResult(404, "PAYMENT_NOT_FOUND", "Day payment not found");
  if (isPaymentSuperseded(payment)) return buildSupersededPaymentError(payment);

  const metadata = getPaymentMetadata(payment);
  if (String(metadata.date || "") !== String(date)) return buildErrorResult(409, "MISMATCH", "Payment day mismatch");
  const dayResolution = await resolvePaymentDayOrError({ subscriptionId, date, payment, metadata });
  if (!dayResolution.ok) {
    logger.warn("Unified day payment verification rejected before provider check", buildVerifyLogContext({
      subscriptionId,
      date,
      paymentId,
      userId,
      payment,
      day: dayResolution.day || null,
    }));
    return dayResolution.result;
  }
  if (Array.isArray(metadata.baseAllocationKeys) && metadata.baseAllocationKeys.length > 0) {
    const allocationValidation = await validatePaymentAllocations({
      subscriptionId,
      allocationKeys: metadata.baseAllocationKeys,
      plannerRevisionHash: metadata.revisionHash,
    });
    if (!allocationValidation.valid) {
      return buildErrorResult(409, "DAY_PAYMENT_REVISION_MISMATCH", "Planner changed since payment creation");
    }
  }
  if (!payment.providerInvoiceId) return buildErrorResult(409, "CHECKOUT_IN_PROGRESS", "Day payment invoice is not initialized yet");
  if (TERMINAL_NON_PAYABLE_STATUSES.has(String(payment.status || ""))) {
    return buildTerminalPaymentError(payment);
  }

  if (payment.status === "paid" && payment.applied === true) {
    let reconcileResult = null;
    let synchronized = true;
    const session = await startSessionFn();
    try {
      session.startTransaction();
      const paymentInSession = await Payment.findOne({
        _id: paymentId,
        subscriptionId,
        userId,
        type: UNIFIED_DAY_PAYMENT_TYPE,
      }).session(session);
      if (paymentInSession && paymentInSession.status === "paid" && paymentInSession.applied === true) {
        if (isPaymentSuperseded(paymentInSession)) {
          await session.abortTransaction();
          session.endSession();
          return buildSupersededPaymentError(paymentInSession);
        }
        if (Array.isArray(metadata.baseAllocationKeys) && metadata.baseAllocationKeys.length > 0) {
          await markPaidFunding({
            subscriptionId,
            allocationKeys: metadata.baseAllocationKeys,
            paymentId: paymentInSession._id,
            session,
          });
        }
        reconcileResult = await applyPaymentSideEffectsFn({
          payment: paymentInSession,
          session,
          source: "client_manual_verify_reconcile",
          allowAppliedReconciliation: true,
        });
        synchronized = Boolean(reconcileResult && reconcileResult.applied);
        if (reconcileResult && !reconcileResult.applied) {
          const nextMetadata = Object.assign({}, paymentInSession.metadata || {}, {
            unappliedReason: reconcileResult.reason,
          });
          paymentInSession.applied = false;
          paymentInSession.metadata = nextMetadata;
          paymentInSession.markModified("metadata");
          await paymentInSession.save({ session });
        }
      }
      await session.commitTransaction();
      session.endSession();
    } catch (err) {
      if (session.inTransaction()) await session.abortTransaction();
      session.endSession();
      logger.error("Unified day payment already-applied reconciliation failed", {
        ...buildVerifyLogContext({
          subscriptionId,
          date,
          paymentId,
          userId,
          payment,
          day: dayResolution.day,
        }),
        error: err.message,
        stack: err.stack,
      });
      return buildErrorResult(500, "INTERNAL", "Unified day payment verification failed");
    }

    const latestPayment = await Payment.findById(paymentId).lean();
    const latestMetadata = getPaymentMetadata(latestPayment);
    const latestDay = latestMetadata.dayId && mongoose.Types.ObjectId.isValid(String(latestMetadata.dayId))
      ? await SubscriptionDay.findById(latestMetadata.dayId).lean()
      : await SubscriptionDay.findOne({ subscriptionId, date }).lean();
    return buildSuccessResult(200, {
      ...buildUnifiedPaymentPayload({ subscription: sub, day: latestDay, payment: latestPayment }),
      checkedProvider: false,
      synchronized,
      sideEffectResult: reconcileResult,
    });
  }

  let providerInvoice;
  try {
    providerInvoice = await getInvoiceFn(payment.providerInvoiceId);
  } catch (err) {
    if (err.code === "CONFIG") return buildErrorResult(500, "CONFIG", err.message);
    if (err.code === "NOT_FOUND") return buildErrorResult(502, "PAYMENT_PROVIDER_ERROR", "Invoice not found at payment provider");
    return buildErrorResult(502, "PAYMENT_PROVIDER_ERROR", "Failed to fetch payment status from provider");
  }

  const providerPayment = pickProviderInvoicePayment(providerInvoice, payment);
  const normalizedStatus = normalizeProviderPaymentStatus(
    providerPayment && providerPayment.status ? providerPayment.status : providerInvoice.status
  );
  if (!normalizedStatus) return buildErrorResult(409, "PAYMENT_PROVIDER_ERROR", "Unsupported provider payment status");

  const providerAmount = normalizeNumber(providerPayment && providerPayment.amount !== undefined ? providerPayment.amount : providerInvoice.amount);
  if (providerAmount !== normalizeNumber(payment.amount)) return buildErrorResult(409, "MISMATCH", "Amount mismatch");

  const providerCurrency = normalizeCurrencyValue(providerPayment && providerPayment.currency ? providerPayment.currency : providerInvoice.currency);
  if (providerCurrency !== normalizeCurrencyValue(payment.currency)) return buildErrorResult(409, "MISMATCH", "Currency mismatch");

  if (TERMINAL_NON_PAYABLE_STATUSES.has(normalizedStatus)) {
    await Payment.updateOne(
      { _id: paymentId, subscriptionId, userId, type: UNIFIED_DAY_PAYMENT_TYPE },
      {
        $set: {
          status: normalizedStatus,
          applied: false,
          ...(providerPayment && providerPayment.id && !payment.providerPaymentId
            ? { providerPaymentId: String(providerPayment.id) }
            : {}),
        },
      }
    );
    if (Array.isArray(metadata.baseAllocationKeys)) {
      for (const allocationKey of metadata.baseAllocationKeys) {
        try {
          await transitionAllocation({ subscriptionId, allocationKey, toState: "released" });
        } catch (err) {
          logger.error("Failed to release entitlement for terminal day payment", {
            subscriptionId,
            paymentId: String(paymentId),
            allocationKey,
            code: err.code || "ENTITLEMENT_RELEASE_FAILED",
          });
        }
      }
    }
    return buildTerminalPaymentError({ ...payment, status: normalizedStatus }, normalizedStatus);
  }

  const session = await startSessionFn();
  let synchronized = false;
  let sideEffectResult = null;
  try {
    session.startTransaction();

    const paymentInSession = await Payment.findOne({
      _id: paymentId,
      subscriptionId,
      userId,
      type: UNIFIED_DAY_PAYMENT_TYPE,
    }).session(session);
    if (!paymentInSession) {
      await session.abortTransaction();
      session.endSession();
      return buildErrorResult(404, "PAYMENT_NOT_FOUND", "Day payment not found");
    }
    if (isPaymentSuperseded(paymentInSession)) {
      await session.abortTransaction();
      session.endSession();
      return buildSupersededPaymentError(paymentInSession);
    }

    const providerInvoiceId = providerInvoice && providerInvoice.id ? String(providerInvoice.id) : "";
    if (providerInvoiceId && paymentInSession.providerInvoiceId && String(paymentInSession.providerInvoiceId) !== providerInvoiceId) {
      await session.abortTransaction();
      session.endSession();
      return buildErrorResult(409, "MISMATCH", "Invoice ID mismatch");
    }
    if (providerPayment && providerPayment.id && !paymentInSession.providerPaymentId) {
      paymentInSession.providerPaymentId = String(providerPayment.id);
    }
    paymentInSession.status = normalizedStatus;
    if (normalizedStatus === "paid" && !paymentInSession.paidAt) paymentInSession.paidAt = new Date();
    await paymentInSession.save({ session });

    if (normalizedStatus === "paid" && !paymentInSession.applied) {
      if (Array.isArray(metadata.baseAllocationKeys) && metadata.baseAllocationKeys.length > 0) {
        const fundingResult = await markPaidFunding({
          subscriptionId,
          allocationKeys: metadata.baseAllocationKeys,
          paymentId: paymentInSession._id,
          session,
        });
        if (!fundingResult.applied) {
          const fundingError = new Error("Paid Premium funding has no matching base entitlement");
          fundingError.code = "DATA_INTEGRITY_ERROR";
          fundingError.status = 409;
          throw fundingError;
        }
      }
      const claimedPayment = await Payment.findOneAndUpdate(
        { _id: paymentInSession._id, applied: false },
        { $set: { applied: true, status: "paid" } },
        { returnDocument: "after", session }
      );
      if (claimedPayment) {
        sideEffectResult = await applyPaymentSideEffectsFn({
          payment: claimedPayment,
          session,
          source: "client_manual_verify",
          allowAppliedReconciliation: false,
        });
        if (sideEffectResult.applied) {
          synchronized = true;
        } else {
          const nextMetadata = Object.assign({}, claimedPayment.metadata || {}, { unappliedReason: sideEffectResult.reason });
          await Payment.updateOne(
            { _id: claimedPayment._id },
            { $set: { applied: false, status: "paid", metadata: nextMetadata } },
            { session }
          );
        }
      }
    }

    await session.commitTransaction();
    session.endSession();
  } catch (err) {
    if (session.inTransaction()) await session.abortTransaction();
    session.endSession();
    logger.error("Unified day payment verification failed", {
      ...buildVerifyLogContext({
        subscriptionId,
        date,
        paymentId,
        userId,
        payment,
        day: dayResolution.day,
        providerInvoice,
        providerPayment,
      }),
      error: err.message,
      stack: err.stack,
    });
    if (err.status && err.code) return buildErrorResult(err.status, err.code, err.message);
    return buildErrorResult(500, "INTERNAL", "Unified day payment verification failed");
  }

  if (sideEffectResult && !sideEffectResult.applied && sideEffectResult.reason === "revision_mismatch") {
    return buildErrorResult(409, "DAY_PAYMENT_REVISION_MISMATCH", "Planner changed since payment creation");
  }
  if (sideEffectResult && !sideEffectResult.applied && sideEffectResult.reason === "payment_superseded") {
    return buildErrorResult(409, "DAY_PAYMENT_REVISION_MISMATCH", "Planner changed since payment creation");
  }
  if (sideEffectResult && !sideEffectResult.applied && sideEffectResult.reason === "payment_snapshot_mismatch") {
    return buildErrorResult(409, "DAY_PAYMENT_SNAPSHOT_MISMATCH", "Payment snapshot no longer matches pending selections");
  }

  const latestPayment = await Payment.findById(paymentId).lean();
  const latestMetadata = getPaymentMetadata(latestPayment);
  const latestDay = latestMetadata.dayId && mongoose.Types.ObjectId.isValid(String(latestMetadata.dayId))
    ? await SubscriptionDay.findById(latestMetadata.dayId).lean()
    : await SubscriptionDay.findOne({ subscriptionId, date }).lean();

  return buildSuccessResult(200, {
    ...buildUnifiedPaymentPayload({
      subscription: sub,
      day: latestDay,
      payment: latestPayment,
      providerInvoice,
    }),
    checkedProvider: true,
    synchronized,
    sideEffectResult,
  });
}

module.exports = {
  UNIFIED_DAY_PAYMENT_TYPE,
  createUnifiedDayPaymentFlow,
  verifyUnifiedDayPaymentFlow,
};
