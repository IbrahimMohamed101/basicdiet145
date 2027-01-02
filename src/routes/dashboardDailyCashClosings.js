"use strict";

const { Router } = require("express");
const DailyCashClosing = require("../models/DailyCashClosing");
const PosInvoice = require("../models/PosInvoice");
const { dashboardAuthMiddleware, dashboardRoleMiddleware } = require("../middleware/dashboardAuth");
const { isValidKSADateString } = require("../utils/date");
const closingService = require("../services/dashboard/dailyCashClosingService");
const { LEGACY, POS, resolveClosingVersion, calculationMode } = require("../services/pos/posClosingSetting");
const { closingActivationState, activatePosClosing } = require("../services/pos/posClosingActivation");
const { dayMoneyMovements } = require("../services/pos/dayMoneyMovements");
const { runAutoDailyClosing } = require("../services/dashboard/autoDailyClosingService");
const { getBusinessDateAt, getBusinessDayBounds, scheduleBusinessDayCutoff } = require("../services/pos/businessDaySetting");
const asyncHandler = require("../middleware/asyncHandler");

const router = Router();
router.use(dashboardAuthMiddleware, dashboardRoleMiddleware(["cashier", "restaurant", "admin"]));

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}
function money(value, key) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1e12)
    throw fail(400, "INVALID_AMOUNT", `${key} must be a non-negative integer halala value`);
  return value;
}
function text(value, limit, key) {
  if (value !== undefined && typeof value !== "string")
    throw fail(400, "INVALID_FIELD", `${key} must be text`);
  const normalized = String(value || "").trim();
  if (normalized.length > limit) throw fail(400, "INVALID_FIELD", `${key} too long`);
  return normalized;
}
const channelKey = (value) => String(value || "").trim().toLowerCase().replace(/\s+/gu, "");
function parsePayload(body, version, posOwned = new Set()) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw fail(400, "INVALID_INPUT", "Expected a closing object");
  const c = body.channels, p = body.collections;
  if (!c || !p || typeof c !== "object" || typeof p !== "object")
    throw fail(400, "INVALID_INPUT", "Missing channels or collections");
  if (!Array.isArray(c.other) || c.other.length > 12)
    throw fail(400, "INVALID_INPUT", "Other channels must be a list with max 12 entries");
  const other = c.other.map((item, index) => {
    const name = text(item?.name, 80, "other channel name");
    if (!name) throw fail(400, "INVALID_INPUT", `Other channel ${index + 1} needs a name`);
    const reference = version === POS ? text(item?.reference, 120, "other channel reference") : (typeof item?.reference === "string" ? text(item.reference, 120, "other channel reference") : "");
    if (version === POS && !reference) throw fail(400, "OTHER_CHANNEL_REFERENCE_REQUIRED", "Other POS channels require a reference");
    if (version === POS) {
      if (posOwned.has(channelKey(name))) {
        throw fail(400, "MANUAL_CHANNEL_RECORDED_IN_POS", `«${name}» محسوبة تلقائيًا من فواتير الكاشير؛ متضيفهاش يدوي`);
      }
    }
    return { name, reference, amountHalala: money(item?.amountHalala, "other channel amount") };
  });
  if (version === POS && ["restaurantHalala", "hungerstationHalala", "keetaHalala"].some(key =>
    Object.hasOwn(c, key))) {
    throw fail(400, "MANUAL_CHANNEL_RECORDED_IN_POS", "POS-recorded channel totals cannot be submitted manually");
  }
  if (version === POS && new Set(other.map(row =>
    row.name.trim().toLowerCase() + ":" + row.reference)).size !== other.length) {
    throw fail(400, "OTHER_CHANNEL_REFERENCE_DUPLICATE", "Other-channel references must be unique");
  }
  const confirmed = body.confirmedSubscriptionCount === null || body.confirmedSubscriptionCount === undefined
    ? null : body.confirmedSubscriptionCount;
  if (confirmed !== null && (!Number.isSafeInteger(confirmed) || confirmed < 0 || confirmed > 100000))
    throw fail(400, "INVALID_COUNT", "Invalid confirmed subscription count");
  return {
    channels: {
      restaurantHalala: money(version === POS ? 0 : c.restaurantHalala, "restaurant"),
      hungerstationHalala: money(version === POS ? 0 : c.hungerstationHalala, "hungerstation"),
      keetaHalala: money(version === POS ? 0 : c.keetaHalala, "keeta"),
      other,
    },
    collections: {
      cashHalala: money(p.cashHalala, "cash"),
      cardHalala: money(p.cardHalala, "card"),
    },
    confirmedSubscriptionCount: confirmed,
    discrepancyReason: text(body.discrepancyReason, 1000, "discrepancyReason"),
    notes: text(body.notes, 1500, "notes"),
  };
}
function dateParam(req) {
  const date = req.params.date;
  if (!isValidKSADateString(date)) throw fail(400, "INVALID_DATE", "Invalid Saudi business date");
  return date;
}
function respondError(res, error) {
  return res.status(error.status || 500).json({
    status: false,
    code: error.code || "CLOSING_ERROR",
    message: error.status ? error.message : "تعذر إتمام العملية",
  });
}
function handle(fn) {
  return asyncHandler(async (req, res) => {
    try { await fn(req, res); } catch (err) {
      // Restrict unexpected errors; client must not receive internals.
      if (err && err.code === 11000) return respondError(res, fail(409, "ALREADY_EXISTS", "A closing already exists for this date"));
      if (err && err.name === "ValidationError") return respondError(res, fail(400, "INVALID_INPUT", "Invalid closing data"));
      if (!err?.status) throw err;
      return respondError(res, err);
    }
  });
}

// Registered before "/:date" so the literal path is not parsed as a business date.
// The page must open on the server's business day, never on the browser's calendar
// date: after midnight those are different days and the cashier lands on an empty one.
router.get("/current-business-date", handle(async (_req, res) => {
  const businessDate = await getBusinessDateAt();
  res.json({ status: true, data: { businessDate, ...await getBusinessDayBounds(businessDate) } });
}));

// Changing the end of the business day is a money-moving setting: admin only,
// audited, and effective from the next business date only.
router.post("/business-day-cutoff", dashboardRoleMiddleware(["admin"]), handle(async (req, res) => {
  const newCutoff = text(req.body?.cutoff, 5, "cutoff");
  const result = await scheduleBusinessDayCutoff({
    newCutoff, actorId: req.dashboardUserId, actorRole: req.dashboardUserRole,
  }, { adminConfirmed: true });
  res.json({ status: true, data: result });
}));

router.get("/:date", handle(async (req, res) => {
  const date = dateParam(req);
  const closing = await DailyCashClosing.findOne({ businessDate: date }).lean();
  const data = await closingService.buildClosingView(closing, date);
  data.currentBusinessDate = await getBusinessDateAt();
  if (data.closingVersion === LEGACY) {
    // Read-only for everyone: the cashier has to be able to see *why* the
    // cashier totals are not counted, even though only an admin can activate.
    const canActivate = ["admin", "superadmin"].includes(req.dashboardUserRole);
    const state = await closingActivationState(date);
    data.posActivation = { ...state, canActivate, available: state.available && canActivate };
  }
  res.json({ status: true, data });
}));

// The printable day sheet: what came in and how it arrived. Read-only, so the
// cashier can reprint it without any risk of changing a stored figure.
router.get("/:date/receipt", handle(async (req, res) => {
  const date = dateParam(req);
  const closing = await DailyCashClosing.findOne({ businessDate: date }).lean();
  res.json({ status: true, data: await closingService.buildClosingReceipt(closing, date) });
}));

// D-102: every cash and terminal movement of the day in the order it happened,
// to be ticked by hand against the slip the card terminal prints at closing.
router.get("/:date/movements", handle(async (req, res) => {
  const date = dateParam(req);
  res.json({ status: true, data: { ...await dayMoneyMovements(date),
    currentBusinessDate: await getBusinessDateAt() } });
}));

// The scheduler closes the day the moment it ends. This is the recovery path
// for a day it could not close at the time — the server was down, or POS_V2 was
// activated only afterwards. It runs the exact same calculation, so a day
// closed here is identical to one the scheduler would have produced, and it
// refuses an open day or a closing somebody already signed off on.
const AUTO_CLOSE_REFUSALS = Object.freeze({
  BUSINESS_DAY_NOT_ENDED: "يوم العمل ده لسه مخلصش؛ استنى لحد ما يقفل.",
  ALREADY_CLOSED: "فيه تقفيلة متبعتة أو معتمدة لليوم ده؛ دي سجل مالي ومش بتتكتب فوقها.",
  POS_CLOSING_NOT_ACTIVATED: "التقفيل التلقائي مش متفعّل من اليوم ده.",
  CLOSING_CHANGED: "التقفيلة اتغيّرت أثناء العملية؛ حدّث الصفحة وجرب تاني.",
});
router.post("/:date/auto-close", dashboardRoleMiddleware(["admin"]), handle(async (req, res) => {
  const date = dateParam(req);
  const result = await runAutoDailyClosing({ businessDate: date });
  if (!result.closed) {
    throw fail(409, result.skipped,
      AUTO_CLOSE_REFUSALS[result.skipped] || "تعذر قفل اليوم ده تلقائيًا");
  }
  const closing = await DailyCashClosing.findOne({ businessDate: date }).lean();
  res.json({ status: true, data: await closingService.buildClosingView(closing, date) });
}));

router.post("/:date/activate-pos", dashboardRoleMiddleware(["admin"]), handle(async (req, res) => {
  const date = dateParam(req);
  await activatePosClosing({ startDate: date, actorId: req.dashboardUserId });
  res.json({ status: true, data: await closingService.buildClosingView(null, date) });
}));

router.put("/:date", handle(async (req, res) => {
  const date = dateParam(req);
  const existingVersion = await DailyCashClosing.findOne({ businessDate: date }).select("closingVersion").lean();
  const version = await resolveClosingVersion(date, existingVersion);
  const payload = parsePayload(req.body, version, await closingService.posOwnedChannelKeys(version, date));
  // Twice an all-zero closing was hand-saved onto a day that already held a
  // hundred cashier invoices, and the money vanished behind it. Reporting zero
  // on a day the till recorded sales is never a count; it is a stale page or an
  // empty form. Confirming the day's real figures still works as before.
  if (version === POS && !existingVersion
    && payload.collections.cashHalala === 0 && payload.collections.cardHalala === 0
    && await PosInvoice.exists({ businessDate: date })) {
    throw fail(409, "ZERO_CLOSING_ON_A_DAY_WITH_SALES",
      "اليوم ده فيه فواتير كاشير، فمينفعش تتقفل بصفر؛ التقفيلة بتتحسب تلقائيًا آخر اليوم.");
  }
  const actor = req.dashboardUserId;
  const closing = await DailyCashClosing.findOneAndUpdate(
    { businessDate: date, status: "draft" },
    { $set: { ...payload, updatedBy: actor }, $push: { history: { actor, action: "edit" } } },
    { returnDocument: "after", runValidators: true }
  );
  if (closing) return res.json({ status: true, data: await closingService.buildClosingView(closing.toObject(), date) });
  if (await DailyCashClosing.exists({ businessDate: date }))
    throw fail(409, "CLOSING_LOCKED", "Closing submitted or approved. Ask a manager to return it.");
  const created = await DailyCashClosing.create({
    businessDate: date, closingVersion: version, calculationMode: calculationMode(version),
    ...payload, createdBy: actor, updatedBy: actor,
    history: [{ actor, action: "create" }],
  });
  return res.status(201).json({ status: true, data: await closingService.buildClosingView(created.toObject(), date) });
}));

router.post("/:date/submit", handle(async (req, res) => {
  const date = dateParam(req);
  const existing = await DailyCashClosing.findOne({ businessDate: date, status: "draft" }).lean();
  if (!existing) throw fail(409, "NO_EDITABLE_CLOSING", "Save a draft before submitting, or closing already locked");
  const inputs = closingService.inputSnapshot(existing);
  const calculations = await closingService.closingCalculations(date, existing, inputs);
  // A channel may have been published on the cashier menu, or recorded on an
  // invoice, after the draft was saved. Re-check here so the same manual amount
  // is never frozen on top of the invoices that already carry it.
  if (calculations.manualChannelConflicts.length) {
    throw fail(400, "MANUAL_CHANNEL_RECORDED_IN_POS",
      `«${calculations.manualChannelConflicts.join("، ")}» محسوبة تلقائيًا من فواتير الكاشير؛ امسحها من القنوات اليدوية قبل الإرسال`);
  }
  if (calculations.requiresReason && !inputs.discrepancyReason.trim()) {
    throw fail(400, "DISCREPANCY_REASON_REQUIRED", "وضح سبب اختلاف الاشتراكات أو المبالغ قبل الإرسال");
  }
  // Only the authoritative server-side calculation is frozen, not the live UI math.
  const snapshot = { ...inputs, ...calculations,
    counted: { ...inputs.collections }, differences: {
      cashDifferenceHalala: calculations.reconciliation.cashDifferenceHalala,
      networkDifferenceHalala: calculations.reconciliation.networkDifferenceHalala,
      subscriptionCountDifference: calculations.summary.subscriptionCountDifference,
    }, takenAt: new Date() };
  const closing = await DailyCashClosing.findOneAndUpdate(
    { _id: existing._id, status: "draft", updatedAt: existing.updatedAt },
    { $set: { status: "submitted", snapshot, submittedBy: req.dashboardUserId, submittedAt: new Date() },
      $push: { history: { actor: req.dashboardUserId, action: "submit", reason: inputs.discrepancyReason } } },
    { returnDocument: "after" }
  ).lean();
  if (!closing) throw fail(409, "CLOSING_CHANGED", "Closing changed. Refresh and submit again.");
  res.json({ status: true, data: await closingService.buildClosingView(closing, date) });
}));

router.post("/:date/return", dashboardRoleMiddleware(["admin"]), handle(async (req, res) => {
  const date = dateParam(req);
  const reason = text(req.body?.reason, 1000, "reason");
  if (!reason) throw fail(400, "REASON_REQUIRED", "A return reason is required");
  const current = await DailyCashClosing.findOne({ businessDate: date, status: "submitted",
    snapshot: { $ne: null } }).lean();
  if (!current) throw fail(409, "CLOSING_NOT_SUBMITTED", "Closing is not pending review");
  const at = new Date();
  // CAS keeps the immutable returned snapshot and the clearing operation atomic.
  const closing = await DailyCashClosing.findOneAndUpdate(
    { _id: current._id, status: "submitted", updatedAt: current.updatedAt },
    { $set: { status: "draft", snapshot: null, updatedBy: req.dashboardUserId },
      $push: { history: { actor: req.dashboardUserId, action: "return", reason, at },
        returnedSnapshots: { actor: req.dashboardUserId, reason, at, snapshot: current.snapshot } } },
    { returnDocument: "after", runValidators: true }
  ).lean();
  if (!closing) throw fail(409, "CLOSING_NOT_SUBMITTED", "Closing is not pending review");
  res.json({ status: true, data: await closingService.buildClosingView(closing, date) });
}));

router.post("/:date/approve", dashboardRoleMiddleware(["admin"]), handle(async (req, res) => {
  const date = dateParam(req);
  const closing = await DailyCashClosing.findOneAndUpdate(
    { businessDate: date, status: "submitted", snapshot: { $ne: null } },
    { $set: { status: "approved", approvedBy: req.dashboardUserId, approvedAt: new Date() },
      $push: { history: { actor: req.dashboardUserId, action: "approve" } } },
    { returnDocument: "after" }
  ).lean();
  if (!closing) throw fail(409, "CLOSING_NOT_SUBMITTED", "Closing is not awaiting approval");
  res.json({ status: true, data: await closingService.buildClosingView(closing, date) });
}));

module.exports = router;
