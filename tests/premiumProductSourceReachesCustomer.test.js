"use strict";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "premium-product-source-jwt";
process.env.DASHBOARD_JWT_SECRET = process.env.DASHBOARD_JWT_SECRET || "premium-product-source-dashboard";
process.env.ALLOW_CATALOG_RESET = "true";
process.env.BOOTSTRAP_SYNC = "true";

const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const request = require("supertest");

const { createApp } = require("../src/app");
const MealBuilderConfig = require("../src/models/MealBuilderConfig");
const MenuOption = require("../src/models/MenuOption");
const MenuOptionGroup = require("../src/models/MenuOptionGroup");
const MenuProduct = require("../src/models/MenuProduct");
const PremiumUpgradeConfig = require("../src/models/PremiumUpgradeConfig");
const ProductGroupOption = require("../src/models/ProductGroupOption");
const Subscription = require("../src/models/Subscription");
const { seedCatalog } = require("../scripts/bootstrap/seed-catalog");
const mealBuilderConfigService = require("../src/services/subscription/mealBuilderConfigService");
const {
  validateCanonicalMealSlots,
} = require("../src/services/subscription/canonicalMealSlotPlannerService");
const {
  matchProteinForProduct,
  repairUnreachablePremiumMealConfigs,
} = require("../src/services/subscription/premiumMealProteinLinkService");
const { invalidateMenuDeliveryOptimizationCache } = require("../src/services/installMenuDeliveryOptimization");
const { dashboardAuth } = require("./helpers/dashboardAuthHelper");

const PREMIUM = "/api/dashboard/premium-upgrades";
const NAME = "وجبة جمبري 100 جرام";
let api;
let headers;

// Mirrors production: the one-time product and the subscription protein are
// separate records that share only their Arabic name.
async function createFixture() {
  const [basicMeal, proteins, carbs] = await Promise.all([
    MenuProduct.findOne({ key: "basic_meal" }).lean(),
    MenuOptionGroup.findOne({ key: "proteins" }).lean(),
    MenuOptionGroup.findOne({ key: "carbs" }).lean(),
  ]);
  const open = { isActive: true, isVisible: true, isAvailable: true, publishedAt: new Date() };
  const product = await MenuProduct.create({
    categoryId: basicMeal.categoryId,
    key: "meals_100g_shrimp_meal_test",
    name: { ar: NAME, en: "100g Shrimp Meal" },
    itemType: "product",
    priceHalala: 3900,
    ...open,
  });
  const dessert = await MenuProduct.create({
    categoryId: basicMeal.categoryId,
    key: "not_a_protein_test",
    name: { ar: "حلى", en: "Dessert" },
    itemType: "product",
    priceHalala: 900,
    ...open,
  });
  const protein = await MenuOption.create({
    groupId: proteins._id,
    key: "shrimp_protein",
    name: { ar: `  ${NAME}`, en: "Shrimp" },
    displayCategoryKey: "fish",
    proteinFamilyKey: "fish",
    selectionType: "standard_meal",
    ...open,
  });
  // The seeded shrimp still exists under the same name. It is hidden from
  // customers because its own upgrade was switched off.
  const seeded = await MenuOption.findOneAndUpdate({ key: "shrimp" }, { $set: { "name.ar": NAME } });
  assert(seeded, "the seeded shrimp exists");
  await PremiumUpgradeConfig.updateOne({ premiumKey: "shrimp" }, { $set: { isEnabled: false } });
  await ProductGroupOption.create({
    productId: basicMeal._id,
    groupId: proteins._id,
    optionId: protein._id,
    isActive: true,
    isVisible: true,
    isAvailable: true,
  });
  const carbRelation = await ProductGroupOption.findOne({ productId: basicMeal._id, groupId: carbs._id }).lean();
  return { basicMeal, proteins, carbs, carbId: carbRelation.optionId, product, dessert, protein };
}

// As the admin did: the protein leaves its ordinary card when it turns premium.
async function publishCardsWithout(protein) {
  const sections = (await mealBuilderConfigService.buildDefaultVisualTemplateSections())
    .map((section) => ({
      ...section,
      selectedOptionIds: (section.selectedOptionIds || []).filter((id) => String(id) !== String(protein._id)),
    }));
  await MealBuilderConfig.deleteMany({});
  await MealBuilderConfig.create({
    status: "published",
    isCurrent: true,
    contractVersion: "subscription_meal_builder.v1",
    versionNumber: 1,
    revisionHash: "premium-product-source",
    source: "dashboard",
    publishedAt: new Date(),
    sections,
  });
}

async function customerMenu() {
  const response = await api.get("/api/subscriptions/meal-planner-menu?lang=ar");
  assert.equal(response.status, 200);
  return response.body.data;
}

/** The option rows the customer app shows for one item, across every section. */
function optionRows(catalog, optionId) {
  return (catalog.sections || []).flatMap((section) => (section.products || [])
    .flatMap((product) => (product.optionGroups || [])
      .flatMap((group) => (group.options || [])
        .filter((option) => String(option.id) === String(optionId))
        .map((option) => ({ ...option, section: section.key, productId: product.id, groupId: group.id })))));
}

async function assertSoldAsPremium(f, priceHalala, label) {
  const menu = await customerMenu();
  for (const name of ["plannerCatalog", "builderCatalog", "builderCatalogV2"]) {
    const rows = optionRows(menu[name], f.protein._id);
    assert.equal(rows.length, 1, `${label}: one row in ${name}: ${JSON.stringify(rows)}`);
    assert.equal(rows[0].isPremium, true, `${label}: premium in ${name}`);
    assert.equal(rows[0].premiumKey, "shrimp_protein", `${label}: key in ${name}`);
    assert.equal(rows[0].extraFeeHalala, priceHalala, `${label}: price in ${name}`);
  }
}

function chooseShrimp(f, subscription = null) {
  return validateCanonicalMealSlots({
    subscription,
    mealSlots: [{
      slotIndex: 1,
      selectionType: "premium_meal",
      productId: String(f.basicMeal._id),
      selectedOptions: [
        { groupId: String(f.proteins._id), optionId: String(f.protein._id) },
        { groupId: String(f.carbs._id), optionId: String(f.carbId), grams: 150 },
      ],
    }],
    mealsPerDayLimit: 1,
    maxSlotCount: 1,
  });
}

async function addShrimp(f, body = {}) {
  return api.post(PREMIUM).set(headers).send({
    kind: "product",
    sourceId: String(f.product._id),
    upgradeDeltaHalala: 2000,
    currency: "SAR",
    isActive: true,
    isVisible: true,
    sortOrder: 10,
    ...body,
  });
}

function testMatching() {
  const option = (id, extra = {}) => ({ _id: id, key: id, name: { ar: NAME }, ...extra });
  const match = (product, selectable, { premium = [], off = [] } = {}) => {
    const found = matchProteinForProduct({ name: { ar: NAME }, ...product }, {
      selectable, premiumIds: new Set(premium), switchedOffIds: new Set(off),
    });
    return found && found._id;
  };
  const other = { name: { ar: "صنف آخر" } };
  const linked = { catalogItemId: "c1" };

  assert.equal(match({}, [option("shrimp"), option("mine")]), "mine", "hidden built-in key loses");
  assert.equal(match({}, [option("shrimp"), option("mine")], { premium: ["shrimp"] }), "shrimp", "already premium wins");
  assert.equal(match({}, [option("a"), option("b")]), null, "two visible namesakes are not guessed");
  assert.equal(match({}, [option("a"), option("b")], { off: ["a"] }), "b", "switched off loses");
  assert.equal(match(linked, [option("shrimp", linked), option("mine")]), "mine", "linked but hidden loses to a visible namesake");
  assert.equal(match(linked, [option("shrimp", linked)]), "shrimp", "the only match is kept");
  assert.equal(
    match(linked, [option("a", { ...linked, ...other }), option("b", linked)], { premium: ["a"] }),
    "b", "the name settles duplicate catalog links"
  );
  assert.equal(
    match(linked, [option("a", { ...linked, ...other }), option("b", { ...linked, ...other })], { premium: ["a"] }),
    null, "premium alone never picks a differently named protein"
  );
  assert.equal(match(linked, [option("a", { ...linked, ...other })]), "a", "a single catalog link is enough");
}

async function run() {
  testMatching();
  const mongo = await MongoMemoryServer.create();
  process.env.MONGO_URI = mongo.getUri("premium_product_source");
  process.env.MONGODB_URI = process.env.MONGO_URI;
  await mongoose.connect(process.env.MONGO_URI);
  try {
    api = request(createApp());
    headers = (await dashboardAuth("admin", "meal-planner-live-items")).headers;
    await seedCatalog({ reset: true, sync: true });
    const f = await createFixture();
    await publishCardsWithout(f.protein);

    // Adding the one-time product from the dashboard's default tab.
    let response = await addShrimp(f);
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(response.body.data.key, "shrimp_protein");
    assert.equal(response.body.data.source.id, String(f.protein._id));
    await assertSoldAsPremium(f, 2000, "added as a product");

    // Choosing it for a day must be accepted and charged, not only displayed.
    let draft = await chooseShrimp(f);
    assert.notEqual(draft.valid, false, JSON.stringify(draft.slotErrors));
    assert.equal(draft.processedSlots[0].premiumKey, "shrimp_protein");
    assert.equal(draft.processedSlots[0].premiumSource, "pending_payment");
    assert.equal(draft.processedSlots[0].premiumExtraFeeHalala, 2000);
    draft = await chooseShrimp(f, { premiumBalance: [{ premiumKey: "shrimp_protein", remainingQty: 1 }] });
    assert.equal(draft.processedSlots[0].premiumSource, "balance");
    assert.equal(draft.processedSlots[0].premiumExtraFeeHalala, 0);

    // Remove it, then add it back.
    const id = response.body.data.id;
    response = await api.post(`${PREMIUM}/${id}/archive`).set(headers).send({ reason: "test" });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    draft = await chooseShrimp(f);
    assert.equal(draft.valid, false, "a removed premium protein is no longer accepted");
    response = await addShrimp(f, { upgradeDeltaHalala: 2500 });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    await assertSoldAsPremium(f, 2500, "added back");

    // Same protein again, whichever tab it comes from.
    assert.equal((await addShrimp(f)).status, 409);
    assert.equal((await addShrimp(f, { kind: "option", sourceId: String(f.protein._id) })).status, 409);

    // A product that is not a meal protein is refused instead of vanishing.
    response = await addShrimp(f, { sourceId: String(f.dessert._id) });
    assert.equal(response.status, 422, JSON.stringify(response.body));
    assert.match(JSON.stringify(response.body), /PREMIUM_SOURCE_NOT_IN_MEAL/);

    // Adding the protein itself, without a relation id, as the dashboard does.
    await PremiumUpgradeConfig.deleteOne({ premiumKey: "shrimp_protein" });
    response = await addShrimp(f, { kind: "option", sourceId: String(f.protein._id), upgradeDeltaHalala: 1800 });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    await assertSoldAsPremium(f, 1800, "added as an option");

    // Rows saved before this fix are repaired once.
    await PremiumUpgradeConfig.deleteOne({ premiumKey: "shrimp_protein" });
    const legacy = {
      sourceType: "menu_product",
      sourceId: f.product._id,
      sourceProductId: f.product._id,
      selectionType: "premium_meal",
      premiumKey: f.product.key,
      upgradeDeltaHalala: 2200,
    };
    const stored = await PremiumUpgradeConfig.create(legacy);
    const holder = await Subscription.collection.insertOne({ premiumBalance: [{ premiumKey: f.product.key }] });
    let summary = await repairUnreachablePremiumMealConfigs();
    assert.equal(summary.skipped.find((row) => row.premiumKey === f.product.key).reason, "CREDITS_HELD_BY_CUSTOMERS");
    await Subscription.collection.deleteOne({ _id: holder.insertedId });

    const salad = await PremiumUpgradeConfig.findOne({ premiumKey: "premium_large_salad" }).lean();
    summary = await repairUnreachablePremiumMealConfigs();
    assert.deepEqual(summary.converted, [{ from: f.product.key, to: "shrimp_protein" }]);
    assert.equal(String((await PremiumUpgradeConfig.findOne({ premiumKey: "shrimp_protein" }))._id), String(stored._id));
    // The server repairs before it starts serving, so nothing is cached yet.
    invalidateMenuDeliveryOptimizationCache();
    await assertSoldAsPremium(f, 2200, "repaired");
    assert.deepEqual((await repairUnreachablePremiumMealConfigs()).converted, [], "repair runs once");

    // The protein was premium before and got archived: its row comes back.
    await PremiumUpgradeConfig.updateOne({ _id: stored._id }, { $set: { status: "archived", isEnabled: false } });
    const again = await PremiumUpgradeConfig.create({ ...legacy, upgradeDeltaHalala: 2300 });
    const total = await PremiumUpgradeConfig.countDocuments();
    summary = await repairUnreachablePremiumMealConfigs();
    assert.deepEqual(summary.converted, [{ from: f.product.key, to: "shrimp_protein" }]);
    assert.equal(await PremiumUpgradeConfig.countDocuments(), total, "no row is deleted");
    assert.equal((await PremiumUpgradeConfig.findById(again._id)).status, "archived");
    invalidateMenuDeliveryOptimizationCache();
    await assertSoldAsPremium(f, 2300, "revived");
    assert.deepEqual(
      await PremiumUpgradeConfig.findOne({ premiumKey: "premium_large_salad" }).lean(),
      salad,
      "the salad stays a product"
    );

    console.log("premiumProductSourceReachesCustomer.test.js passed");
  } finally {
    await mongoose.disconnect();
    await mongo.stop();
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
