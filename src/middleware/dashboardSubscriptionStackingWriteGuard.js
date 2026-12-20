"use strict";

const SubscriptionEntitlementBatch = require("../models/SubscriptionEntitlementBatch");

const STACKING_DASHBOARD_MUTATION_CODE =
  "STACKING_DASHBOARD_MUTATION_NOT_READY";
const STACKING_CREATE_EXTRAS_CODE =
  "STACKING_CREATE_EXTRAS_NOT_SUPPORTED";

const STACKING_CREATE_EXTRAS_MESSAGE_AR =
  "لا يمكن إضافة وجبات مميزة مع باقة تُضاف إلى الرصيد الحالي. "
  + "أزل الوجبات المميزة من الفورم، أو أنشئ الاشتراك منفصلًا.";

function requestPath(req = {}) {
  return String(req.originalUrl || req.url || "").split("?")[0];
}

function isCreateRequest(req = {}) {
  return String(req.method || "").toUpperCase() === "POST"
    && /\/dashboard\/subscriptions\/?$/i.test(requestPath(req));
}

function isQuoteRequest(req = {}) {
  return String(req.method || "").toUpperCase() === "POST"
    && /\/dashboard\/subscriptions\/quote\/?$/i.test(requestPath(req));
}

function requestBody(req = {}) {
  const body = req && req.body;
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function countRows(value) {
  return Array.isArray(value) ? value.length : 0;
}

// The cashier form auto-selects stack_into_current whenever the customer already
// owns an active subscription, so the automatic case arrives here as an ordinary
// body field. Premium meals and add-ons are still refused for that mode: their
// purchase path is not part of this release, and a paid add-on must never be
// written where the customer cannot consume it.
function requestedExtras(req = {}) {
  const body = requestBody(req);
  return {
    addons: countRows(body.addons),
    premiumItems: countRows(body.premiumItems),
  };
}

function isStackIntoCurrentRequest(req = {}) {
  return String(requestBody(req).subscriptionMode || "").trim() === "stack_into_current";
}

function blocksStackedExtras(req = {}) {
  if (!isStackIntoCurrentRequest(req)) return null;
  const extras = requestedExtras(req);
  // Add-ons are credited to the container's add-on wallet; premium is still refused.
  if (extras.premiumItems < 1) return null;
  return extras;
}

function isSafeRequest(req = {}) {
  const method = String(req.method || "GET").toUpperCase();
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return true;
  const path = requestPath(req);
  if (/\/dashboard\/subscriptions\/quote\/?$/i.test(path)) return true;

  // Dashboard creation is now routed through the additive stacking adapter.
  // It is safe for both first-time subscriptions and customers that already
  // own one or more entitlement batches.
  if (isCreateRequest(req)) return true;

  if (method !== "POST") return false;

  // Both deduction actions are now stacking-aware. Quick-day deduction is
  // explicitly batch-scoped, while manual deduction distributes the requested
  // balance across entitlement batches under the same lease/idempotency model.
  // Add-on purchase credits the container's add-on wallet with one idempotent
  // document write and reserves nothing on container days.
  return /\/dashboard\/subscriptions\/[a-f0-9]{24}\/(?:quick-day-deduction|manual-deduction|addon-purchases)\/?$/i.test(path);
}

function targetSubscriptionId(req = {}) {
  const match = /\/dashboard\/subscriptions\/([a-f0-9]{24})(?:\/|$)/i.exec(
    requestPath(req)
  );
  return match ? match[1] : "";
}

function defaultRuntime() {
  return {
    findBatchOwner(subscriptionId) {
      return SubscriptionEntitlementBatch.findOne({
        containerSubscriptionId: subscriptionId,
      })
        .select("userId containerSubscriptionId")
        .lean();
    },
  };
}

function blockedResponse(res, details = {}) {
  return res.status(503).json({
    status: false,
    message:
      "Dashboard changes are temporarily unavailable for combined packages",
    error: {
      code: STACKING_DASHBOARD_MUTATION_CODE,
      retryable: false,
      ...details,
    },
  });
}

function stackedExtrasBlockedResponse(res, extras = {}) {
  return res.status(409).json({
    status: false,
    message:
      "Premium meals cannot be sold with a package added to the current balance",
    messageAr: STACKING_CREATE_EXTRAS_MESSAGE_AR,
    error: {
      code: STACKING_CREATE_EXTRAS_CODE,
      retryable: false,
      subscriptionMode: "stack_into_current",
      addons: Number(extras.addons || 0),
      premiumItems: Number(extras.premiumItems || 0),
    },
  });
}

function createDashboardSubscriptionStackingWriteGuard(runtimeOverrides = null) {
  const runtime = {
    ...defaultRuntime(),
    ...(runtimeOverrides && typeof runtimeOverrides === "object"
      ? runtimeOverrides
      : {}),
  };

  return async function dashboardSubscriptionStackingWriteGuard(req, res, next) {
    try {
      if (isCreateRequest(req) || isQuoteRequest(req)) {
        const extras = blocksStackedExtras(req);
        if (extras) return stackedExtrasBlockedResponse(res, extras);
      }

      if (isSafeRequest(req)) return next();

      const subscriptionId = targetSubscriptionId(req);
      if (subscriptionId) {
        const batch = await runtime.findBatchOwner(subscriptionId);
        // Persisted batches outlive rollout flags. Never expose a legacy
        // parent-level mutation merely because the kill switch was closed.
        if (!batch) return next();
        return blockedResponse(res, {
          subscriptionId: String(
            batch.containerSubscriptionId || subscriptionId
          ),
        });
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
}

const dashboardSubscriptionStackingWriteGuard =
  createDashboardSubscriptionStackingWriteGuard();

module.exports = {
  STACKING_CREATE_EXTRAS_CODE,
  STACKING_CREATE_EXTRAS_MESSAGE_AR,
  STACKING_DASHBOARD_MUTATION_CODE,
  blocksStackedExtras,
  createDashboardSubscriptionStackingWriteGuard,
  dashboardSubscriptionStackingWriteGuard,
  isCreateRequest,
  isQuoteRequest,
  isSafeRequest,
  isStackIntoCurrentRequest,
  requestBody,
  requestPath,
  requestedExtras,
  targetSubscriptionId,
};
