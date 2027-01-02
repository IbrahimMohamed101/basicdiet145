"use strict";
// D-101: sales log, reprint trail and old-invoice returns. Real rs0, synthetic data only.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const DashboardUser = require("../src/models/DashboardUser");
const PosCatalog = require("../src/models/PosCatalog");
const PosInvoice = require("../src/models/PosInvoice");
const PosOperation = require("../src/models/PosOperation");
const PosRefund = require("../src/models/PosRefund");
const { seedPosStagingCatalog, getCatalog } = require("../src/services/pos/catalogService");
const { issueStagingInvoice, recordStagingRefund, verifiedActor } = require("../src/services/pos/financialLedgerService");
const { expectedTotals } = require("../src/services/pos/expectedTotals");
const { dayMoneyMovements } = require("../src/services/pos/dayMoneyMovements");
const { listSales, listRefunds, saleTimeline, recordReprint } = require("../src/services/pos/salesHistoryService");

const opts = { testOnly: true };
let counter = 0;
const key = () => "history-test-idempotency-" + String(counter += 1).padStart(6, "0");
const code = expected => error => { assert.equal(error.code, expected, error.message); return true; };

test("D-101: the sales log finds, summarizes, reprints and returns any invoice", async (t) => {
  const uri = process.env.MONGO_URI_TEST;
  if (process.env.NODE_ENV !== "test" || !uri?.includes("127.0.0.1") || !uri.includes("_ci_test")) {
    throw new Error("Only an explicit isolated local replica-set CI database is permitted.");
  }
  await mongoose.connect(uri, { autoIndex: true, serverSelectionTimeoutMS: 8000 });
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  await mongoose.connection.dropDatabase();
  await PosCatalog.createIndexes();
  await seedPosStagingCatalog();
  const login = async (name, role) => {
    const user = await DashboardUser.create({ email: `${name}@pos-staging.invalid`,
      passwordHash: "test-hash-not-a-real-credential", role, name, isActive: true });
    return { dashboardUserId: String(user._id), dashboardUserRole: role };
  };
  const cashier = await login("cashier-one", "cashier");
  const manager = await login("manager", "admin");
  const revision = (await getCatalog()).publishedRevision;
  const sell = async (quantity, extra = {}, who = cashier) => (await issueStagingInvoice(who, {
    revision, channel: "restaurant", serviceMode: "restaurant",
    items: [{ productId: "water", variantId: "bottle", quantity, addons: [] }],
    tender: { method: "cash", receivedHalalas: 1_000_000 }, ...extra }, key(), opts)).invoice;
  const giveBack = (who, invoice, quantity, method = "cash") => recordStagingRefund(who, {
    invoiceId: String(invoice._id), reason: "الطلب غلط", method,
    lines: [{ lineId: "i0", quantity }] }, key(), opts).then(r => r.refund);

  const cash = await sell(2);
  const network = await sell(1, { tender: { method: "network" } });
  const split = await sell(3, { tender: { method: "split", networkHalalas: 100, receivedHalalas: 1_000_000 } }, manager);
  const app = await sell(1, { channel: "keeta", serviceMode: undefined, tender: undefined,
    appPaymentStatus: "paid", externalOrderNumber: "K-7781" });
  const old = await sell(4);
  // Production documents are immutable; the raw collection moves this one into the past.
  await PosInvoice.collection.updateOne({ _id: old._id },
    { $set: { businessDate: "2026-01-05", issuedAt: new Date("2026-01-05T10:00:00Z") } });
  const today = cash.businessDate;
  const numbers = result => result.items.map(row => row.number).sort();
  const log = (query = {}, role = "cashier") => listSales(query, role);

  await t.test("opens on today's business date and leaves internal keys out", async () => {
    const result = await log();
    assert.deepEqual(numbers(result), [cash, network, split, app].map(i => i.number).sort());
    assert.equal(result.range.from, today);
    assert.equal(result.currentBusinessDate, today);
    assert.ok(result.items.every(row => !("idempotencyKey" in row) && !("payloadHash" in row)));
    assert.ok(result.items.every(row => row.refundStatus === "none" && row.refundedHalalas === 0));
  });
  await t.test("splits money by how it was paid and matches the closing", async () => {
    const { summary } = await log();
    const closing = await expectedTotals(today);
    assert.equal(summary.invoiceCount, closing.pos.invoiceCount);
    assert.equal(summary.grossHalalas, closing.pos.grossHalalas);
    assert.equal(summary.cashHalalas, closing.pos.restaurantCashHalalas);
    assert.equal(summary.networkHalalas, closing.pos.restaurantNetworkHalalas);
    assert.equal(summary.appHalalas, closing.pos.appReceivableHalalas);
  });
  await t.test("a number finds its invoice on any day, however it is typed", async () => {
    const sequence = String(old.sequence);
    for (const q of [old.number, old.number.toLowerCase(), sequence, ` ${sequence} `,
      sequence.replace(/\d/g, d => "٠١٢٣٤٥٦٧٨٩"[d])]) {
      const result = await log({ q });
      assert.deepEqual(numbers(result), [old.number], q);
      assert.equal(result.range.allDates, true);
    }
    assert.deepEqual(numbers(await log({ q: "k-7781" })), [app.number]);
    assert.deepEqual(numbers(await log({ q: "778" })), [app.number]);
    assert.deepEqual(numbers(await log({ q: "1" })), [cash.number]);
    assert.deepEqual(numbers(await log({ q: "(.*" })), []);
  });
  await t.test("names and items search only the chosen days", async () => {
    assert.deepEqual(numbers(await log({ q: "manager" })), [split.number]);
    assert.equal((await log({ q: cash.lines[0].name })).items.length, 4);
    assert.deepEqual(numbers(await log({ from: "2026-01-01", to: "2026-01-31" })), [old.number]);
  });
  await t.test("filters and pages", async () => {
    assert.deepEqual(numbers(await log({ channel: "keeta" })), [app.number]);
    assert.deepEqual(numbers(await log({ payment: "split" })), [split.number]);
    const pages = await Promise.all([1, 2, 3].map(page => log({ page, limit: 2 })));
    assert.deepEqual(pages.map(p => p.items.length), [2, 2, 0]);
    assert.equal(new Set(pages.flatMap(numbers)).size, 4);
    assert.deepEqual(pages[0].pagination, { page: 1, limit: 2, total: 4, pages: 2 });
    for (const bad of [{ page: "0" }, { page: "x" }, { from: "2026-02-31" }, { from: "2026-02-02", to: "2026-02-01" },
      { from: "2020-01-01", to: "2026-01-01" }, { payment: "gold" }, { refund: "maybe" }]) {
      await assert.rejects(log(bad), code("POS_HISTORY_INVALID"), JSON.stringify(bad));
    }
    // Query operators from the URL are never passed to Mongo.
    assert.equal((await log({ channel: { $ne: "x" } })).items.length, 4);
  });
  await t.test("a cashier returns today's sale but not an earlier day's; the manager can", async () => {
    await assert.rejects(giveBack(cashier, old, 1), code("POS_REFUND_MANAGER_ONLY"));
    assert.equal(await PosRefund.countDocuments({ invoiceId: old._id }), 0);
    assert.equal(await PosOperation.countDocuments({ status: "pending" }), 0);
    await giveBack(cashier, cash, 1);
    const note = await giveBack(manager, old, 4);
    // The money goes back today, so the approved closing of the old day never moves.
    assert.equal(note.businessDate, today);
    assert.equal((await expectedTotals("2026-01-05")).pos.refundCount, 0);
    assert.equal((await log()).refundScope, "same_day");
    assert.equal((await log({}, "admin")).refundScope, "any_day");
  });
  await t.test("the log shows how much of each invoice came back", async () => {
    const partial = (await log({ refund: "partial" })).items;
    assert.deepEqual(partial.map(row => row.number), [cash.number]);
    assert.equal(partial[0].refundedHalalas, cash.totals.grossHalalas / 2);
    const january = { from: "2026-01-05", to: "2026-01-05" };
    assert.deepEqual(numbers(await log({ ...january, refund: "full" })), [old.number]);
    assert.equal((await log(january)).summary.netHalalas, 0);
    assert.equal((await log({ refund: "none" })).items.length, 3);
    assert.equal((await log({ refund: "any" })).items.length, 1);
  });
  await t.test("credit notes list by the day the money went back and lead to their invoice", async () => {
    const result = await listRefunds({});
    assert.equal(result.summary.refundCount, 2);
    assert.equal(result.summary.grossHalalas, (await expectedTotals(today)).pos.refundsHalalas);
    const note = result.items.find(row => row.invoiceNumber === old.number);
    assert.deepEqual(numbers(await log({ q: note.number })), [old.number]);
    assert.deepEqual(numbers(await log({ q: "STG-R-999999" })), []);
  });
  await t.test("D-102: the day's movements add up to the closing's cash and network", async () => {
    const { rows, totals } = await dayMoneyMovements(today);
    const { expected } = await expectedTotals(today);
    assert.deepEqual(totals, { cashHalalas: expected.cashHalalas, networkHalalas: expected.networkHalalas });
    assert.deepEqual(rows.map(row => row.number).slice(0, 4), [cash, network, split, app].map(i => i.number));
    assert.equal(rows.filter(row => row.kind === "refund").length, 2);
    assert.equal(rows[0].employee, "cashier-one");
    assert.deepEqual((await dayMoneyMovements("2026-01-04")).rows, []);
  });
  await t.test("every reprint is on the invoice's record", async () => {
    const actor = await verifiedActor(cashier);
    const before = await PosInvoice.findById(old._id).lean();
    await recordReprint("sale", String(old._id), actor);
    const { refunds } = await saleTimeline(String(old._id));
    await recordReprint("refund", String(refunds[0]._id), actor);
    const { events } = await saleTimeline(String(old._id));
    assert.deepEqual(events.map(e => e.event), ["POS_SALE_ISSUED", "POS_REFUND_RECORDED",
      "POS_RECEIPT_REPRINTED", "POS_RECEIPT_REPRINTED"]);
    assert.equal(events[2].actor.name, "cashier-one");
    assert.equal(events[3].details.number, refunds[0].number);
    assert.deepEqual(await PosInvoice.findById(old._id).lean(), before);
    await assert.rejects(recordReprint("sale", "nope", actor), code("POS_HISTORY_INVALID"));
    await assert.rejects(saleTimeline(String(new mongoose.Types.ObjectId())), code("POS_INVOICE_NOT_FOUND"));
  });
});
