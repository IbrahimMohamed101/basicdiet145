"use strict";

// The business day ends at its cutoff (00:00 Asia/Riyadh by default) and the
// closing for it is produced right then, from recorded invoices and payments
// only. Nobody types a number into it: an auto closing reports what the day
// actually took, split by how the money arrived — cash, network, Moyasar.
const DailyCashClosing = require("../../models/DailyCashClosing");
const PosInvoice = require("../../models/PosInvoice");
const { getBusinessDateAt, getBusinessDayBounds } = require("../pos/businessDaySetting");
const { boundsForBusinessDate } = require("../pos/businessDate");
const { POS, resolveClosingVersion, calculationMode, loadPolicy, scheduleStartDate } =
  require("../pos/posClosingSetting");
const { getPosRuntimeStatus } = require("../pos/financialRuntime");
const { expectedTotals } = require("../pos/expectedTotals");
const { closingCalculations } = require("./dailyCashClosingService");
const { logger } = require("../../utils/logger");

const DAY_MS = 86400000;
const AUTO_NOTE = "تقفيلة تلقائية عند نهاية يوم العمل، محسوبة من فواتير الكاشير والمدفوعات المسجلة.";

function previousDate(date) {
  boundsForBusinessDate(date);
  return new Date(Date.parse(date + "T00:00:00Z") - DAY_MS).toISOString().slice(0, 10);
}
function nextDate(date) {
  boundsForBusinessDate(date);
  return new Date(Date.parse(date + "T00:00:00Z") + DAY_MS).toISOString().slice(0, 10);
}

// From which business date can the server own the closing? The first day the
// cashier recorded an invoice — unless a saved closing already covers that day
// or a later one, in which case it starts the day after the latest of them.
// Those saved days were recorded by hand and are never reclassified.
async function selfActivationStartDate() {
  const [first] = await PosInvoice.find({ businessDate: { $exists: true } })
    .sort({ businessDate: 1 }).limit(1).select("businessDate").lean();
  if (!first?.businessDate) return null;
  const [latestClosing] = await DailyCashClosing.find({})
    .sort({ businessDate: -1 }).limit(1).select("businessDate").lean();
  return latestClosing?.businessDate && latestClosing.businessDate >= first.businessDate
    ? nextDate(latestClosing.businessDate)
    : first.businessDate;
}

// Hema's requirement is that the server closes every day by itself, so nobody
// has to remember to switch it on. The effective-dated policy still exists and
// an admin can still set it deliberately; this only fills it in once when it is
// missing entirely. Returns the start date it set, or null if it did nothing.
async function ensureAutoClosingActivated() {
  const policy = await loadPolicy();
  if (policy.baselineStartDate || policy.changes.length) return null;
  if (!(await getPosRuntimeStatus()).financialWritesEnabled) return null;
  const startDate = await selfActivationStartDate();
  if (!startDate) return null;
  await scheduleStartDate({ startDate, effectiveFrom: startDate, actorRole: "system" },
    { systemAutoClosing: true });
  logger.info("Automatic daily closing activated itself", { startDate });
  return startDate;
}

// The day that just ended is the one before the business date `now` falls in.
async function businessDateToClose(now) {
  return previousDate(await getBusinessDateAt(now));
}

// An auto closing never counts a drawer, so there is nothing to reconcile: the
// recorded cash/network ARE the figures. Keeping them equal to the expected
// values makes the stored differences honestly zero instead of inventing a
// shortage against a count that never happened.
function autoInputs(serverExpected, reasonCodes) {
  return {
    channels: { restaurantHalala: 0, hungerstationHalala: 0, keetaHalala: 0, other: [] },
    collections: {
      cashHalala: serverExpected.expected.cashHalalas,
      cardHalala: serverExpected.expected.networkHalalas,
    },
    confirmedSubscriptionCount: null,
    discrepancyReason: reasonCodes.length
      ? `تقفيلة تلقائية؛ ملاحظات السيرفر: ${reasonCodes.join("، ")}`
      : "",
    notes: AUTO_NOTE,
  };
}

// Returns a result object instead of throwing on the expected "nothing to do"
// paths, so the scheduler can log them without treating them as failures.
async function runAutoDailyClosing({ now = new Date(), businessDate = null } = {}) {
  const date = businessDate || await businessDateToClose(now);
  const bounds = await getBusinessDayBounds(date);
  if (now.getTime() < new Date(bounds.end).getTime()) {
    return { businessDate: date, closed: false, skipped: "BUSINESS_DAY_NOT_ENDED" };
  }
  const existing = await DailyCashClosing.findOne({ businessDate: date }).lean();
  // A submitted or approved closing is a financial record. The job reports the
  // day it cannot close rather than rewriting someone's signed-off numbers.
  if (existing && existing.status !== "draft") {
    return { businessDate: date, closed: false, skipped: "ALREADY_CLOSED", status: existing.status };
  }
  // Switch itself on if nobody ever did. A day that already carries a version
  // keeps it, so this can only ever affect days with no closing at all.
  if (!existing) await ensureAutoClosingActivated().catch(error =>
    logger.error("Automatic daily closing could not activate itself",
      { error: error.message }));
  const version = await resolveClosingVersion(date, existing);
  if (version !== POS) {
    return { businessDate: date, closed: false, skipped: "POS_CLOSING_NOT_ACTIVATED" };
  }

  const serverExpected = await expectedTotals(date);
  // The reason text is the only input that depends on the result, and the
  // calculation never reads it, so one pass is enough.
  const calculations = await closingCalculations(date, existing,
    autoInputs(serverExpected, []), { useFrozen: false });
  const inputs = autoInputs(serverExpected, calculations.reasonCodes);
  const at = new Date();
  const snapshot = {
    ...inputs, ...calculations,
    counted: { ...inputs.collections },
    differences: {
      cashDifferenceHalala: calculations.reconciliation.cashDifferenceHalala,
      networkDifferenceHalala: calculations.reconciliation.networkDifferenceHalala,
      subscriptionCountDifference: calculations.summary.subscriptionCountDifference,
    },
    automaticClosing: true,
    takenAt: at,
  };
  const update = {
    $set: {
      ...inputs, status: "submitted", snapshot, submittedAt: at,
      closingVersion: version, calculationMode: calculationMode(version),
      generatedBy: "system",
    },
    $push: { history: { action: "auto_close", at, reason: AUTO_NOTE } },
  };

  // A draft is replaced in place; a missing closing is created. The unique
  // index on businessDate settles a race with a cashier saving at the same
  // instant, and `status: "draft"` keeps the job off anything already locked.
  const closed = existing
    ? await DailyCashClosing.findOneAndUpdate(
      { _id: existing._id, status: "draft" }, update,
      { returnDocument: "after", runValidators: true }).lean()
    : await DailyCashClosing.findOneAndUpdate(
      { businessDate: date }, { ...update, $setOnInsert: { businessDate: date } },
      { returnDocument: "after", upsert: true, runValidators: true,
        setDefaultsOnInsert: true }).lean();
  if (!closed) {
    return { businessDate: date, closed: false, skipped: "CLOSING_CHANGED" };
  }
  return {
    businessDate: date, closed: true, status: closed.status,
    closingVersion: version,
    cashHalala: serverExpected.expected.cashHalalas,
    networkHalala: serverExpected.expected.networkHalalas,
    moyasarHalala: serverExpected.expected.moyasarHalalas,
    appReceivableHalala: serverExpected.expected.appReceivableHalalas,
    grandTotalHalala: serverExpected.expected.grandTotalHalalas,
    invoiceCount: serverExpected.pos.invoiceCount,
    reasonCodes: calculations.reasonCodes,
  };
}

// Called once per minute by the scheduler; only the first call after the cutoff
// does any work. `AUTO_DAILY_CLOSING_ENABLED=false` turns it off.
async function processAutoDailyClosing({ now = new Date() } = {}) {
  if (process.env.AUTO_DAILY_CLOSING_ENABLED === "false") return null;
  const result = await runAutoDailyClosing({ now });
  if (result.closed) logger.info("Automatic daily closing created", result);
  else if (result.skipped !== "BUSINESS_DAY_NOT_ENDED") {
    logger.info("Automatic daily closing skipped", result);
  }
  return result;
}

module.exports = { runAutoDailyClosing, processAutoDailyClosing, businessDateToClose,
  autoInputs, previousDate, nextDate, selfActivationStartDate, ensureAutoClosingActivated,
  AUTO_NOTE };
