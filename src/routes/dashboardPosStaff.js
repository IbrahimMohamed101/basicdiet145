"use strict";
// D-100. Mounted inside dashboardPosFinancial, after the POS runtime and role gate.
const { Router } = require("express");
const asyncHandler = require("../middleware/asyncHandler");
const errorResponse = require("../utils/errorResponse");
const { dashboardRoleMiddleware } = require("../middleware/dashboardAuth");
const { PosFinancialError } = require("../services/pos/financialQuoteService");
const { verifiedActor } = require("../services/pos/financialLedgerService");
const { createStaffMember, updateStaffMember, staffManagement, staffForCashier,
  staffMonthReport, staffStatement } = require("../services/pos/staffDirectory");
const router = Router();
const admin = dashboardRoleMiddleware(["admin"]);
const handle = (work, status = 200) => asyncHandler(async (req, res) => {
  try {
    return res.status(status).json({ status: true, data: await work(req) });
  } catch (error) {
    if (error instanceof PosFinancialError) return errorResponse(res, error.status, error.code, error.message);
    throw error;
  }
});
router.get("/", handle(async (req) => staffForCashier(await verifiedActor(req))));
router.get("/manage", admin, handle(() => staffManagement()));
router.get("/report", admin, handle((req) => staffMonthReport(req.query.month)));
router.get("/:id/statement", admin, handle((req) => staffStatement(req.params.id, req.query.month)));
router.post("/", admin, handle(async (req) => createStaffMember(req.body, await verifiedActor(req)), 201));
router.patch("/:id", admin, handle(async (req) => updateStaffMember(req.params.id, req.body, await verifiedActor(req))));
module.exports = router;
