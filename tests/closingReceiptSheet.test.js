"use strict";
process.env.NODE_ENV = "test";

// The printed day sheet: sales and subscriptions each split into net + VAT +
// total, the two counts, and how the money actually arrived. The two halves are
// the same money seen twice, so every case here proves they come to the same
// riyal — that invariant is the whole point of the sheet.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { summarizeExpectedTotals } = require("../src/services/pos/expectedTotals");
const { receiptSheet } = require("../src/services/dashboard/dailyCashClosingService");

const DAY = "2026-12-28";
const invoice = (channel, method, gross, vat) => ({
  _id: `${channel}-${method}-${gross}`, channel, tender: { method },
  totals: { grossHalalas: gross, vatHalalas: vat }, businessDate: DAY,
});
const subscriptionPayment = (source, amount) => ({ _id: `sub-${source}-${amount}`, amount, source });
const gatewayPayment = (type, amount) => ({ _id: `pay-${type}-${amount}`, amount, type });

function sheetFor({ invoices = [], refunds = [], payments = [], onlinePayments = [],
  paymentRefunds = [] } = {}) {
  const totals = summarizeExpectedTotals({ businessDate: DAY, invoices, refunds,
    relatedInvoices: [], payments, onlinePayments, paymentRefunds });
  return { totals, sheet: receiptSheet(totals) };
}
// The bottom half of the sheet, added up the way a reader adds it up.
const paymentsSum = (sheet) => sheet.payments.cashHalala + sheet.payments.networkHalala
  + sheet.payments.appsTotalHalala + sheet.payments.moyasarHalala;

// Production 2026-12-28: 100 invoices worth 4,194.00 and four Moyasar
// subscriptions worth 3,224.00, by channel and tender.
const productionDay = {
  invoices: [
    invoice("restaurant", "cash", 17650, 2302),
    invoice("restaurant", "network", 287400, 37481),
    invoice("hungerstation", "app_receivable", 37900, 4942),
    invoice("jahez", "app_receivable", 31000, 4044),
    invoice("keeta", "app_receivable", 45450, 5926),
  ],
  onlinePayments: [
    gatewayPayment("subscription_activation", 46920),
    gatewayPayment("subscription_activation", 92160),
    gatewayPayment("subscription_activation", 92160),
    gatewayPayment("subscription_activation", 91160),
  ],
};

test("the sheet reports the real production day in the owner's order", () => {
  const { sheet } = sheetFor(productionDay);

  // Sales: 4,194.00 including 546.95 of VAT.
  assert.equal(sheet.sales.totalHalala, 419400);
  assert.equal(sheet.sales.vatHalala, 54695);
  assert.equal(sheet.sales.exVatHalala, 364705);
  assert.equal(sheet.sales.exVatHalala + sheet.sales.vatHalala, sheet.sales.totalHalala);
  assert.equal(sheet.sales.invoiceCount, 5);

  // Subscriptions: 3,224.00 including 420.52, extracted at the system's 15%.
  assert.equal(sheet.subscriptions.totalHalala, 322400);
  assert.equal(sheet.subscriptions.vatHalala, 42052);
  assert.equal(sheet.subscriptions.exVatHalala, 280348);
  assert.equal(sheet.subscriptions.exVatHalala + sheet.subscriptions.vatHalala,
    sheet.subscriptions.totalHalala);
  assert.equal(sheet.subscriptions.count, 4);

  assert.equal(sheet.grandTotalHalala, 741800);
  assert.equal(sheet.sales.totalHalala + sheet.subscriptions.totalHalala, 741800);

  // And the same 7,418.00 seen as how it arrived.
  assert.equal(sheet.payments.cashHalala, 17650);
  assert.equal(sheet.payments.networkHalala, 287400);
  assert.equal(sheet.payments.moyasarHalala, 322400);
  assert.deepEqual(sheet.payments.apps.map(app => [app.label, app.halala, app.invoiceCount]), [
    ["هنجرستيشن", 37900, 1], ["جاهز", 31000, 1], ["كيتا", 45450, 1],
  ]);
  assert.equal(paymentsSum(sheet), 741800);
  assert.equal(sheet.balanceHalala, 0);
});

test("counter-collected subscriptions sit in the same subscription figure", () => {
  const { sheet } = sheetFor({
    ...productionDay,
    payments: [
      subscriptionPayment("dashboard_subscription_cash", 50000),
      subscriptionPayment("dashboard_subscription_visa", 92635),
    ],
  });
  // 3,224.00 gateway + 500.00 cash + 926.35 visa.
  assert.equal(sheet.subscriptions.totalHalala, 465035);
  assert.equal(sheet.subscriptions.count, 6);
  // The cash and the card went through the drawer and the terminal, so they
  // show up there too — the sheet still balances.
  assert.equal(sheet.payments.cashHalala, 67650);
  assert.equal(sheet.payments.networkHalala, 380035);
  assert.equal(paymentsSum(sheet), sheet.grandTotalHalala);
  assert.equal(sheet.balanceHalala, 0);
});

test("gateway money that bought no subscription is named, not hidden", () => {
  const { totals, sheet } = sheetFor({
    ...productionDay,
    onlinePayments: [...productionDay.onlinePayments, gatewayPayment("one_time_order", 8200)],
  });
  assert.equal(totals.online.subscriptionHalalas, 322400);
  assert.equal(totals.online.otherHalalas, 8200);
  // It is not a subscription, so it does not inflate the subscription figure...
  assert.equal(sheet.subscriptions.totalHalala, 322400);
  // ...but it did arrive, so it is on its own line and inside the total.
  assert.equal(sheet.otherOnlineHalala, 8200);
  assert.equal(sheet.grandTotalHalala, 750000);
  assert.equal(sheet.payments.moyasarHalala, 330600);
  assert.equal(paymentsSum(sheet), 750000);
  assert.equal(sheet.balanceHalala, 0);
});

test("a settled subscription refund leaves the drawer and the sheet still closes", () => {
  const { sheet } = sheetFor({
    ...productionDay,
    payments: [subscriptionPayment("dashboard_subscription_cash", 50000)],
    paymentRefunds: [{ _id: "r1", amountHalala: 20000,
      settlement: { method: "cash", settledAmountHalala: 20000 } }],
  });
  assert.equal(sheet.subscriptionRefundHalala, 20000);
  // Collected 500.00 cash, handed 200.00 back: 300.00 net in the drawer on top
  // of the day's 176.50 of cashier cash.
  assert.equal(sheet.payments.cashHalala, 47650);
  assert.equal(sheet.subscriptions.totalHalala, 372400);
  assert.equal(sheet.grandTotalHalala, 771800);
  assert.equal(paymentsSum(sheet), 771800);
  assert.equal(sheet.balanceHalala, 0);
});

test("a refunded invoice reduces the sales figure and its VAT together", () => {
  const sale = invoice("restaurant", "cash", 11500, 1500);
  const { sheet } = sheetFor({
    invoices: [sale],
    refunds: [{ _id: "ref1", invoiceId: sale._id, method: "cash",
      totals: { grossHalalas: 2300, vatHalalas: 300 }, businessDate: DAY }],
  });
  assert.equal(sheet.sales.totalHalala, 9200);
  assert.equal(sheet.sales.vatHalala, 1200);
  assert.equal(sheet.sales.exVatHalala, 8000);
  assert.equal(sheet.sales.refundCount, 1);
  assert.equal(sheet.payments.cashHalala, 9200);
  assert.equal(paymentsSum(sheet), sheet.grandTotalHalala);
  assert.equal(sheet.balanceHalala, 0);
});

test("a quiet day prints zeros rather than blanks", () => {
  const { sheet } = sheetFor();
  assert.equal(sheet.sales.totalHalala, 0);
  assert.equal(sheet.subscriptions.totalHalala, 0);
  assert.equal(sheet.subscriptions.vatHalala, 0);
  assert.equal(sheet.grandTotalHalala, 0);
  assert.deepEqual(sheet.payments.apps, []);
  assert.equal(sheet.balanceHalala, 0);
});

test("an app the published menu never labelled still prints in Arabic", () => {
  const { sheet } = sheetFor({
    invoices: [invoice("ninja", "app_receivable", 5000, 652)],
  });
  assert.deepEqual(sheet.payments.apps.map(app => app.label), ["نينجا"]);
});

test("an app nobody has named anywhere prints its id, not a guess", () => {
  const { sheet } = sheetFor({
    invoices: [invoice("brand_new_app", "app_receivable", 5000, 652)],
  });
  assert.deepEqual(sheet.payments.apps.map(app => app.label), ["brand_new_app"]);
});

test("an old snapshot with no subscription or gateway block still prints", () => {
  // Closings frozen before these fields existed must not throw on reprint.
  const sheet = receiptSheet({
    pos: { invoiceCount: 41, refundCount: 0, netHalalas: 166600, vatHalalas: 21730, channels: [] },
    expected: { cashHalalas: 11250, networkHalalas: 112100, appReceivableHalalas: 43250,
      totalHalalas: 166600, grandTotalHalalas: 166600 },
  });
  assert.equal(sheet.sales.totalHalala, 166600);
  assert.equal(sheet.subscriptions.totalHalala, 0);
  assert.equal(sheet.grandTotalHalala, 166600);
  assert.equal(sheet.payments.moyasarHalala, 0);
});
