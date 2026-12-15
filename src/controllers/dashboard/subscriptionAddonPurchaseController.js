"use strict";

const errorResponse = require("../../utils/errorResponse");
const { logger } = require("../../utils/logger");
const {
  getDashboardAddonPurchaseOptions,
  purchaseDashboardAddonSubscription,
} = require("../../services/subscription/subscriptionDashboardAddonPurchaseService");

function respondWithError(res, err, fallbackMessage) {
  const status = Number(err && err.status);
  if (err && err.code && Number.isInteger(status) && status >= 400 && status < 500) {
    return errorResponse(res, status, err.code, err.message, err.details);
  }
  logger.error(fallbackMessage, { error: err && err.message, stack: err && err.stack });
  return errorResponse(res, 500, "INTERNAL", fallbackMessage);
}

async function getOptions(req, res) {
  try {
    const data = await getDashboardAddonPurchaseOptions({ subscriptionId: req.params.subscriptionId });
    return res.status(200).json({ status: true, data });
  } catch (err) {
    return respondWithError(res, err, "Failed to load add-on purchase options");
  }
}

async function purchase(req, res) {
  try {
    const data = await purchaseDashboardAddonSubscription({
      subscriptionId: req.params.subscriptionId,
      body: req.body,
      idempotencyKey: req.get("Idempotency-Key") || req.get("X-Idempotency-Key"),
      actorId: req.dashboardUserId || null,
    });
    return res.status(data.idempotent ? 200 : 201).json({ status: true, data });
  } catch (err) {
    return respondWithError(res, err, "Failed to purchase add-on subscription");
  }
}

module.exports = { getOptions, purchase };
