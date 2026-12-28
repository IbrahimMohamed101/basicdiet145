"use strict";

// Regression cover for the 2026-12-28 incident: a LEGACY_V1 closing was submitted
// at 00:16 Riyadh for a business day that had just started, and the 34 invoices
// (149,500 halalas) recorded afterwards were invisible and uncounted.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { summarizeExpectedTotals } = require("../src/services/pos/expectedTotals");
const {
  reasonCodesFor, diffAfterClosing, conflictingManualChannels, channelKey,
} = require("../src/services/dashboard/dailyCashClosingService");
const {
  normalizeCutoffPolicy, cutoffForBusinessDate, businessDayBoundsWithPolicy,
  businessDateAtWithPolicy,
} = require("../src/services/pos/businessDaySetting");

const emptyTotals = (overrides = {}) => summarizeExpectedTotals({
  businessDate: "2026-12-28", invoices: [], refunds: [], relatedInvoices: [], payments: [],
  ...overrides,
});

test("split tender splits the invoice between cash and network, and a mismatch throws", () => {
  const totals = emptyTotals({
    invoices: [{ _id: "split1", channel: "restaurant",
      tender: { method: "split", cashHalalas: 800, networkHalalas: 2000 },
      totals: { grossHalalas: 2800, vatHalalas: 365 } }],
  });
  assert.equal(totals.pos.restaurantCashHalalas, 800);
  assert.equal(totals.pos.restaurantNetworkHalalas, 2000);
  assert.equal(totals.expected.cashHalalas, 800);
  assert.equal(totals.expected.networkHalalas, 2000);
  assert.equal(totals.expected.totalHalalas, 2800);

  assert.throws(() => emptyTotals({
    invoices: [{ _id: "split2", channel: "restaurant",
      tender: { method: "split", cashHalalas: 800, networkHalalas: 1900 },
      totals: { grossHalalas: 2800, vatHalalas: 365 } }],
  }), /split tender does not match/);
});

test("a collection refunded later still counts on the day it was collected", () => {
  // Same payment, now status "refunded": expectedTotals must still read it on
  // its paidAt day, otherwise the cash it brought in disappears retroactively.
  const collectionDay = emptyTotals({
    payments: [{ source: "dashboard_subscription_cash", status: "refunded",
      collectedBy: "cashier1", amount: 11730 }],
  });
  assert.equal(collectionDay.subscriptions.cashHalalas, 11730);
  assert.equal(collectionDay.expected.cashHalalas, 11730);
  assert.equal(collectionDay.subscriptions.refundCount, 0);
});

test("a settled cash refund leaves the drawer on the refund's own day only", () => {
  const refundDay = emptyTotals({
    paymentRefunds: [{ _id: "r1", amountHalala: 11730, refundChannel: "cash",
      settlement: { method: "cash", settledAmountHalala: 11730 } }],
  });
  assert.equal(refundDay.subscriptions.refundCount, 1);
  assert.equal(refundDay.subscriptions.refundRecognizedHalalas, 11730);
  assert.equal(refundDay.subscriptions.refundCashHalalas, 11730);
  assert.equal(refundDay.expected.cashHalalas, -11730);

  const gateway = emptyTotals({
    paymentRefunds: [{ _id: "r2", amountHalala: 5000, refundChannel: "payment_gateway",
      settlement: { method: "payment_gateway", settledAmountHalala: 5000 } }],
  });
  assert.equal(gateway.expected.networkHalalas, -5000);
  assert.equal(gateway.expected.cashHalalas, 0);
});

test("a recognized-only or Moyasar refund never touches the drawer", () => {
  const recognized = emptyTotals({
    paymentRefunds: [{ _id: "r3", amountHalala: 9000, refundChannel: "cash",
      settlement: { settledAmountHalala: 0 } }],
  });
  assert.equal(recognized.subscriptions.refundRecognizedHalalas, 9000);
  assert.equal(recognized.expected.cashHalalas, 0);
  assert.equal(recognized.expected.networkHalalas, 0);

  const moyasar = emptyTotals({
    paymentRefunds: [{ _id: "r4", amountHalala: 9000, refundChannel: "moyasar",
      settlement: { method: "moyasar", settledAmountHalala: 9000 } }],
  });
  assert.equal(moyasar.expected.cashHalalas, 0);
  assert.equal(moyasar.expected.networkHalalas, 0);
});

test("submitting a business day that has not ended yet asks for a reason", () => {
  const base = {
    version: "POS_V2",
    summary: { subscriptionCountDifference: 0, unknownSubscriptionHalala: 0 },
    reconciliation: { cashDifferenceHalala: 0, networkDifferenceHalala: 0 },
    automatic: { reviewPaymentsCount: 0, refundCount: 0, refundsHalala: 0 },
  };
  assert.deepEqual(reasonCodesFor(base), []);
  assert.deepEqual(reasonCodesFor({ ...base, businessDayEnded: true }), []);
  assert.deepEqual(reasonCodesFor({ ...base, businessDayEnded: false }), ["BUSINESS_DAY_NOT_ENDED"]);
  // Legacy days must get the same protection; that is where the incident happened.
  assert.deepEqual(
    reasonCodesFor({ ...base, version: "LEGACY_V1", businessDayEnded: false,
      summary: { ...base.summary, localDifferenceHalala: 0, overallDifferenceHalala: 0 } }),
    ["BUSINESS_DAY_NOT_ENDED"]);
});

test("movements after a submitted closing are reported for LEGACY_V1 too", () => {
  // The real 2026-12-28 numbers: the snapshot froze zero invoices at 00:16 Riyadh.
  const frozen = { pos: { invoiceCount: 0, refundCount: 0, netHalalas: 0 },
    subscriptions: { paymentCount: 0, cashHalalas: 0, visaHalalas: 0 } };
  const live = { pos: { invoiceCount: 34, refundCount: 0, netHalalas: 130006 },
    subscriptions: { paymentCount: 0, cashHalalas: 0, visaHalalas: 0 } };
  const diff = diffAfterClosing(live, frozen, "LEGACY_V1");
  assert.equal(diff.invoiceCount, 34);
  assert.equal(diff.refundCount, 0);
  assert.equal(diff.netHalalas, 130006);
  assert.equal(diff.closingVersion, "LEGACY_V1");

  assert.equal(diffAfterClosing(live, live, "LEGACY_V1"), null);
});

test("subscription payments recorded after submit are reported as well", () => {
  const frozen = { pos: { invoiceCount: 5, refundCount: 0, netHalalas: 1000 },
    subscriptions: { paymentCount: 1, cashHalalas: 500, visaHalalas: 0 } };
  const live = { pos: { invoiceCount: 5, refundCount: 0, netHalalas: 1000 },
    subscriptions: { paymentCount: 3, cashHalalas: 500, visaHalalas: 14790 } };
  const diff = diffAfterClosing(live, frozen, "POS_V2");
  assert.equal(diff.invoiceCount, 0);
  assert.equal(diff.subscriptionPaymentCount, 2);
  assert.equal(diff.subscriptionHalalas, 14790);
});

test("a legacy snapshot without subscription totals still diffs its POS counts", () => {
  const diff = diffAfterClosing(
    { pos: { invoiceCount: 2, refundCount: 0, netHalalas: 900 },
      subscriptions: { paymentCount: 0, cashHalalas: 0, visaHalalas: 0 } },
    { pos: { invoiceCount: 0, refundCount: 0, netHalalas: 0 } },
    "LEGACY_V1");
  assert.equal(diff.invoiceCount, 2);
  assert.equal(diff.subscriptionPaymentCount, 0);
});

test("a manual other-channel that the cashier already records is a double count", () => {
  const owned = new Set(["restaurant", "hungerstation", "keeta", "جاهز", "نينجا", "jahez"]);
  assert.deepEqual(
    conflictingManualChannels(owned, { other: [{ name: " جاهز ", reference: "x", amountHalala: 5000 }] }),
    ["جاهز"]);
  assert.deepEqual(
    conflictingManualChannels(owned, { other: [{ name: "Hunger Station", reference: "x", amountHalala: 1 }] }),
    ["Hunger Station"]);
  assert.deepEqual(
    conflictingManualChannels(owned, { other: [{ name: "مرسول", reference: "x", amountHalala: 5000 }] }),
    []);
  assert.equal(channelKey(" Hunger Station "), "hungerstation");
});

test("with a 06:00 cutoff a 03:00 Riyadh sale belongs to the previous business date", () => {
  const policy = normalizeCutoffPolicy("06:00");
  assert.equal(cutoffForBusinessDate("2026-12-28", policy), "06:00");
  const bounds = businessDayBoundsWithPolicy("2026-12-28", policy);
  // 2026-12-28 runs from 06:00 Riyadh on the 28th to 06:00 Riyadh on the 29th.
  assert.equal(bounds.start.toISOString(), "2026-12-28T03:00:00.000Z");
  assert.equal(bounds.end.toISOString(), "2026-12-29T03:00:00.000Z");
  // 03:00 Riyadh on the 29th = 00:00Z, still inside business day 2026-12-28.
  assert.equal(businessDateAtWithPolicy(new Date("2026-12-29T00:00:00.000Z"), policy), "2026-12-28");
  assert.equal(businessDateAtWithPolicy(new Date("2026-12-29T03:00:00.000Z"), policy), "2026-12-29");
  // Under the current production setting the same instant is a different day.
  assert.equal(businessDateAtWithPolicy(new Date("2026-12-29T00:00:00.000Z"),
    normalizeCutoffPolicy(null)), "2026-12-29");
});

test("a cutoff change only moves days from its effective date, never a finished one", () => {
  const policy = normalizeCutoffPolicy({
    baselineCutoff: "00:00",
    changes: [{ effectiveFrom: "2026-12-29", cutoff: "06:00", previousCutoff: "00:00" }],
  });
  assert.equal(cutoffForBusinessDate("2026-12-28", policy), "00:00");
  assert.equal(cutoffForBusinessDate("2026-12-29", policy), "06:00");
  // The last midnight day keeps its own end; the first 06:00 day starts there.
  const before = businessDayBoundsWithPolicy("2026-12-28", policy);
  const first = businessDayBoundsWithPolicy("2026-12-29", policy);
  assert.equal(before.end.toISOString(), "2026-12-28T21:00:00.000Z");
  assert.equal(first.start.toISOString(), before.end.toISOString(), "no gap and no overlap");
  assert.equal(first.end.toISOString(), "2026-12-30T03:00:00.000Z");
  // Days already closed under the old cutoff are untouched.
  assert.equal(businessDayBoundsWithPolicy("2026-12-27", policy).end.toISOString(),
    "2026-12-27T21:00:00.000Z");
});

test("the 2026-12-27 production night reconciles to the halala once POS_V2 reads it", () => {
  // Exact figures read from production on 2026-12-28 (read-only).
  const invoices = [
    ...Array.from({ length: 7 }, (_, i) => ({ _id: "c" + i, channel: "restaurant",
      tender: { method: "cash" }, totals: { grossHalalas: i === 0 ? 12900 : 0, vatHalalas: 0 } })),
    { _id: "n", channel: "restaurant", tender: { method: "network" },
      totals: { grossHalalas: 172600, vatHalalas: 0 } },
    { _id: "h", channel: "hungerstation", tender: { method: "app_receivable" },
      totals: { grossHalalas: 45600, vatHalalas: 0 } },
    { _id: "k", channel: "keeta", tender: { method: "app_receivable" },
      totals: { grossHalalas: 50900, vatHalalas: 0 } },
  ];
  const totals = summarizeExpectedTotals({
    businessDate: "2026-12-27", invoices, refunds: [], relatedInvoices: [],
    payments: [{ source: "dashboard_subscription_visa", status: "paid",
      collectedBy: "kitchen", amount: 142635 }],
  });
  assert.equal(totals.expected.cashHalalas, 12900);
  assert.equal(totals.expected.networkHalalas, 172600 + 142635);
  assert.equal(totals.expected.appReceivableHalalas, 96500);
  assert.equal(totals.expected.totalHalalas, 424635);
  // The closing that was actually saved for that day held zero.
  assert.notEqual(totals.expected.totalHalalas, 0);
});
