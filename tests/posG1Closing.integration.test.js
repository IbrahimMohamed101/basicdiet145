"use strict";
process.env.NODE_ENV = "test";
process.env.DASHBOARD_JWT_SECRET = "g1-local-disposable-ci-secret";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const { issueDashboardAccessToken } = require("../src/services/dashboardTokenService");
const DashboardUser = require("../src/models/DashboardUser");
const DailyCashClosing = require("../src/models/DailyCashClosing");
const Setting = require("../src/models/Setting");
const ActivityLog = require("../src/models/ActivityLog");
const PosInvoice = require("../src/models/PosInvoice");
const { resolveClosingVersion, versionAt, scheduleStartDate } = require("../src/services/pos/posClosingSetting");
const { reasonCodesFor, calculateClosing, addOtherReceivables } = require("../src/services/dashboard/dailyCashClosingService");
const router = require("../src/routes/dashboardDailyCashClosings");
const { dashboardRoleHasPermission } = require("../src/constants/dashboardRoles");
const { buildDailyReport } = require("../src/services/dashboard/accountingDailyReportService");
const start = async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/dashboard/daily-closings", router);
  const server = await new Promise(resolve => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  return { base: "http://127.0.0.1:" + server.address().port,
    close: () => new Promise(resolve => server.close(resolve)) };
};
const body = (cash = 150965, card = 335240) => ({
  channels: { other: [] }, collections: { cashHalala: cash, cardHalala: card },
  confirmedSubscriptionCount: null, discrepancyReason: "", notes: "",
});
test("G1 pure POS reason codes exclude legacy manual amount differences", () => {
  const totals = { expected: { cashHalalas: 150965, networkHalalas: 335240,
    appReceivableHalalas: 7600, totalHalalas: 493805 } };
  const { reconcileCountedWithServer } = require("../src/services/dashboard/dailyCashClosingService");
  const zero = reconcileCountedWithServer(body().collections, totals);
  const old = calculateClosing({ restaurantHalala: 0, hungerstationHalala: 0, keetaHalala: 0, other: [] },
    body().collections, { count: 0, amountHalala: 0, cashHalala: 0, cardHalala: 0, moyasarHalala: 0 }, null);
  assert.equal(old.localDifferenceHalala, 486205);
  assert.deepEqual(reasonCodesFor({ version: "POS_V2", summary: old, reconciliation: zero,
    automatic: { reviewPaymentsCount: 0, refundsHalala: 0 } }), []);
  const missing = reconcileCountedWithServer(body(150865).collections, totals);
  assert.deepEqual(reasonCodesFor({ version: "POS_V2", summary: old, reconciliation: missing,
    automatic: { reviewPaymentsCount: 0, refundsHalala: 0 } }), ["CASH_DIFFERENCE"]);
  assert.equal(missing.cashDifferenceHalala, -100);
  const other = addOtherReceivables(totals, { other: [{ name: "External", reference: "ORDER-1", amountHalala: 200 }] });
  assert.equal(other.expected.appReceivableHalalas, 7800);
  assert.equal(other.expected.totalHalalas, 494005);
  assert.equal(other.expected.cashHalalas, 150965);
});
test("G1 POS_V2 six independent mandatory-reason triggers are server-derived", () => {
  const base = { version: "POS_V2",
    summary: { subscriptionCountDifference: 0, unknownSubscriptionHalala: 0,
      localDifferenceHalala: 1000, overallDifferenceHalala: 1000 },
    reconciliation: { cashDifferenceHalala: 0, networkDifferenceHalala: 0 },
    automatic: { reviewPaymentsCount: 0, refundsHalala: 0 } };
  assert.deepEqual(reasonCodesFor(base), []);
  const cases = [
    [{ reconciliation: { ...base.reconciliation, cashDifferenceHalala: -100 } }, "CASH_DIFFERENCE"],
    [{ reconciliation: { ...base.reconciliation, networkDifferenceHalala: 100 } }, "NETWORK_DIFFERENCE"],
    [{ summary: { ...base.summary, subscriptionCountDifference: 1 } }, "SUBSCRIPTION_COUNT_DIFFERENCE"],
    [{ summary: { ...base.summary, unknownSubscriptionHalala: 1 } }, "UNKNOWN_SUBSCRIPTION_HALALA"],
    [{ automatic: { ...base.automatic, reviewPaymentsCount: 1 } }, "SUBSCRIPTION_PAYMENTS_REVIEW"],
    [{ automatic: { ...base.automatic, refundsHalala: 1 } }, "SUBSCRIPTION_REFUNDS"],
  ];
  for (const [overrides, expected] of cases) {
    assert.deepEqual(reasonCodesFor({ ...base, ...overrides }), [expected]);
  }
});
// Verbatim main@a4ca1bc submit condition from src/routes/dashboardDailyCashClosings.js:120.
// Keep this independent from reasonCodesFor to detect future LEGACY parity drift.
function mainLegacyRequiresReason(summary, automatic) {
  return (
    summary.subscriptionCountDifference !== 0 ||
    summary.localDifferenceHalala !== 0 ||
    summary.overallDifferenceHalala !== 0 ||
    summary.unknownSubscriptionHalala !== 0 ||
    automatic.reviewPaymentsCount > 0 ||
    automatic.refundsHalala > 0
  );
}
test("G1 LEGACY_V1 requiresReason exactly matches main@a4ca1bc for old fixtures", () => {
  const zeroSummary = {
    subscriptionCountDifference: 0, localDifferenceHalala: 0,
    overallDifferenceHalala: 0, unknownSubscriptionHalala: 0,
  };
  const zeroAutomatic = { reviewPaymentsCount: 0, refundsHalala: 0, refundCount: 0 };
  const fixtures = [
    { title: "no POS/no payments; reconciliation is merely informational",
      reconciliation: { localDifferenceHalala: 10000, cashDifferenceHalala: 10000, networkDifferenceHalala: 0 } },
    { title: "legacy all zero", reconciliation: { localDifferenceHalala: 0 } },
    { title: "legacy count discrepancy", summary: { subscriptionCountDifference: -1 } },
    { title: "legacy local amount discrepancy", summary: { localDifferenceHalala: -100 } },
    { title: "legacy overall amount discrepancy", summary: { overallDifferenceHalala: 100 } },
    { title: "legacy unknown subscription amount", summary: { unknownSubscriptionHalala: 1 } },
    { title: "legacy payment requires review", automatic: { reviewPaymentsCount: 1 } },
    { title: "legacy subscription refund amount positive", automatic: { refundsHalala: 1 } },
    { title: "refundCount positive but refundsHalala zero is NOT legacy trigger",
      automatic: { refundCount: 2 }, reconciliation: { localDifferenceHalala: -50000 } },
    { title: "multiple legacy causes", summary: { subscriptionCountDifference: 1, overallDifferenceHalala: -200 },
      automatic: { reviewPaymentsCount: 1, refundsHalala: 200 } },
  ];
  for (const fixture of fixtures) {
    const summary = { ...zeroSummary, ...(fixture.summary || {}) };
    const automatic = { ...zeroAutomatic, ...(fixture.automatic || {}) };
    const reconciliation = { localDifferenceHalala: 0, cashDifferenceHalala: 0, networkDifferenceHalala: 0,
      ...(fixture.reconciliation || {}) };
    const codes = reasonCodesFor({ version: "LEGACY_V1", summary, automatic, reconciliation });
    assert.equal(codes.length > 0, mainLegacyRequiresReason(summary, automatic), fixture.title);
    assert.equal(codes.includes("LEGACY_RECONCILIATION_DIFFERENCE"), false, fixture.title);
    if (fixture.title.startsWith("refundCount")) assert.deepEqual(codes, []);
  }
});
test("G1 absent start date is legacy and changes are effective dated", () => {
  assert.equal(versionAt("2026-11-08", null), "LEGACY_V1");
  const policy = { baselineStartDate: null, changes: [
    { effectiveFrom: "2026-11-08", startDate: "2026-11-08" },
  ] };
  assert.equal(versionAt("2026-11-07", policy), "LEGACY_V1");
  assert.equal(versionAt("2026-11-08", policy), "POS_V2");
});
test("G1 real isolated rs0: POS submit/return/approve, frozen snapshots, legacy golden, and roles", async () => {
  const uri = process.env.MONGO_URI_TEST || "";
  if (process.env.NODE_ENV !== "test" || !/^mongodb:\/\/127\.0\.0\.1:27017\/basicdiet_pos_g1_ci_test\?replicaSet=rs0$/.test(uri)) {
    throw new Error("G1 refuses all non-disposable local replica databases");
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  let server;
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    assert.equal(hello.setName, "rs0");
    await mongoose.connection.dropDatabase();
    assert.equal(await resolveClosingVersion("2026-11-08"), "LEGACY_V1");
    const users = {};
    for (const role of ["cashier", "restaurant", "admin", "kitchen", "courier"]) {
      const user = await DashboardUser.create({ email: role + "@g1-ci.invalid",
        name: role, passwordHash: "not-a-production-credential", role, isActive: true });
      users[role] = issueDashboardAccessToken(user);
    }
    const adminActor = await DashboardUser.findOne({ role: "admin" });
    const scheduled = await scheduleStartDate({ startDate: "2026-11-08",
      effectiveFrom: "2026-11-08", actorId: adminActor._id, actorRole: "admin" }, { testOnly: true });
    assert.equal(scheduled.startDate, "2026-11-08");
    assert.equal(await resolveClosingVersion("2026-11-07"), "LEGACY_V1");
    assert.equal(await resolveClosingVersion("2026-11-08"), "POS_V2");
    const audit = await ActivityLog.findOne({ action: "pos_closing_start_date_scheduled" }).lean();
    assert.equal(audit.meta.startDate, "2026-11-08");
    await assert.rejects(() => scheduleStartDate({ startDate: "2026-11-09",
      effectiveFrom: "2026-11-09", actorId: adminActor._id, actorRole: "cashier" }, { testOnly: true }),
      /Admin actor required/);
    // Purely synthetic POS finance fixtures; no actual customer or prices.
    await PosInvoice.collection.insertMany([
      { number: "STG-G1-000001", idempotencyKey: "g1-synthetic-000001", channel: "restaurant", tender: { method: "cash" },
        totals: { grossHalalas: 150965, vatHalalas: 0 }, businessDate: "2026-11-08", issuedAt: new Date("2026-11-08T09:00:00Z") },
      { number: "STG-G1-000002", idempotencyKey: "g1-synthetic-000002", channel: "restaurant", tender: { method: "network" },
        totals: { grossHalalas: 335240, vatHalalas: 0 }, businessDate: "2026-11-08", issuedAt: new Date("2026-11-08T09:01:00Z") },
      { number: "STG-G1-000003", idempotencyKey: "g1-synthetic-000003", channel: "hungerstation", tender: { method: "app_receivable" },
        totals: { grossHalalas: 7600, vatHalalas: 0 }, businessDate: "2026-11-08", issuedAt: new Date("2026-11-08T09:02:00Z") },
    ]);
    server = await start();
    async function call(role, method, date, path = "", payload) {
      const result = await fetch(server.base + "/api/dashboard/daily-closings/" + date + path, {
        method, headers: { Authorization: "Bearer " + users[role], "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      return { status: result.status, json: await result.json() };
    }
    const date = "2026-11-08";
    let first = await call("cashier", "GET", date);
    assert.equal(first.json.data.closingVersion, "POS_V2");
    assert.equal(first.json.data.expectedTotals.expected.totalHalalas, 493805);
    assert.equal(first.json.data.expectedTotals.expected.cashHalalas, 150965);
    assert.equal(first.json.data.expectedTotals.expected.networkHalalas, 335240);
    assert.equal(first.json.data.expectedTotals.expected.appReceivableHalalas, 7600);
    assert.equal((await call("kitchen", "GET", date)).status, 403);
    assert.equal((await call("courier", "GET", date)).status, 403);
    const forged = await call("cashier", "PUT", date, "", { ...body(),
      channels: { restaurantHalala: 1, other: [] } });
    assert.equal(forged.status, 400);
    assert.equal(forged.json.code, "MANUAL_CHANNEL_RECORDED_IN_POS");
    const zeroManual = await call("cashier", "PUT", date, "", {
      ...body(), channels: { keetaHalala: 0, other: [] },
    });
    assert.equal(zeroManual.status, 400);
    assert.equal(zeroManual.json.code, "MANUAL_CHANNEL_RECORDED_IN_POS");
    assert.equal((await call("restaurant", "PUT", date, "", body())).status, 201);
    let view = await call("cashier", "GET", date);
    assert.equal(view.json.data.requiresReason, false);
    assert.deepEqual(view.json.data.reasonCodes, []);
    assert.equal((await call("cashier", "POST", date, "/submit", {})).status, 200);
    let frozen = await DailyCashClosing.findOne({ businessDate: date }).lean();
    assert.equal(frozen.snapshot.closingVersion, "POS_V2");
    assert.equal(frozen.snapshot.reconciliation.localDifferenceHalala, 0);
    assert.equal(frozen.snapshot.counted.cashHalala, 150965);
    assert.ok(frozen.snapshot.businessDayBounds.start);
    assert.equal((await call("restaurant", "POST", date, "/approve", {})).status, 403);
    assert.equal((await call("cashier", "POST", date, "/return", { reason: "No" })).status, 403);
    assert.equal((await call("admin", "POST", date, "/return", { reason: "Recheck" })).status, 200);
    const returned = await DailyCashClosing.findOne({ businessDate: date }).lean();
    assert.equal(returned.snapshot, null);
    assert.equal(returned.returnedSnapshots.length, 1);
    assert.equal(returned.returnedSnapshots[0].snapshot.expectedTotals.expected.totalHalalas, 493805);
    assert.equal((await call("cashier", "PUT", date, "", body(150865))).status, 200);
    view = await call("restaurant", "GET", date);
    assert.equal(view.json.data.requiresReason, true);
    assert.deepEqual(view.json.data.reasonCodes, ["CASH_DIFFERENCE"]);
    const refused = await call("cashier", "POST", date, "/submit", {});
    assert.equal(refused.status, 400);
    assert.equal(refused.json.code, "DISCREPANCY_REASON_REQUIRED");
    assert.equal((await call("restaurant", "PUT", date, "", { ...body(150865), discrepancyReason: "Counted one SAR shortage" })).status, 200);
    assert.equal((await call("restaurant", "POST", date, "/submit", {})).status, 200);
    frozen = await DailyCashClosing.findOne({ businessDate: date }).lean();
    assert.equal(frozen.snapshot.reconciliation.cashDifferenceHalala, -100);
    assert.equal(frozen.snapshot.discrepancyReason, "Counted one SAR shortage");
    assert.equal((await call("admin", "POST", date, "/approve", {})).status, 200);
    await PosInvoice.collection.insertOne({ number: "STG-G1-000004", idempotencyKey: "g1-synthetic-000004", channel: "restaurant",
      tender: { method: "cash" }, totals: { grossHalalas: 50, vatHalalas: 0 },
      businessDate: date, issuedAt: new Date("2026-11-08T10:00:00Z") });
    const approved = await call("cashier", "GET", date);
    assert.equal(approved.json.data.expectedTotals.expected.totalHalalas, 493805);
    assert.equal(approved.json.data.reconciliation.cashDifferenceHalala, -100);
    const accounting = await buildDailyReport({ date, includeDetails: false });
    assert.equal(accounting.closingVersion, "POS_V2");
    assert.equal(accounting.posClosingExpectedTotals.expected.totalHalalas, 493805);
    assert.equal(accounting.posSales.invoiceCount, 3,
      "accounting uses the frozen three-invoice snapshot, not the later fourth sale");
    assert.equal((await call("admin", "POST", date, "/return", { reason: "Cannot" })).status, 409);

    // Main@a4ca1bc parity regression: no POS/no subscriptions on two LEGACY days.
    // On the previous code, zero expected POS cash makes reconciliation +10000,
    // incorrectly requiring a reason despite a balanced manual legacy closing.
    const legacyBalanced = "2026-11-05";
    const legacyInput = (cash) => ({
      channels: { restaurantHalala: 10000, hungerstationHalala: 0, keetaHalala: 0, other: [] },
      collections: { cashHalala: cash, cardHalala: 0 },
      confirmedSubscriptionCount: null, discrepancyReason: "", notes: "",
    });
    let legacyResponse = await call("cashier", "PUT", legacyBalanced, "", legacyInput(10000));
    assert.equal(legacyResponse.status, 201);
    assert.equal(legacyResponse.json.data.closingVersion, "LEGACY_V1");
    assert.equal(legacyResponse.json.data.requiresReason, false, "balanced LEGACY must NOT use POS reconciliation");
    assert.deepEqual(legacyResponse.json.data.reasonCodes, []);
    legacyResponse = await call("cashier", "POST", legacyBalanced, "/submit", {});
    assert.equal(legacyResponse.status, 200, "balanced LEGACY submits without discrepancy reason");
    assert.equal(legacyResponse.json.data.snapshot, undefined, "GET does not expose raw snapshot");
    legacyResponse = await call("admin", "POST", legacyBalanced, "/return", { reason: "Synthetic legacy edit" });
    assert.equal(legacyResponse.status, 200, "same legacy date may be returned for revision");
    legacyResponse = await call("restaurant", "PUT", legacyBalanced, "", legacyInput(9900));
    assert.equal(legacyResponse.status, 200);
    assert.equal(legacyResponse.json.data.closingVersion, "LEGACY_V1");
    assert.equal(legacyResponse.json.data.requiresReason, true);
    assert.deepEqual(legacyResponse.json.data.reasonCodes, ["LEGACY_AMOUNT_DIFFERENCE"]);
    legacyResponse = await call("restaurant", "POST", legacyBalanced, "/submit", {});
    assert.equal(legacyResponse.status, 400);
    assert.equal(legacyResponse.json.code, "DISCREPANCY_REASON_REQUIRED");

    // Golden Legacy fixture remains without version; GET/approval cannot reclassify it.
    const legacy = "2026-11-07";
    const oldInputs = {
      channels: { restaurantHalala: 10000, hungerstationHalala: 2000, keetaHalala: 3000, other: [] },
      collections: { cashHalala: 10000, cardHalala: 0 },
      confirmedSubscriptionCount: null, discrepancyReason: "", notes: "",
    };
    const summary = calculateClosing(oldInputs.channels, oldInputs.collections,
      { count: 0, amountHalala: 0, cashHalala: 0, cardHalala: 0, moyasarHalala: 0, unknownHalala: 0 }, null);
    const owner = await DashboardUser.findOne({ role: "admin" });
    await DailyCashClosing.create({ businessDate: legacy, status: "approved",
      ...oldInputs, createdBy: owner._id, approvedBy: owner._id,
      snapshot: { ...oldInputs, summary,
        automatic: { count: 0, amountHalala: 0, cashHalala: 0, cardHalala: 0, moyasarHalala: 0, unknownHalala: 0 },
        expectedTotals: { expected: { cashHalalas: 0, networkHalalas: 0, appReceivableHalalas: 0, totalHalalas: 0 } },
        reconciliation: { cashDifferenceHalala: 0, networkDifferenceHalala: 0, localDifferenceHalala: 0 } },
    });
    const golden = await call("admin", "GET", legacy);
    assert.equal(golden.json.data.closingVersion, "LEGACY_V1");
    assert.deepEqual(golden.json.data.summary, summary);
    const inDb = await DailyCashClosing.collection.findOne({ businessDate: legacy });
    assert.equal(Object.hasOwn(inDb, "closingVersion"), false);
    // Golden accounting comparison for the exact same legacy day with the
    // feature setting present and absent; only generatedAt is volatile.
    const stable = (report) => {
      const copy = structuredClone(report);
      delete copy.generatedAt;
      return copy;
    };
    const reportWithSetting = stable(await buildDailyReport({ date: legacy, includeDetails: false }));
    assert.equal(reportWithSetting.posSales, null);
    await Setting.deleteOne({ key: "posClosingStartDate" }); // only disposable CI database
    const reportWithoutSetting = stable(await buildDailyReport({ date: legacy, includeDetails: false }));
    assert.deepEqual(reportWithSetting, reportWithoutSetting);
    assert.equal(await resolveClosingVersion(date, null), "LEGACY_V1");
    assert.equal(dashboardRoleHasPermission("cashier", ["admin"]), false);
  } finally {
    if (server) await server.close();
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect();
    }
  }
});
// Reproduces the 2026-12-28 production incident end to end: a LEGACY_V1 closing
// submitted for a day that then kept selling used to report nothing at all.
test("real rs0: a LEGACY_V1 closing reports the sales recorded after it was submitted", async () => {
  const uri = process.env.MONGO_URI_TEST || "";
  if (!/^mongodb:\/\/127\.0\.0\.1:27017\/basicdiet_pos_g1_ci_test\?replicaSet=rs0$/.test(uri)) {
    throw new Error("G1 refuses all non-disposable local replica databases");
  }
  const { getBusinessDateAt } = require("../src/services/pos/businessDaySetting");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  let server;
  try {
    await mongoose.connection.dropDatabase();
    const today = await getBusinessDateAt();
    const cashier = await DashboardUser.create({ email: "legacy-after@ci.invalid", name: "cashier",
      passwordHash: "not-a-production-credential", role: "cashier", isActive: true });
    const token = issueDashboardAccessToken(cashier);
    server = await start();
    const call = async (method, path, payload) => {
      const result = await fetch(server.base + "/api/dashboard/daily-closings/" + path, { method,
        headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
      return { status: result.status, json: await result.json() };
    };

    // The cashier saves and submits an all-zero manual closing minutes into the day.
    const zeroed = { channels: { restaurantHalala: 0, hungerstationHalala: 0, keetaHalala: 0, other: [] },
      collections: { cashHalala: 0, cardHalala: 0 }, confirmedSubscriptionCount: null,
      discrepancyReason: "اتقفلت بدري زي ما حصل يوم ٢٨", notes: "" };
    assert.equal((await call("PUT", today, zeroed)).status, 201);
    const draft = (await call("GET", today)).json.data;
    assert.equal(draft.closingVersion, "LEGACY_V1");
    assert.equal(draft.businessDayEnded, false);
    assert.ok(draft.reasonCodes.includes("BUSINESS_DAY_NOT_ENDED"));
    assert.equal((await call("POST", today + "/submit", {})).status, 200);

    // Then the restaurant keeps selling for the rest of the night.
    for (const [n, gross] of [[1, 10750], [2, 99450]]) {
      await PosInvoice.collection.insertOne({ number: "CI-LEGACY-" + n,
        idempotencyKey: "ci-legacy-after-" + n, channel: "restaurant", tender: { method: "cash" },
        totals: { grossHalalas: gross, vatHalalas: 0 }, businessDate: today, issuedAt: new Date() });
    }
    const after = (await call("GET", today)).json.data;
    assert.equal(after.status, "submitted");
    assert.equal(after.posAfterClosing.closingVersion, "LEGACY_V1");
    assert.equal(after.posAfterClosing.invoiceCount, 2);
    assert.equal(after.posAfterClosing.netHalalas, 110200);
  } finally {
    if (server) await server.close();
    await mongoose.connection.dropDatabase().catch(() => {});
    await mongoose.disconnect();
  }
});
test("D-099 real rs0: admin activation, channel names, blocked manual duplicates and sales after closing", async () => {
  const uri = process.env.MONGO_URI_TEST || "";
  if (!/^mongodb:\/\/127\.0\.0\.1:27017\/basicdiet_pos_g1_ci_test\?replicaSet=rs0$/.test(uri)) {
    throw new Error("G1 refuses all non-disposable local replica databases");
  }
  const PosCatalog = require("../src/models/PosCatalog");
  const { closingActivationState, activatePosClosing } = require("../src/services/pos/posClosingActivation");
  const { getBusinessDateAt } = require("../src/services/pos/businessDaySetting");
  const testOnly = { testOnly: true };
  const shift = (date, days) => new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  let server;
  try {
    await mongoose.connection.dropDatabase();
    const today = await getBusinessDateAt();
    const users = {}, tokens = {};
    for (const role of ["cashier", "admin"]) {
      users[role] = await DashboardUser.create({ email: role + "@d099-ci.invalid", name: role,
        passwordHash: "not-a-production-credential", role, isActive: true });
      tokens[role] = issueDashboardAccessToken(users[role]);
    }
    server = await start();
    const call = async (role, method, path, payload) => {
      const result = await fetch(server.base + "/api/dashboard/daily-closings/" + path, { method,
        headers: { Authorization: "Bearer " + tokens[role], "content-type": "application/json" },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
      return { status: result.status, json: await result.json() };
    };
    const sale = (n, channel, method, gross) => PosInvoice.collection.insertOne({ number: "STG-D099-" + n,
      idempotencyKey: "d099-synthetic-" + n, channel, tender: { method },
      totals: { grossHalalas: gross, vatHalalas: 0 }, businessDate: today, issuedAt: new Date() });

    assert.equal((await closingActivationState(today, testOnly)).code, "POS_CLOSING_NO_INVOICES");
    await sale(1, "restaurant", "cash", 5000);
    await sale(2, "jahez", "app_receivable", 2500);
    await PosCatalog.collection.insertOne({ _id: "pos-menu", revision: 1, publishedRevision: 1,
      published: { channels: [{ id: "restaurant", label: "المطعم" }, { id: "jahez", label: "جاهز" }], categories: [], products: [] } });

    // Outside Production/Staging the HTTP route itself must stay closed, but the
    // cashier must still be able to read *why* the cashier totals are not counted.
    const cashierActivation = (await call("cashier", "GET", today)).json.data.posActivation;
    assert.equal(cashierActivation.canActivate, false);
    assert.equal(cashierActivation.available, false);
    assert.equal(cashierActivation.code, "POS_CLOSING_POS_DISABLED");
    const adminActivation = (await call("admin", "GET", today)).json.data.posActivation;
    assert.equal(adminActivation.code, "POS_CLOSING_POS_DISABLED");
    assert.equal(adminActivation.canActivate, true);
    assert.equal((await call("cashier", "POST", today + "/activate-pos", {})).status, 403);
    assert.equal((await call("admin", "POST", today + "/activate-pos", {})).status, 409);

    assert.equal((await closingActivationState(shift(today, -1), testOnly)).code, "POS_CLOSING_NO_INVOICES");
    assert.equal((await closingActivationState(shift(today, 2), testOnly)).code, "POS_CLOSING_DATE_TOO_LATE");
    await assert.rejects(activatePosClosing({ startDate: today, actorId: users.cashier._id }, testOnly), { status: 403 });
    await DailyCashClosing.create({ businessDate: today, createdBy: users.admin._id });
    await assert.rejects(activatePosClosing({ startDate: today, actorId: users.admin._id }, testOnly),
      { status: 409, code: "POS_CLOSING_SAVED_CLOSING_EXISTS" });
    // A saved closing only blocks its own day and later ones already saved; the
    // next day is still a valid start date — that is the recovery path after an
    // accidental manual closing.
    assert.equal((await closingActivationState(shift(today, 1), testOnly)).available, true);
    await DailyCashClosing.deleteMany({});
    assert.equal(await resolveClosingVersion(today), "LEGACY_V1");
    assert.equal((await closingActivationState(today, testOnly)).available, true);
    await activatePosClosing({ startDate: today, actorId: users.admin._id }, testOnly);
    assert.equal(await resolveClosingVersion(shift(today, -1)), "LEGACY_V1");
    assert.equal(await resolveClosingVersion(today), "POS_V2");
    assert.equal(await ActivityLog.countDocuments({ action: "pos_closing_start_date_scheduled", byRole: "admin" }), 1);
    await assert.rejects(activatePosClosing({ startDate: today, actorId: users.admin._id }, testOnly),
      { code: "POS_CLOSING_ALREADY_SCHEDULED" });

    const view = (await call("cashier", "GET", today)).json.data;
    assert.equal(view.closingVersion, "POS_V2");
    assert.deepEqual(view.expectedTotals.pos.channels.map(row => [row.id, row.label, row.netHalalas]),
      [["restaurant", "المطعم", 5000], ["jahez", "جاهز", 2500]]);
    for (const name of ["جاهز", "Jahez", "هنجر", "كيتا"]) {
      const refused = await call("cashier", "PUT", today, { ...body(5000, 0),
        channels: { other: [{ name, reference: "X-1", amountHalala: 100 }] } });
      assert.equal(refused.json.code, "MANUAL_CHANNEL_RECORDED_IN_POS", name);
    }
    assert.equal((await call("cashier", "PUT", today, body(5000, 0))).status, 201);
    // `today` is the business day in progress: closing it early must be justified.
    const early = (await call("cashier", "GET", today)).json.data;
    assert.equal(early.businessDayEnded, false);
    assert.ok(early.reasonCodes.includes("BUSINESS_DAY_NOT_ENDED"), "an open day needs a reason");
    const refusedEarly = await call("cashier", "POST", today + "/submit", {});
    assert.equal(refusedEarly.status, 400);
    assert.equal(refusedEarly.json.code, "DISCREPANCY_REASON_REQUIRED");
    assert.equal((await call("cashier", "PUT", today,
      { ...body(5000, 0), discrepancyReason: "نهاية الوردية قبل آخر اليوم" })).status, 200);
    const submitted = await call("cashier", "POST", today + "/submit", {});
    assert.equal(submitted.status, 200);
    assert.equal(submitted.json.data.posAfterClosing, null);
    await sale(3, "restaurant", "cash", 1200);
    const later = (await call("admin", "GET", today)).json.data;
    assert.deepEqual(later.posAfterClosing, { invoiceCount: 1, refundCount: 0, netHalalas: 1200,
      subscriptionPaymentCount: 0, subscriptionHalalas: 0, closingVersion: "POS_V2" });
    assert.equal(later.expectedTotals.pos.invoiceCount, 2, "the frozen closing itself does not move");
    assert.equal(later.currentBusinessDate, today);
    // The page resolves which day to open from the server, not from the browser.
    const current = await call("cashier", "GET", "current-business-date");
    assert.equal(current.status, 200);
    assert.equal(current.json.data.businessDate, today);
    assert.equal(current.json.data.cutoff, "00:00");
    assert.equal(current.json.data.timezone, "Asia/Riyadh");
    assert.equal(new Date(current.json.data.end) - new Date(current.json.data.start), 86400000);
    // Changing the end of the business day stays closed outside Production/Staging.
    assert.equal((await call("cashier", "POST", "business-day-cutoff", { cutoff: "06:00" })).status, 403);
    assert.equal((await call("admin", "POST", "business-day-cutoff", { cutoff: "06:00" })).json.code,
      "POS_STAGING_ONLY");
  } finally {
    if (server) await server.close();
    await mongoose.connection.dropDatabase().catch(() => {});
    await mongoose.disconnect();
  }
});
