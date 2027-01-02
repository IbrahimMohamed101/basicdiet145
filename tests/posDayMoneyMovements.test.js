"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildMovements } = require("../src/services/pos/dayMoneyMovements");
const { summarizeExpectedTotals } = require("../src/services/pos/expectedTotals");

const at = minute => new Date(Date.UTC(2027, 0, 1, 10, minute));
const actor = { name: "سارة", email: "sara@example.test" };
const sale = (id, minute, channel, tender, grossHalalas, extra = {}) => ({ _id: id, number: `POS-${id}`,
  channel, tender, totals: { grossHalalas, vatHalalas: 0 }, issuedAt: at(minute), actor, ...extra });
const refund = (id, minute, invoiceId, method, grossHalalas) => ({ _id: id, number: `POS-R-${id}`, invoiceId,
  invoiceNumber: `POS-${invoiceId}`, method, totals: { grossHalalas, vatHalalas: 0 }, recordedAt: at(minute), actor });

// Every way money can reach or leave the counter, once each.
const records = {
  invoices: [
    sale("n", 5, "restaurant", { method: "network" }, 10400),
    sale("c", 1, "restaurant", { method: "cash" }, 3000),
    sale("s", 3, "restaurant", { method: "split", cashHalalas: 800, networkHalalas: 2000 }, 2800),
    sale("k", 2, "keeta", { method: "app_receivable" }, 4700, { externalOrderNumber: "K-1" }),
    sale("free", 4, "restaurant", { method: "cash" }, 0),
  ],
  relatedInvoices: [sale("old", 0, "restaurant", { method: "network" }, 900)],
  refunds: [refund("1", 8, "old", "network", 900), refund("2", 9, "c", "cash", 500),
    refund("3", 10, "k", "external", 700), refund("4", 11, "k", "network", 100)],
  payments: [
    { _id: "pv", userId: "u1", source: "dashboard_subscription_visa", amount: 50000, paidAt: at(6) },
    { _id: "pc", userId: "u2", source: "dashboard_cashier", amount: 20000, paidAt: at(7) },
  ],
  paymentRefunds: [
    { _id: "rv", refundedAt: at(12), amountHalala: 1000, settlement: { method: "payment_gateway", settledAmountHalala: 1000 } },
    { _id: "rc", refundedAt: at(13), amountHalala: 300, refundChannel: "cash", settlement: { settledAmountHalala: 300 } },
    { _id: "ru", refundedAt: at(14), amountHalala: 999, refundChannel: "cash" },
    { _id: "rb", refundedAt: at(15), amountHalala: 50, settlement: { method: "bank_transfer", settledAmountHalala: 50 } },
  ],
};
const rows = buildMovements(records, new Map([["u1", "عميل تجربة"]]));
const byId = id => rows.find(row => row.id === id);

test("D-102: the rows add up to exactly what the closing expects", () => {
  const { expected } = summarizeExpectedTotals({ businessDate: "2027-01-01", ...records });
  const sum = field => rows.reduce((total, row) => total + row[field], 0);
  assert.equal(sum("networkHalalas"), expected.networkHalalas);
  assert.equal(sum("cashHalalas"), expected.cashHalalas);
});
test("D-102: movements come in the order they happened, and moneyless ones are left out", () => {
  assert.deepEqual(rows.map(row => row.id), ["sale:c", "sale:k", "sale:s", "sale:n", "subscription:pv",
    "subscription:pc", "refund:1", "refund:2", "refund:4", "subscription_refund:rv", "subscription_refund:rc"]);
});
test("D-102: each row says what it is and who recorded it", () => {
  assert.deepEqual([byId("sale:s").cashHalalas, byId("sale:s").networkHalalas], [800, 2000]);
  assert.deepEqual([byId("sale:k").appHalalas, byId("sale:k").networkHalalas, byId("sale:k").externalOrderNumber], [4700, 0, "K-1"]);
  assert.equal(byId("refund:1").networkHalalas, -900);
  assert.equal(byId("refund:1").invoiceNumber, "POS-old");
  assert.equal(byId("subscription:pv").customer, "عميل تجربة");
  assert.equal(byId("subscription:pc").customer, null);
  assert.equal(byId("sale:n").employee, "سارة");
});
