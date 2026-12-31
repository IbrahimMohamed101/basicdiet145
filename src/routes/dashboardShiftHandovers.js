"use strict";
const { Router } = require("express");
const asyncHandler = require("../middleware/asyncHandler");
const errorResponse = require("../utils/errorResponse");
const { DASHBOARD_ROLES } = require("../constants/dashboardRoles");
const { dashboardAuthMiddleware, dashboardRoleMiddleware } = require("../middleware/dashboardAuth");
const service = require("../services/dashboard/shiftHandoverService");

const router = Router();
// Deliberately every dashboard role: whoever is on shift signs from any login.
router.use(dashboardAuthMiddleware, dashboardRoleMiddleware(DASHBOARD_ROLES));
const admin = dashboardRoleMiddleware(["admin"]);

const viewer = (req) => ({ isAdmin: ["admin", "superadmin"].includes(req.dashboardUserRole) });
const signing = (req) => ({ ...req.params, body: req.body, actor: { id: req.dashboardUserId } });
const handle = (work, status = 200) => asyncHandler(async (req, res) => {
  try {
    return res.status(status).json({ status: true, data: await work(req) });
  } catch (error) {
    if (error instanceof service.ShiftHandoverError) return errorResponse(res, error.status, error.code, error.message);
    throw error;
  }
});

router.get("/current", handle((req) => service.currentShifts(viewer(req))));
router.get("/history", handle((req) => service.shiftHistory(req.query.month, viewer(req))));
router.get("/settings", admin, handle(() => service.getSettings()));
router.put("/settings", admin, handle((req) => service.saveSettings(req.body, { id: req.dashboardUserId })));
router.post("/:shiftDate/:employeeId/hand-over", handle((req) => service.handOver(signing(req)), 201));
router.post("/:shiftDate/:employeeId/receive", handle((req) => service.receive(signing(req))));

module.exports = router;
