"use strict";
// Synthetic staff and an isolated local database only.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const DashboardUser = require("../src/models/DashboardUser");
const ShiftHandover = require("../src/models/ShiftHandover");
const ShiftHandoverSettings = require("../src/models/ShiftHandoverSettings");
const { SHIFT_CHECKLIST } = require("../src/constants/shiftHandoverChecklist");
const { issueDashboardAccessToken } = require("../src/services/dashboardTokenService");
const service = require("../src/services/dashboard/shiftHandoverService");

const ksa = (value) => new Date(`${value}:00+03:00`);
const DAY = "2026-03-10";
const allOk = () => SHIFT_CHECKLIST.map(({ key }) => ({ key, status: "ok" }));
const code = (expected) => (error) => { assert.equal(error.code, expected, error.message); return true; };
const roster = (pins = {}) => ({ employees: [
  { id: "morning", name: "موظف الصبح", shift: { start: "09:00", end: "18:00", receiverId: "night" }, pin: pins.morning },
  { id: "mid", name: "موظف النص", shift: { start: "13:00", end: "22:00", receiverId: "night" } },
  { id: "night", name: "موظف الليل", shift: { start: "17:00", end: "02:00", receiverId: "morning" }, pin: pins.night },
] });

test("shift handover", async (t) => {
  const uri = process.env.MONGO_URI_TEST;
  if (process.env.NODE_ENV !== "test" || !uri?.includes("127.0.0.1") || !uri.includes("_ci_test")) {
    throw new Error("Only an explicit isolated local CI database is permitted.");
  }
  await mongoose.connect(uri, { autoIndex: false, serverSelectionTimeoutMS: 8000 });
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  await mongoose.connection.dropDatabase();
  const user = (role) => DashboardUser.create({ email: `${role}@shift-test.invalid`, passwordHash: "not-a-credential", role });
  const [admin, cashier, courier] = await Promise.all([user("admin"), user("cashier"), user("courier")]);
  const actor = { id: String(cashier._id) };
  const states = async (now) => Object.fromEntries((await service.currentShifts({ now: ksa(now) })).shifts
    .map((shift) => [shift.id, shift.state]));
  const reset = async (pins) => {
    await Promise.all([ShiftHandover.deleteMany({}), ShiftHandoverSettings.deleteMany({})]);
    await service.saveSettings(roster(pins), { id: String(admin._id) }, ksa(`${DAY}T08:00`));
  };
  const handOver = (now, body = {}, employeeId = "morning", shiftDate = DAY) => service.handOver({ shiftDate, employeeId, actor,
    now: ksa(now), body: { employeeId, items: allOk(), ...body } });
  const receive = (now, body = {}, employeeId = "morning", shiftDate = DAY) => service.receive({ shiftDate, employeeId, actor,
    now: ksa(now), body: { employeeId: "night", ...body } });

  await t.test("nothing is shown before the schedule is set up", async () => {
    const current = await service.currentShifts();
    assert.equal(current.configured, false);
    assert.equal(current.checklist.length, 4);
  });

  await t.test("each shift is due in its last hour, and the night shift stays on its own day", async () => {
    await reset();
    assert.deepEqual(await states(`${DAY}T16:59`), { [`${DAY}:morning`]: "working", [`${DAY}:mid`]: "working", [`${DAY}:night`]: "upcoming" });
    assert.equal((await states(`${DAY}T17:00`))[`${DAY}:morning`], "due");
    assert.equal((await states(`${DAY}T18:01`))[`${DAY}:morning`], "overdue");
    assert.equal((await states("2026-03-11T01:00"))[`${DAY}:night`], "due");
    const morningAfter = await states("2026-03-11T09:00");
    assert.equal(morningAfter[`${DAY}:night`], "overdue", "the morning shift must still see last night's");
    assert.equal(morningAfter["2026-03-11:morning"], "working");
    assert.equal((await states("2026-03-11T14:01"))[`${DAY}:night`], undefined, "a missed shift moves to history");
  });

  await t.test("a full cycle is recorded once and cannot be changed after receipt", async () => {
    await reset();
    await assert.rejects(handOver(`${DAY}T08:59`), code("SHIFT_NOT_STARTED"));
    await assert.rejects(handOver(`${DAY}T17:30`, { items: allOk().slice(1) }), code("SHIFT_INVALID"));
    await assert.rejects(handOver(`${DAY}T17:30`, { items: [{ key: "expiry", status: "issue" }, ...allOk().slice(1)] }), code("SHIFT_INVALID"));
    await assert.rejects(receive(`${DAY}T17:30`), code("SHIFT_NOT_HANDED_OVER"));
    const attempts = await Promise.allSettled([1, 2].map(() => handOver(`${DAY}T17:30`, { notes: " التلاجة محتاجة فني ",
      items: [{ key: "expiry", status: "issue", note: "لبن بكرة ينتهي" }, ...allOk().slice(1)] })));
    assert.deepEqual(attempts.map((attempt) => attempt.status).sort(), ["fulfilled", "rejected"]);
    assert.equal((await states(`${DAY}T17:31`))[`${DAY}:morning`], "awaiting");
    await assert.rejects(receive(`${DAY}T17:35`, { employeeId: "morning" }), code("SHIFT_INVALID"));
    await receive(`${DAY}T17:40`, { findings: [{ key: "cleaning", note: "الأرض مش نضيفة" }], notes: "تمام" });
    await assert.rejects(receive(`${DAY}T17:41`), code("SHIFT_ALREADY_RECEIVED"));
    await assert.rejects(handOver(`${DAY}T17:42`), code("SHIFT_ALREADY_HANDED_OVER"));

    // Renaming, re-timing and removing people later must not rewrite the signed day.
    await service.saveSettings({ employees: [
      { id: "morning", name: "اسم جديد", shift: { start: "10:00", end: "19:00", receiverId: "mid" } },
      { id: "mid", name: "موظف النص" }] }, { id: String(admin._id) }, ksa("2026-03-12T10:00"));
    const { shifts } = await service.shiftHistory("2026-03", { now: ksa("2026-03-12T10:00") });
    const signed = shifts.find((shift) => shift.id === `${DAY}:morning`);
    assert.equal(signed.state, "received");
    assert.equal(signed.employeeName, "موظف الصبح");
    assert.equal(signed.end, "18:00");
    assert.equal(signed.notes, "التلاجة محتاجة فني");
    assert.equal(signed.items[0].note, "لبن بكرة ينتهي");
    assert.equal(signed.received.name, "موظف الليل");
    assert.deepEqual(signed.received.findings, [{ key: "cleaning", note: "الأرض مش نضيفة" }]);
    assert.equal(signed.handedOver.pinVerified, false);
    assert.equal("account" in signed.handedOver, false, "the login is for the manager only");
    assert.equal(shifts.find((shift) => shift.id === `${DAY}:night`).state, "missed");
    assert.equal(shifts.find((shift) => shift.id === `${DAY}:night`).employeeName, "موظف الليل", "removed staff keep their name");
  });

  await t.test("late is measured, and closed days cannot be filled in afterwards", async () => {
    await reset();
    await handOver(`${DAY}T18:25`);
    const { shifts } = await service.currentShifts({ now: ksa(`${DAY}T18:30`), isAdmin: true });
    const shift = shifts.find((row) => row.id === `${DAY}:morning`);
    assert.equal(shift.handedOver.lateMinutes, 25);
    assert.equal(shift.handedOver.account, "cashier@shift-test.invalid");
    await assert.rejects(receive("2026-03-11T18:26"), code("SHIFT_RECEIPT_CLOSED"));
    await assert.rejects(handOver("2026-03-11T10:01", {}, "mid"), code("SHIFT_HANDOVER_CLOSED"));
    const history = await service.shiftHistory("2026-03", { now: ksa("2026-03-11T18:26") });
    assert.equal(history.shifts.find((row) => row.id === `${DAY}:morning`).state, "unreceived");
  });

  await t.test("shifts from before the first setup are never called missed", async () => {
    await ShiftHandoverSettings.deleteMany({});
    await ShiftHandover.deleteMany({});
    await service.saveSettings(roster(), { id: String(admin._id) }, ksa(`${DAY}T20:00`));
    assert.deepEqual(await states(`${DAY}T20:00`), { [`${DAY}:mid`]: "working", [`${DAY}:night`]: "working" });
  });

  await t.test("a PIN proves who signed, in Arabic or Latin digits, and locks after five misses", async () => {
    await reset({ morning: "4821", night: "7350" });
    await assert.rejects(handOver(`${DAY}T17:30`), code("SHIFT_PIN_WRONG"));
    await handOver(`${DAY}T17:30`, { pin: "٤٨٢١" });
    assert.equal((await ShiftHandover.findById(`${DAY}:morning`)).handedOver.pinVerified, true);
    const guesses = await Promise.allSettled(Array.from({ length: 7 }, () => receive(`${DAY}T17:40`, { pin: "0000" })));
    assert.ok(guesses.every((guess) => guess.status === "rejected"));
    await assert.rejects(receive(`${DAY}T17:41`, { pin: "7350" }), code("SHIFT_PIN_LOCKED"));
    // Saving the roster without touching the PIN must not unlock or clear it.
    await service.saveSettings(roster(), { id: String(admin._id) }, ksa(`${DAY}T17:42`));
    await assert.rejects(receive(`${DAY}T17:43`, { pin: "7350" }), code("SHIFT_PIN_LOCKED"));
    await receive(`${DAY}T17:46`, { pin: "7350" });
    const settings = await service.getSettings(ksa(`${DAY}T18:00`));
    assert.equal(JSON.stringify(settings).includes("pinHash"), false);
    assert.deepEqual(settings.employees.map((employee) => employee.hasPin), [true, false, true]);
  });

  await t.test("settings reject a roster that cannot work", async () => {
    const save = (edit) => { const body = roster(); edit(body.employees); return service.saveSettings(body, { id: String(admin._id) }); };
    await assert.rejects(save((rows) => { rows[0].shift.receiverId = "morning"; }), code("SHIFT_INVALID"));
    await assert.rejects(save((rows) => { rows[0].shift.receiverId = "ghost"; }), code("SHIFT_INVALID"));
    await assert.rejects(save((rows) => { rows[0].shift.end = "25:00"; }), code("SHIFT_INVALID"));
    await assert.rejects(save((rows) => { rows[1].name = rows[0].name; }), code("SHIFT_INVALID"));
    await assert.rejects(save((rows) => { rows[0].pin = "12"; }), code("SHIFT_INVALID"));
    await assert.rejects(save((rows) => rows.forEach((row) => { delete row.shift; })), code("SHIFT_INVALID"));
  });

  await t.test("every role reads and signs, only managers edit the schedule", async () => {
    const app = express();
    app.use(express.json());
    app.use("/shifts", require("../src/routes/dashboardShiftHandovers"));
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const call = (path, account, init = {}) => fetch(`http://127.0.0.1:${server.address().port}/shifts${path}`, { ...init,
        headers: { "Content-Type": "application/json", ...(account ? { Authorization: `Bearer ${issueDashboardAccessToken(account)}` } : {}) } });
      assert.equal((await call("/current")).status, 401);
      assert.equal((await call("/current", courier)).status, 200);
      assert.equal((await call("/history?month=2026-03", courier)).status, 200);
      assert.equal((await call("/history?month=bad", courier)).status, 400);
      assert.equal((await call("/settings", cashier)).status, 403);
      assert.equal((await call("/settings", cashier, { method: "PUT", body: JSON.stringify(roster()) })).status, 403);
      const saved = await call("/settings", admin, { method: "PUT", body: JSON.stringify(roster()) });
      assert.equal(saved.status, 200);
      const denied = await call(`/${DAY}/ghost/hand-over`, courier, { method: "POST", body: "{}" });
      assert.equal(denied.status, 404);
      assert.equal((await denied.json()).error.code, "SHIFT_NOT_FOUND");
    } finally { server.close(); }
  });
});
