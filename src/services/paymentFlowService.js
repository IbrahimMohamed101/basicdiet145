const crypto = require("crypto");
const mongoose = require("mongoose");

const Payment = require("../models/Payment");
const CheckoutDraft = require("../models/CheckoutDraft");
const { getInvoice } = require("./moyasarService");
const { isSubscriptionCheckoutPayment, settlePaidSubscriptionPayment } = require("./subscription/subscriptionVerifiedPaymentService");
const { applyPaymentSideEffects } = require("./paymentApplicationService");
const { runMongoTransactionWithRetry } = require("./mongoTransactionRetryService");
const { logger } = require("../utils/logger");
const { validateRedirectUrl } = require("../utils/security");
const {
  cleanupTerminalNonPaidDayPayment,
} = require("./subscription/subscriptionDayPaymentLifecycleService");
const {
  hasMinimumAppliedLink,
} = require("./subscription/subscriptionPaymentApplicationStateService");

const TERMINAL_PAYMENT_STATUSES = new Set(["paid", "failed", "canceled", "expired", "refunded"]);

function generateRedirectToken() {
  return crypto.randomBytes(18).toString("hex");
}

function buildPaymentRedirectContext({
  appUrl,
  paymentType,
  draftId,
  subscriptionId,
  dayId,
  date,
  successUrl,
  backUrl,
}) {
  const safeAppUrl = String(appUrl || "https://example.com").trim() || "https://example.com";
  const token = generateRedirectToken();
  const normalizedSuccessUrl = validateRedirectUrl(successUrl, `${safeAppUrl}/payments/success`);
  const normalizedBackUrl = validateRedirectUrl(backUrl, `${safeAppUrl}/payments/cancel`);

  const successParams = new URLSearchParams({
    payment_type: String(paymentType || "").trim(),
    token,
  });
  const cancelParams = new URLSearchParams({
    payment_type: String(paymentType || "").trim(),
    token,
  });

  if (draftId) {
    successParams.set("draft_id", String(draftId));
    cancelParams.set("draft_id", String(draftId));
  }
  if (subscriptionId) {
    successParams.set("subscription_id", String(subscriptionId));
    cancelParams.set("subscription_id", String(subscriptionId));
  }
  if (dayId) {
    successParams.set("day_id", String(dayId));
    cancelParams.set("day_id", String(dayId));
  }
  if (date) {
    successParams.set("date", String(date));
    cancelParams.set("date", String(date));
  }

  return {
    token,
    paymentType: String(paymentType || "").trim(),
    draftId: draftId ? String(draftId) : "",
    subscriptionId: subscriptionId ? String(subscriptionId) : "",
    dayId: dayId ? String(dayId) : "",
    date: date ? String(date) : "",
    successRedirectUrl: normalizedSuccessUrl,
    cancelRedirectUrl: normalizedBackUrl,
    providerSuccessUrl: `${safeAppUrl}/payments/success?${successParams.toString()}`,
    providerCancelUrl: `${safeAppUrl}/payments/cancel?${cancelParams.toString()}`,
  };
}

function attachRedirectContext(metadata, redirectContext) {
  if (!redirectContext || typeof redirectContext !== "object") {
    return Object.assign({}, metadata || {});
  }

  return Object.assign({}, metadata || {}, {
    redirectContext: {
      token: String(redirectContext.token || "").trim(),
      paymentType: String(redirectContext.paymentType || "").trim(),
      draftId: String(redirectContext.draftId || "").trim(),
      subscriptionId: String(redirectContext.subscriptionId || "").trim(),
      dayId: String(redirectContext.dayId || "").trim(),
      date: String(redirectContext.date || "").trim(),
      successRedirectUrl: String(redirectContext.successRedirectUrl || "").trim(),
      cancelRedirectUrl: String(redirectContext.cancelRedirectUrl || "").trim(),
    },
  });
}

function normalizeProviderPaymentStatus(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "cancelled" || normalized === "voided") return "canceled";
  if (normalized === "captured") return "paid";
  if (["authorized", "verified", "on_hold"].includes(normalized)) return "initiated";
  if (["initiated", "paid", "failed", "canceled", "expired", "refunded"].includes(normalized)) {
    return normalized;
  }
  return null;
}

function pickProviderInvoicePayment(invoice, payment) {
  const attempts = Array.isArray(invoice && invoice.payments)
    ? invoice.payments.filter((item) => item && typeof item === "object")
    : [];
  if (!attempts.length) return null;

  const paidAttempts = attempts.filter((item) => normalizeProviderPaymentStatus(item.status) === "paid");
  if (paidAttempts.length) {
    return paidAttempts[paidAttempts.length - 1];
  }

  if (payment && payment.providerPaymentId) {
    const matched = attempts.find((item) => String(item.id || "") === String(payment.providerPaymentId));
    if (matched) return matched;
  }

  return attempts[attempts.length - 1];
}

function normalizeRedirectQuery(query = {}) {
  const paymentType = String(query.payment_type || query.type || "").trim();
  const token = String(query.token || "").trim();
  const draftId = String(query.draft_id || "").trim();
  const subscriptionId = String(query.subscription_id || "").trim();
  const dayId = String(query.day_id || "").trim();
  const date = String(query.date || "").trim();
  const paymentId = String(query.payment_id || "").trim();

  if (!token || !paymentType) {
    const err = new Error("Missing payment redirect token");
    err.code = "INVALID_REDIRECT_CONTEXT";
    err.status = 400;
    throw err;
  }

  return {
    paymentType,
    token,
    draftId,
    subscriptionId,
    dayId,
    date,
    paymentId,
  };
}

function buildRedirectLookupFilter(query = {}) {
  const context = normalizeRedirectQuery(query);

  const filter = {
    type: context.paymentType,
    "metadata.redirectContext.token": context.token,
  };

  if (context.paymentId && mongoose.Types.ObjectId.isValid(context.paymentId)) {
    filter._id = context.paymentId;
  }
  if (context.draftId) {
    filter["metadata.draftId"] = context.draftId;
  }
  if (context.subscriptionId) {
    filter["metadata.subscriptionId"] = context.subscriptionId;
  }
  if (context.dayId) {
    filter["metadata.dayId"] = context.dayId;
  }
  if (context.date) {
    filter["metadata.date"] = context.date;
  }

  return filter;
}

function safeTokenEqual(left, right) {
  const leftBuffer = Buffer.from(String(left || ""));
  const rightBuffer = Buffer.from(String(right || ""));
  return leftBuffer.length > 0
    && leftBuffer.length === rightBuffer.length
    && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function matchesAny(value, candidates) {
  if (!value) return true;
  return candidates.some((candidate) => candidate && String(candidate) === String(value));
}

function paymentMatchesRedirectContext(payment, context, draft = null) {
  if (!payment || String(payment.type || "") !== context.paymentType) return false;
  if (context.paymentId && String(payment._id || "") !== context.paymentId) return false;

  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  const storedContext = metadata.redirectContext && typeof metadata.redirectContext === "object"
    ? metadata.redirectContext
    : {};
  if (!safeTokenEqual(storedContext.token, context.token)) return false;

  return matchesAny(context.draftId, [storedContext.draftId, metadata.draftId, draft && draft._id])
    && matchesAny(context.subscriptionId, [storedContext.subscriptionId, metadata.subscriptionId, payment.subscriptionId])
    && matchesAny(context.dayId, [storedContext.dayId, metadata.dayId])
    && matchesAny(context.date, [storedContext.date, metadata.date]);
}

async function findPaymentForRedirect(query = {}) {
  const context = normalizeRedirectQuery(query);
  const direct = await Payment.findOne(buildRedirectLookupFilter(query)).sort({ createdAt: -1 }).lean();
  if (direct) return direct;

  // Recover subscription checkout redirects through the canonical draft link.
  // The token is still checked against the Payment redirect context, so this
  // fallback relaxes only legacy metadata shape differences, not authorization.
  if (!context.draftId || !mongoose.Types.ObjectId.isValid(context.draftId)) return null;
  const draft = await CheckoutDraft.findById(context.draftId)
    .select("_id paymentId providerInvoiceId")
    .lean();
  if (!draft) return null;

  const candidateFilters = [];
  if (draft.paymentId) candidateFilters.push({ _id: draft.paymentId });
  if (draft.providerInvoiceId) {
    candidateFilters.push({ provider: "moyasar", providerInvoiceId: draft.providerInvoiceId });
  }
  if (!candidateFilters.length) return null;

  const candidate = await Payment.findOne({ $or: candidateFilters }).sort({ createdAt: -1 }).lean();
  return paymentMatchesRedirectContext(candidate, context, draft) ? candidate : null;
}

function buildPaymentResultPayload(payment, providerInvoice, effectResult) {
  const metadata = payment && payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  const redirectContext = metadata.redirectContext && typeof metadata.redirectContext === "object"
    ? metadata.redirectContext
    : {};

  return {
    paymentId: payment ? String(payment._id) : null,
    paymentType: payment ? payment.type : null,
    paymentStatus: payment ? payment.status : null,
    applied: Boolean(payment && payment.applied),
    providerInvoiceId: payment && payment.providerInvoiceId ? String(payment.providerInvoiceId) : null,
    providerPaymentId: payment && payment.providerPaymentId ? String(payment.providerPaymentId) : null,
    amount: payment ? Number(payment.amount || 0) : 0,
    currency: payment ? payment.currency || "SAR" : "SAR",
    isFinal: Boolean(payment && TERMINAL_PAYMENT_STATUSES.has(String(payment.status || "").trim().toLowerCase())),
    successRedirectUrl: redirectContext.successRedirectUrl || "",
    cancelRedirectUrl: redirectContext.cancelRedirectUrl || "",
    providerInvoiceStatus: providerInvoice
      ? normalizeProviderPaymentStatus(
        (pickProviderInvoicePayment(providerInvoice, payment) || {}).status || providerInvoice.status
      ) || String(providerInvoice.status || "").trim().toLowerCase() || null
      : null,
    businessApplied: Boolean(effectResult && effectResult.applied),
    businessReason: effectResult && effectResult.reason ? String(effectResult.reason) : null,
  };
}

async function markNonPaidSubscriptionDraft(payment, session) {
  if (!payment || !["subscription_activation", "subscription_renewal"].includes(String(payment.type || ""))) {
    return;
  }

  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  const draftId = String(metadata.draftId || "").trim();
  if (!draftId || !mongoose.Types.ObjectId.isValid(draftId)) return;

  const draft = await CheckoutDraft.findById(draftId).session(session);
  if (!draft) return;
  if (draft.subscriptionId) return;
  if (!["pending_payment", "failed", "canceled", "expired"].includes(String(draft.status || ""))) return;

  draft.status = payment.status === "canceled" ? "canceled" : payment.status === "expired" ? "expired" : "failed";
  draft.failedAt = draft.failedAt || new Date();
  draft.failureReason = `payment_${draft.status}`;
  await draft.save({ session });
}

async function synchronizePaymentForRedirect(query, { source = "redirect_verify" } = {}) {
  const existingPayment = await findPaymentForRedirect(query);
  if (!existingPayment) {
    const err = new Error("Payment not found for redirect context");
    err.code = "PAYMENT_NOT_FOUND";
    err.status = 404;
    throw err;
  }

  if (hasMinimumAppliedLink(existingPayment)) {
    return buildPaymentResultPayload(existingPayment, null, { applied: true });
  }

  if (isSubscriptionCheckoutPayment(existingPayment)) {
    const settled = await settlePaidSubscriptionPayment({ paymentId: existingPayment._id,
      providerPaymentId: query.id || null });
    // Non-paid redirects do not downgrade a paid checkout. Failure webhooks
    // still record attempt failures using a conditional update.
    return buildPaymentResultPayload(settled.payment, settled.invoice, {
      applied: Boolean(settled.payment.applied),
      reason: settled.recovery?.reason || (settled.verified ? null : "payment_not_paid"),
    });
  }

  let providerInvoice = null;
  if (!existingPayment.providerInvoiceId) {
    const err = new Error("Payment invoice is not initialized");
    err.code = "CHECKOUT_IN_PROGRESS";
    err.status = 409;
    throw err;
  }

  try {
    providerInvoice = await getInvoice(existingPayment.providerInvoiceId);
  } catch (err) {
    logger.error("Payment redirect verify: failed to fetch provider invoice", {
      paymentId: String(existingPayment._id),
      providerInvoiceId: existingPayment.providerInvoiceId || null,
      error: err.message,
      source,
    });
    if (hasMinimumAppliedLink(existingPayment)) {
      return buildPaymentResultPayload(existingPayment, null, { applied: true });
    }
    err.code = err.code || "PAYMENT_PROVIDER_ERROR";
    err.status = err.status || 502;
    throw err;
  }

  const providerPayment = pickProviderInvoicePayment(providerInvoice, existingPayment);
  const normalizedStatus = normalizeProviderPaymentStatus(
    providerPayment && providerPayment.status ? providerPayment.status : providerInvoice.status
  );
  if (!normalizedStatus) {
    const err = new Error("Unsupported provider payment status");
    err.code = "PAYMENT_PROVIDER_ERROR";
    err.status = 409;
    throw err;
  }

  const providerPaymentId = providerPayment && providerPayment.id ? String(providerPayment.id) : null;

  return runMongoTransactionWithRetry(async (session, { attempt }) => {
    const payment = await Payment.findById(existingPayment._id).session(session);
    if (!payment) {
      const err = new Error("Payment not found");
      err.code = "PAYMENT_NOT_FOUND";
      err.status = 404;
      throw err;
    }

    if (hasMinimumAppliedLink(payment)) {
      logger.info("Payment redirect verify: already processed", {
        paymentId: String(payment._id),
        providerInvoiceId: payment.providerInvoiceId || null,
        source,
        attempt: attempt + 1,
      });
      return buildPaymentResultPayload(payment.toObject(), providerInvoice, { applied: true });
    }
    if (payment.applied && ["subscription_activation", "subscription_renewal"].includes(String(payment.type || ""))) {
      payment.applied = false;
      await payment.save({ session });
    }

    if (normalizedStatus !== "paid") {
      if (["failed", "canceled", "expired"].includes(normalizedStatus)) {
        await cleanupTerminalNonPaidDayPayment({
          payment,
          status: normalizedStatus,
          session,
        });
      }
      const nonPaidUpdate = {
        status: normalizedStatus,
      };
      if (providerPaymentId && !payment.providerPaymentId) {
        nonPaidUpdate.providerPaymentId = providerPaymentId;
      }
      await Payment.updateOne({ _id: payment._id }, { $set: nonPaidUpdate }, { session });

      if (["failed", "canceled", "expired"].includes(normalizedStatus)) {
        const latestPayment = await Payment.findById(payment._id).session(session);
        await markNonPaidSubscriptionDraft(latestPayment, session);
        return buildPaymentResultPayload(latestPayment.toObject(), providerInvoice, { applied: false, reason: "payment_not_paid" });
      }

      const latestPayment = await Payment.findById(payment._id).session(session);
      return buildPaymentResultPayload(latestPayment.toObject(), providerInvoice, { applied: false, reason: "payment_not_paid" });
    }

    const claimUpdate = {
      status: "paid",
      paidAt: payment.paidAt || new Date(),
    };
    if (providerPaymentId && !payment.providerPaymentId) {
      claimUpdate.providerPaymentId = providerPaymentId;
    }

    const claimedPayment = await Payment.findOneAndUpdate(
      { _id: payment._id, applied: false },
      { $set: Object.assign({ applied: true }, claimUpdate) },
      { returnDocument: "after", session }
    );

    if (!claimedPayment) {
      const latestPaidPayment = await Payment.findById(payment._id).session(session);
      logger.info("Payment redirect verify: claim skipped because payment was already processed", {
        paymentId: String(payment._id),
        providerInvoiceId: payment.providerInvoiceId || null,
        source,
        attempt: attempt + 1,
      });
      return buildPaymentResultPayload(
        latestPaidPayment ? latestPaidPayment.toObject() : payment.toObject(),
        providerInvoice,
        { applied: Boolean(latestPaidPayment && latestPaidPayment.applied) }
      );
    }

    logger.info("Payment redirect verify: payment claimed for processing", {
      paymentId: String(claimedPayment._id),
      providerInvoiceId: claimedPayment.providerInvoiceId || null,
      providerPaymentId,
      source,
      attempt: attempt + 1,
    });

    const effectResult = await applyPaymentSideEffects({
      payment: claimedPayment,
      session,
      source,
    });

    if (!effectResult || !effectResult.applied) {
      const mergedMetadata = Object.assign({}, claimedPayment.metadata || {}, {
        unappliedReason: effectResult && effectResult.reason ? effectResult.reason : "unknown",
      });
      await Payment.updateOne(
        { _id: claimedPayment._id },
        { $set: { applied: false, metadata: mergedMetadata } },
        { session }
      );
      claimedPayment.applied = false;
      claimedPayment.metadata = mergedMetadata;
    }

    return buildPaymentResultPayload(
      claimedPayment.toObject ? claimedPayment.toObject() : claimedPayment,
      providerInvoice,
      effectResult
    );
  }, {
    label: "payment_redirect_verify",
    context: {
      paymentId: String(existingPayment._id),
      providerInvoiceId: existingPayment.providerInvoiceId || null,
      source,
    },
  });
}

async function resolvePaymentForRedirect(query) {
  return findPaymentForRedirect(query);
}

module.exports = {
  buildPaymentRedirectContext,
  attachRedirectContext,
  synchronizePaymentForRedirect,
  resolvePaymentForRedirect,
};
