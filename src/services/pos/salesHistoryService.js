"use strict";
// D-101: the sales log. Reads the immutable invoice/credit-note documents and
// never edits them: a wrong invoice is corrected by a credit note, not a change.
const mongoose = require("mongoose");
const PosInvoice = require("../../models/PosInvoice");
const PosRefund = require("../../models/PosRefund");
const PosAudit = require("../../models/PosAudit");
const { PosFinancialError } = require("./financialQuoteService");
const { hasPosCapability } = require("./financialRuntime");
const { getBusinessDateAt, getBusinessDayBounds } = require("./businessDaySetting");

const MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 25;
const MAX_RANGE_DAYS = 366;
const REFUND_STATUSES = new Set(["none", "partial", "full", "any"]);
const PAYMENTS = new Set(["cash", "network", "split", "app_receivable"]);
const INTERNAL_FIELDS = { idempotencyKey: 0, payloadHash: 0 };

const invalid = (message) => { throw new PosFinancialError("POS_HISTORY_INVALID", message, 400); };
const text = (value, max = 80) => typeof value === "string" ? value.trim().slice(0, max) : "";
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Arabic keyboards type ٠١٢; the stored numbers are 012. */
function latinDigits(value) {
  return value.replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0));
}

function pageOf(query) {
  const page = Math.floor(Number(query.page ?? 1));
  const limit = Math.floor(Number(query.limit ?? DEFAULT_PAGE_SIZE));
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000
    || !Number.isSafeInteger(limit) || limit < 1) invalid("رقم الصفحة غير صالح.");
  return { page, limit: Math.min(MAX_PAGE_SIZE, limit) };
}

/** Business dates, the same day the closing uses. No dates given means today. */
async function resolveRange(query) {
  const currentBusinessDate = await getBusinessDateAt(new Date());
  const from = text(query.from) || text(query.to) || currentBusinessDate;
  const to = text(query.to) || text(query.from) || currentBusinessDate;
  let start, end;
  try {
    ({ start } = await getBusinessDayBounds(from));
    ({ end } = await getBusinessDayBounds(to));
  } catch (error) {
    if (error instanceof TypeError) invalid("التاريخ غير صالح.");
    throw error;
  }
  if (from > to) invalid("تاريخ البداية بعد تاريخ النهاية.");
  if ((Date.parse(to) - Date.parse(from)) / 86400000 >= MAX_RANGE_DAYS) {
    invalid("أقصى مدة للبحث سنة واحدة.");
  }
  return { from, to, start, end, currentBusinessDate };
}
const inRange = (range, instantField) => ({ $or: [
  { businessDate: { $gte: range.from, $lte: range.to } },
  { businessDate: { $exists: false }, [instantField]: { $gte: range.start, $lt: range.end } },
] });

/** "15", "POS-15" and "POS-000015" all name the same document. */
function documentNumbers(term, kind) {
  const match = (kind === "refund" ? /^(?:(POS|STG)-R-)(\d{1,9})$/i : /^(?:(POS|STG)-)?(\d{1,9})$/i).exec(term);
  if (!match) return [];
  const infix = kind === "refund" ? "-R-" : "-";
  return (match[1] ? [match[1].toUpperCase()] : ["POS", "STG"])
    .map(prefix => prefix + infix + match[2].padStart(6, "0"));
}

/**
 * A customer standing with an old receipt gives a number, not a date. So a term
 * that carries a digit searches every day; a name searches the chosen days.
 */
async function searchClause(rawTerm) {
  const term = latinDigits(text(rawTerm));
  if (!term) return null;
  const refundNumbers = documentNumbers(term, "refund");
  if (refundNumbers.length) {
    const refund = await PosRefund.findOne({ number: { $in: refundNumbers } }).select("invoiceId").lean();
    return { allDates: true, clause: { _id: refund ? refund.invoiceId : null } };
  }
  const contains = { $regex: escapeRegex(term), $options: "i" };
  if (/\d/.test(term)) {
    // "1" means invoice 1, not every app order with a 1 in it.
    const appOrder = term.length < 3 ? { $regex: `^${escapeRegex(term)}$`, $options: "i" } : contains;
    return { allDates: true, clause: { $or: [
      { number: { $in: documentNumbers(term, "sale") } }, { externalOrderNumber: appOrder },
    ] } };
  }
  return { allDates: false, clause: { $or: ["externalOrderNumber", "actor.name", "actor.email",
    "staff.name", "lines.name"].map(field => ({ [field]: contains })) } };
}

/** Quantities, not money, decide the status: a free staff meal is worth 0 either way. */
const refundStages = [
  { $lookup: {
    from: PosRefund.collection.name, localField: "_id", foreignField: "invoiceId", as: "refundDocs",
    pipeline: [{ $project: { _id: 0, gross: "$totals.grossHalalas", quantity: { $sum: "$lines.quantity" } } }],
  } },
  { $set: {
    refundedHalalas: { $sum: "$refundDocs.gross" },
    refundCount: { $size: "$refundDocs" },
    refundStatus: { $switch: { branches: [
      { case: { $eq: [{ $size: "$refundDocs" }, 0] }, then: "none" },
      { case: { $gte: [{ $sum: "$refundDocs.quantity" }, { $sum: "$lines.quantity" }] }, then: "full" },
    ], default: "partial" } },
  } },
  { $unset: "refundDocs" },
];
const tenderPart = (method, splitField) => ({ $sum: { $switch: { branches: [
  { case: { $eq: ["$tender.method", method] }, then: "$totals.grossHalalas" },
  { case: { $eq: ["$tender.method", "split"] }, then: splitField ?? 0 },
], default: 0 } } });

function refundScope(role) {
  if (!hasPosCapability(role, "pos.refund")) return "none";
  return hasPosCapability(role, "pos.refund.any_day") ? "any_day" : "same_day";
}

async function listSales(query, role) {
  const { page, limit } = pageOf(query);
  const range = await resolveRange(query);
  const search = await searchClause(query.q);
  const filters = [];
  if (!search?.allDates) filters.push(inRange(range, "issuedAt"));
  if (search) filters.push(search.clause);
  const channel = text(query.channel);
  if (channel) filters.push({ channel });
  const payment = text(query.payment);
  if (payment) {
    if (!PAYMENTS.has(payment)) invalid("طريقة الدفع غير صالحة.");
    filters.push({ "tender.method": payment });
  }
  const refund = text(query.refund);
  if (refund && !REFUND_STATUSES.has(refund)) invalid("حالة المرتجع غير صالحة.");

  const [result] = await PosInvoice.aggregate([
    { $match: filters.length ? { $and: filters } : {} },
    ...refundStages,
    ...(refund ? [{ $match: { refundStatus: refund === "any" ? { $ne: "none" } : refund } }] : []),
    { $facet: {
      items: [{ $sort: { issuedAt: -1, _id: -1 } }, { $skip: (page - 1) * limit }, { $limit: limit },
        { $project: INTERNAL_FIELDS }],
      summary: [{ $group: { _id: null,
        invoiceCount: { $sum: 1 }, grossHalalas: { $sum: "$totals.grossHalalas" },
        refundedHalalas: { $sum: "$refundedHalalas" },
        cashHalalas: tenderPart("cash", "$tender.cashHalalas"),
        networkHalalas: tenderPart("network", "$tender.networkHalalas"),
        appHalalas: tenderPart("app_receivable"),
      } }, { $project: { _id: 0 } }],
    } },
  ]);
  const summary = result.summary[0] ?? { invoiceCount: 0, grossHalalas: 0, refundedHalalas: 0,
    cashHalalas: 0, networkHalalas: 0, appHalalas: 0 };
  const items = await Promise.all(result.items.map(async item => item.businessDate ? item
    : { ...item, businessDate: await getBusinessDateAt(item.issuedAt) }));
  return {
    items,
    summary: { ...summary, netHalalas: summary.grossHalalas - summary.refundedHalalas },
    pagination: { page, limit, total: summary.invoiceCount,
      pages: Math.max(1, Math.ceil(summary.invoiceCount / limit)) },
    range: { from: range.from, to: range.to, allDates: Boolean(search?.allDates) },
    currentBusinessDate: range.currentBusinessDate,
    refundScope: refundScope(role),
  };
}

/** Credit notes by the day the money went back, which is the day the closing counts them. */
async function listRefunds(query) {
  const { page, limit } = pageOf(query);
  const range = await resolveRange(query);
  const [result] = await PosRefund.aggregate([
    { $match: inRange(range, "recordedAt") },
    { $facet: {
      items: [{ $sort: { recordedAt: -1, _id: -1 } }, { $skip: (page - 1) * limit }, { $limit: limit },
        { $project: INTERNAL_FIELDS }],
      summary: [{ $group: { _id: null, refundCount: { $sum: 1 },
        grossHalalas: { $sum: "$totals.grossHalalas" } } }, { $project: { _id: 0 } }],
    } },
  ]);
  const summary = result.summary[0] ?? { refundCount: 0, grossHalalas: 0 };
  return { items: result.items, summary,
    pagination: { page, limit, total: summary.refundCount,
      pages: Math.max(1, Math.ceil(summary.refundCount / limit)) },
    range: { from: range.from, to: range.to }, currentBusinessDate: range.currentBusinessDate };
}

async function loadDocument(Model, id, code, message) {
  if (!mongoose.isValidObjectId(id)) invalid("رقم المستند غير صالح.");
  const doc = await Model.findById(id).select("_id number invoiceId").lean();
  if (!doc) throw new PosFinancialError(code, message, 404);
  return doc;
}
const loadInvoice = id => loadDocument(PosInvoice, id, "POS_INVOICE_NOT_FOUND", "الفاتورة غير موجودة.");
const loadRefund = id => loadDocument(PosRefund, id, "POS_REFUND_NOT_FOUND", "المرتجع غير موجود.");

/** Who did what to this invoice, oldest first, with its credit notes. */
async function saleTimeline(id) {
  const invoice = await loadInvoice(id);
  const [events, refunds] = await Promise.all([
    PosAudit.find({ invoiceId: invoice._id }).sort({ at: 1, _id: 1 }).limit(200).lean(),
    PosRefund.find({ invoiceId: invoice._id }).select(INTERNAL_FIELDS).sort({ recordedAt: 1 }).limit(100).lean(),
  ]);
  return { events, refunds };
}

/** Printing changes no money, but a second copy of a receipt must be traceable. */
async function recordReprint(kind, id, actor) {
  const refund = kind === "refund" ? await loadRefund(id) : null;
  const document = refund ?? await loadInvoice(id);
  const event = await PosAudit.create({
    event: "POS_RECEIPT_REPRINTED", invoiceId: refund ? refund.invoiceId : document._id,
    refundId: refund ? refund._id : null, actor, at: new Date(), details: { number: document.number },
  });
  return { event: event.event, at: event.at };
}

module.exports = { listSales, listRefunds, saleTimeline, recordReprint, refundScope };
