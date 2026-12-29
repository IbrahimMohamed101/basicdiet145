"use strict";

// G1 D-093: activation is effective-dated; absent setting fails safe to LEGACY_V1.
// Existing unversioned closings ALWAYS retain LEGACY_V1, including after activation.
const mongoose = require("mongoose");
const Setting = require("../../models/Setting");
const ActivityLog = require("../../models/ActivityLog");
const { isPosStagingRuntime } = require("../../utils/posStagingRuntime");
const { boundsForBusinessDate } = require("./businessDate");
const KEY = "posClosingStartDate";
const LEGACY = "LEGACY_V1";
const POS = "POS_V2";
// Audit entries need an entity id and the scheduler is not a person. This fixed
// sentinel makes every scheduler-initiated activation findable as one group.
const SCHEDULER_ACTOR_ID = new mongoose.Types.ObjectId("000000000000000005c4ed00");
const MODES = Object.freeze({ LEGACY_V1: "legacy_calculate_closing", POS_V2: "pos_expected_totals" });
function validDate(date) {
  if (typeof date !== "string") throw new TypeError("Invalid Saudi business date");
  boundsForBusinessDate(date);
  return date;
}
function normalizePolicy(value) {
  if (value == null) return { baselineStartDate: null, changes: [] };
  if (typeof value === "string") return { baselineStartDate: validDate(value), changes: [] };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid posClosingStartDate policy");
  const baselineStartDate = value.baselineStartDate == null ? null : validDate(value.baselineStartDate);
  if (!Array.isArray(value.changes)) throw new TypeError("Invalid posClosingStartDate history");
  let previous = "";
  for (const change of value.changes) {
    validDate(change.effectiveFrom);
    if (change.startDate != null) validDate(change.startDate);
    if (change.effectiveFrom <= previous) throw new TypeError("Non-monotonic posClosingStartDate history");
    previous = change.effectiveFrom;
  }
  return { baselineStartDate, changes: value.changes };
}
function effectiveStartDate(date, policy) {
  validDate(date);
  const normalized = normalizePolicy(policy);
  let start = normalized.baselineStartDate;
  for (const change of normalized.changes) {
    if (change.effectiveFrom > date) break;
    start = change.startDate ?? null;
  }
  return start;
}
function versionAt(date, policy) {
  const start = effectiveStartDate(date, policy);
  return start && date >= start ? POS : LEGACY;
}
async function loadPolicy(session) {
  const query = Setting.findOne({ key: KEY }).select("value");
  if (session) query.session(session);
  const row = await query.lean();
  return normalizePolicy(row?.value ?? null);
}
async function resolveClosingVersion(date, closing = null) {
  validDate(date);
  if (closing) return closing.closingVersion === POS ? POS : LEGACY;
  // Absent activation, Production remains on LEGACY_V1; preserve old closing versions.
  if (process.env.NODE_ENV === "production" && process.env.POS_PRODUCTION_ENABLED !== "true") return LEGACY;
  return versionAt(date, await loadPolicy());
}
function calculationMode(version) { return MODES[version] || MODES[LEGACY]; }
function assertStagingSeedRuntime(options = {}) {
  const localDisposableRs0 = options.testOnly === true &&
    process.env.NODE_ENV === "test" &&
    process.env.MONGO_URI_TEST ===
      "mongodb:" + "//127.0.0.1:27017/basicdiet_pos_g1_ci_test?replicaSet=rs0" &&
    mongoose.connection.name === "basicdiet_pos_g1_ci_test" &&
    mongoose.connection.host === "127.0.0.1";
  if (localDisposableRs0) return;
  const liveProductionPos = process.env.POS_PRODUCTION_ENABLED === "true" &&
    process.env.NODE_ENV === "production" &&
    mongoose.connection.name === "test" &&
    mongoose.connection.host === "mongodb.railway.internal";
  // D-099: a signed-in admin confirming on the closing page is an approval equal
  // to the operator CLI's flag; database, host and POS gates stay the same.
  const approved = options.adminConfirmed === true ||
    (options.productionApproved === true && process.env.POS_CLOSING_ACTIVATION_APPROVED === "true");
  if (approved && liveProductionPos) return;
  // The scheduler setting the policy once, on the owner's standing instruction
  // that the server closes every business day by itself. Same database, host and
  // POS gates as the admin path — only the initiator differs, and the audit entry
  // records that. It still cannot reclassify a saved closing: the caller derives
  // a start date after the latest one, and the transaction below re-checks.
  const systemAutoClosing = options.systemAutoClosing === true &&
    process.env.AUTO_DAILY_CLOSING_ENABLED !== "false";
  if (systemAutoClosing && liveProductionPos) return;
  if (!isPosStagingRuntime() || mongoose.connection.name !== "basicdiet_pos_staging_test"
    || mongoose.connection.host !== "mongodb-qxhu.railway.internal") {
    const error = new Error("POS closing date writes are restricted to isolated Staging");
    error.status = 403; error.code = "POS_STAGING_ONLY"; throw error;
  }
}
async function scheduleStartDate({ startDate, effectiveFrom, actorId, actorRole }, options = {}) {
  assertStagingSeedRuntime(options);
  validDate(startDate); validDate(effectiveFrom);
  // The scheduler has no signed-in user; every other caller must name one.
  const systemActor = options.systemAutoClosing === true && actorRole === "system" && !actorId;
  if (!systemActor && (!actorId || !["admin", "superadmin"].includes(actorRole))) {
    throw new Error("Admin actor required");
  }
  // Never retroactively reclassify an already existing closing.
  if (startDate < effectiveFrom) throw new Error("Start date cannot precede effectiveFrom");
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (hello.setName !== "rs0") throw new Error("POS closing setting requires real rs0 transaction");
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      const row = await Setting.findOne({ key: KEY }).session(session);
      const policy = normalizePolicy(row?.value ?? null);
      const latest = policy.changes[policy.changes.length - 1];
      if (latest && effectiveFrom <= latest.effectiveFrom) throw new Error("Effective date must advance");
      const existing = await require("../../models/DailyCashClosing").exists({ businessDate: { $gte: effectiveFrom } }).session(session);
      if (existing) throw new Error("Existing closings prohibit retroactive activation");
      const changedAt = new Date();
      policy.changes.push({ effectiveFrom, startDate, changedAt: changedAt.toISOString(),
        changedBy: systemActor ? "system" : String(actorId), changedByRole: actorRole });
      if (row) { row.value = policy; row.markModified("value"); await row.save({ session }); }
      else await Setting.create([{ key: KEY, value: policy }], { session });
      // `entityId` is required, so a scheduler-initiated entry carries the
      // sentinel below; `byUserId` stays empty because no person did this.
      await ActivityLog.create([{ entityType: "settings",
        entityId: systemActor ? SCHEDULER_ACTOR_ID : actorId,
        action: "pos_closing_start_date_scheduled",
        byUserId: systemActor ? undefined : actorId, byRole: actorRole,
        meta: { key: KEY, effectiveFrom, startDate, previousStartDate: effectiveStartDate(effectiveFrom, { ...policy, changes: policy.changes.slice(0, -1) }), changedAt } }], { session });
      result = { effectiveFrom, startDate };
    }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
    return result;
  } finally { await session.endSession(); }
}
module.exports = { LEGACY, POS, KEY, MODES, normalizePolicy, effectiveStartDate,
  versionAt, loadPolicy, resolveClosingVersion, calculationMode, scheduleStartDate };
