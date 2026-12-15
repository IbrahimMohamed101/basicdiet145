"use strict";

const { deductDeliveryAddon } = require("../../services/dashboard/deliveryAddonDeductionService");
const errorResponse = require("../../utils/errorResponse");

async function deductAddon(req, res) {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    return errorResponse(res, 400, "INVALID_REQUEST", "A JSON body is required");
  }
  try {
    const result = await deductDeliveryAddon({
      dayId: req.params.dayId,
      balanceBucketId: req.body.balanceBucketId,
      role: req.dashboardUserRole || req.userRole,
      actorId: req.dashboardUserId || req.userId,
    });
    return res.status(200).json({ status: true, data: result });
  } catch (err) {
    if (err && err.status && err.code) {
      return errorResponse(res, err.status, err.code, err.message);
    }
    throw err;
  }
}

module.exports = { deductAddon };
