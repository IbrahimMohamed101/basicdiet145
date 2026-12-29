"use strict";
process.env.NODE_ENV = "test";
process.env.DASHBOARD_JWT_SECRET = "auto-closing-local-disposable-ci-secret";

// End of the business day, the server closes it by itself: it reads the
// invoices and payments of that day, writes the closing, and the printed
// receipt shows cash, network and Moyasar separately. A day somebody already
// signed off on is never rewritten.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const DashboardUser = require("../src/models/DashboardUser");
const DailyCashClosing = require("../src/models/DailyCashClosing");
const PosInvoice = require("../src/models/PosInvoice");
const Payment = require("../src/models/Payment");
const Setting = require("../src/models/Setting");
const { issueDashboardAccessToken } = require("../src/services/dashboardTokenService");
const { runAutoDailyClosing, businessDateToClose } =
  require("../src/services/dashboard/autoDailyClosingService");
const router = require("../src/routes/dashboardDailyCashClosings");

const DAY = "2026-12-28";
// One minute after the day's 00:00 Riyadh cutoff, which is 21:00 UTC the
// evening before in Riyadh terms: the day ends at 2026-12-29T00:00+03:00.
const JUST_AFTER_MIDNIGHT = new Date("2026-12-28T21:01:00.000Z");

async function connect() {
  const uri = process.env.MONGO_URI_TEST || "";
  if (process.env.NODE_ENV !== "test"
    || !/^mongodb:\/\/127\.0\.0\.1:27017\/basicdiet_pos_auto_closing_ci_test\?replicaSet=rs0$/.test(uri)) {
    throw new Error("Automatic closing refuses all non-disposable local replica databases");
  }
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.equal(hello.setName, "rs0");
  await mongoose.connection.dropDatabase();
}

async function seedDay() {
  // Purely synthetic figures that mirror the real 2026-12-28 production day.
  await PosInvoice.collection.insertMany([
    { number: "AUTO-000001", idempotencyKey: "auto-synthetic-1", channel: "restaurant",
      tender: { method: "cash" }, totals: { grossHalalas: 11250, vatHalalas: 0 },
      businessDate: DAY, issuedAt: new Date("2026-12-28T10:00:00Z") },
    { number: "AUTO-000002", idempotencyKey: "auto-synthetic-2", channel: "restaurant",
      tender: { method: "network" }, totals: { grossHalalas: 112100, vatHalalas: 0 },
      businessDate: DAY, issuedAt: new Date("2026-12-28T11:00:00Z") },
    { number: "AUTO-000003", idempotencyKey: "auto-synthetic-3", channel: "hungerstation",
      tender: { method: "app_receivable" }, totals: { grossHalalas: 43250, vatHalalas: 0 },
      businessDate: DAY, issuedAt: new Date("2026-12-28T12:00:00Z") },
  ]);
  await Payment.collection.insertMany([
    { provider: "moyasar", type: "subscription_activation", status: "paid", amount: 162730,
      currency: "SAR", source: "mobile_app_subscription", paidAt: new Date("2026-12-28T13:00:00Z") },
    // Not collected: must not reach the closing.
    { provider: "moyasar", type: "subscription_activation", status: "initiated", amount: 56015,
      currency: "SAR", source: "mobile_app_subscription", paidAt: new Date("2026-12-28T14:00:00Z") },
  ]);
}

// The activation itself is covered by the G1 suite; here it is only the
// precondition, so the effective-dated policy is seeded directly.
async function activate(startDate) {
  await Setting.create({ key: "posClosingStartDate",
    value: { baselineStartDate: startDate, changes: [] } });
  return DashboardUser.create({ email: "admin@auto-closing-ci.invalid",
    name: "admin", passwordHash: "not-a-production-credential", role: "admin", isActive: true });
}

test("real rs0: the server closes the day by itself and prints what it took", async () => {
  await connect();
  let server;
  try {
    const admin = await activate(DAY);
    await seedDay();

    // Mid-evening, the day is still open and must not be closed.
    const evening = new Date("2026-12-28T18:00:00.000Z"); // 21:00 Riyadh
    const early = await runAutoDailyClosing({ now: evening, businessDate: DAY });
    assert.equal(early.closed, false);
    assert.equal(early.skipped, "BUSINESS_DAY_NOT_ENDED");
    // And on its own the job targets the day that already ended, not this one.
    assert.equal(await businessDateToClose(evening), "2026-12-27");
    assert.equal(await DailyCashClosing.countDocuments({}), 0);

    assert.equal(await businessDateToClose(JUST_AFTER_MIDNIGHT), DAY);
    const result = await runAutoDailyClosing({ now: JUST_AFTER_MIDNIGHT });
    assert.equal(result.closed, true);
    assert.equal(result.businessDate, DAY);
    assert.equal(result.closingVersion, "POS_V2");
    assert.equal(result.cashHalala, 11250);
    assert.equal(result.networkHalala, 112100);
    assert.equal(result.moyasarHalala, 162730);
    assert.equal(result.appReceivableHalala, 43250);
    assert.equal(result.grandTotalHalala, 329330);
    assert.equal(result.invoiceCount, 3);

    const stored = await DailyCashClosing.findOne({ businessDate: DAY }).lean();
    assert.equal(stored.status, "submitted");
    assert.equal(stored.generatedBy, "system");
    assert.equal(stored.closingVersion, "POS_V2");
    assert.equal(stored.snapshot.automaticClosing, true);
    // No counted drawer, so no invented shortage.
    assert.equal(stored.snapshot.differences.cashDifferenceHalala, 0);
    assert.equal(stored.snapshot.differences.networkDifferenceHalala, 0);
    assert.equal(stored.history.at(-1).action, "auto_close");
    assert.equal(stored.history.at(-1).actor, undefined);

    // Running again the same night changes nothing: it is a record now.
    const again = await runAutoDailyClosing({ now: JUST_AFTER_MIDNIGHT });
    assert.equal(again.closed, false);
    assert.equal(again.skipped, "ALREADY_CLOSED");
    assert.equal(again.status, "submitted");
    assert.equal(await DailyCashClosing.countDocuments({}), 1);

    // The printed sheet shows how the money arrived.
    const app = express();
    app.use(express.json());
    app.use("/api/dashboard/daily-closings", router);
    server = await new Promise(resolve => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const base = "http://127.0.0.1:" + server.address().port;
    const token = issueDashboardAccessToken(admin);
    const response = await fetch(`${base}/api/dashboard/daily-closings/${DAY}/receipt`,
      { headers: { Authorization: "Bearer " + token } });
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.businessDate, DAY);
    assert.equal(data.generatedBy, "system");
    assert.equal(data.automatic, true);
    assert.equal(data.frozen, true);
    assert.deepEqual(data.money, {
      cashHalala: 11250, networkHalala: 112100, moyasarHalala: 162730,
      appReceivableHalala: 43250, counterTotalHalala: 166600, grandTotalHalala: 329330,
    });
    assert.equal(data.pos.invoiceCount, 3);
    assert.equal(data.online.paymentCount, 1);
    assert.equal(data.online.moyasarHalalas, 162730);
    assert.equal(data.period.cutoff, "00:00");
    assert.equal(data.afterClosing, null);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect();
    }
  }
});

test("real rs0: a closing somebody already submitted is never rewritten", async () => {
  await connect();
  try {
    const admin = await activate(DAY);
    await seedDay();
    // The all-zero LEGACY_V1 closing of the real incident.
    await DailyCashClosing.create({
      businessDate: DAY, status: "submitted", closingVersion: "LEGACY_V1",
      calculationMode: "legacy_calculate_closing",
      channels: { restaurantHalala: 0, hungerstationHalala: 0, keetaHalala: 0, other: [] },
      collections: { cashHalala: 0, cardHalala: 0 },
      snapshot: { closingVersion: "LEGACY_V1",
        expectedTotals: { pos: { invoiceCount: 0, refundCount: 0, netHalalas: 0 },
          subscriptions: { paymentCount: 0, cashHalalas: 0, visaHalalas: 0 },
          expected: { totalHalalas: 0 } } },
      createdBy: admin._id, submittedBy: admin._id, submittedAt: new Date(),
      history: [{ actor: admin._id, action: "submit" }],
    });

    const result = await runAutoDailyClosing({ now: JUST_AFTER_MIDNIGHT });
    assert.equal(result.closed, false);
    assert.equal(result.skipped, "ALREADY_CLOSED");
    const stored = await DailyCashClosing.findOne({ businessDate: DAY }).lean();
    assert.equal(stored.closingVersion, "LEGACY_V1");
    assert.equal(stored.generatedBy, "cashier");
    assert.equal(stored.snapshot.expectedTotals.expected.totalHalalas, 0);
  } finally {
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect();
    }
  }
});

test("real rs0: a draft the cashier left open is completed, not duplicated", async () => {
  await connect();
  try {
    const admin = await activate(DAY);
    await seedDay();
    await DailyCashClosing.create({
      businessDate: DAY, status: "draft", closingVersion: "POS_V2",
      calculationMode: "pos_expected_totals",
      channels: { restaurantHalala: 0, hungerstationHalala: 0, keetaHalala: 0, other: [] },
      collections: { cashHalala: 999, cardHalala: 999 },
      createdBy: admin._id, history: [{ actor: admin._id, action: "create" }],
    });

    const result = await runAutoDailyClosing({ now: JUST_AFTER_MIDNIGHT });
    assert.equal(result.closed, true);
    assert.equal(await DailyCashClosing.countDocuments({}), 1);
    const stored = await DailyCashClosing.findOne({ businessDate: DAY }).lean();
    assert.equal(stored.status, "submitted");
    // The cashier's half-typed guess is replaced by what the day actually took.
    assert.equal(stored.collections.cashHalala, 11250);
    assert.equal(stored.collections.cardHalala, 112100);
    assert.equal(stored.history.map(entry => entry.action).join(","), "create,auto_close");
  } finally {
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect();
    }
  }
});

test("real rs0: without activation the job closes nothing at all", async () => {
  await connect();
  try {
    await seedDay();
    const result = await runAutoDailyClosing({ now: JUST_AFTER_MIDNIGHT });
    assert.equal(result.closed, false);
    assert.equal(result.skipped, "POS_CLOSING_NOT_ACTIVATED");
    assert.equal(await DailyCashClosing.countDocuments({}), 0);
  } finally {
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect();
    }
  }
});

// Recovery runs against the real clock, so this covers a day that has genuinely
// ended and one that genuinely has not, whenever the suite happens to run.
const PAST_DAY = "2026-01-15";
const futureDate = () =>
  new Date(Date.now() + 3 * 3600000 + 2 * 86400000).toISOString().slice(0, 10);

test("real rs0: an admin can close a day the scheduler missed, and only that", async () => {
  await connect();
  let server;
  try {
    const admin = await activate(PAST_DAY);
    await PosInvoice.collection.insertMany([
      { number: "AUTO-100001", idempotencyKey: "auto-past-1", channel: "restaurant",
        tender: { method: "cash" }, totals: { grossHalalas: 11250, vatHalalas: 0 },
        businessDate: PAST_DAY, issuedAt: new Date(`${PAST_DAY}T10:00:00Z`) },
      { number: "AUTO-100002", idempotencyKey: "auto-past-2", channel: "restaurant",
        tender: { method: "network" }, totals: { grossHalalas: 112100, vatHalalas: 0 },
        businessDate: PAST_DAY, issuedAt: new Date(`${PAST_DAY}T11:00:00Z`) },
    ]);
    await Payment.collection.insertOne({ provider: "moyasar",
      type: "subscription_activation", status: "paid", amount: 162730, currency: "SAR",
      source: "mobile_app_subscription", paidAt: new Date(`${PAST_DAY}T13:00:00Z`) });
    const cashier = await DashboardUser.create({ email: "cashier@auto-closing-ci.invalid",
      name: "cashier", passwordHash: "not-a-production-credential",
      role: "cashier", isActive: true });

    const app = express();
    app.use(express.json());
    app.use("/api/dashboard/daily-closings", router);
    server = await new Promise(resolve => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const base = "http://127.0.0.1:" + server.address().port;
    const close = (date, user) => fetch(`${base}/api/dashboard/daily-closings/${date}/auto-close`,
      { method: "POST", headers: { Authorization: "Bearer " + issueDashboardAccessToken(user),
        "Content-Type": "application/json" }, body: "{}" });

    // Recovery is an admin action, never a cashier's.
    assert.equal((await close(PAST_DAY, cashier)).status, 403);
    assert.equal(await DailyCashClosing.countDocuments({}), 0);

    const response = await close(PAST_DAY, admin);
    assert.equal(response.status, 200);
    const { data } = await response.json();
    assert.equal(data.status, "submitted");
    assert.equal(data.generatedBy, "system");
    assert.equal(data.automaticClosing, true);
    assert.equal(data.expectedTotals.expected.cashHalalas, 11250);
    assert.equal(data.expectedTotals.expected.networkHalalas, 112100);
    assert.equal(data.expectedTotals.expected.moyasarHalalas, 162730);
    // Cash + network + gateway; this day has nothing owed by the apps.
    assert.equal(data.expectedTotals.expected.appReceivableHalalas, 0);
    assert.equal(data.expectedTotals.expected.grandTotalHalalas, 286080);

    // Asking twice does not rewrite the record it just produced.
    const again = await close(PAST_DAY, admin);
    assert.equal(again.status, 409);
    assert.equal((await again.json()).code, "ALREADY_CLOSED");
    assert.equal(await DailyCashClosing.countDocuments({}), 1);

    // A day that has not ended yet is refused outright.
    const future = await close(futureDate(), admin);
    assert.equal(future.status, 409);
    assert.equal((await future.json()).code, "BUSINESS_DAY_NOT_ENDED");
    assert.equal(await DailyCashClosing.countDocuments({}), 1);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect();
    }
  }
});

test("real rs0: the start date skips days a saved closing already covers", async () => {
  await connect();
  try {
    const { selfActivationStartDate } =
      require("../src/services/dashboard/autoDailyClosingService");
    assert.equal(await selfActivationStartDate(), null, "no invoices, nothing to activate");

    await PosInvoice.collection.insertMany([
      { number: "AUTO-200001", idempotencyKey: "auto-span-1", channel: "restaurant",
        tender: { method: "cash" }, totals: { grossHalalas: 100, vatHalalas: 0 },
        businessDate: "2026-12-26", issuedAt: new Date("2026-12-26T10:00:00Z") },
      { number: "AUTO-200002", idempotencyKey: "auto-span-2", channel: "restaurant",
        tender: { method: "cash" }, totals: { grossHalalas: 100, vatHalalas: 0 },
        businessDate: "2026-12-28", issuedAt: new Date("2026-12-28T10:00:00Z") },
    ]);
    // Nothing saved: the server can own every day the cashier ever recorded.
    assert.equal(await selfActivationStartDate(), "2026-12-26");

    // A hand-entered day is never reclassified, so it starts after the latest one.
    const admin = await DashboardUser.findOne({ role: "admin" })
      ?? await DashboardUser.create({ email: "admin2@auto-closing-ci.invalid", name: "admin",
        passwordHash: "not-a-production-credential", role: "admin", isActive: true });
    await DailyCashClosing.create({
      businessDate: "2026-12-27", status: "submitted", closingVersion: "LEGACY_V1",
      calculationMode: "legacy_calculate_closing",
      channels: { restaurantHalala: 5000, hungerstationHalala: 0, keetaHalala: 0, other: [] },
      collections: { cashHalala: 5000, cardHalala: 0 },
      snapshot: { closingVersion: "LEGACY_V1" },
      createdBy: admin._id, history: [{ actor: admin._id, action: "submit" }],
    });
    assert.equal(await selfActivationStartDate(), "2026-12-28");
  } finally {
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect();
    }
  }
});

test("real rs0: a day with sales refuses a hand-saved all-zero closing", async () => {
  await connect();
  let server;
  try {
    const admin = await activate(PAST_DAY);
    const cashier = await DashboardUser.create({ email: "cashier2@auto-closing-ci.invalid",
      name: "cashier", passwordHash: "not-a-production-credential",
      role: "cashier", isActive: true });
    await PosInvoice.collection.insertOne({ number: "AUTO-300001",
      idempotencyKey: "auto-manual-block", channel: "restaurant", tender: { method: "cash" },
      totals: { grossHalalas: 11250, vatHalalas: 0 }, businessDate: PAST_DAY,
      issuedAt: new Date(`${PAST_DAY}T10:00:00Z`) });

    const app = express();
    app.use(express.json());
    app.use("/api/dashboard/daily-closings", router);
    server = await new Promise(resolve => {
      const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
    });
    const base = "http://127.0.0.1:" + server.address().port;

    // This is the exact request that produced the all-zero closings twice.
    const response = await fetch(`${base}/api/dashboard/daily-closings/${PAST_DAY}`, {
      method: "PUT",
      headers: { Authorization: "Bearer " + issueDashboardAccessToken(cashier),
        "Content-Type": "application/json" },
      body: JSON.stringify({ channels: { other: [] },
        collections: { cashHalala: 0, cardHalala: 0 },
        confirmedSubscriptionCount: null, discrepancyReason: "", notes: "" }),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "ZERO_CLOSING_ON_A_DAY_WITH_SALES");
    assert.equal(await DailyCashClosing.countDocuments({}), 0);

    // Confirming the day's real figures by hand is still allowed, and is still
    // editable afterwards: only the all-zero shape is refused.
    const honest = await fetch(`${base}/api/dashboard/daily-closings/${PAST_DAY}`, {
      method: "PUT",
      headers: { Authorization: "Bearer " + issueDashboardAccessToken(cashier),
        "Content-Type": "application/json" },
      body: JSON.stringify({ channels: { other: [] },
        collections: { cashHalala: 11250, cardHalala: 0 },
        confirmedSubscriptionCount: null, discrepancyReason: "", notes: "" }),
    });
    assert.equal(honest.status, 201);
    await DailyCashClosing.deleteMany({});

    // The server still closes it, with the day's real money.
    const closed = await fetch(`${base}/api/dashboard/daily-closings/${PAST_DAY}/auto-close`,
      { method: "POST", headers: { Authorization: "Bearer " + issueDashboardAccessToken(admin),
        "Content-Type": "application/json" }, body: "{}" });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json()).data.collections.cashHalala, 11250);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState) {
      await mongoose.connection.dropDatabase().catch(() => {});
      await mongoose.disconnect();
    }
  }
});
