"use strict";
// Shift handover. Handovers follow no timetable: shift lengths change with days off,
// so anyone hands over whenever they leave. They sign the checklist, the next one
// signs for receiving it. Once received the record is final; there is no edit path.
const bcrypt = require("bcryptjs");
const ShiftHandover = require("../../models/ShiftHandover");
const ShiftHandoverSettings = require("../../models/ShiftHandoverSettings");
const DashboardUser = require("../../models/DashboardUser");
const { SHIFT_CHECKLIST, NOTES_FIELD } = require("../../constants/shiftHandoverChecklist");
const { getTodayKSADate, addDaysToKSADateString } = require("../../utils/date");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY_STARTS_MS = 5 * HOUR; // a handover before 5 AM belongs to the evening before
const RECEIPT_GRACE_MS = 24 * HOUR; // no signing for last week's handover today
const PIN_MAX_FAILURES = 5;
const PIN_LOCK_MS = 5 * MINUTE;
const CLIENT_ID = /^[A-Za-z0-9-]{1,40}$/;

class ShiftHandoverError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new ShiftHandoverError(status, code, message); };
const invalid = (message) => fail(400, "SHIFT_INVALID", message);

const recordId = (shiftDate, shiftId) => `${shiftDate}:${shiftId}`;
const workDay = (now) => getTodayKSADate(new Date(now.getTime() - DAY_STARTS_MS));

function handoverState(record, now) {
  if (record.status === "received") return "received";
  return now - record.handedOver.at <= RECEIPT_GRACE_MS ? "awaiting" : "unreceived";
}

const signatureView = (signature, isAdmin) => signature && {
  employeeId: signature.employeeId, name: signature.name, at: signature.at,
  pinVerified: signature.pinVerified, cashHalala: signature.cashHalala ?? null,
  ...(isAdmin ? { account: signature.accountEmail } : {}),
};

function handoverView(record, now, isAdmin) {
  const { _id: id, shiftDate, items, notes, handedOver, received } = record;
  return {
    id, shiftDate, shiftId: id.slice(shiftDate.length + 1), state: handoverState(record, now), items, notes,
    handedOver: signatureView(handedOver, isAdmin),
    received: received ? { ...signatureView(received, isAdmin),
      findings: received.findings, notes: received.notes } : null,
  };
}

/** Every handover in the inclusive date range, newest first. */
async function handoversBetween(from, to, now, isAdmin) {
  const records = await ShiftHandover.find({ _id: { $gte: `${from}:`, $lt: `${to};` } }).lean();
  return records.sort((a, b) => b.handedOver.at - a.handedOver.at)
    .map((record) => handoverView(record, now, isAdmin));
}

const loadSettings = () => ShiftHandoverSettings.findById("default").lean();
const employeesView = (settings) => settings.employees.map(({ id, name, pinHash }) => ({ id, name, hasPin: Boolean(pinHash) }));

// `shifts: []` below is for dashboard pages still open from before timetables were dropped.
async function currentHandovers({ isAdmin = false, now = new Date() } = {}) {
  const shiftDate = workDay(now);
  const [settings, recent] = await Promise.all([loadSettings(),
    // Two days back covers every handover still inside its 24 hours.
    handoversBetween(addDaysToKSADateString(shiftDate, -2), shiftDate, now, isAdmin)]);
  return { now, checklist: SHIFT_CHECKLIST, notesField: NOTES_FIELD, configured: Boolean(settings), shiftDate,
    employees: settings ? employeesView(settings) : [], shifts: [],
    handovers: recent.filter((row) => row.shiftDate === shiftDate || row.state === "awaiting") };
}

async function handoverHistory(month, { isAdmin = false, now = new Date() } = {}) {
  if (typeof month !== "string" || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) invalid("الشهر غير صالح.");
  return { month, shifts: [], handovers: await handoversBetween(`${month}-01`, `${month}-31`, now, isAdmin) };
}

function text(value, limit, label) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") invalid(`${label} غير صالحة.`);
  const clean = value.trim();
  if (clean.length > limit) invalid(`${label} أطول من ${limit} حرف.`);
  return clean;
}
const latinDigits = (value) => String(value).replace(/[٠-٩۰-۹]/g, (digit) => digit.charCodeAt(0) & 15);

/** Who is signing, proven by their PIN when they have one. */
async function sign(settings, { employeeId, pin }, actor, now) {
  const employee = settings.employees.find((row) => row.id === employeeId);
  if (!employee) invalid("اختار اسمك من القائمة.");
  if (employee.pinHash) {
    if (employee.pinLockedUntil > now) {
      fail(429, "SHIFT_PIN_LOCKED", "الرقم السري اتكتب غلط كذا مرة. استنى 5 دقايق وجرّب تاني.");
    }
    // Counted before comparing, so parallel guesses cannot share one attempt.
    const counted = await ShiftHandoverSettings.findOneAndUpdate(
      { _id: "default", employees: { $elemMatch: { id: employeeId, pinFailures: { $lt: PIN_MAX_FAILURES } } } },
      { $inc: { "employees.$.pinFailures": 1 } }, { returnDocument: "after" }).lean();
    const failures = counted?.employees.find((row) => row.id === employeeId).pinFailures ?? PIN_MAX_FAILURES;
    const matches = await bcrypt.compare(latinDigits(pin ?? ""), employee.pinHash);
    if (matches || failures >= PIN_MAX_FAILURES) {
      await ShiftHandoverSettings.updateOne({ _id: "default", "employees.id": employeeId }, { $set: {
        "employees.$.pinFailures": 0,
        "employees.$.pinLockedUntil": matches ? null : new Date(now.getTime() + PIN_LOCK_MS) } });
    }
    // Never 401: the dashboard treats that as an expired session and logs out.
    if (!matches) fail(422, "SHIFT_PIN_WRONG", "الرقم السري غلط.");
  }
  const account = await DashboardUser.findById(actor.id).select("email").lean();
  return { employeeId, name: employee.name, at: now, pinVerified: Boolean(employee.pinHash),
    accountId: actor.id, accountEmail: account?.email ?? null };
}

function parseItems(items) {
  const byKey = new Map((Array.isArray(items) ? items : []).map((item) => [item?.key, item]));
  return SHIFT_CHECKLIST.map(({ key, title }) => {
    const item = byKey.get(key);
    if (!item || !["ok", "issue"].includes(item.status)) invalid(`لسه مراجعتش «${title}».`);
    const note = text(item.note, 300, `ملاحظة «${title}»`);
    if (item.status === "issue" && note.length < 3) invalid(`اكتب المشكلة في «${title}».`);
    return { key, title, status: item.status, note: item.status === "issue" ? note : "" };
  });
}

/** Any amount the person writes. It is their word, never checked against sales. */
function parseCash(value) {
  if (!Number.isSafeInteger(value) || value < 0) invalid("اكتب الكاش اللي في الدرج. لو مفيش، اكتب 0.");
  return value;
}

async function handOver({ body = {}, actor, now = new Date() }) {
  const settings = await loadSettings();
  if (!settings) fail(409, "SHIFT_NOT_CONFIGURED", "المدير لسه مسجّلش أسماء الموظفين.");
  if (typeof body.id !== "string" || !CLIENT_ID.test(body.id)) invalid("حدّث الصفحة وجرّب تاني.");
  const items = parseItems(body.items);
  const cashHalala = parseCash(body.cashHalala);
  const notes = text(body.notes, 1000, "الملاحظات");
  const handedOver = { ...await sign(settings, body, actor, now), cashHalala };
  const shiftDate = workDay(now);
  const _id = recordId(shiftDate, body.id);
  try {
    await ShiftHandover.create({ _id, shiftDate, status: "handed_over", items, notes, handedOver });
  } catch (error) {
    // The page makes one id per handover, so a repeat is the same tap sent twice.
    if (error?.code !== 11000) throw error;
  }
  return { id: _id };
}

async function receive({ shiftDate, shiftId, body = {}, actor, now = new Date() }) {
  const [settings, record] = await Promise.all([loadSettings(),
    ShiftHandover.findById(recordId(shiftDate, shiftId)).lean()]);
  if (!settings || !record) fail(404, "SHIFT_NOT_FOUND", "التسليم ده مش موجود.");
  if (record.status === "received") fail(409, "SHIFT_ALREADY_RECEIVED", "الشيفت ده اتستلم خلاص.");
  if (now - record.handedOver.at > RECEIPT_GRACE_MS) {
    fail(409, "SHIFT_RECEIPT_CLOSED", "عدّى وقت استلام الشيفت ده، واتسجّل إن محدش استلمه.");
  }
  if (body.employeeId === record.handedOver.employeeId) {
    invalid("اللي سلّم الشيفت مينفعش يستلمه من نفسه.");
  }
  const rows = body.findings ?? [];
  if (!Array.isArray(rows)) invalid("المشاكل المسجلة غير صالحة.");
  const findings = record.items.flatMap(({ key, title }) => {
    const row = rows.find((candidate) => candidate?.key === key);
    if (!row) return [];
    const note = text(row.note, 300, `ملاحظة «${title}»`);
    if (note.length < 3) invalid(`اكتب المشكلة اللي لقيتها في «${title}».`);
    return [{ key, note }];
  });
  const notes = text(body.notes, 1000, "الملاحظات");
  // A different amount is recorded, not refused.
  const cashHalala = Number.isInteger(record.handedOver.cashHalala) ? parseCash(body.cashHalala) : null;
  const signature = await sign(settings, body, actor, now);
  const updated = await ShiftHandover.updateOne({ _id: record._id, status: "handed_over" },
    { $set: { status: "received", received: { ...signature, cashHalala, findings, notes } } });
  if (!updated.modifiedCount) fail(409, "SHIFT_ALREADY_RECEIVED", "الشيفت ده اتستلم خلاص.");
  return { id: record._id };
}

async function getSettings() {
  const settings = await loadSettings();
  return { configured: Boolean(settings), employees: settings ? employeesView(settings) : [], shifts: [] };
}

async function saveSettings(body) {
  const people = body?.employees;
  // Two people at least, because nobody can receive a shift from themselves.
  if (!Array.isArray(people) || people.length < 2 || people.length > 30) invalid("ضيف موظفين اتنين على الأقل.");
  const ids = people.map((row) => row?.id);
  if (ids.some((id) => typeof id !== "string" || !CLIENT_ID.test(id)) || new Set(ids).size !== ids.length) {
    invalid("البيانات غير صالحة. حدّث الصفحة وجرّب تاني.");
  }
  const existing = await loadSettings();
  const known = new Map((existing?.employees ?? []).map((employee) => [employee.id, employee]));
  const names = new Set();
  const employees = [];
  for (const row of people) {
    const name = text(row.name, 60, "بيانات الاسم").replace(/\s+/gu, " ");
    if (name.length < 2) invalid("اكتب اسم كل موظف.");
    if (names.has(name)) invalid(`الاسم «${name}» متكرر.`);
    names.add(name);
    const before = known.get(row.id);
    const employee = { id: row.id, name, pinHash: before?.pinHash ?? null,
      pinFailures: before?.pinFailures ?? 0, pinLockedUntil: before?.pinLockedUntil ?? null };
    if (row.pin !== undefined) { // omitted = keep the current PIN, null = remove it
      const pin = row.pin === null ? null : latinDigits(row.pin);
      if (pin !== null && !/^\d{4}$/.test(pin)) invalid(`الرقم السري لـ${name} لازم يكون 4 أرقام.`);
      Object.assign(employee, { pinHash: pin && await bcrypt.hash(pin, 10), pinFailures: 0, pinLockedUntil: null });
    }
    employees.push(employee);
  }
  await ShiftHandoverSettings.updateOne({ _id: "default" }, { $set: { employees } }, { upsert: true, runValidators: true });
  return getSettings();
}

module.exports = { ShiftHandoverError, currentHandovers, handoverHistory,
  handOver, receive, getSettings, saveSettings };
