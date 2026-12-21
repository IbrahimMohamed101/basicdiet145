"use strict";

process.env.NODE_ENV = "test";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  stripAddonDurationsUnlessAllowed,
  normalizeAddonDurationDays,
  loadAddonDurationPriceTable,
  resolveAddonDurationPriceOrThrow,
} = require("../src/services/subscription/addonDurationPricing");
const {
  appendDeferredAddonPlansToQuote,
  createAddonPlanAvailabilityQuoteResolver,
  preparePlanOnlyAddonSelections,
} = require("../src/services/installSubscriptionAddonPlanAvailabilityPolicy");

const SALAD = "64b000000000000000000101";
const PLAN_7 = "64b000000000000000000201";
const PLAN_26 = "64b000000000000000000202";
const PLAN_30 = "64b000000000000000000203";
const PLAN_7_B = "64b000000000000000000204";

const priceRows = [
  { addonPlanId: SALAD, basePlanId: PLAN_7, priceHalala: 7000, currency: "SAR", isActive: true },
  { addonPlanId: SALAD, basePlanId: PLAN_7_B, priceHalala: 7000, currency: "SAR", isActive: true },
  { addonPlanId: SALAD, basePlanId: PLAN_26, priceHalala: 23400, currency: "SAR", isActive: true },
  { addonPlanId: SALAD, basePlanId: PLAN_30, priceHalala: 27000, currency: "SAR", isActive: true },
];
const basePlans = [
  { _id: PLAN_7, daysCount: 7 },
  { _id: PLAN_7_B, daysCount: 7 },
  { _id: PLAN_26, daysCount: 26 },
  { _id: PLAN_30, daysCount: 30 },
];
const runtime = {
  async loadAddonPrices(ids) { return priceRows.filter((row) => ids.includes(row.addonPlanId)); },
  async loadBasePlans() { return basePlans; },
};

test("durationDays is optional and validated", () => {
  assert.equal(normalizeAddonDurationDays({ addonPlanId: SALAD }), null);
  assert.equal(normalizeAddonDurationDays({ durationDays: 7 }), 7);
  assert.equal(normalizeAddonDurationDays({ days: 26 }), 26);
  assert.equal(normalizeAddonDurationDays("legacy-id"), null);
  assert.throws(() => normalizeAddonDurationDays({ durationDays: 0 }), { code: "INVALID_ADDON_SELECTION" });
  assert.throws(() => normalizeAddonDurationDays({ durationDays: 2.5 }), { code: "INVALID_ADDON_SELECTION" });
});

test("price table is built from the existing matrix by base-plan length", async () => {
  const table = await loadAddonDurationPriceTable([SALAD], runtime);
  assert.deepEqual([...table.get(SALAD).entries()].sort((a, b) => a[0] - b[0]), [[7, 7000], [26, 23400], [30, 27000]]);
});

test("ambiguous price for a length is not offered", async () => {
  const table = await loadAddonDurationPriceTable([SALAD], {
    ...runtime,
    async loadAddonPrices() {
      return priceRows.map((row) => (row.basePlanId === PLAN_7_B ? { ...row, priceHalala: 9999 } : row));
    },
  });
  assert.equal(table.get(SALAD).has(7), false);
});

test("30-day package with 7-day salad uses the 7-day price", async () => {
  const table = await loadAddonDurationPriceTable([SALAD], runtime);
  assert.deepEqual(
    resolveAddonDurationPriceOrThrow({ addonPlanId: SALAD, durationDays: 7, planDaysCount: 30, table }),
    { durationDays: 7, unitPriceHalala: 7000 }
  );
  assert.equal(resolveAddonDurationPriceOrThrow({ addonPlanId: SALAD, durationDays: null, planDaysCount: 30, table }), null);
  assert.equal(resolveAddonDurationPriceOrThrow({ addonPlanId: SALAD, durationDays: 30, planDaysCount: 30, table }), null);
});

test("add-on longer than the package or with no price is refused", async () => {
  const table = await loadAddonDurationPriceTable([SALAD], runtime);
  assert.throws(
    () => resolveAddonDurationPriceOrThrow({ addonPlanId: SALAD, durationDays: 26, planDaysCount: 7, table }),
    { code: "ADDON_DURATION_EXCEEDS_PLAN" }
  );
  assert.throws(
    () => resolveAddonDurationPriceOrThrow({ addonPlanId: SALAD, durationDays: 14, planDaysCount: 30, table }),
    (error) => error.code === "ADDON_DURATION_NOT_AVAILABLE"
      && JSON.stringify(error.details.availableDurations) === JSON.stringify([7, 26, 30])
  );
});

test("plan-only add-on path: 26-day package + 7-day salad is priced and counted for 7 days", async () => {
  const saladPlan = {
    _id: SALAD,
    kind: "plan",
    isActive: true,
    isArchived: false,
    billingMode: "per_day",
    pricingMode: "base_plan_matrix",
    currency: "SAR",
    category: "salad",
    name: { ar: "سلطة", en: "Salad" },
    menuProductIds: [],
    menuCategoryKeys: [],
    maxPerDay: 1,
  };
  const prepared = await preparePlanOnlyAddonSelections(
    { addons: [{ addonPlanId: SALAD, quantityPerDay: 1, durationDays: 7 }] },
    { async loadAddonPlans() { return [saladPlan]; }, async loadMenuProducts() { return []; } }
  );
  assert.equal(prepared.deferredSelections.length, 1);
  assert.equal(prepared.deferredSelections[0].durationDays, 7);

  const quote = await appendDeferredAddonPlansToQuote(
    {
      plan: { _id: PLAN_26, daysCount: 26 },
      mealsPerDay: 1,
      breakdown: { basePlanPriceHalala: 100000, addonsTotalHalala: 0, deliveryFeeHalala: 0, premiumTotalHalala: 0, totalHalala: 100000 },
      addonItems: [],
      addonSubscriptions: [],
    },
    prepared.deferredSelections,
    {
      runtime: {
        async loadAddonPlanPrices() { return []; },
        loadAddonDurationPriceTable: (ids) => loadAddonDurationPriceTable(ids, runtime),
      },
    }
  );
  const item = quote.addonItems[0];
  assert.equal(item.durationDays, 7);
  assert.equal(item.includedTotalQty, 7);
  assert.equal(item.totalHalala, 7000);
  assert.equal(quote.addonSubscriptions[0].includedTotalQty, 7);
  assert.equal(quote.addonSubscriptions[0].durationDays, 7);
  assert.equal(quote.breakdown.addonsTotalHalala, 7000);
});

test("app callers never get an add-on length: it is stripped unless the dashboard allows it", () => {
  const payload = { planId: PLAN_26, addons: [{ addonPlanId: SALAD, quantityPerDay: 1, durationDays: 7 }, { addonPlanId: SALAD, days: 7 }, "legacy"] };
  const stripped = stripAddonDurationsUnlessAllowed(payload, undefined);
  assert.deepEqual(stripped.addons, [{ addonPlanId: SALAD, quantityPerDay: 1 }, { addonPlanId: SALAD }, "legacy"]);
  assert.equal(payload.addons[0].durationDays, 7, "caller payload is not mutated");
  assert.equal(stripAddonDurationsUnlessAllowed(payload, true), payload);
  const plain = { planId: PLAN_26, addons: [{ addonPlanId: SALAD }] };
  assert.equal(stripAddonDurationsUnlessAllowed(plain, false), plain);
});

test("quote resolver: app options drop durationDays before any pricing", async () => {
  const seen = [];
  const resolver = createAddonPlanAvailabilityQuoteResolver({
    original: async (payload, options) => { seen.push({ payload, options }); return { ok: true }; },
    runtime: { async loadAddonPlans() { return []; }, async loadMenuProducts() { return []; } },
  });
  const body = { planId: PLAN_26, addons: [{ addonPlanId: SALAD, quantityPerDay: 1, durationDays: 7 }] };
  await resolver(body, { lang: "ar" });
  await resolver(body, { lang: "ar", allowAddonDuration: true });
  assert.equal(seen[0].payload.addons[0].durationDays, undefined);
  assert.equal(seen[1].payload.addons[0].durationDays, 7);
});
