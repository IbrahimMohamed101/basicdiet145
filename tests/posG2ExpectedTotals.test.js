"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { businessDateAt, boundsForBusinessDate } = require("../src/services/pos/businessDate");
const { summarizeExpectedTotals } = require("../src/services/pos/expectedTotals");
const { reconcileCountedWithServer } = require("../src/services/dashboard/dailyCashClosingService");

test("POS G2: Riyadh date changes at 21:00 UTC and bounds are exclusive", () => {
  assert.equal(businessDateAt(new Date("2026-11-07T20:59:59.000Z")), "2026-11-07");
  assert.equal(businessDateAt(new Date("2026-11-07T21:00:00.000Z")), "2026-11-08");
  const { start, end } = boundsForBusinessDate("2026-11-08");
  assert.equal(start.toISOString(), "2026-11-07T21:00:00.000Z");
  assert.equal(end.toISOString(), "2026-11-08T21:00:00.000Z");
  assert.throws(() => boundsForBusinessDate("2026-02-31"), /Invalid/);
});

test("POS G2: 3 sales, partial refund and two dashboard subscriptions reconcile in halalas", () => {
  const invoices = [
    { _id: "sale1", channel: "restaurant", tender: { method: "cash" },
      totals: { grossHalalas: 4200, vatHalalas: 548 } },
    { _id: "sale2", channel: "restaurant", tender: { method: "network" },
      totals: { grossHalalas: 300, vatHalalas: 39 } },
    { _id: "sale3", channel: "hungerstation", tender: { method: "app_receivable" },
      totals: { grossHalalas: 3400, vatHalalas: 443 } },
  ];
  const refunds = [{ _id: "refund1", invoiceId: "sale1", method: "cash",
    totals: { grossHalalas: 150, vatHalalas: 20 } }];
  const payments = [
    { source: "dashboard_subscription_cash", collectedBy: "cashier1", amount: 10000 },
    { source: "dashboard_subscription_visa", collectedBy: "cashier1", amount: 20000 },
  ];
  const totals = summarizeExpectedTotals({
    businessDate: "2026-11-08", invoices, refunds, relatedInvoices: [], payments,
  });
  assert.equal(totals.pos.invoiceCount, 3);
  assert.equal(totals.pos.refundCount, 1);
  assert.equal(totals.pos.restaurantCashHalalas, 4050);
  assert.equal(totals.pos.restaurantNetworkHalalas, 300);
  assert.equal(totals.pos.appReceivableByChannelHalalas.hungerstation, 3400);
  assert.equal(totals.pos.netHalalas, 7750);
  assert.equal(totals.subscriptions.cashHalalas, 10000);
  assert.equal(totals.subscriptions.visaHalalas, 20000);
  assert.equal(totals.subscriptions.byCollector.cashier1.paymentCount, 2);
  assert.equal(totals.expected.cashHalalas, 14050);
  assert.equal(totals.expected.networkHalalas, 20300);
  assert.equal(totals.expected.totalHalalas, 37750);
  const same = reconcileCountedWithServer({ cashHalala: 14050, cardHalala: 20300 }, totals);
  assert.equal(same.localDifferenceHalala, 0);
  const short = reconcileCountedWithServer({ cashHalala: 14049, cardHalala: 20300 }, totals);
  assert.equal(short.cashDifferenceHalala, -1);
  assert.equal(short.localDifferenceHalala, -1);
});

test("POS G2: a split payment feeds the drawer and the network separately", () => {
  const sale = { _id: "split1", channel: "restaurant",
    tender: { method: "split", cashHalalas: 800, networkHalalas: 2000, receivedHalalas: 1000, changeHalalas: 200 },
    totals: { grossHalalas: 2800, vatHalalas: 365 } };
  const run = (invoices, refunds = []) => summarizeExpectedTotals({
    businessDate: "2026-11-08", invoices, refunds, relatedInvoices: [], payments: [] });
  const totals = run([sale]);
  assert.equal(totals.pos.restaurantCashHalalas, 800);
  assert.equal(totals.pos.restaurantNetworkHalalas, 2000);
  assert.equal(totals.expected.totalHalalas, 2800);
  assert.equal(reconcileCountedWithServer({ cashHalala: 800, cardHalala: 2000 }, totals).localDifferenceHalala, 0);
  const refunded = run([sale], [{ invoiceId: "split1", method: "cash", totals: { grossHalalas: 300, vatHalalas: 39 } }]);
  assert.equal(refunded.pos.restaurantCashHalalas, 500);
  assert.equal(refunded.pos.restaurantNetworkHalalas, 2000);
  assert.throws(() => run([{ ...sale, tender: { ...sale.tender, cashHalalas: 700 } }]), /split tender/);
  assert.throws(() => run([{ ...sale, tender: { method: "split" } }]), TypeError);
});

test("POS G2: app refund on a previous-day invoice adjusts current-day channel receivable", () => {
  const totals = summarizeExpectedTotals({
    businessDate: "2026-11-08", invoices: [],
    relatedInvoices: [{ _id: "previous", channel: "keeta", tender: { method: "app_receivable" } }],
    refunds: [{ invoiceId: "previous", method: "external", totals: { grossHalalas: 500, vatHalalas: 65 } }],
    payments: [],
  });
  assert.equal(totals.pos.appReceivableByChannelHalalas.keeta, -500);
  assert.equal(totals.pos.netHalalas, -500);
  assert.equal(totals.expected.totalHalalas, -500);
});

test("POS G2: no POS/Payment double count and orphaned refunds are flagged", () => {
  const totals = summarizeExpectedTotals({
    businessDate: "2026-11-08",
    invoices: [{ _id: "a", channel: "restaurant", tender: { method: "cash" },
      totals: { grossHalalas: 500, vatHalalas: 65 } }],
    refunds: [{ invoiceId: "missing", method: "cash", totals: { grossHalalas: 100, vatHalalas: 13 } }],
    relatedInvoices: [],
    payments: [{ source: "moyasar", amount: 500 }, { source: "dashboard_subscription_cash", amount: 1000 }],
  });
  assert.equal(totals.pos.unresolvedRefundInvoiceCount, 1);
  assert.equal(totals.subscriptions.cashHalalas, 1000);
  assert.equal(totals.subscriptions.paymentCount, 2);
});

test("D-091: 23:59, 00:01, 03:59 and 04:00 Riyadh with 04:00 cutoff and default 00:00", () => {
  const times = [
    ["2026-11-08T20:59:00.000Z", "2026-11-08", "2026-11-08"], // 23:59
    ["2026-11-08T21:01:00.000Z", "2026-11-08", "2026-11-09"], // 00:01
    ["2026-11-09T00:59:00.000Z", "2026-11-08", "2026-11-09"], // 03:59
    ["2026-11-09T01:00:00.000Z", "2026-11-09", "2026-11-09"], // 04:00
  ];
  for (const [instant, cutoff04, midnight] of times) {
    assert.equal(businessDateAt(new Date(instant), "04:00"), cutoff04, instant);
    assert.equal(businessDateAt(new Date(instant)), midnight, instant);
  }
  const day = boundsForBusinessDate("2026-11-08", "04:00");
  assert.equal(day.start.toISOString(), "2026-11-08T01:00:00.000Z");
  assert.equal(day.end.toISOString(), "2026-11-09T01:00:00.000Z");
  assert.throws(() => boundsForBusinessDate("2026-11-08", "24:00"), /Invalid/);
  assert.throws(() => businessDateAt(new Date(), "4:00"), /Invalid/);
});

test("D-099: per-channel rows add up and an app refund paid from the drawer reduces cash, not the receivable", () => {
  const sale = (_id, channel, method, gross, extra = {}) => ({ _id, channel,
    tender: { method, ...extra }, totals: { grossHalalas: gross, vatHalalas: 0 } });
  const refund = (invoiceId, method, gross) => ({ invoiceId, method, totals: { grossHalalas: gross, vatHalalas: 0 } });
  const totals = summarizeExpectedTotals({ businessDate: "2026-12-27", relatedInvoices: [],
    invoices: [sale("r1", "restaurant", "cash", 5000), sale("r2", "restaurant", "network", 3000),
      sale("r3", "restaurant", "split", 2800, { cashHalalas: 800, networkHalalas: 2000 }),
      sale("h1", "hungerstation", "app_receivable", 4000), sale("h2", "hungerstation", "app_receivable", 1000),
      sale("j1", "jahez", "app_receivable", 2500), sale("k1", "keeta", "app_receivable", 6000)],
    refunds: [refund("r1", "cash", 500), refund("h1", "external", 700),
      refund("k1", "cash", 600), refund("k1", "network", 400)],
    payments: [{ source: "dashboard_subscription_cash", amount: 10000 }] });
  assert.deepEqual(totals.pos.channels, [
    { id: "restaurant", invoiceCount: 3, grossHalalas: 10800, refundCount: 1, refundsHalalas: 500, netHalalas: 10300 },
    { id: "hungerstation", invoiceCount: 2, grossHalalas: 5000, refundCount: 1, refundsHalalas: 700, netHalalas: 4300 },
    { id: "jahez", invoiceCount: 1, grossHalalas: 2500, refundCount: 0, refundsHalalas: 0, netHalalas: 2500 },
    { id: "keeta", invoiceCount: 1, grossHalalas: 6000, refundCount: 2, refundsHalalas: 1000, netHalalas: 5000 },
  ]);
  assert.equal(totals.pos.channels.reduce((sum, row) => sum + row.netHalalas, 0), totals.pos.netHalalas);
  assert.deepEqual(totals.pos.appReceivableByChannelHalalas, { hungerstation: 4300, jahez: 2500, keeta: 6000 });
  assert.equal(totals.expected.cashHalalas, 5000 + 800 - 500 - 600 + 10000);
  assert.equal(totals.expected.networkHalalas, 3000 + 2000 - 400);
  assert.equal(totals.expected.appReceivableHalalas, 12800);
  // Where the refund came from never changes the day's overall total.
  assert.equal(totals.expected.totalHalalas, totals.pos.netHalalas + 10000);
});
