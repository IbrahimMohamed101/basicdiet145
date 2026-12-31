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
const roster = (pins = {}) => ({
  employees: [{ id: "ahmed", name: "أحمد", pin: pins.ahmed }, { id: "omar", name: "عمر", pin: pins.omar }, { id: "ali", name: "علي" }],
  shifts: [{ id: "morning", start: "09:00", end: "18:00" }, { id: "mid", start: "13:00", end: "22:00" },
    { id: "night", start: "17:00", end: "02:00" }],
});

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
  const handOver = (now, body = {}, shiftId = "morning") => service.handOver({ shiftDate: DAY, shiftId, actor,
    now: ksa(now), body: { employeeId: "ahmed", items: allOk(), cashHalala: 45000, ...body } });
  const receive = (now, body = {}, shiftId = "morning") => service.receive({ shiftDate: DAY, shiftId, actor,
    now: ksa(now), body: { employeeId: "omar", cashHalala: 45000, ...body } });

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
    await assert.rejects(receive(`${DAY}T17:35`, { employeeId: "ahmed" }), code("SHIFT_INVALID"));
    await assert.rejects(receive(`${DAY}T17:35`, { employeeId: undefined }), code("SHIFT_INVALID"));
    await receive(`${DAY}T17:40`, { findings: [{ key: "cleaning", note: "الأرض مش نضيفة" }], notes: "تمام" });
    await assert.rejects(receive(`${DAY}T17:41`), code("SHIFT_ALREADY_RECEIVED"));
    await assert.rejects(handOver(`${DAY}T17:42`), code("SHIFT_ALREADY_HANDED_OVER"));

    // Renaming, re-timing and removing people later must not rewrite the signed day.
    await service.saveSettings({ employees: [{ id: "ahmed", name: "اسم جديد" }, { id: "ali", name: "علي" }],
      shifts: [{ id: "morning", start: "10:00", end: "19:00" }] }, { id: String(admin._id) }, ksa("2026-03-12T10:00"));
    const { shifts } = await service.shiftHistory("2026-03", { now: ksa("2026-03-12T10:00") });
    const signed = shifts.find((shift) => shift.id === `${DAY}:morning`);
    assert.equal(signed.state, "received");
    assert.equal(signed.handedOver.name, "أحمد");
    assert.equal(signed.endsAt.toISOString(), ksa(`${DAY}T18:00`).toISOString());
    assert.equal(signed.notes, "التلاجة محتاجة فني");
    assert.equal(signed.items[0].note, "لبن بكرة ينتهي");
    assert.equal(signed.received.name, "عمر", "removed staff keep their signature");
    assert.deepEqual(signed.received.findings, [{ key: "cleaning", note: "الأرض مش نضيفة" }]);
    assert.equal(signed.handedOver.pinVerified, false);
    assert.equal("account" in signed.handedOver, false, "the login is for the manager only");
    assert.equal(shifts.find((shift) => shift.id === `${DAY}:night`).state, "missed");
  });

  await t.test("staff swap freely: any name can sign any shift", async () => {
    await reset();
    await handOver(`${DAY}T17:30`, { employeeId: "ali" });
    await receive(`${DAY}T17:40`, { employeeId: "ahmed" });
    await handOver(`${DAY}T21:30`, { employeeId: "ahmed" }, "mid");
    const { shifts } = await service.currentShifts({ now: ksa(`${DAY}T21:31`) });
    assert.deepEqual(shifts.filter((shift) => shift.handedOver).map((shift) => [shift.shiftId, shift.handedOver.name]),
      [["morning", "علي"], ["mid", "أحمد"]]);
  });

  await t.test("both sides sign for the cash in the drawer, and a difference stays on record", async () => {
    await reset();
    for (const cashHalala of [undefined, null, -1, 10.5, "450", 10_000_001]) {
      await assert.rejects(handOver(`${DAY}T17:30`, { cashHalala }), code("SHIFT_INVALID"), String(cashHalala));
    }
    await handOver(`${DAY}T17:30`, { cashHalala: 45050 });
    await assert.rejects(receive(`${DAY}T17:40`, { cashHalala: undefined }), code("SHIFT_INVALID"));
    await receive(`${DAY}T17:40`, { cashHalala: 43000 });
    await handOver(`${DAY}T21:30`, { cashHalala: 0 }, "mid");
    const cash = async (shiftId) => {
      const { shifts } = await service.currentShifts({ now: ksa(`${DAY}T21:31`) });
      const shift = shifts.find((row) => row.shiftId === shiftId);
      return [shift.handedOver.cashHalala, shift.received?.cashHalala];
    };
    assert.deepEqual(await cash("morning"), [45050, 43000]);
    assert.deepEqual(await cash("mid"), [0, undefined], "an empty drawer is a real answer");

    // A shift handed over before cash was asked for can still be received.
    await ShiftHandover.collection.updateOne({ _id: `${DAY}:mid` }, { $unset: { "handedOver.cashHalala": 1 } });
    await receive(`${DAY}T21:40`, { cashHalala: undefined }, "mid");
    assert.deepEqual(await cash("mid"), [null, null]);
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
    await reset({ ahmed: "4821", omar: "7350" });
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
    assert.deepEqual(settings.employees.map((employee) => employee.hasPin), [true, true, false]);
  });

  await t.test("settings reject a roster that cannot work", async () => {
    const save = (edit) => { const body = roster(); edit(body); return service.saveSettings(body, { id: String(admin._id) }); };
    for (const edit of [
      (body) => { body.employees.length = 1; },
      (body) => { body.employees[1].name = body.employees[0].name; },
      (body) => { body.employees[0].pin = "12"; },
      (body) => { body.employees[0].id = "a:b"; },
      (body) => { body.shifts = []; },
      (body) => { body.shifts[0].end = "25:00"; },
      (body) => { body.shifts[1] = { ...body.shifts[0], id: "copy" }; },
      (body) => { body.shifts[1].id = body.shifts[0].id; },
    ]) await assert.rejects(save(edit), code("SHIFT_INVALID"), String(edit));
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
