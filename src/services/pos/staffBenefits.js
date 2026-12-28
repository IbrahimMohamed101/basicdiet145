"use strict";
// D-100: staff benefits. One free meal per business day plus a percentage off
// everything else. The server decides both; the cashier only names the member.
const PosStaffMember = require("../../models/PosStaffMember");
const PosInvoice = require("../../models/PosInvoice");
const PosRefundBalance = require("../../models/PosRefundBalance");
const { PosFinancialError } = require("./financialQuoteService");
const { getBusinessDateAt } = require("./businessDaySetting");

const PRIVILEGED = new Set(["admin", "superadmin"]);
const fail = (code, message, status = 409) => { throw new PosFinancialError(code, message, status); };
const balanceKey = (invoiceId, lineId) => String(invoiceId) + ":" + lineId;

async function balancesFor(invoices, session = null) {
  const keys = invoices.flatMap(invoice => invoice.lines.map(line => balanceKey(invoice._id, line.id)));
  if (!keys.length) return new Map();
  const rows = await PosRefundBalance.find({ _id: { $in: keys }, refundedQuantity: { $gt: 0 } })
    .session(session).lean();
  return new Map(rows.map(row => [row._id, row]));
}

/** Free meals still standing on one business day, grouped by member id. A returned meal is given back. */
async function mealsOnDate(businessDate, { memberId = null, session = null } = {}) {
  const invoices = await PosInvoice.find({
    "staff.memberId": memberId ? String(memberId) : { $exists: true },
    businessDate, "staff.freeMeal": { $ne: null },
  }).select("_id number issuedAt staff lines.id").sort({ issuedAt: 1 }).session(session).lean();
  const returned = await balancesFor(invoices, session);
  const byMember = new Map();
  for (const invoice of invoices) {
    const { memberId: owner, freeMeal } = invoice.staff;
    if (returned.has(balanceKey(invoice._id, freeMeal.lineId))) continue;
    if (!byMember.has(owner)) byMember.set(owner, []);
    byMember.get(owner).push({ at: invoice.issuedAt, invoiceNumber: invoice.number,
      name: freeMeal.name, variantLabel: freeMeal.variantLabel });
  }
  return byMember;
}

const riyadhTime = (date) => new Intl.DateTimeFormat("ar-SA-u-nu-latn", {
  timeZone: "Asia/Riyadh", hour: "numeric", minute: "2-digit" }).format(date);

/**
 * Load the member for pricing and refuse anything the member is not owed.
 * With a session it also takes the member's write fence, so the meal check and
 * the invoice are one atomic step.
 */
async function resolveStaffMember(staff, actor, { businessDate, session = null }) {
  const filter = { _id: staff.memberId, isActive: true };
  const member = session
    ? await PosStaffMember.findOneAndUpdate(filter, { $inc: { saleFence: 1 } },
      { session, returnDocument: "after", timestamps: false }).lean()
    : await PosStaffMember.findOne(filter).lean();
  if (!member) fail("POS_STAFF_NOT_FOUND", "الموظف غير موجود أو موقوف. اختاره من القائمة تاني.", 404);
  if (!PRIVILEGED.has(actor.role) && member.dashboardUserId
    && String(member.dashboardUserId) === String(actor.id)) {
    fail("POS_STAFF_SELF_SERVICE", "مينفعش تسجل لنفسك. خلّي المدير يسجلها من حسابه.", 403);
  }
  if (staff.discountPercent !== member.discountPercent) {
    fail("POS_STAFF_CHANGED", "نسبة خصم الموظف اتغيرت. اختار الموظف تاني وراجع المبلغ.");
  }
  if (staff.freeMealItemIndex !== null) {
    if (member.mealsPerDay < 1) fail("POS_STAFF_MEAL_UNAVAILABLE", `${member.name} ملوش وجبة مجانية.`);
    const taken = (await mealsOnDate(businessDate, { memberId: member._id, session }))
      .get(String(member._id)) ?? [];
    if (taken.length >= member.mealsPerDay) {
      const last = taken[taken.length - 1];
      fail("POS_STAFF_MEAL_TAKEN",
        `${member.name} أخد وجبة النهارده الساعة ${riyadhTime(last.at)} (${last.name}، فاتورة ${last.invoiceNumber}).`);
    }
  }
  return member;
}

/** Replace the request's discounts with the member's. Add-ons on the free meal are discounted, not free. */
function applyStaffBenefits(request, member) {
  if (request.channel !== "restaurant") {
    fail("POS_STAFF_CHANNEL", "خصم الموظفين على طلبات المطعم بس.", 400);
  }
  if (request.invoiceDiscount || request.items.some(item => item.discount
    || (item.addons ?? []).some(addon => addon.discount))) {
    fail("POS_STAFF_DISCOUNT_CONFLICT", "شيل الخصم اليدوي؛ خصم الموظف بيتحسب لوحده.", 400);
  }
  const { freeMealItemIndex } = request.staff;
  if (freeMealItemIndex !== null && request.items[freeMealItemIndex]?.quantity !== 1) {
    fail("POS_STAFF_MEAL_INVALID", "الوجبة المجانية صنف واحد بكمية 1.", 400);
  }
  const discount = member.discountPercent > 0
    ? { type: "percent", value: member.discountPercent } : null;
  return { ...request, invoiceDiscount: null, items: request.items.map((item, index) => ({
    ...item,
    discount: index === freeMealItemIndex ? { type: "percent", value: 100 } : discount,
    addons: (item.addons ?? (item.addonIds ?? []).map(productId => ({ productId, quantity: 1 })))
      .map(addon => ({ ...addon, discount })),
    addonIds: undefined,
  })) };
}

/** Immutable copy stored on the invoice; later profile edits never rewrite history. */
function staffSnapshot(staff, member, lines) {
  const meal = staff.freeMealItemIndex === null ? null
    : lines.find(line => line.id === "i" + staff.freeMealItemIndex);
  return {
    memberId: String(member._id), code: member.code, name: member.name,
    discountPercent: member.discountPercent,
    freeMeal: meal ? { lineId: meal.id, name: meal.name, variantLabel: meal.variantLabel,
      valueHalalas: meal.beforeDiscountHalalas } : null,
  };
}

function assertCanReturn(invoice, lines, actor) {
  const mealLine = invoice.staff?.freeMeal?.lineId;
  if (mealLine && !PRIVILEGED.has(actor.role) && lines.some(line => line.lineId === mealLine)) {
    fail("POS_STAFF_MEAL_RETURN_FORBIDDEN", "إلغاء وجبة الموظف المجانية للمدير بس.", 403);
  }
}

/** What one staff invoice is worth after returns. `returned` maps "invoiceId:lineId" to its balance. */
function summarizeStaffInvoice(invoice, returned = new Map()) {
  const out = { paidHalalas: 0, discountHalalas: 0, mealCount: 0, mealValueHalalas: 0 };
  const mealLine = invoice.staff?.freeMeal?.lineId ?? null;
  for (const line of invoice.lines) {
    const back = returned.get(balanceKey(invoice._id, line.id));
    const kept = line.quantity - (back?.refundedQuantity ?? 0);
    out.paidHalalas += line.grossHalalas - (back?.refundedGrossHalalas ?? 0);
    if (line.id === mealLine) {
      if (kept > 0) { out.mealCount += 1; out.mealValueHalalas += line.beforeDiscountHalalas; }
    } else {
      out.discountHalalas += Math.round((line.lineDiscountHalalas * kept) / line.quantity);
    }
  }
  return out;
}
function addSummary(left, right) {
  return { paidHalalas: left.paidHalalas + right.paidHalalas,
    discountHalalas: left.discountHalalas + right.discountHalalas,
    mealCount: left.mealCount + right.mealCount,
    mealValueHalalas: left.mealValueHalalas + right.mealValueHalalas };
}
const EMPTY_SUMMARY = Object.freeze({ paidHalalas: 0, discountHalalas: 0, mealCount: 0, mealValueHalalas: 0 });

/** Priced staff sale for a quote (no session) or an invoice (session). */
async function prepareStaffRequest(request, actor, { now = new Date(), businessDate, session = null } = {}) {
  const member = await resolveStaffMember(request.staff, actor, {
    session, businessDate: businessDate ?? await getBusinessDateAt(now) });
  return { member, request: applyStaffBenefits(request, member) };
}

module.exports = {
  PRIVILEGED, EMPTY_SUMMARY, addSummary, applyStaffBenefits, assertCanReturn, balancesFor, balanceKey,
  mealsOnDate, prepareStaffRequest, staffSnapshot, summarizeStaffInvoice,
};
