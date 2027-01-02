"use strict";
// D-102: the day's money, one row per movement. Same documents and same rules as
// expectedTotals, so the rows add up to exactly the cash and network the closing
// expects. App orders are listed too: one of them may really have been paid on
// the terminal. Read-only.
const User = require("../../models/User");
const { loadDayRecords } = require("./expectedTotals");

const SUBSCRIPTION_NETWORK_SOURCE = "dashboard_subscription_visa";
const actorName = actor => actor?.name ?? actor?.email ?? null;

function buildMovements({ invoices, refunds, relatedInvoices, payments, paymentRefunds }, customerNames = new Map()) {
  const channels = new Map([...relatedInvoices, ...invoices].map(row => [String(row._id), row.channel]));
  const row = (kind, doc, at, cashHalalas, networkHalalas, extra = {}) => ({
    id: `${kind}:${doc._id}`, kind, number: doc.number ?? null, at, cashHalalas, networkHalalas,
    appHalalas: 0, channel: null, externalOrderNumber: null, employee: actorName(doc.actor), customer: null, ...extra,
  });
  const rows = [];
  for (const invoice of invoices) {
    const gross = invoice.totals.grossHalalas;
    if (invoice.channel !== "restaurant") {
      rows.push(row("sale", invoice, invoice.issuedAt, 0, 0, { appHalalas: gross,
        channel: invoice.channel, externalOrderNumber: invoice.externalOrderNumber ?? null }));
      continue;
    }
    const { method, cashHalalas, networkHalalas } = invoice.tender;
    const [cash, network] = method === "split" ? [cashHalalas, networkHalalas]
      : method === "network" ? [0, gross] : [gross, 0];
    rows.push(row("sale", invoice, invoice.issuedAt, cash, network, { channel: invoice.channel }));
  }
  for (const refund of refunds) {
    if (refund.method !== "cash" && refund.method !== "network") continue;
    const gross = refund.totals.grossHalalas;
    rows.push(row("refund", refund, refund.recordedAt,
      refund.method === "cash" ? -gross : 0, refund.method === "network" ? -gross : 0,
      { channel: channels.get(String(refund.invoiceId)) ?? null, invoiceNumber: refund.invoiceNumber }));
  }
  for (const payment of payments) {
    const network = payment.source === SUBSCRIPTION_NETWORK_SOURCE;
    rows.push(row("subscription", payment, payment.paidAt, network ? 0 : payment.amount, network ? payment.amount : 0,
      { customer: customerNames.get(String(payment.userId)) ?? null }));
  }
  for (const refund of paymentRefunds) {
    const channel = refund.settlement?.method || refund.refundChannel;
    const settled = refund.settlement?.settledAmountHalala ?? 0;
    if (!settled || (channel !== "cash" && channel !== "payment_gateway")) continue;
    rows.push(row("subscription_refund", refund, refund.refundedAt,
      channel === "cash" ? -settled : 0, channel === "payment_gateway" ? -settled : 0));
  }
  // Free meals and fully discounted invoices moved no money.
  return rows.filter(item => item.cashHalalas || item.networkHalalas || item.appHalalas)
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

async function dayMoneyMovements(businessDate) {
  const records = await loadDayRecords(businessDate);
  const userIds = records.payments.map(payment => payment.userId).filter(Boolean);
  const users = userIds.length ? await User.find({ _id: { $in: userIds } }).select("name").lean() : [];
  const rows = buildMovements(records,
    new Map(users.map(user => [String(user._id), String(user.name || "").trim() || null])));
  const sum = field => rows.reduce((total, item) => total + item[field], 0);
  return { businessDate, rows,
    totals: { cashHalalas: sum("cashHalalas"), networkHalalas: sum("networkHalalas") } };
}

module.exports = { buildMovements, dayMoneyMovements };
