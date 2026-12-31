"use strict";
// Shift handover: the employee leaving signs the checklist, the next one signs
// for receiving it. Once received the record is final; there is no edit path.
const bcrypt = require("bcryptjs");
const ShiftHandover = require("../../models/ShiftHandover");
const ShiftHandoverSettings = require("../../models/ShiftHandoverSettings");
const DashboardUser = require("../../models/DashboardUser");
const { SHIFT_CHECKLIST, NOTES_FIELD } = require("../../constants/shiftHandoverChecklist");
const { getTodayKSADate, addDaysToKSADateString, isValidKSADateString } = require("../../utils/date");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const HANDOVER_WINDOW_MS = HOUR; // the last hour of the shift
const HANDOVER_GRACE_MS = 12 * HOUR; // after this the shift counts as never handed over
const RECEIPT_GRACE_MS = 24 * HOUR; // no signing for last week's shift today
const PIN_MAX_FAILURES = 5;
const PIN_LOCK_MS = 5 * MINUTE;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

class ShiftHandoverError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new ShiftHandoverError(status, code, message); };
const invalid = (message) => fail(400, "SHIFT_INVALID", message);

const recordId = (shiftDate, employeeId) => `${shiftDate}:${employeeId}`;
const at = (date, time) => new Date(`${date}T${time}:00+03:00`); // KSA has no DST

function shiftWindow(shiftDate, { start, end }) {
  const startsAt = at(shiftDate, start);
  const endsAt = at(end <= start ? addDaysToKSADateString(shiftDate, 1) : shiftDate, end);
  return { startsAt, endsAt, opensAt: new Date(Math.max(startsAt, endsAt - HANDOVER_WINDOW_MS)) };
}

function shiftState(window, record, now) {
  if (record) {
    if (record.status === "received") return "received";
    return now - record.handedOver.at <= RECEIPT_GRACE_MS ? "awaiting" : "unreceived";
  }
  if (now < window.startsAt) return "upcoming";
  if (now < window.opensAt) return "working";
  if (now <= window.endsAt) return "due";
  return now - window.endsAt <= HANDOVER_GRACE_MS ? "overdue" : "missed";
}

function scheduleOn(settings, date) {
  return settings.schedules.filter((version) => version.effectiveFrom <= date)
    .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0]?.shifts ?? [];
}

/** After midnight the night shift still belongs to the day it started on. */
function shiftDayAt(settings, now) {
  const today = getTodayKSADate(now);
  const starts = scheduleOn(settings, today).map((shift) => shift.start).sort();
  return starts.length && now < at(today, starts[0]) ? addDaysToKSADateString(today, -1) : today;
}

const signatureView = (signature, isAdmin) => signature && {
  employeeId: signature.employeeId, name: signature.name, at: signature.at,
  pinVerified: signature.pinVerified,
  ...(isAdmin ? { account: signature.accountEmail } : {}),
};

function shiftView(shiftDate, shift, record, now, isAdmin) {
  const window = shiftWindow(shiftDate, shift);
  return {
    id: recordId(shiftDate, shift.employeeId), shiftDate, ...shift, ...window,
    state: shiftState(window, record, now),
    items: record?.items ?? [], notes: record?.notes ?? "",
    handedOver: record ? { ...signatureView(record.handedOver, isAdmin),
      lateMinutes: Math.max(0, Math.floor((record.handedOver.at - window.endsAt) / MINUTE)) } : null,
    received: record?.received ? { ...signatureView(record.received, isAdmin),
      findings: record.received.findings, notes: record.received.notes } : null,
  };
}

/** Every scheduled or signed shift in the inclusive date range, oldest first. */
async function shiftsBetween(settings, from, to, now, isAdmin) {
  const records = await ShiftHandover.find({ _id: { $gte: `${from}:`, $lt: `${to};` } }).lean();
  const byId = new Map(records.map((record) => [record._id, record]));
  const names = new Map(settings.employees.map((employee) => [employee.id, employee.name]));
  const views = [];
  for (let date = from; date <= to; date = addDaysToKSADateString(date, 1)) {
    for (const { employeeId, receiverId, start, end } of scheduleOn(settings, date)) {
      const id = recordId(date, employeeId);
      if (byId.has(id)) continue; // the signed copy wins over the live schedule
      // Shifts that ended before the feature was switched on are not misses.
      if (shiftWindow(date, { start, end }).endsAt <= settings.startedAt) continue;
      views.push(shiftView(date, { employeeId, receiverId, start, end,
        employeeName: names.get(employeeId), receiverName: names.get(receiverId) }, null, now, isAdmin));
    }
  }
  for (const record of records) views.push(shiftView(record.shiftDate, record.shift, record, now, isAdmin));
  return views.sort((a, b) => a.endsAt - b.endsAt);
}

const loadSettings = () => ShiftHandoverSettings.findById("default").lean();
const employeesView = (settings) => settings.employees.filter((employee) => employee.isActive)
  .map(({ id, name, pinHash }) => ({ id, name, hasPin: Boolean(pinHash) }));

async function currentShifts({ isAdmin = false, now = new Date() } = {}) {
  const settings = await loadSettings();
  const base = { now, checklist: SHIFT_CHECKLIST, notesField: NOTES_FIELD };
  if (!settings) return { ...base, configured: false, shiftDate: null, employees: [], shifts: [] };
  const shiftDate = shiftDayAt(settings, now);
  const previous = addDaysToKSADateString(shiftDate, -1);
  const shifts = (await shiftsBetween(settings, previous, shiftDate, now, isAdmin))
    .filter((shift) => shift.shiftDate === shiftDate || ["working", "due", "overdue", "awaiting"].includes(shift.state));
  return { ...base, configured: true, shiftDate, employees: employeesView(settings), shifts };
}

async function shiftHistory(month, { isAdmin = false, now = new Date() } = {}) {
  if (typeof month !== "string" || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) invalid("الشهر غير صالح.");
  const settings = await loadSettings();
  const from = `${month}-01`;
  const lastDay = addDaysToKSADateString(
    addDaysToKSADateString(from, 31).slice(0, 7) + "-01", -1);
  const today = getTodayKSADate(now);
  const to = lastDay < today ? lastDay : today;
  if (!settings || from > to) return { month, shifts: [] };
  const shifts = (await shiftsBetween(settings, from, to, now, isAdmin))
    .filter((shift) => !["upcoming", "working"].includes(shift.state));
  return { month, shifts: shifts.reverse() };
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
  const employee = settings.employees.find((row) => row.isActive && row.id === employeeId);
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

async function handOver({ shiftDate, employeeId, body = {}, actor, now = new Date() }) {
  if (!isValidKSADateString(shiftDate)) invalid("تاريخ الشيفت غير صالح.");
  const settings = await loadSettings();
  const shift = settings && scheduleOn(settings, shiftDate).find((row) => row.employeeId === employeeId);
  if (!shift) fail(404, "SHIFT_NOT_FOUND", "الشيفت ده مش موجود في الجدول.");
  if (await ShiftHandover.exists({ _id: recordId(shiftDate, employeeId) })) {
    fail(409, "SHIFT_ALREADY_HANDED_OVER", "الشيفت ده اتسلّم خلاص.");
  }
  const state = shiftState(shiftWindow(shiftDate, shift), null, now);
  if (state === "upcoming") fail(409, "SHIFT_NOT_STARTED", "الشيفت ده لسه مبدأش.");
  if (state === "missed") fail(409, "SHIFT_HANDOVER_CLOSED", "عدّى وقت تسليم الشيفت ده، واتسجّل إنه متسلّمش.");
  const items = parseItems(body.items);
  const notes = text(body.notes, 1000, "الملاحظات");
  const handedOver = await sign(settings, body, actor, now);
  const name = (id) => settings.employees.find((employee) => employee.id === id).name;
  try {
    const record = await ShiftHandover.create({
      _id: recordId(shiftDate, employeeId), shiftDate, status: "handed_over", items, notes, handedOver,
      shift: { employeeId, employeeName: name(employeeId), receiverId: shift.receiverId,
        receiverName: name(shift.receiverId), start: shift.start, end: shift.end },
    });
    return { id: record._id };
  } catch (error) {
    if (error?.code === 11000) fail(409, "SHIFT_ALREADY_HANDED_OVER", "الشيفت ده اتسلّم خلاص.");
    throw error;
  }
}

async function receive({ shiftDate, employeeId, body = {}, actor, now = new Date() }) {
  const [settings, record] = await Promise.all([loadSettings(),
    ShiftHandover.findById(recordId(shiftDate, employeeId)).lean()]);
  if (!settings || !record) fail(404, "SHIFT_NOT_HANDED_OVER", "الشيفت ده لسه متسلّمش.");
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
  const signature = await sign(settings, body, actor, now);
  const updated = await ShiftHandover.updateOne({ _id: record._id, status: "handed_over" },
    { $set: { status: "received", received: { ...signature, findings, notes } } });
  if (!updated.modifiedCount) fail(409, "SHIFT_ALREADY_RECEIVED", "الشيفت ده اتستلم خلاص.");
  return { id: record._id };
}

async function getSettings(now = new Date()) {
  const settings = await loadSettings();
  if (!settings) return { configured: false, employees: [] };
  const shifts = new Map(scheduleOn(settings, getTodayKSADate(now)).map((shift) => [shift.employeeId, shift]));
  return { configured: true, employees: employeesView(settings).map((employee) => {
    const shift = shifts.get(employee.id);
    return { ...employee, shift: shift ? { start: shift.start, end: shift.end, receiverId: shift.receiverId } : null };
  }) };
}

async function saveSettings(body, actor, now = new Date()) {
  const rows = body?.employees;
  if (!Array.isArray(rows) || !rows.length || rows.length > 20) invalid("ضيف موظف واحد على الأقل.");
  const existing = await loadSettings();
  const known = new Map((existing?.employees ?? []).map((employee) => [employee.id, employee]));
  const ids = new Set();
  const names = new Set();
  const employees = [];
  for (const row of rows) {
    if (typeof row?.id !== "string" || !/^[A-Za-z0-9-]{1,40}$/.test(row.id) || ids.has(row.id)) invalid("بيانات الموظفين غير صالحة.");
    const name = text(row.name, 60, "الاسم").replace(/\s+/gu, " ");
    if (name.length < 2) invalid("اكتب اسم كل موظف.");
    if (names.has(name)) invalid(`الاسم «${name}» متكرر.`);
    ids.add(row.id);
    names.add(name);
    const before = known.get(row.id);
    const employee = { id: row.id, name, isActive: true, pinHash: before?.pinHash ?? null,
      pinFailures: before?.pinFailures ?? 0, pinLockedUntil: before?.pinLockedUntil ?? null };
    if (row.pin !== undefined) { // omitted = keep the current PIN, null = remove it
      const pin = row.pin === null ? null : latinDigits(row.pin);
      if (pin !== null && !/^\d{4}$/.test(pin)) invalid(`الرقم السري لـ${name} لازم يكون 4 أرقام.`);
      Object.assign(employee, { pinHash: pin && await bcrypt.hash(pin, 10), pinFailures: 0, pinLockedUntil: null });
    }
    employees.push(employee);
  }
  const shifts = rows.filter((row) => row.shift).map(({ id, shift }) => {
    const { name } = employees.find((employee) => employee.id === id);
    if (!TIME.test(shift.start) || !TIME.test(shift.end) || shift.start === shift.end) invalid(`مواعيد شيفت ${name} غير صالحة.`);
    if (!ids.has(shift.receiverId) || shift.receiverId === id) invalid(`اختار ${name} بيسلّم لمين.`);
    return { employeeId: id, receiverId: shift.receiverId, start: shift.start, end: shift.end };
  });
  if (!shifts.length) invalid("لازم يكون فيه شيفت واحد على الأقل.");
  const removed = [...known.values()].filter((employee) => !ids.has(employee.id))
    .map((employee) => ({ ...employee, isActive: false, pinHash: null }));
  const today = getTodayKSADate(now);
  const schedules = [...(existing?.schedules ?? []).filter((version) => version.effectiveFrom !== today),
    { effectiveFrom: today, shifts, savedBy: actor.id, savedAt: now }];
  await ShiftHandoverSettings.updateOne({ _id: "default" },
    { $set: { employees: [...employees, ...removed], schedules }, $setOnInsert: { startedAt: now } },
    { upsert: true, runValidators: true });
  return getSettings(now);
}

module.exports = { ShiftHandoverError, shiftWindow, shiftState, currentShifts, shiftHistory,
  handOver, receive, getSettings, saveSettings };
