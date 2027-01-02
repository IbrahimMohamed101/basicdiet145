"use strict";

const PosInvoice = require("../../models/PosInvoice");
const PosRefund = require("../../models/PosRefund");
const Payment = require("../../models/Payment");
const PaymentRefund = require("../../models/PaymentRefund");
const PosCatalog = require("../../models/PosCatalog");
const { EMPTY_SUMMARY, addSummary, balanceKey, summarizeStaffInvoice } = require("./staffBenefits");
const { getBusinessDayBounds } = require("./businessDaySetting");
const { calculateVatBreakdownFromInclusiveTotal } = require("../../config/vat");
const { CHANNEL_LABELS } = require("./channelLabels");

// A cashier collection belongs to the day it was collected. A later refund is a
// movement of its own day, so the collection is counted on `paidAt` whatever
// the payment's current status became.
const SUBSCRIPTION_COLLECTION_PAYMENT_STATUSES = ["paid", "refunded"];
const SUBSCRIPTION_COLLECTION_PAYMENT_TYPES = [
  "subscription_activation", "subscription_renewal", "subscription_addon_purchase"];
// Money the customer paid online through the gateway. It never passes the
// drawer or the terminal, so it is reported beside cash/network, never inside
// them — but it IS money that arrived, so the day's grand total includes it.
const ONLINE_PAYMENT_PROVIDER = "moyasar";

function amount(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("Expected nonnegative integer amount in halalas");
  }
  return value;
}
function checkedAdd(left, right) {
  const result = left + right;
  if (!Number.isSafeInteger(result)) throw new RangeError("Unsafe money aggregation");
  return result;
}
function sumMap(map) {
  return Object.values(map).reduce(checkedAdd, 0);
}
function pushAmount(map, key, delta) {
  map[key] = checkedAdd(map[key] || 0, delta);
}

// Staff sales of the day, less what came back the same day. Paid amounts are
// already inside cash/network; free meals carry no money, only a menu value.
function summarizeStaffDay(invoices, refunds) {
  const staffInvoices = invoices.filter(invoice => invoice.staff);
  if (!staffInvoices.length) return null;
  const returned = new Map();
  for (const refund of refunds) {
    for (const line of refund.lines ?? []) {
      const key = balanceKey(refund.invoiceId, line.lineId);
      const row = returned.get(key) ?? { refundedQuantity: 0, refundedGrossHalalas: 0 };
      returned.set(key, { refundedQuantity: row.refundedQuantity + line.quantity,
        refundedGrossHalalas: row.refundedGrossHalalas + line.grossHalalas });
    }
  }
  return { invoiceCount: staffInvoices.length, ...staffInvoices
    .map(invoice => summarizeStaffInvoice(invoice, returned)).reduce(addSummary, EMPTY_SUMMARY) };
}

// Pure reducer makes expected totals reproducible in unit tests, independent
// of whether the current connection supports multi-document transactions.
// This is a snapshot of recorded financial events, not an instruction to
// collect or refund money.
function summarizeExpectedTotals({ businessDate, invoices, refunds, relatedInvoices, payments,
  paymentRefunds = [], onlinePayments = [] }) {
  const salesById = new Map([...relatedInvoices, ...invoices]
    .map(invoice => [String(invoice._id), invoice]));
  const perChannel = {};
  const channelRows = {};
  const channelRow = (id) => channelRows[id] || (channelRows[id] = {
    id, invoiceCount: 0, grossHalalas: 0, refundCount: 0, refundsHalalas: 0, netHalalas: 0 });
  const byCollector = {};
  let restaurantCashHalalas = 0;
  let restaurantNetworkHalalas = 0;
  let restaurantExternalRefundHalalas = 0;
  let appReceivableHalalas = 0;
  // Money handed back from the drawer/terminal for an app order. The app still
  // owes the sale, so this reduces cash/network and never the receivable.
  let appRefundCashHalalas = 0;
  let appRefundNetworkHalalas = 0;
  let posGrossHalalas = 0;
  let posRefundHalalas = 0;
  let posVatHalalas = 0;
  let unknownRefunds = 0;

  for (const invoice of invoices) {
    const gross = amount(invoice.totals?.grossHalalas);
    posGrossHalalas = checkedAdd(posGrossHalalas, gross);
    posVatHalalas = checkedAdd(posVatHalalas, amount(invoice.totals?.vatHalalas ?? 0));
    const row = channelRow(String(invoice.channel));
    row.invoiceCount += 1;
    row.grossHalalas = checkedAdd(row.grossHalalas, gross);
    if (invoice.channel !== "restaurant") {
      pushAmount(perChannel, String(invoice.channel), gross);
      appReceivableHalalas = checkedAdd(appReceivableHalalas, gross);
    } else if (invoice.tender?.method === "cash") {
      restaurantCashHalalas = checkedAdd(restaurantCashHalalas, gross);
    } else if (invoice.tender?.method === "network") {
      restaurantNetworkHalalas = checkedAdd(restaurantNetworkHalalas, gross);
    } else if (invoice.tender?.method === "split") {
      const cash = amount(invoice.tender.cashHalalas);
      const network = amount(invoice.tender.networkHalalas);
      if (checkedAdd(cash, network) !== gross) {
        throw new TypeError("POS split tender does not match invoice total");
      }
      restaurantCashHalalas = checkedAdd(restaurantCashHalalas, cash);
      restaurantNetworkHalalas = checkedAdd(restaurantNetworkHalalas, network);
    } else {
      throw new TypeError("Unknown POS restaurant tender");
    }
  }
  for (const refund of refunds) {
    const gross = amount(refund.totals?.grossHalalas);
    posRefundHalalas = checkedAdd(posRefundHalalas, gross);
    posVatHalalas = checkedAdd(posVatHalalas, -amount(refund.totals?.vatHalalas ?? 0));
    const invoice = salesById.get(String(refund.invoiceId));
    if (!invoice) {
      unknownRefunds += 1;
      continue;
    }
    const row = channelRow(String(invoice.channel));
    row.refundCount += 1;
    row.refundsHalalas = checkedAdd(row.refundsHalalas, gross);
    if (invoice.channel !== "restaurant") {
      if (refund.method === "cash") {
        appRefundCashHalalas = checkedAdd(appRefundCashHalalas, gross);
      } else if (refund.method === "network") {
        appRefundNetworkHalalas = checkedAdd(appRefundNetworkHalalas, gross);
      } else if (refund.method === "external") {
        pushAmount(perChannel, String(invoice.channel), -gross);
        appReceivableHalalas = checkedAdd(appReceivableHalalas, -gross);
      } else {
        throw new TypeError("Unknown POS refund method");
      }
    } else if (refund.method === "cash") {
      restaurantCashHalalas = checkedAdd(restaurantCashHalalas, -gross);
    } else if (refund.method === "network") {
      restaurantNetworkHalalas = checkedAdd(restaurantNetworkHalalas, -gross);
    } else if (refund.method === "external") {
      restaurantExternalRefundHalalas = checkedAdd(restaurantExternalRefundHalalas, gross);
    } else {
      throw new TypeError("Unknown POS refund method");
    }
  }

  let subscriptionCashHalalas = 0, subscriptionVisaHalalas = 0;
  for (const payment of payments) {
    const gross = amount(payment.amount);
    const source = String(payment.source || "");
    if (source === "dashboard_subscription_cash" || source === "dashboard_cashier") {
      subscriptionCashHalalas = checkedAdd(subscriptionCashHalalas, gross);
    } else if (source === "dashboard_subscription_visa") {
      subscriptionVisaHalalas = checkedAdd(subscriptionVisaHalalas, gross);
    } else {
      // Not from cashier subscriptions: exclude Moyasar and all POS orders.
      continue;
    }
    const collector = payment.collectedBy ? String(payment.collectedBy) : "unattributed";
    if (!byCollector[collector]) byCollector[collector] = { cashHalalas: 0, visaHalalas: 0, paymentCount: 0 };
    byCollector[collector].paymentCount += 1;
    if (source === "dashboard_subscription_cash" || source === "dashboard_cashier")
      byCollector[collector].cashHalalas = checkedAdd(byCollector[collector].cashHalalas, gross);
    else byCollector[collector].visaHalalas = checkedAdd(byCollector[collector].visaHalalas, gross);
  }
  // A subscription refund belongs to the day the money actually went back. Only
  // a settled cash/terminal refund leaves the drawer; a recognized-but-unsettled
  // refund, or one sent through Moyasar/bank transfer, never touches it.
  let subscriptionRefundRecognizedHalalas = 0;
  let subscriptionRefundCashHalalas = 0;
  let subscriptionRefundNetworkHalalas = 0;
  for (const refund of paymentRefunds) {
    subscriptionRefundRecognizedHalalas =
      checkedAdd(subscriptionRefundRecognizedHalalas, amount(refund.amountHalala));
    const channel = String(refund.settlement?.method || refund.refundChannel || "");
    const settled = amount(refund.settlement?.settledAmountHalala ?? 0);
    if (channel === "cash") {
      subscriptionRefundCashHalalas = checkedAdd(subscriptionRefundCashHalalas, settled);
    } else if (channel === "payment_gateway") {
      subscriptionRefundNetworkHalalas = checkedAdd(subscriptionRefundNetworkHalalas, settled);
    }
  }
  // Gateway collections of the day, grouped by what was bought. Kept apart from
  // cash/network because no one counts them at the counter. Split by whether it
  // bought a subscription: the day sheet reports subscriptions as one figure
  // whichever way they were paid, so anything else through the gateway has to
  // be named separately or the sheet stops adding up.
  let onlineHalalas = 0;
  let onlineSubscriptionHalalas = 0, onlineSubscriptionCount = 0;
  let onlineOtherHalalas = 0, onlineOtherCount = 0;
  const onlineByType = {};
  for (const payment of onlinePayments) {
    const gross = amount(payment.amount);
    const type = String(payment.type || "unknown");
    onlineHalalas = checkedAdd(onlineHalalas, gross);
    pushAmount(onlineByType, type, gross);
    if (SUBSCRIPTION_COLLECTION_PAYMENT_TYPES.includes(type)) {
      onlineSubscriptionHalalas = checkedAdd(onlineSubscriptionHalalas, gross);
      onlineSubscriptionCount += 1;
    } else {
      onlineOtherHalalas = checkedAdd(onlineOtherHalalas, gross);
      onlineOtherCount += 1;
    }
  }
  // Everything a subscription brought in today, at the counter or through the
  // gateway. VAT is never recorded on a payment, so it is extracted from the
  // inclusive total with the system's own fixed 15% rule — once, on the total,
  // so the net and the VAT add back to exactly the total.
  const subscriptionGrossHalalas = checkedAdd(
    checkedAdd(subscriptionCashHalalas, subscriptionVisaHalalas), onlineSubscriptionHalalas);
  const subscriptionVat = calculateVatBreakdownFromInclusiveTotal(subscriptionGrossHalalas);
  const expectedCashHalalas = checkedAdd(
    checkedAdd(restaurantCashHalalas, subscriptionCashHalalas),
    -checkedAdd(appRefundCashHalalas, subscriptionRefundCashHalalas));
  const expectedNetworkHalalas = checkedAdd(
    checkedAdd(restaurantNetworkHalalas, subscriptionVisaHalalas),
    -checkedAdd(appRefundNetworkHalalas, subscriptionRefundNetworkHalalas));
  const staff = summarizeStaffDay(invoices, refunds);
  const totalPosNetHalalas = checkedAdd(posGrossHalalas, -posRefundHalalas);
  const expectedTotalHalalas = checkedAdd(
    checkedAdd(expectedCashHalalas, expectedNetworkHalalas),
    checkedAdd(appReceivableHalalas, -restaurantExternalRefundHalalas));
  return {
    businessDate, currency: "SAR", moneyUnit: "halala",
    pos: {
      invoiceCount: invoices.length, refundCount: refunds.length,
      grossHalalas: posGrossHalalas, refundsHalalas: posRefundHalalas,
      netHalalas: totalPosNetHalalas, vatHalalas: posVatHalalas,
      restaurantCashHalalas, restaurantNetworkHalalas, restaurantExternalRefundHalalas,
      appReceivableHalalas, appReceivableByChannelHalalas: perChannel,
      appRefundCashHalalas, appRefundNetworkHalalas,
      channels: Object.values(channelRows)
        .map(row => ({ ...row, netHalalas: checkedAdd(row.grossHalalas, -row.refundsHalalas) }))
        .sort((a, b) => (b.id === "restaurant") - (a.id === "restaurant") || (a.id < b.id ? -1 : 1)),
      unresolvedRefundInvoiceCount: unknownRefunds,
      ...(staff ? { staff } : {}),
    },
    subscriptions: {
      paymentCount: payments.length,
      cashHalalas: subscriptionCashHalalas,
      visaHalalas: subscriptionVisaHalalas,
      // The day sheet's «الاشتراكات»: counter plus gateway, with VAT extracted.
      count: payments.length + onlineSubscriptionCount,
      grossHalalas: subscriptionGrossHalalas,
      vatHalalas: subscriptionVat.vatHalala,
      exVatHalalas: subscriptionVat.subtotalExcludingVatHalala,
      refundCount: paymentRefunds.length,
      refundRecognizedHalalas: subscriptionRefundRecognizedHalalas,
      refundCashHalalas: subscriptionRefundCashHalalas,
      refundNetworkHalalas: subscriptionRefundNetworkHalalas,
      byCollector,
    },
    online: {
      provider: ONLINE_PAYMENT_PROVIDER,
      paymentCount: onlinePayments.length,
      moyasarHalalas: onlineHalalas,
      byTypeHalalas: onlineByType,
      subscriptionHalalas: onlineSubscriptionHalalas,
      subscriptionCount: onlineSubscriptionCount,
      otherHalalas: onlineOtherHalalas,
      otherCount: onlineOtherCount,
    },
    expected: {
      cashHalalas: expectedCashHalalas,
      networkHalalas: expectedNetworkHalalas,
      appReceivableHalalas,
      // Counted-at-the-counter basis. Cash/network reconciliation compares
      // against this; adding gateway money here would invent a drawer shortage.
      totalHalalas: expectedTotalHalalas,
      moyasarHalalas: onlineHalalas,
      // Every riyal the day brought in, whichever way it arrived.
      grandTotalHalalas: checkedAdd(expectedTotalHalalas, onlineHalalas),
    },
  };
}

// Every document the closing counts for a day. The network review lists these
// same documents one by one, so its total can never drift from the closing's.
async function loadDayRecords(businessDate) {
  const { start, end } = await getBusinessDayBounds(businessDate);
  const invoices = await PosInvoice.find({ $or: [
    { businessDate },
    { businessDate: { $exists: false }, issuedAt: { $gte: start, $lt: end } },
  ] }).select("_id number channel externalOrderNumber actor tender totals issuedAt businessDate staff lines").lean();
  const refunds = await PosRefund.find({ $or: [
    { businessDate },
    { businessDate: { $exists: false }, recordedAt: { $gte: start, $lt: end } },
  ] }).select("_id number invoiceId invoiceNumber actor method totals recordedAt businessDate lines").lean();
  const known = new Set(invoices.map(row => String(row._id)));
  const extraIds = [...new Set(refunds.map(r => String(r.invoiceId)).filter(id => !known.has(id)))];
  const relatedInvoices = extraIds.length
    ? await PosInvoice.find({ _id: { $in: extraIds } }).select("_id channel tender").lean()
    : [];
  const payments = await Payment.find({
    type: { $in: SUBSCRIPTION_COLLECTION_PAYMENT_TYPES },
    status: { $in: SUBSCRIPTION_COLLECTION_PAYMENT_STATUSES },
    source: { $in: ["dashboard_subscription_cash", "dashboard_subscription_visa", "dashboard_cashier"] },
    paidAt: { $gte: start, $lt: end },
  }).select("_id userId amount source collectedBy paidAt status").lean();
  const paymentRefunds = await subscriptionRefundsInWindow(start, end);
  const onlinePayments = await Payment.find({
    provider: ONLINE_PAYMENT_PROVIDER,
    status: "paid",
    paidAt: { $gte: start, $lt: end },
  }).select("_id amount type source paidAt").lean();
  return { invoices, refunds, relatedInvoices, payments, paymentRefunds, onlinePayments };
}

async function expectedTotals(businessDate) {
  const result = summarizeExpectedTotals({ businessDate, ...await loadDayRecords(businessDate) });
  if (result.pos.unresolvedRefundInvoiceCount > 0) {
    const error = new Error("POS refund references missing invoice; closing is blocked");
    error.code = "POS_REFUND_ORPHANED";
    throw error;
  }
  // Same names the cashier sees; frozen with the snapshot on submit. A channel
  // the menu never labelled still gets its Arabic name, so no sheet or report
  // prints a raw id.
  const labels = new Map((await publishedPosChannels()).map(row => [row.id, row.label]));
  result.pos.channels = result.pos.channels
    .map(row => ({ ...row, label: labels.get(row.id) || CHANNEL_LABELS[row.id] || null }));
  return result;
}

// Refunds of cashier-collected subscription payments, keyed to the day the
// refund itself was recognized, not the day the payment was collected.
async function subscriptionRefundsInWindow(start, end) {
  const refunds = await PaymentRefund.find({
    status: "confirmed",
    refundedAt: { $gte: start, $lt: end },
  }).select("_id paymentId amountHalala refundedAt refundChannel settlement.method settlement.settledAmountHalala").lean();
  if (!refunds.length) return [];
  const paymentIds = [...new Set(refunds.map(row => String(row.paymentId)))];
  const payments = await Payment.find({
    _id: { $in: paymentIds },
    type: { $in: SUBSCRIPTION_COLLECTION_PAYMENT_TYPES },
    source: { $in: ["dashboard_subscription_cash", "dashboard_subscription_visa", "dashboard_cashier"] },
  }).select("_id").lean();
  const cashierCollected = new Set(payments.map(row => String(row._id)));
  return refunds.filter(row => cashierCollected.has(String(row.paymentId)));
}

async function publishedPosChannels() {
  const catalog = await PosCatalog.findById("pos-menu").select("published.channels").lean();
  const channels = catalog?.published?.channels;
  return Array.isArray(channels) ? channels : [];
}

module.exports = { expectedTotals, loadDayRecords, publishedPosChannels, summarizeExpectedTotals };
