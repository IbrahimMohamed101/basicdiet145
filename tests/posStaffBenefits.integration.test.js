"use strict";
// D-100: real rs0 transactions, synthetic data only.
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const DashboardUser = require("../src/models/DashboardUser");
const PosCatalog = require("../src/models/PosCatalog");
const PosInvoice = require("../src/models/PosInvoice");
const PosOperation = require("../src/models/PosOperation");
const ActivityLog = require("../src/models/ActivityLog");
const { seedPosStagingCatalog, getCatalog } = require("../src/services/pos/catalogService");
const { issueStagingInvoice, recordStagingRefund, verifiedActor } = require("../src/services/pos/financialLedgerService");
const { expectedTotals } = require("../src/services/pos/expectedTotals");
const { createStaffMember, updateStaffMember, staffForCashier, staffMonthReport, staffStatement } =
  require("../src/services/pos/staffDirectory");

const opts = { testOnly: true };
let counter = 0;
const key = () => "staff-test-idempotency-" + String(counter += 1).padStart(6, "0");
const water = (quantity = 1) => ({ productId: "water", variantId: "bottle", quantity, addons: [] });

test("D-100: staff meals and discounts are decided and recorded by the server", async (t) => {
  const uri = process.env.MONGO_URI_TEST;
  if (process.env.NODE_ENV !== "test" || !uri?.includes("127.0.0.1") || !uri.includes("_ci_test")) {
    throw new Error("Only an explicit isolated local replica-set CI database is permitted.");
  }
  await mongoose.connect(uri, { autoIndex: true, serverSelectionTimeoutMS: 8000 });
  t.after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
  await mongoose.connection.dropDatabase();
  await PosCatalog.createIndexes();
  await seedPosStagingCatalog();
  const login = async (name, role) => {
    const user = await DashboardUser.create({ email: `${name}@pos-staging.invalid`,
      passwordHash: "test-hash-not-a-real-credential", role, name, isActive: true });
    return { dashboardUserId: String(user._id), dashboardUserRole: role };
  };
  const cashier = await login("cashier-one", "cashier");
  const cashier2 = await login("cashier-two", "cashier");
  const manager = await login("manager", "admin");
  const admin = await verifiedActor(manager);
  const catalog = await getCatalog();
  const revision = catalog.publishedRevision;
  const priceOf = (id, variantId) => catalog.published.products.find(p => p.id === id)
    .variants.find(v => v.id === variantId).prices.restaurant;
  const waterPrice = priceOf("water", "bottle");
  const meal = catalog.published.products.find(p => p.category === "meals" && p.hasAddons
    && p.variants[0].prices.restaurant > 0);
  const addon = catalog.published.products.find(p => p.category === "addons"
    && p.variants[0].prices.restaurant > 0 && (!meal.allowedAddonIds || meal.allowedAddonIds.includes(p.id)));
  const mealPrice = meal.variants[0].prices.restaurant;
  const addonPrice = addon.variants[0].prices.restaurant;
  const mealItem = (addons = []) => ({ productId: meal.id, variantId: meal.variants[0].id, quantity: 1, addons });
  const sale = (staff, items, extra = {}) => ({ revision, channel: "restaurant", serviceMode: "restaurant",
    items, staff, tender: { method: "cash", receivedHalalas: 1_000_000 }, ...extra });
  const sell = (body, who = cashier) => issueStagingInvoice(who, body, key(), opts).then(r => r.invoice);
  const code = expected => error => { assert.equal(error.code, expected, error.message); return true; };

  const ahmed = await createStaffMember({ name: "موظف تجريبي أ", jobTitle: "شيف" }, admin);
  assert.deepEqual([ahmed.code, ahmed.discountPercent, ahmed.mealsPerDay], ["1", 50, 1]);
  const as = (index = null, member = ahmed) =>
    ({ memberId: member.id, discountPercent: member.discountPercent, freeMealItemIndex: index });
  let first;

  await t.test("free item, half-price add-on and half-price rest on one invoice", async () => {
    first = await sell(sale(as(0), [mealItem([{ productId: addon.id, quantity: 1 }]), water(2)]));
    const [main, extra, rest] = first.lines;
    assert.equal(main.grossHalalas, 0);
    assert.equal(extra.grossHalalas, addonPrice - Math.floor((addonPrice * 5000 + 5000) / 10000));
    assert.equal(rest.grossHalalas, waterPrice);
    assert.equal(first.tender.changeHalalas, 1_000_000 - first.totals.grossHalalas);
    assert.deepEqual(first.staff, { memberId: ahmed.id, code: "1", name: ahmed.name, discountPercent: 50,
      freeMeal: { lineId: "i0", name: meal.name, variantLabel: meal.variants[0].label, valueHalalas: mealPrice } });
  });
  await t.test("a second meal the same day is refused; discounted purchases continue", async () => {
    await assert.rejects(sell(sale(as(0), [mealItem()])), code("POS_STAFF_MEAL_TAKEN"));
    const paid = await sell(sale(as(), [water()], { tender: { method: "network" } }));
    assert.equal(paid.totals.grossHalalas, waterPrice / 2);
    assert.equal(await PosOperation.countDocuments({ status: "pending" }), 0);
  });
  await t.test("two tills at the same instant give one meal", async () => {
    const twin = await createStaffMember({ name: "موظف تجريبي ب" }, admin);
    const results = await Promise.allSettled([cashier, cashier2].map(who => sell(sale(as(0, twin), [mealItem()]), who)));
    assert.deepEqual(results.map(r => r.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(results.find(r => r.status === "rejected").reason.code, "POS_STAFF_MEAL_TAKEN");
    const free = results.find(r => r.status === "fulfilled").value;
    assert.equal(free.totals.grossHalalas, 0);
    assert.equal(await PosInvoice.countDocuments({ "staff.memberId": twin.id }), 1);
  });
  await t.test("client cannot stack discounts, use apps, take two pieces or a stale percent", async () => {
    const half = { type: "percent", value: 50 };
    await assert.rejects(sell(sale(as(), [water()], { invoiceDiscount: half })), code("POS_STAFF_DISCOUNT_CONFLICT"));
    await assert.rejects(sell(sale(as(), [{ ...water(), discount: half }])), code("POS_STAFF_DISCOUNT_CONFLICT"));
    await assert.rejects(sell({ ...sale(as(), [water()]), channel: "keeta", appPaymentStatus: "paid" }),
      code("POS_INTENT_INVALID"));
    const other = await createStaffMember({ name: "موظف تجريبي ج" }, admin);
    await assert.rejects(sell(sale(as(0, other), [water(2)])), code("POS_STAFF_MEAL_INVALID"));
    await assert.rejects(sell(sale({ ...as(null, other), discountPercent: 90 }, [water()])), code("POS_STAFF_CHANGED"));
    await updateStaffMember(other.id, { isActive: false }, admin);
    await assert.rejects(sell(sale(as(null, other), [water()])), code("POS_STAFF_NOT_FOUND"));
    assert.equal(await PosOperation.countDocuments({ status: "pending" }), 0);
  });
  await t.test("a cashier cannot serve their own linked profile; the manager can", async () => {
    const own = await createStaffMember({ name: "كاشير تجريبي", dashboardUserId: cashier.dashboardUserId }, admin);
    await assert.rejects(sell(sale(as(0, own), [mealItem()])), code("POS_STAFF_SELF_SERVICE"));
    assert.equal((await sell(sale(as(0, own), [mealItem()]), manager)).totals.grossHalalas, 0);
    const picker = await staffForCashier(await verifiedActor(cashier));
    assert.equal(picker.members.find(m => m.id === own.id).selfService, true);
    assert.ok(picker.members.every(m => !("phone" in m)));
  });
  await t.test("only the manager returns a free meal, and that gives it back", async () => {
    const back = { invoiceId: String(first._id), reason: "الوجبة اتلغت", method: "cash",
      lines: [{ lineId: "i0", quantity: 1 }] };
    await assert.rejects(recordStagingRefund(cashier, back, key(), opts), code("POS_STAFF_MEAL_RETURN_FORBIDDEN"));
    assert.equal(await PosOperation.countDocuments({ status: "pending" }), 0);
    // Paid lines of the same invoice stay returnable by the cashier.
    await recordStagingRefund(cashier, { ...back, lines: [{ lineId: "i0:a0", quantity: 1 }] }, key(), opts);
    const note = (await recordStagingRefund(manager, back, key(), opts)).refund;
    assert.equal(note.totals.grossHalalas, 0);
    const again = await sell(sale(as(0), [mealItem()]));
    assert.equal(again.staff.freeMeal.lineId, "i0");
    await assert.rejects(sell(sale(as(0), [mealItem()])), code("POS_STAFF_MEAL_TAKEN"));
  });
  await t.test("statement, month report and closing agree; history survives a rename", async () => {
    await updateStaffMember(ahmed.id, { name: "اسم جديد", discountPercent: 30 }, admin);
    const month = first.businessDate.slice(0, 7);
    const statement = await staffStatement(ahmed.id, month);
    // water x2 at half + water at half; the add-on came back; one standing meal.
    assert.deepEqual(statement.totals, { paidHalalas: waterPrice * 1.5, discountHalalas: waterPrice * 1.5,
      mealCount: 1, mealValueHalalas: mealPrice, invoiceCount: 3 });
    assert.equal((await PosInvoice.findById(first._id).lean()).staff.name, "موظف تجريبي أ");
    const report = await staffMonthReport(month);
    const row = report.members.find(m => m.id === ahmed.id);
    assert.equal(row.paidHalalas, statement.totals.paidHalalas);
    assert.equal(report.totals.mealCount, 3);
    const day = await expectedTotals(first.businessDate);
    const { invoiceCount, ...money } = day.pos.staff;
    assert.equal(invoiceCount, report.totals.invoiceCount);
    assert.deepEqual(money, { paidHalalas: report.totals.paidHalalas, discountHalalas: report.totals.discountHalalas,
      mealCount: report.totals.mealCount, mealValueHalalas: report.totals.mealValueHalalas });
    assert.equal(day.expected.cashHalalas + day.expected.networkHalalas, report.totals.paidHalalas);
  });
  await t.test("profiles: duplicates and bad input refused; phone is never logged", async () => {
    await assert.rejects(createStaffMember({ name: "اسم جديد" }, admin), code("POS_STAFF_CONFLICT"));
    await assert.rejects(createStaffMember({ name: "x" }, admin), code("POS_STAFF_INVALID"));
    await assert.rejects(createStaffMember({ name: "موظف", discountPercent: 150 }, admin), code("POS_STAFF_INVALID"));
    const member = await createStaffMember({ name: "موظف تجريبي د", phone: "0500000000" }, admin);
    const logs = await ActivityLog.find({ entityId: member.id }).lean();
    assert.equal(logs.length, 1);
    assert.ok(!JSON.stringify(logs).includes("0500000000"));
  });
});
