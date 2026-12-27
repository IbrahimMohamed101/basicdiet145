"use strict";

// D-099: an admin switches the daily closing to cashier invoices (POS_V2) from
// a chosen business date. Saved closings are never reclassified.
const DashboardUser = require("../../models/DashboardUser");
const DailyCashClosing = require("../../models/DailyCashClosing");
const PosInvoice = require("../../models/PosInvoice");
const { getBusinessDateAt } = require("./businessDaySetting");
const { getPosRuntimeStatus } = require("./financialRuntime");
const { loadPolicy, scheduleStartDate } = require("./posClosingSetting");

const MESSAGES = Object.freeze({
  POS_CLOSING_POS_DISABLED: "الكاشير غير مفعّل على السيرفر، فمفيش فواتير نحسب منها.",
  POS_CLOSING_ALREADY_SCHEDULED: "التقفيل التلقائي متفعّل بالفعل.",
  POS_CLOSING_NO_INVOICES: "مفيش فواتير كاشير لحد اليوم ده.",
  POS_CLOSING_DATE_TOO_LATE: "اختار تاريخ النهارده أو بكرة بالكتير.",
  POS_CLOSING_SAVED_CLOSING_EXISTS: "فيه تقفيلة محفوظة في اليوم ده أو بعده؛ اختار يوم بعدها.",
});
function nextDate(date) {
  return new Date(Date.parse(date + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
}
// Returns null when activation from `date` is allowed.
async function blockingCode(date, { testOnly = false } = {}) {
  if (!testOnly && !(await getPosRuntimeStatus()).financialWritesEnabled) return "POS_CLOSING_POS_DISABLED";
  const policy = await loadPolicy();
  if (policy.baselineStartDate || policy.changes.length) return "POS_CLOSING_ALREADY_SCHEDULED";
  if (date > nextDate(await getBusinessDateAt())) return "POS_CLOSING_DATE_TOO_LATE";
  // Days before the first cashier invoice were sold and recorded by hand.
  if (!(await PosInvoice.exists({ businessDate: { $lte: date } }))) return "POS_CLOSING_NO_INVOICES";
  if (await DailyCashClosing.exists({ businessDate: { $gte: date } })) return "POS_CLOSING_SAVED_CLOSING_EXISTS";
  return null;
}
async function closingActivationState(date, options) {
  const code = await blockingCode(date, options);
  return { available: code === null, code, message: code ? MESSAGES[code] : null };
}
function refuse(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}
async function activatePosClosing({ startDate, actorId }, options = {}) {
  const user = await DashboardUser.findById(actorId).select("_id role isActive").lean();
  if (!user?.isActive || !["admin", "superadmin"].includes(user.role)) {
    throw refuse(403, "FORBIDDEN", "التفعيل متاح للمدير فقط.");
  }
  const code = await blockingCode(startDate, options);
  if (code) throw refuse(409, code, MESSAGES[code]);
  // Repeats the saved-closing check and writes the audit entry in one transaction.
  return scheduleStartDate({ startDate, effectiveFrom: startDate,
    actorId: user._id, actorRole: user.role }, { ...options, adminConfirmed: true });
}

module.exports = { closingActivationState, activatePosClosing };
