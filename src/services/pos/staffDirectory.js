"use strict";
// D-100: staff profiles, the cashier's picker and the admin's monthly follow-up.
const mongoose = require("mongoose");
const PosStaffMember = require("../../models/PosStaffMember");
const PosCounter = require("../../models/PosCounter");
const PosInvoice = require("../../models/PosInvoice");
const DashboardUser = require("../../models/DashboardUser");
const { writeLog } = require("../../utils/log");
const { PosFinancialError } = require("./financialQuoteService");
const { getBusinessDateAt } = require("./businessDaySetting");
const { PRIVILEGED, EMPTY_SUMMARY, addSummary, balancesFor, balanceKey, mealsOnDate,
  summarizeStaffInvoice } = require("./staffBenefits");

const invalid = (message) => { throw new PosFinancialError("POS_STAFF_INVALID", message, 400); };
const conflict = (message) => { throw new PosFinancialError("POS_STAFF_CONFLICT", message, 409); };
const notFound = () => { throw new PosFinancialError("POS_STAFF_NOT_FOUND", "الموظف غير موجود.", 404); };

function optionalText(value, limit, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length > limit) invalid(`${label} غير صالح.`);
  return value.trim() || null;
}
/** Full profile on create; only the supplied fields on update. */
function normalizeStaffInput(body, { partial = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) invalid("بيانات الموظف غير صالحة.");
  const has = (key) => body[key] !== undefined || !partial;
  const out = {};
  if (has("name")) {
    const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/gu, " ") : "";
    if (name.length < 2 || name.length > 80) invalid("اكتب اسم الموظف (من حرفين إلى 80 حرف).");
    out.name = name;
  }
  if (has("jobTitle")) out.jobTitle = optionalText(body.jobTitle, 60, "الوظيفة");
  if (has("phone")) {
    out.phone = optionalText(body.phone, 20, "رقم الجوال");
    if (out.phone && !/^\+?[0-9 ]{7,20}$/.test(out.phone)) invalid("رقم الجوال غير صالح.");
  }
  if (has("discountPercent")) {
    out.discountPercent = body.discountPercent ?? 50;
    if (!Number.isSafeInteger(out.discountPercent) || out.discountPercent < 0 || out.discountPercent > 100) {
      invalid("نسبة الخصم رقم صحيح من 0 إلى 100.");
    }
  }
  if (has("mealsPerDay")) {
    out.mealsPerDay = body.mealsPerDay ?? 1;
    if (!Number.isSafeInteger(out.mealsPerDay) || out.mealsPerDay < 0 || out.mealsPerDay > 3) {
      invalid("عدد الوجبات المجانية في اليوم من 0 إلى 3.");
    }
  }
  if (has("isActive")) {
    out.isActive = body.isActive ?? true;
    if (typeof out.isActive !== "boolean") invalid("حالة الموظف غير صالحة.");
  }
  if (has("dashboardUserId")) {
    out.dashboardUserId = body.dashboardUserId || null;
    if (out.dashboardUserId !== null && (typeof out.dashboardUserId !== "string"
      || !/^[a-f0-9]{24}$/i.test(out.dashboardUserId))) invalid("حساب الدخول غير صالح.");
  }
  if (partial && !Object.keys(out).length) invalid("مفيش تعديل.");
  return out;
}
async function assertAvailable(input, exceptId = null) {
  const others = exceptId ? { _id: { $ne: exceptId } } : {};
  if (input.name && await PosStaffMember.exists({ ...others, name: input.name })) {
    conflict("فيه موظف مسجل بنفس الاسم. زوّد اسم العائلة أو عدّل الملف الموجود.");
  }
  if (input.dashboardUserId) {
    if (!await DashboardUser.exists({ _id: input.dashboardUserId })) invalid("حساب الدخول غير موجود.");
    if (await PosStaffMember.exists({ ...others, dashboardUserId: input.dashboardUserId })) {
      conflict("حساب الدخول ده مربوط بموظف تاني.");
    }
  }
}
function adminView(member) {
  return { id: String(member._id), code: member.code, name: member.name, jobTitle: member.jobTitle ?? null,
    phone: member.phone ?? null, discountPercent: member.discountPercent, mealsPerDay: member.mealsPerDay,
    isActive: member.isActive, createdAt: member.createdAt,
    dashboardUserId: member.dashboardUserId ? String(member.dashboardUserId) : null };
}
// The log names what changed, never the phone number itself.
const logged = ({ phone, ...input }) => ({ ...input, ...(phone === undefined ? {} : { phoneChanged: true }) });

async function createStaffMember(body, actor) {
  const input = normalizeStaffInput(body);
  await assertAvailable(input);
  const counter = await PosCounter.findOneAndUpdate({ _id: "staff-member" }, { $inc: { sequence: 1 } },
    { upsert: true, returnDocument: "after" }).lean();
  const member = await PosStaffMember.create({ ...input, code: String(counter.sequence),
    createdBy: actor.id, updatedBy: actor.id });
  await writeLog({ entityType: "pos_staff_member", entityId: member._id, action: "pos_staff_created",
    byUserId: actor.id, byRole: actor.role, meta: logged(input) });
  return adminView(member);
}
async function updateStaffMember(id, body, actor) {
  if (!mongoose.isValidObjectId(id)) notFound();
  const input = normalizeStaffInput(body, { partial: true });
  await assertAvailable(input, id);
  const member = await PosStaffMember.findByIdAndUpdate(id, { $set: { ...input, updatedBy: actor.id } },
    { returnDocument: "after", runValidators: true }).lean();
  if (!member) notFound();
  await writeLog({ entityType: "pos_staff_member", entityId: member._id, action: "pos_staff_updated",
    byUserId: actor.id, byRole: actor.role, meta: logged(input) });
  return adminView(member);
}
async function listStaffMembers() {
  return (await PosStaffMember.find({}).sort({ isActive: -1, name: 1 }).lean()).map(adminView);
}
/** Admin list, with the till logins a profile can be linked to. */
async function staffManagement() {
  const [members, logins] = await Promise.all([listStaffMembers(),
    DashboardUser.find({ role: { $in: ["cashier", "restaurant"] }, isActive: true })
      .select("_id name email").sort({ name: 1 }).lean()]);
  return { members, logins: logins.map(user => ({ id: String(user._id), label: user.name || user.email })) };
}
/** What the cashier needs to serve a member today. No phone numbers here. */
async function staffForCashier(actor, now = new Date()) {
  const businessDate = await getBusinessDateAt(now);
  const [members, meals] = await Promise.all([
    PosStaffMember.find({ isActive: true }).sort({ name: 1 }).lean(), mealsOnDate(businessDate)]);
  return { businessDate, members: members.map(member => ({
    id: String(member._id), code: member.code, name: member.name, jobTitle: member.jobTitle ?? null,
    discountPercent: member.discountPercent, mealsPerDay: member.mealsPerDay,
    mealsToday: meals.get(String(member._id)) ?? [],
    selfService: !PRIVILEGED.has(actor.role) && Boolean(member.dashboardUserId)
      && String(member.dashboardUserId) === String(actor.id),
  })) };
}

function monthRange(month) {
  if (typeof month !== "string" || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) invalid("الشهر غير صالح (YYYY-MM).");
  return { $gte: month + "-01", $lte: month + "-31" };
}
const FIELDS = "_id number issuedAt businessDate actor staff tender totals lines";
async function staffMonthReport(month) {
  const invoices = await PosInvoice.find({ "staff.memberId": { $exists: true }, businessDate: monthRange(month) })
    .select(FIELDS).lean();
  const returned = await balancesFor(invoices);
  const byMember = new Map();
  for (const invoice of invoices) {
    const row = byMember.get(invoice.staff.memberId) ?? { ...EMPTY_SUMMARY, invoiceCount: 0 };
    byMember.set(invoice.staff.memberId, { ...addSummary(row, summarizeStaffInvoice(invoice, returned)),
      invoiceCount: row.invoiceCount + 1 });
  }
  const members = (await listStaffMembers())
    .filter(member => member.isActive || byMember.has(member.id))
    .map(member => ({ id: member.id, code: member.code, name: member.name, jobTitle: member.jobTitle,
      isActive: member.isActive, invoiceCount: 0, ...EMPTY_SUMMARY, ...byMember.get(member.id) }));
  const totals = members.reduce((sum, row) => ({ ...addSummary(sum, row),
    invoiceCount: sum.invoiceCount + row.invoiceCount }), { ...EMPTY_SUMMARY, invoiceCount: 0 });
  return { month, members, totals };
}
async function staffStatement(id, month) {
  const range = monthRange(month);
  const member = mongoose.isValidObjectId(id) ? await PosStaffMember.findById(id).lean() : null;
  if (!member) notFound();
  const invoices = await PosInvoice.find({ "staff.memberId": String(member._id), businessDate: range })
    .select(FIELDS).sort({ issuedAt: -1 }).lean();
  const returned = await balancesFor(invoices);
  const entries = invoices.map(invoice => ({
    invoiceId: String(invoice._id), number: invoice.number, issuedAt: invoice.issuedAt,
    businessDate: invoice.businessDate, cashier: invoice.actor?.name || invoice.actor?.email || null,
    discountPercent: invoice.staff.discountPercent, method: invoice.tender?.method ?? null,
    ...summarizeStaffInvoice(invoice, returned),
    lines: invoice.lines.map(line => ({ id: line.id, parentLineId: line.parentLineId ?? null,
      name: line.name, variantLabel: line.variantLabel, quantity: line.quantity,
      returnedQuantity: returned.get(balanceKey(invoice._id, line.id))?.refundedQuantity ?? 0,
      beforeDiscountHalalas: line.beforeDiscountHalalas, paidHalalas: line.grossHalalas,
      freeMeal: invoice.staff.freeMeal?.lineId === line.id })),
  }));
  const totals = entries.reduce(addSummary, { ...EMPTY_SUMMARY });
  return { month, member: adminView(member), totals: { ...totals, invoiceCount: entries.length }, entries };
}
module.exports = { normalizeStaffInput, createStaffMember, updateStaffMember, staffManagement,
  staffForCashier, staffMonthReport, staffStatement };
