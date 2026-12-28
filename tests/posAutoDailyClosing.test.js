"use strict";

// The closing is produced by the server at the end of the business day and
// reports every riyal the day took, split by how it arrived: cash and network
// at the counter, Moyasar through the gateway, plus what the delivery apps owe.
// Nothing in it is typed by a cashier.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { summarizeExpectedTotals } = require("../src/services/pos/expectedTotals");
const { receiptFromTotals } = require("../src/services/dashboard/dailyCashClosingService");
const { autoInputs, previousDate } = require("../src/services/dashboard/autoDailyClosingService");

const totalsFor = (overrides = {}) => summarizeExpectedTotals({
  businessDate: "2026-12-28", invoices: [], refunds: [], relatedInvoices: [], payments: [],
  ...overrides,
});
const cashInvoice = (id, gross) => ({ _id: id, channel: "restaurant",
  tender: { method: "cash" }, totals: { grossHalalas: gross, vatHalalas: 0 } });
const networkInvoice = (id, gross) => ({ _id: id, channel: "restaurant",
  tender: { method: "network" }, totals: { grossHalalas: gross, vatHalalas: 0 } });
const appInvoice = (id, channel, gross) => ({ _id: id, channel,
  tender: { method: "app_receivable" }, totals: { grossHalalas: gross, vatHalalas: 0 } });

test("gateway money is reported beside cash and network, never inside them", () => {
  const totals = totalsFor({
    invoices: [cashInvoice("c1", 11250), networkInvoice("n1", 112100)],
    onlinePayments: [
      { _id: "m1", amount: 81365, type: "subscription_activation" },
      { _id: "m2", amount: 81365, type: "subscription_activation" },
    ],
  });
  // Moyasar never passes the drawer or the terminal.
  assert.equal(totals.expected.cashHalalas, 11250);
  assert.equal(totals.expected.networkHalalas, 112100);
  assert.equal(totals.online.paymentCount, 2);
  assert.equal(totals.online.moyasarHalalas, 162730);
  assert.deepEqual(totals.online.byTypeHalalas, { subscription_activation: 162730 });
  // The counter basis stays exactly what it was before the gateway bucket…
  assert.equal(totals.expected.totalHalalas, 123350);
  // …and the day's real intake adds the gateway on top of it.
  assert.equal(totals.expected.moyasarHalalas, 162730);
  assert.equal(totals.expected.grandTotalHalalas, 286080);
});

test("a day with no gateway payments reports zero, not a missing bucket", () => {
  const totals = totalsFor({ invoices: [cashInvoice("c1", 5000)] });
  assert.equal(totals.online.paymentCount, 0);
  assert.equal(totals.online.moyasarHalalas, 0);
  assert.equal(totals.expected.moyasarHalalas, 0);
  assert.equal(totals.expected.grandTotalHalalas, totals.expected.totalHalalas);
});

test("the real 2026-12-28 production day reconciles to its full intake", () => {
  // Recorded on production: 41 cashier invoices worth 166,600 halalas
  // (112.50 cash, 1,121.00 network, 432.50 owed by the apps) and two Moyasar
  // subscription payments worth 162,730 halalas. The submitted closing of that
  // day reported zero for all of it.
  const totals = totalsFor({
    invoices: [
      cashInvoice("cash", 11250),
      networkInvoice("network", 112100),
      appInvoice("apps", "hungerstation", 43250),
    ],
    onlinePayments: [{ _id: "m1", amount: 162730, type: "subscription_activation" }],
  });
  assert.equal(totals.expected.cashHalalas, 11250);
  assert.equal(totals.expected.networkHalalas, 112100);
  assert.equal(totals.expected.appReceivableHalalas, 43250);
  assert.equal(totals.expected.totalHalalas, 166600);
  assert.equal(totals.expected.moyasarHalalas, 162730);
  assert.equal(totals.expected.grandTotalHalalas, 329330);
});

test("the real 2026-12-27 production night reconciles to its full intake", () => {
  // 72 invoices worth 282,000 halalas, three dashboard Visa subscription
  // payments worth 142,635, and two Moyasar payments worth 309,440.
  const totals = totalsFor({
    invoices: [
      cashInvoice("cash", 12900),
      networkInvoice("network", 172600),
      appInvoice("apps", "keeta", 96500),
    ],
    payments: [{ _id: "p1", amount: 142635, source: "dashboard_subscription_visa" }],
    onlinePayments: [{ _id: "m1", amount: 309440, type: "subscription_activation" }],
  });
  assert.equal(totals.expected.networkHalalas, 315235);
  assert.equal(totals.expected.totalHalalas, 424635);
  assert.equal(totals.expected.grandTotalHalalas, 734075);
});

test("the receipt splits the day by how the money arrived", () => {
  const money = receiptFromTotals({
    expected: { cashHalalas: 11250, networkHalalas: 112100, appReceivableHalalas: 43250,
      totalHalalas: 166600, moyasarHalalas: 162730, grandTotalHalalas: 329330 },
  }, { moyasarHalala: 0 });
  assert.deepEqual(money, {
    cashHalala: 11250, networkHalala: 112100, moyasarHalala: 162730,
    appReceivableHalala: 43250, counterTotalHalala: 166600, grandTotalHalala: 329330,
  });
});

test("reprinting an older snapshot still shows its gateway money", () => {
  // Snapshots frozen before the gateway bucket existed carry no
  // `expected.moyasarHalalas`; the subscription summary has always classified it.
  const money = receiptFromTotals({
    expected: { cashHalalas: 1000, networkHalalas: 2000, appReceivableHalalas: 0,
      totalHalalas: 3000 },
  }, { moyasarHalala: 4500 });
  assert.equal(money.moyasarHalala, 4500);
  assert.equal(money.counterTotalHalala, 3000);
  assert.equal(money.grandTotalHalala, 7500);
});

test("an auto closing records the server figures, so its differences are zero", () => {
  const totals = totalsFor({
    invoices: [cashInvoice("c1", 11250), networkInvoice("n1", 112100)],
  });
  const inputs = autoInputs(totals, []);
  // Nobody counted a drawer, so the recorded amounts ARE the server amounts.
  assert.equal(inputs.collections.cashHalala, totals.expected.cashHalalas);
  assert.equal(inputs.collections.cardHalala, totals.expected.networkHalalas);
  // And no manual channel total is invented on top of the invoices.
  assert.deepEqual(inputs.channels,
    { restaurantHalala: 0, hungerstationHalala: 0, keetaHalala: 0, other: [] });
  assert.equal(inputs.confirmedSubscriptionCount, null);
  assert.equal(inputs.discrepancyReason, "");
  assert.match(inputs.notes, /تقفيلة تلقائية/u);
});

test("server review notes are carried into the auto closing's reason text", () => {
  const inputs = autoInputs(totalsFor(), ["SUBSCRIPTION_REFUNDS", "SUBSCRIPTION_PAYMENTS_REVIEW"]);
  assert.match(inputs.discrepancyReason, /SUBSCRIPTION_REFUNDS، SUBSCRIPTION_PAYMENTS_REVIEW/u);
});

test("the day that just ended is the one before the current business date", () => {
  assert.equal(previousDate("2026-12-29"), "2026-12-28");
  assert.equal(previousDate("2027-01-01"), "2026-12-31");
  assert.equal(previousDate("2028-03-01"), "2028-02-29");
  assert.throws(() => previousDate("2026-13-01"), /businessDate/u);
});
