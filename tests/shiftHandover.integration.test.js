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
  const current = async (now) => (await service.currentHandovers({ now: ksa(now) })).handovers;
  const reset = async (pins) => {
    await Promise.all([ShiftHandover.deleteMany({}), ShiftHandoverSettings.deleteMany({})]);
    await service.saveSettings(roster(pins));
  };
  const handOver = (now, body = {}) => service.handOver({ actor, now: ksa(now),
    body: { id: "first", employeeId: "ahmed", items: allOk(), cashHalala: 45000, ...body } });
  const receive = (now, body = {}, shiftId = "first", shiftDate = DAY) => service.receive({ shiftDate, shiftId, actor,
    now: ksa(now), body: { employeeId: "omar", cashHalala: 45000, ...body } });

  await t.test("nothing can be signed before the manager adds the staff", async () => {
    const empty = await service.currentHandovers();
    assert.equal(empty.configured, false);
    assert.equal(empty.checklist.length, 4);
    await assert.rejects(handOver(`${DAY}T17:30`), code("SHIFT_NOT_CONFIGURED"));
  });

  await t.test("any hour works, and after midnight still counts as the evening before", async () => {
    await reset();
    for (const [id, now] of [["a", `${DAY}T05:00`], ["b", `${DAY}T21:00`], ["c", "2026-03-11T02:15"], ["d", "2026-03-11T04:59"]]) {
      await handOver(now, { id });
    }
    assert.deepEqual((await current("2026-03-11T04:59")).map((row) => row.id), ["d", "c", "b", "a"].map((id) => `${DAY}:${id}`));
    await handOver("2026-03-11T05:00", { id: "e" });
    const open = await current("2026-03-11T09:00");
    assert.equal(open[0].id, "2026-03-11:e");
    assert.deepEqual(open.slice(1).map((row) => row.shiftId), ["d", "c", "b"], "last night's still wait in the morning, older ones do not");
  });

  await t.test("a full cycle is recorded once and cannot be changed after receipt", async () => {
    await reset();
    await assert.rejects(handOver(`${DAY}T17:30`, { items: allOk().slice(1) }), code("SHIFT_INVALID"));
    await assert.rejects(handOver(`${DAY}T17:30`, { items: [{ key: "expiry", status: "issue" }, ...allOk().slice(1)] }), code("SHIFT_INVALID"));
    for (const id of [undefined, "a:b", ""]) await assert.rejects(handOver(`${DAY}T17:30`, { id }), code("SHIFT_INVALID"));
    await assert.rejects(receive(`${DAY}T17:30`), code("SHIFT_NOT_FOUND"));
    const taps = await Promise.all([1, 2].map(() => handOver(`${DAY}T17:30`, { notes: " التلاجة محتاجة فني ",
      items: [{ key: "expiry", status: "issue", note: "لبن بكرة ينتهي" }, ...allOk().slice(1)] })));
    assert.deepEqual(taps, [{ id: `${DAY}:first` }, { id: `${DAY}:first` }]);
    assert.equal(await ShiftHandover.countDocuments(), 1, "a repeated tap is one handover");
    assert.equal((await current(`${DAY}T17:31`))[0].state, "awaiting");
    await assert.rejects(receive(`${DAY}T17:35`, { employeeId: "ahmed" }), code("SHIFT_INVALID"));
    await assert.rejects(receive(`${DAY}T17:35`, { employeeId: undefined }), code("SHIFT_INVALID"));
    await receive(`${DAY}T17:40`, { findings: [{ key: "cleaning", note: "الأرض مش نضيفة" }], notes: "تمام" });
    await assert.rejects(receive(`${DAY}T17:41`), code("SHIFT_ALREADY_RECEIVED"));
    await handOver(`${DAY}T17:42`, { notes: "تعديل" });

    // Renaming and removing people later must not rewrite the signed day.
    await service.saveSettings({ employees: [{ id: "ahmed", name: "اسم جديد" }, { id: "ali", name: "علي" }] });
    const { handovers: [signed] } = await service.handoverHistory("2026-03", { now: ksa("2026-03-12T10:00") });
    assert.equal(signed.state, "received");
    assert.equal(signed.handedOver.name, "أحمد");
    assert.equal(signed.notes, "التلاجة محتاجة فني", "a late repeat changes nothing");
    assert.equal(signed.items[0].note, "لبن بكرة ينتهي");
    assert.equal(signed.received.name, "عمر", "removed staff keep their signature");
    assert.deepEqual(signed.received.findings, [{ key: "cleaning", note: "الأرض مش نضيفة" }]);
    assert.equal(signed.handedOver.pinVerified, false);
    assert.equal("account" in signed.handedOver, false, "the login is for the manager only");
  });

  await t.test("one person can hand over twice in a day, and an unreceived one never blocks the next", async () => {
    await reset();
    await handOver(`${DAY}T13:00`, { id: "noon" });
    await handOver(`${DAY}T21:00`, { id: "evening" });
    await receive(`${DAY}T21:05`, { employeeId: "ali" }, "evening");
    assert.deepEqual((await current(`${DAY}T21:06`)).map((row) => [row.shiftId, row.state]), [["evening", "received"], ["noon", "awaiting"]]);
    await assert.rejects(receive("2026-03-11T13:01", {}, "noon"), code("SHIFT_RECEIPT_CLOSED"));
    const history = await service.handoverHistory("2026-03", { now: ksa("2026-03-11T13:01"), isAdmin: true });
    assert.equal(history.handovers[1].state, "unreceived");
    assert.equal(history.handovers[1].handedOver.account, "cashier@shift-test.invalid");
    assert.deepEqual((await service.handoverHistory("2026-02")).handovers, []);
  });

  await t.test("both sides write any cash amount they like", async () => {
    await reset();
    for (const cashHalala of [undefined, null, -1, 10.5, "450"]) {
      await assert.rejects(handOver(`${DAY}T17:30`, { cashHalala }), code("SHIFT_INVALID"), String(cashHalala));
    }
    await handOver(`${DAY}T17:30`, { cashHalala: 99_999_999_999 });
    await assert.rejects(receive(`${DAY}T17:40`, { cashHalala: undefined }), code("SHIFT_INVALID"));
    await receive(`${DAY}T17:40`, { cashHalala: 43000 });
    await handOver(`${DAY}T21:30`, { id: "empty", cashHalala: 0 });
    assert.deepEqual((await current(`${DAY}T21:31`)).map((row) => [row.handedOver.cashHalala, row.received?.cashHalala]),
      [[0, undefined], [99_999_999_999, 43000]]);
  });

  await t.test("handovers signed under the old timetable stay readable and can still be received", async () => {
    await reset();
    await ShiftHandoverSettings.collection.updateOne({ _id: "default" }, { $set: { startedAt: new Date(),
      schedules: [{ effectiveFrom: DAY, shifts: [{ id: "shift-1", start: "09:00", end: "18:00" }] }] } });
    await handOver(`${DAY}T19:20`, { id: "shift-1" });
    await ShiftHandover.collection.updateOne({ _id: `${DAY}:shift-1` },
      { $set: { shift: { id: "shift-1", start: "09:00", end: "18:00" } }, $unset: { "handedOver.cashHalala": 1 } });
    await receive(`${DAY}T19:25`, { cashHalala: undefined }, "shift-1");
    const [old] = await current(`${DAY}T19:30`);
    assert.deepEqual([old.state, old.handedOver.cashHalala, old.received.cashHalala], ["received", null, null]);
    await service.saveSettings(roster());
    assert.equal((await service.getSettings()).employees.length, 3);
  });

  await t.test("a PIN proves who signed, in Arabic or Latin digits, and locks after five misses", async () => {
    await reset({ ahmed: "4821", omar: "7350" });
    await assert.rejects(handOver(`${DAY}T17:30`), code("SHIFT_PIN_WRONG"));
    await handOver(`${DAY}T17:30`, { pin: "٤٨٢١" });
    assert.equal((await ShiftHandover.findById(`${DAY}:first`)).handedOver.pinVerified, true);
    const guesses = await Promise.allSettled(Array.from({ length: 7 }, () => receive(`${DAY}T17:40`, { pin: "0000" })));
    assert.ok(guesses.every((guess) => guess.status === "rejected"));
    await assert.rejects(receive(`${DAY}T17:41`, { pin: "7350" }), code("SHIFT_PIN_LOCKED"));
    // Saving the roster without touching the PIN must not unlock or clear it.
    await service.saveSettings(roster());
    await assert.rejects(receive(`${DAY}T17:43`, { pin: "7350" }), code("SHIFT_PIN_LOCKED"));
    await receive(`${DAY}T17:46`, { pin: "7350" });
    const settings = await service.getSettings();
    assert.equal(JSON.stringify(settings).includes("pinHash"), false);
    assert.deepEqual(settings.employees.map((employee) => employee.hasPin), [true, true, false]);
  });

  await t.test("settings reject a roster that cannot work", async () => {
    const save = (edit) => { const body = roster(); edit(body); return service.saveSettings(body); };
    for (const edit of [
      (body) => { body.employees.length = 1; },
      (body) => { body.employees[1].name = body.employees[0].name; },
      (body) => { body.employees[0].pin = "12"; },
      (body) => { body.employees[0].id = "a:b"; },
      (body) => { body.employees[1].id = body.employees[0].id; },
    ]) await assert.rejects(save(edit), code("SHIFT_INVALID"), String(edit));
  });

  await t.test("every role reads and signs, only managers edit the staff", async () => {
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
      const empty = await call("/hand-over", courier, { method: "POST", body: "{}" });
      assert.equal(empty.status, 400);
      const denied = await call(`/${DAY}/ghost/receive`, courier, { method: "POST", body: "{}" });
      assert.equal(denied.status, 404);
      assert.equal((await denied.json()).error.code, "SHIFT_NOT_FOUND");
    } finally { server.close(); }
  });
});
