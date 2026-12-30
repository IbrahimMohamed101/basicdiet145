"use strict";

// Cashier-provided restaurant/aggregator sales and collections are independent
// axes. Subscription collections are read from paid Payment rows, never from
// created subscriptions. Both counts and amounts are kept in the snapshot.
const Payment = require("../../models/Payment");
const PaymentRefund = require("../../models/PaymentRefund");
const PosInvoice = require("../../models/PosInvoice");
const Subscription = require("../../models/Subscription");
const User = require("../../models/User");
const { getBusinessDayBounds } = require("../pos/businessDaySetting");
const { expectedTotals, publishedPosChannels } = require("../pos/expectedTotals");
const { channelLabel } = require("../pos/channelLabels");
const { LEGACY, POS, resolveClosingVersion, calculationMode } = require("../pos/posClosingSetting");

// Add-on purchases on an existing subscription are cash collected at the
// counter, so they belong to the closing even though they are not a new or
// renewed subscription (activation counts below still use activation only).
const SUBSCRIPTION_COLLECTION_PAYMENT_TYPES = ["subscription_activation", "subscription_renewal", "subscription_addon_purchase"];

function paymentTypeLabelAr(type) {
  if (type === "subscription_activation") return "تفعيل اشتراك";
  if (type === "subscription_addon_purchase") return "شراء اشتراك إضافة";
  return "تجديد اشتراك";
}

function safeHalala(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function paymentMethod(payment) {
  const metadata = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};
  const raw = String(payment.method || metadata.paymentMethod || "").trim().toLowerCase();
  const source = String(payment.source || "").toLowerCase();
  if (payment.provider === "moyasar" || metadata.recordingMode === "moyasar_gateway") return "moyasar";
  if (["cash", "cod", "cash_on_delivery"].includes(raw) || payment.provider === "cash" || source === "dashboard_subscription_cash") return "cash";
  if (["visa", "card", "mada", "credit_card"].includes(raw) || source === "dashboard_subscription_visa") return "card";
  return "unknown";
}

function buildPaidSubscriptionSummary(payments = [], subscriptions = [], users = [], period = {}) {
  const subscriptionMap = new Map(subscriptions.map(s => [String(s._id), s]));
  const userMap = new Map(users.map(u => [String(u._id), u]));
  const activeActivationIds = new Set();
  const activationSeen = new Set();
  const distinctSubscriptions = new Set();
  const issues = [];
  const rows = payments.map(p => {
    const subscriptionId = p.subscriptionId ? String(p.subscriptionId) : null;
    const linked = subscriptionId ? subscriptionMap.get(subscriptionId) : null;
    const method = paymentMethod(p);
    const type = String(p.type || "");
    const paymentStatus = String(p.status || "paid");
    const paymentId = String(p._id);
    const reviewReasons = [];
    if (!linked) reviewReasons.push("دفعة دون سجل اشتراك مرتبط");
    if (method === "unknown") reviewReasons.push("طريقة الدفع غير مصنفة");
    if (linked?.status === "canceled") reviewReasons.push("الاشتراك ملغي؛ تحقق من وجود استرداد");
    if (linked?.status === "pending_payment") reviewReasons.push("الدفعة ناجحة والاشتراك ما زال بانتظار الدفع");
    if (!p.paidAt) reviewReasons.push("تاريخ الدفع غير محفوظ؛ استخدم تاريخ إنشاء العملية");
    if (paymentStatus === "refunded") reviewReasons.push("الدفعة تم ردها؛ راجع تاريخ الاسترداد والتسوية");
    if (subscriptionId && linked) distinctSubscriptions.add(subscriptionId);
    if (type === "subscription_activation" && linked) {
      if (activationSeen.has(subscriptionId)) reviewReasons.push("تفعيلان مدفوعان لنفس الاشتراك؛ يلزم المراجعة");
      activationSeen.add(subscriptionId);
      activeActivationIds.add(subscriptionId);
    }
    const user = linked?.userId ? userMap.get(String(linked.userId)) : p.userId ? userMap.get(String(p.userId)) : null;
    if (reviewReasons.length) issues.push({ paymentId, reasons: reviewReasons });
    return {
      paymentId, subscriptionId,
      subscriptionStatus: linked?.status || "missing",
      customerName: String(user?.name || "").trim(),
      amountHalala: safeHalala(p.amount),
      method,
      paymentStatus,
      paymentType: type,
      paymentTypeLabelAr: paymentTypeLabelAr(type),
      sourceChannel: String(p.source || "").startsWith("dashboard_") ? "dashboard" : p.provider === "moyasar" ? "app" : "unknown",
      reference: String(p.providerPaymentId || p.providerInvoiceId || p._id),
      paidAt: p.paidAt || p.createdAt,
      paidAtInferred: !p.paidAt,
      reviewReasons,
    };
  });
  const methods = { cashHalala: 0, cardHalala: 0, moyasarHalala: 0, unknownHalala: 0 };
  for (const row of rows) methods[`${row.method}Halala`] += row.amountHalala;
  return {
    // A successful payment is a financial movement; it is not proof of a
    // *new, distinct* subscription. Use linked activation IDs for that count.
    count: activeActivationIds.size,
    newSubscriptionsCount: activeActivationIds.size,
    paymentCount: rows.length,
    renewalPaymentsCount: rows.filter(r => r.paymentType === "subscription_renewal").length,
    distinctSubscriptionsCount: distinctSubscriptions.size,
    orphanPaymentsCount: rows.filter(r => r.subscriptionStatus === "missing").length,
    reviewPaymentsCount: issues.length,
    issues,
    amountHalala: rows.reduce((sum, row) => sum + row.amountHalala, 0),
    ...methods,
    rows,
    period,
    inferredPaymentDatesCount: rows.filter(row => row.paidAtInferred).length,
  };
}

async function subscriptionPaymentsForDate(date) {
  const period = await getBusinessDayBounds(date);
  const payments = await Payment.find({
    type: { $in: SUBSCRIPTION_COLLECTION_PAYMENT_TYPES },
    status: { $in: ["paid", "refunded"] },
    $or: [
      { paidAt: { $gte: period.start, $lt: period.end } },
      { paidAt: null, createdAt: { $gte: period.start, $lt: period.end } },
    ],
  }).sort({ paidAt: 1, createdAt: 1, _id: 1 })
    .select("_id userId subscriptionId type status amount provider method source metadata providerPaymentId providerInvoiceId paidAt createdAt").lean();

  const ids = [...new Set(payments.map(p => p.subscriptionId && String(p.subscriptionId)).filter(Boolean))];
  const subscriptions = ids.length
    ? await Subscription.find({ _id: { $in: ids } }).select("_id status userId").lean()
    : [];
  const userIds = [...new Set([
    ...subscriptions.map(s => s.userId && String(s.userId)),
    ...payments.map(p => p.userId && String(p.userId)),
  ].filter(Boolean))];
  const users = userIds.length
    ? await User.find({ _id: { $in: userIds } }).select("_id name").lean()
    : [];
  const refunds = await PaymentRefund.find({
    status: "confirmed",
    refundedAt: { $gte: period.start, $lt: period.end },
  }).select("_id paymentId amountHalala refundedAt executionMode settlement.status settlement.settledAmountHalala").lean();
  const knownPayments = new Map(payments.map(p => [String(p._id), p]));
  const otherPaymentIds = [...new Set(refunds.map(r => String(r.paymentId)).filter(id => !knownPayments.has(id)))];
  const otherPayments = otherPaymentIds.length
    ? await Payment.find({ _id: { $in: otherPaymentIds } }).select("_id type").lean()
    : [];
  const refundPaymentTypes = new Map([
    ...payments.map(p => [String(p._id), String(p.type)]),
    ...otherPayments.map(p => [String(p._id), String(p.type)]),
  ]);
  const subscriptionRefunds = refunds.filter(r =>
    SUBSCRIPTION_COLLECTION_PAYMENT_TYPES.includes(refundPaymentTypes.get(String(r.paymentId)))
  );
  const refundAmountHalala = subscriptionRefunds.reduce((sum, r) => sum + safeHalala(r.amountHalala), 0);
  const summary = buildPaidSubscriptionSummary(payments, subscriptions, users, {
    start: period.start, end: period.end, timezone: period.timezone,
  });
  return {
    ...summary,
    grossCollectionsHalala: summary.amountHalala,
    refundCount: subscriptionRefunds.length,
    refundsHalala: refundAmountHalala,
    accountingNetHalala: summary.amountHalala - refundAmountHalala,
    refunds: subscriptionRefunds.map(r => ({
      refundId: String(r._id),
      paymentId: String(r.paymentId),
      amountHalala: safeHalala(r.amountHalala),
      executionMode: r.executionMode || "unknown",
      settlementStatus: r.settlement?.status || "unknown",
    })),
  };
}

function calculateClosing(channels, collections, automatic, confirmedCount) {
  const restaurantHalala = safeHalala(channels.restaurantHalala);
  const hungerstationHalala = safeHalala(channels.hungerstationHalala);
  const keetaHalala = safeHalala(channels.keetaHalala);
  const otherHalala = (channels.other || []).reduce((sum, item) => sum + safeHalala(item.amountHalala), 0);
  const appReceivablesHalala = hungerstationHalala + keetaHalala + otherHalala;
  const subscriptionHalala = safeHalala(automatic.amountHalala);
  const cashHalala = safeHalala(collections.cashHalala);
  const cardHalala = safeHalala(collections.cardHalala);
  const moyasarHalala = safeHalala(automatic.moyasarHalala);
  const totalSalesHalala = restaurantHalala + appReceivablesHalala + subscriptionHalala;
  const localExpectedHalala = restaurantHalala + safeHalala(automatic.cashHalala) + safeHalala(automatic.cardHalala);
  const localRecordedHalala = cashHalala + cardHalala;
  const recordedPlusReceivablesHalala = localRecordedHalala + moyasarHalala + appReceivablesHalala;
  return {
    restaurantHalala, appReceivablesHalala, subscriptionHalala,
    accountingRefundsHalala: safeHalala(automatic.refundsHalala),
    accountingNetSalesHalala: totalSalesHalala - safeHalala(automatic.refundsHalala),
    totalSalesHalala, localExpectedHalala, localRecordedHalala,
    cashHalala, cardHalala, moyasarHalala,
    unknownSubscriptionHalala: safeHalala(automatic.unknownHalala),
    localDifferenceHalala: localRecordedHalala - localExpectedHalala,
    recordedPlusReceivablesHalala,
    overallDifferenceHalala: recordedPlusReceivablesHalala - totalSalesHalala,
    subscriptionCountDifference: confirmedCount === null || confirmedCount === undefined
      ? 0 : confirmedCount - automatic.count,
  };
}

function reconcileCountedWithServer(collections, serverExpected) {
  const cashHalala = safeHalala(collections.cashHalala);
  const cardHalala = safeHalala(collections.cardHalala);
  const cashDifferenceHalala = cashHalala - serverExpected.expected.cashHalalas;
  const networkDifferenceHalala = cardHalala - serverExpected.expected.networkHalalas;
  return {
    countedCashHalala: cashHalala,
    countedNetworkHalala: cardHalala,
    expectedCashHalala: serverExpected.expected.cashHalalas,
    expectedNetworkHalala: serverExpected.expected.networkHalalas,
    expectedAppReceivableHalala: serverExpected.expected.appReceivableHalalas,
    cashDifferenceHalala, networkDifferenceHalala,
    localDifferenceHalala: cashDifferenceHalala + networkDifferenceHalala,
  };
}


const FORMULA_VERSION = "G1-2026-11-08";
function addOtherReceivables(serverTotals, channels) {
  const other = channels?.other || [];
  const seen = new Set();
  let additionalHalala = 0;
  for (const item of other) {
    const name = String(item.name || "").trim();
    const reference = String(item.reference || "").trim();
    const normalized = name.toLowerCase().replace(/\s+/gu, "");
    const key = normalized + ":" + reference;
    if (!name || !reference || seen.has(key) ||
        ["restaurant", "therestaurant", "hungerstation", "keeta",
          "المطعم", "مطعم", "هنجرستيشن", "كيتا"].includes(normalized) ||
        !Number.isSafeInteger(item.amountHalala) || item.amountHalala < 0) {
      throw new TypeError("Invalid, duplicate, or POS-owned manual other-channel record");
    }
    seen.add(key);
    additionalHalala += item.amountHalala;
  }
  if (!Number.isSafeInteger(additionalHalala) ||
      !Number.isSafeInteger(serverTotals.expected.totalHalalas + additionalHalala) ||
      !Number.isSafeInteger(serverTotals.expected.appReceivableHalalas + additionalHalala)) {
    throw new RangeError("Unsafe manual other-channel aggregation");
  }
  return {
    ...serverTotals,
    otherReceivablesHalalas: additionalHalala,
    otherReceivables: other.map(item => ({ name: item.name, reference: item.reference, amountHalala: item.amountHalala })),
    expected: {
      ...serverTotals.expected,
      appReceivableHalalas: serverTotals.expected.appReceivableHalalas + additionalHalala,
      totalHalalas: serverTotals.expected.totalHalalas + additionalHalala,
    },
  };
}
function reasonCodesFor({ version, summary, reconciliation, automatic, businessDayEnded = true }) {
  const codes = [];
  // Closing a day that is still open hides every sale made after the submit,
  // which is exactly how 2026-12-28 lost a whole night of invoices.
  if (!businessDayEnded) codes.push("BUSINESS_DAY_NOT_ENDED");
  if (version === POS) {
    if (reconciliation.cashDifferenceHalala !== 0) codes.push("CASH_DIFFERENCE");
    if (reconciliation.networkDifferenceHalala !== 0) codes.push("NETWORK_DIFFERENCE");
  } else {
    // LEGACY_V1 must exactly follow main@a4ca1bc submit conditions.
    // POS reconciliation is informational for historical/manual closings.
    if (summary.localDifferenceHalala !== 0 || summary.overallDifferenceHalala !== 0) codes.push("LEGACY_AMOUNT_DIFFERENCE");
  }
  if (summary.subscriptionCountDifference !== 0) codes.push("SUBSCRIPTION_COUNT_DIFFERENCE");
  if (summary.unknownSubscriptionHalala !== 0) codes.push("UNKNOWN_SUBSCRIPTION_HALALA");
  if (automatic.reviewPaymentsCount > 0) codes.push("SUBSCRIPTION_PAYMENTS_REVIEW");
  // Legacy main requires refundsHalala > 0 ONLY; POS_V2 also flags
  // a recorded refund entry, even when its amount is zero.
  if (version === POS
    ? (automatic.refundCount || 0) > 0 || (automatic.refundsHalala || 0) > 0
    : automatic.refundsHalala > 0) codes.push("SUBSCRIPTION_REFUNDS");
  return codes;
}
// A manual `other` row whose name is already a cashier channel — published on the
// menu, or simply used on an invoice of this very day — would be added on top of
// the invoices that already carry it, counting the same money twice.
const channelKey = (value) => String(value || "").trim().toLowerCase().replace(/\s+/gu, "");
const POS_CHANNEL_NAMES = ["restaurant", "therestaurant", "hungerstation", "keeta", "المطعم",
  "مطعم", "هنجرستيشن", "هنقرستيشن", "هنجر", "كيتا"];
async function posOwnedChannelKeys(version, date) {
  if (version !== POS) return new Set();
  const published = await publishedPosChannels();
  const recorded = date ? await PosInvoice.distinct("channel", { businessDate: date }) : [];
  return new Set([
    ...POS_CHANNEL_NAMES,
    ...published.flatMap(row => [channelKey(row.id), channelKey(row.label)]),
    ...recorded.map(channelKey),
  ].filter(Boolean));
}
function conflictingManualChannels(ownedKeys, channels) {
  return (channels?.other || [])
    .map(item => String(item?.name || "").trim())
    .filter(name => name && ownedKeys.has(channelKey(name)));
}
async function manualChannelConflicts(version, date, channels) {
  if (version !== POS) return [];
  return conflictingManualChannels(await posOwnedChannelKeys(version, date), channels);
}

async function closingCalculations(date, closing, inputs, { useFrozen = false } = {}) {
  const snapshot = useFrozen ? closing?.snapshot : null;
  const version = snapshot?.closingVersion || await resolveClosingVersion(date, closing);
  const automatic = snapshot?.automatic || await subscriptionPaymentsForDate(date);
  const serverExpected = snapshot?.expectedTotals ||
    (version === POS ? addOtherReceivables(await expectedTotals(date), inputs.channels) : await expectedTotals(date));
  const reconciliation = snapshot?.reconciliation ||
    reconcileCountedWithServer(inputs.collections, serverExpected);
  // POS_V2 must not call the legacy sales calculator or expose its fictitious
  // manual-channel totals. The server-owned cash/network/apps expected values
  // are the only closing money basis; legacy retains its exact old calculator.
  const summary = snapshot?.summary || (version === POS ? {
    totalSalesHalala: serverExpected.expected.totalHalalas,
    appReceivablesHalala: serverExpected.expected.appReceivableHalalas,
    localExpectedHalala: serverExpected.expected.cashHalalas + serverExpected.expected.networkHalalas,
    localRecordedHalala: inputs.collections.cashHalala + inputs.collections.cardHalala,
    localDifferenceHalala: reconciliation.localDifferenceHalala,
    overallDifferenceHalala: reconciliation.localDifferenceHalala,
    subscriptionCountDifference: inputs.confirmedSubscriptionCount == null ? 0 :
      inputs.confirmedSubscriptionCount - automatic.count,
    unknownSubscriptionHalala: safeHalala(automatic.unknownHalala),
    accountingRefundsHalala: safeHalala(automatic.refundsHalala),
  } : calculateClosing(inputs.channels, inputs.collections, automatic, inputs.confirmedSubscriptionCount));
  const businessDayBounds = snapshot?.businessDayBounds || await getBusinessDayBounds(date);
  const businessDayEnded = Date.now() >= new Date(businessDayBounds.end).getTime();
  const reasonCodes = snapshot?.reasonCodes ||
    reasonCodesFor({ version, summary, reconciliation, automatic, businessDayEnded });
  return { closingVersion: version, calculationMode: calculationMode(version), automatic,
    summary, expectedTotals: serverExpected, reconciliation,
    reasonCodes, requiresReason: reasonCodes.length > 0, businessDayBounds, businessDayEnded,
    manualChannelConflicts: snapshot ? [] : await manualChannelConflicts(version, date, inputs.channels),
    formulaVersion: snapshot?.formulaVersion || (version === POS ? FORMULA_VERSION : "legacy-v1") };
}

function inputSnapshot(closing) {
  return {
    channels: closing.channels,
    collections: closing.collections,
    confirmedSubscriptionCount: closing.confirmedSubscriptionCount ?? null,
    discrepancyReason: closing.discrepancyReason || "",
    notes: closing.notes || "",
  };
}

// A submitted closing is frozen, but the cashier can still sell on that day.
// Report what the snapshot misses instead of letting it disappear silently.
// Legacy snapshots carry `expectedTotals` too, so the comparison works for every
// submitted closing. A LEGACY_V1 day that kept selling used to show nothing.
function diffAfterClosing(live, frozen, closingVersion) {
  const invoiceCount = live.pos.invoiceCount - frozen.pos.invoiceCount;
  const refundCount = live.pos.refundCount - frozen.pos.refundCount;
  const netHalalas = live.pos.netHalalas - frozen.pos.netHalalas;
  const was = frozen.subscriptions || {};
  const subscriptionPaymentCount = live.subscriptions.paymentCount - (was.paymentCount || 0);
  const subscriptionHalalas =
    live.subscriptions.cashHalalas + live.subscriptions.visaHalalas
    - ((was.cashHalalas || 0) + (was.visaHalalas || 0));
  if (!invoiceCount && !refundCount && !netHalalas
    && !subscriptionPaymentCount && !subscriptionHalalas) return null;
  return { invoiceCount, refundCount, netHalalas, subscriptionPaymentCount, subscriptionHalalas,
    closingVersion };
}
async function posMovementsAfterClosing(date, closing, frozen) {
  if (!closing || closing.status === "draft" || !frozen?.pos) return null;
  return diffAfterClosing(await expectedTotals(date), frozen,
    closing.snapshot?.closingVersion || closing.closingVersion || LEGACY);
}

async function buildClosingView(closing, date) {
  const values = closing ? inputSnapshot(closing) : {
    channels: { restaurantHalala: 0, hungerstationHalala: 0, keetaHalala: 0, other: [] },
    collections: { cashHalala: 0, cardHalala: 0 },
    confirmedSubscriptionCount: null, discrepancyReason: "", notes: "",
  };
  const calculations = await closingCalculations(date, closing, values, {
    useFrozen: Boolean(closing && closing.status !== "draft" && closing.snapshot),
  });
  return {
    businessDate: date,
    currency: "SAR",
    moneyUnit: "halala",
    status: closing ? closing.status : "new",
    // Tells the page whether any figure here was typed by a person. An auto
    // closing has no manual inputs at all, so it is shown read-only.
    generatedBy: closing?.generatedBy || "cashier",
    // Not `automatic`: that name already carries the subscription summary.
    automaticClosing: Boolean(closing?.snapshot?.automaticClosing),
    ...values,
    ...calculations,
    posAfterClosing: await posMovementsAfterClosing(date, closing, calculations.expectedTotals),
    submittedAt: closing?.submittedAt || null,
    approvedAt: closing?.approvedAt || null,
    history: closing?.history || [],
    returnedSnapshots: closing?.returnedSnapshots || [],
  };
}

// One printable sheet of "what the day took and how it arrived". Cash and
// network are counter money; Moyasar is gateway money that never touched the
// drawer; app receivables are owed by HungerStation/Keeta, not collected yet.
// A locked closing prints its frozen snapshot, so a reprint never drifts.
function receiptFromTotals(totals, automatic) {
  const expected = totals?.expected || {};
  const cashHalala = safeHalala(expected.cashHalalas);
  const networkHalala = safeHalala(expected.networkHalalas);
  const appReceivableHalala = safeHalala(expected.appReceivableHalalas);
  // Older snapshots predate the gateway bucket; fall back to the subscription
  // summary, which has always classified Moyasar payments.
  const moyasarHalala = Number.isSafeInteger(expected.moyasarHalalas)
    ? expected.moyasarHalalas : safeHalala(automatic?.moyasarHalala);
  const counterTotalHalala = cashHalala + networkHalala + appReceivableHalala;
  return {
    cashHalala, networkHalala, moyasarHalala, appReceivableHalala,
    // The reconciliation basis: everything the counter is answerable for.
    counterTotalHalala: safeHalala(expected.totalHalalas) || counterTotalHalala,
    // Every riyal the day brought in, whichever way it arrived.
    grandTotalHalala: (safeHalala(expected.totalHalalas) || counterTotalHalala) + moyasarHalala,
  };
}

// The day sheet in the order Hema asked for: what was sold (sales, then
// subscriptions, each as net + VAT + total), the two counts, and then how the
// money actually arrived. The two halves are the same money seen twice, so
// they must come to the same riyal — `balanceHalala` is that proof, and it is
// zero by construction unless a snapshot predates one of these fields.
function receiptSheet(totals) {
  const pos = totals?.pos || {};
  const subscriptions = totals?.subscriptions || {};
  const online = totals?.online || {};
  const expected = totals?.expected || {};

  const salesTotalHalala = safeHalala(pos.netHalalas);
  const salesVatHalala = safeHalala(pos.vatHalalas);
  const subscriptionsTotalHalala = safeHalala(subscriptions.grossHalalas);
  const subscriptionsVatHalala = safeHalala(subscriptions.vatHalalas);
  const combinedTotalHalala = salesTotalHalala + subscriptionsTotalHalala;

  // Gateway money that bought neither a cashier invoice nor a subscription (a
  // one-off order, a day plan). It arrived, so it is named rather than hidden.
  const otherOnlineHalala = safeHalala(online.otherHalalas);
  // Only a settled cash/terminal refund actually left the drawer today.
  const subscriptionRefundHalala = safeHalala(subscriptions.refundCashHalalas)
    + safeHalala(subscriptions.refundNetworkHalalas);
  const grandTotalHalala = safeHalala(expected.grandTotalHalalas)
    || combinedTotalHalala + otherOnlineHalala - subscriptionRefundHalala;

  const apps = (pos.channels || [])
    .filter(channel => String(channel.id) !== "restaurant")
    .map(channel => ({ id: String(channel.id), label: channelLabel(channel),
      invoiceCount: channel.invoiceCount ?? 0, halala: safeHalala(channel.netHalalas) }));

  return {
    sales: {
      exVatHalala: salesTotalHalala - salesVatHalala,
      vatHalala: salesVatHalala,
      totalHalala: salesTotalHalala,
      invoiceCount: pos.invoiceCount ?? 0,
      refundCount: pos.refundCount ?? 0,
    },
    subscriptions: {
      exVatHalala: subscriptionsTotalHalala - subscriptionsVatHalala,
      vatHalala: subscriptionsVatHalala,
      totalHalala: subscriptionsTotalHalala,
      count: subscriptions.count ?? subscriptions.paymentCount ?? 0,
    },
    combinedTotalHalala,
    otherOnlineHalala,
    subscriptionRefundHalala,
    grandTotalHalala,
    balanceHalala: grandTotalHalala
      - (combinedTotalHalala + otherOnlineHalala - subscriptionRefundHalala),
    payments: {
      cashHalala: safeHalala(expected.cashHalalas),
      networkHalala: safeHalala(expected.networkHalalas),
      moyasarHalala: Number.isSafeInteger(expected.moyasarHalalas)
        ? expected.moyasarHalalas : safeHalala(online.moyasarHalalas),
      apps,
      appsTotalHalala: apps.reduce((sum, app) => sum + app.halala, 0),
    },
  };
}

async function buildClosingReceipt(closing, date) {
  const view = await buildClosingView(closing, date);
  const totals = view.expectedTotals;
  return {
    businessDate: date,
    currency: "SAR",
    moneyUnit: "halala",
    status: view.status,
    closingVersion: view.closingVersion,
    generatedBy: closing?.generatedBy || "cashier",
    automatic: Boolean(closing?.snapshot?.automaticClosing),
    frozen: Boolean(closing && closing.status !== "draft" && closing.snapshot),
    period: view.businessDayBounds,
    money: receiptFromTotals(totals, view.automatic),
    // The ordered day sheet: sales, subscriptions, counts, then the payments.
    sheet: receiptSheet(totals),
    pos: {
      invoiceCount: totals?.pos?.invoiceCount ?? 0,
      refundCount: totals?.pos?.refundCount ?? 0,
      grossHalalas: totals?.pos?.grossHalalas ?? 0,
      refundsHalalas: totals?.pos?.refundsHalalas ?? 0,
      netHalalas: totals?.pos?.netHalalas ?? 0,
      vatHalalas: totals?.pos?.vatHalalas ?? 0,
      channels: totals?.pos?.channels ?? [],
    },
    subscriptions: {
      paymentCount: totals?.subscriptions?.paymentCount ?? 0,
      cashHalalas: totals?.subscriptions?.cashHalalas ?? 0,
      visaHalalas: totals?.subscriptions?.visaHalalas ?? 0,
      refundsHalala: safeHalala(view.automatic?.refundsHalala),
    },
    online: totals?.online || { provider: "moyasar", paymentCount: 0,
      moyasarHalalas: safeHalala(view.automatic?.moyasarHalala), byTypeHalalas: {} },
    // Sales recorded after a submitted closing froze; printing without them
    // would hand someone a receipt that quietly understates the day.
    afterClosing: view.posAfterClosing,
    reasonCodes: view.reasonCodes,
    submittedAt: view.submittedAt,
    approvedAt: view.approvedAt,
    printedAt: new Date(),
  };
}

module.exports = {
  safeHalala,
  paymentMethod,
  receiptFromTotals,
  receiptSheet,
  buildClosingReceipt,
  buildPaidSubscriptionSummary,
  subscriptionPaymentsForDate,
  calculateClosing,
  inputSnapshot,
  buildClosingView,
  expectedTotals,
  reconcileCountedWithServer,
  addOtherReceivables,
  reasonCodesFor,
  closingCalculations,
  posMovementsAfterClosing,
  diffAfterClosing,
  posOwnedChannelKeys,
  manualChannelConflicts,
  conflictingManualChannels,
  channelKey,
};
