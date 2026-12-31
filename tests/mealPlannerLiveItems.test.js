"use strict";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "meal-planner-live-items-jwt";
process.env.DASHBOARD_JWT_SECRET = process.env.DASHBOARD_JWT_SECRET || "meal-planner-live-items-dashboard";

const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const request = require("supertest");

const { createApp } = require("../src/app");
const CatalogItem = require("../src/models/CatalogItem");
const MealBuilderConfig = require("../src/models/MealBuilderConfig");
const MenuAuditLog = require("../src/models/MenuAuditLog");
const MenuCategory = require("../src/models/MenuCategory");
const MenuOption = require("../src/models/MenuOption");
const MenuOptionGroup = require("../src/models/MenuOptionGroup");
const MenuProduct = require("../src/models/MenuProduct");
const ProductGroupOption = require("../src/models/ProductGroupOption");
const ProductOptionGroup = require("../src/models/ProductOptionGroup");
const mealBuilderConfigService = require("../src/services/subscription/mealBuilderConfigService");
const { dashboardAuth } = require("./helpers/dashboardAuthHelper");

const BASE = "/api/dashboard/meal-builder";
let api;
let headers;

function expectStatus(response, status, label) {
  assert.equal(response.status, status, `${label}: got ${response.status} ${JSON.stringify(response.body).slice(0, 1500)}`);
  return response.body.data;
}

async function createFixture() {
  const now = new Date();
  const open = { isActive: true, isVisible: true, isAvailable: true, publishedAt: now };
  const category = await MenuCategory.create({ key: "live_meals", name: { ar: "وجبات", en: "Meals" }, ...open });
  const [basicMeal, burger, wrap] = await MenuProduct.insertMany([
    { key: "basic_meal", name: { ar: "وجبة بيسك", en: "Basic Meal" }, itemType: "basic_meal", isCustomizable: true, ui: { cardVariant: "hero_builder" } },
    { key: "live_burger", name: { ar: "برجر", en: "Burger" }, itemType: "full_meal_product" },
    { key: "live_wrap", name: { ar: "راب", en: "Wrap" }, itemType: "full_meal_product", availableFor: ["subscription"] },
  ].map((row) => ({ categoryId: category._id, pricingModel: "fixed", priceHalala: 1900, ...open, ...row })));
  const [proteins, carbs] = await MenuOptionGroup.insertMany([
    { key: "proteins", name: { ar: "البروتين", en: "Proteins" }, ...open },
    { key: "carbs", name: { ar: "النشويات", en: "Carbs" }, ...open },
  ]);
  const link = { isActive: true, isVisible: true, isAvailable: true };
  await ProductOptionGroup.insertMany([
    { productId: basicMeal._id, groupId: proteins._id, minSelections: 0, maxSelections: 1, ...link },
    { productId: basicMeal._id, groupId: carbs._id, minSelections: 1, maxSelections: 2, isRequired: true, ...link },
  ]);
  const chicken = { groupId: proteins._id, proteinFamilyKey: "chicken", displayCategoryKey: "chicken", selectionType: "standard_meal" };
  const carb = { groupId: carbs._id, displayCategoryKey: "standard_carbs", selectionType: "standard_meal" };
  const [bbq, grilled, rice, pasta] = await MenuOption.insertMany([
    { ...chicken, key: "bbq_chicken", name: { ar: "دجاج باربكيو", en: "BBQ Chicken" }, ...open },
    { ...chicken, key: "grilled_chicken", name: { ar: "دجاج مشوي", en: "Grilled Chicken" }, ...open },
    { ...carb, key: "white_rice", name: { ar: "رز أبيض", en: "White Rice" }, ...open },
    { ...carb, key: "red_pasta", name: { ar: "مكرونة حمراء", en: "Red Pasta" }, ...open },
  ]);
  await ProductGroupOption.insertMany([
    ...[bbq, grilled].map((option) => ({ productId: basicMeal._id, groupId: proteins._id, optionId: option._id, ...link })),
    { productId: basicMeal._id, groupId: carbs._id, optionId: rice._id, ...link },
  ]);
  return { basicMeal, burger, wrap, proteins, carbs, bbq, grilled, rice, pasta };
}

function cards(f) {
  const optionCard = {
    cardType: "option_family",
    productContextId: String(f.basicMeal._id),
    selectionType: "standard_meal",
    required: true,
    minSelections: 1,
    visible: true,
  };
  return [
    {
      ...optionCard,
      key: "chicken",
      titleOverride: { ar: "دجاج", en: "Chicken" },
      optionRole: "protein",
      familyKey: "chicken",
      sourceGroupId: String(f.proteins._id),
      selectedOptionIds: [String(f.bbq._id), String(f.grilled._id)],
      maxSelections: 1,
      sortOrder: 10,
    },
    {
      ...optionCard,
      key: "carbs",
      titleOverride: { ar: "النشويات", en: "Carbs" },
      optionRole: "carbs",
      sourceGroupId: String(f.carbs._id),
      selectedOptionIds: [String(f.rice._id)],
      maxSelections: 2,
      multiSelect: true,
      rules: { maxTotalGrams: 300, maxTypes: 2 },
      sortOrder: 20,
    },
    {
      cardType: "direct_product",
      key: "meals",
      titleOverride: { ar: "وجبات جاهزة", en: "Full meals" },
      selectionType: "full_meal_product",
      selectedProductIds: [String(f.burger._id), String(f.wrap._id)],
      visible: true,
      sortOrder: 30,
    },
  ];
}

/** Every item name the customer app can read, in both served catalogs. */
async function customerMenu() {
  const response = await api.get("/api/subscriptions/meal-planner-menu?lang=ar");
  const data = expectStatus(response, 200, "customer menu");
  return JSON.stringify([data.builderCatalog, data.builderCatalogV2, data.plannerCatalog]);
}

async function assertCustomerSees(item, visible, label) {
  assert.equal((await customerMenu()).includes(String(item._id || item)), visible, label);
}

async function setOpen(type, item, isOpen) {
  return expectStatus(
    await api.patch(`${BASE}/live-items/${type}/${item._id || item}`).set(headers).send({ isOpen }),
    200,
    `${isOpen ? "open" : "close"} ${type}`
  );
}

async function publish(label) {
  return expectStatus(await api.post(`${BASE}/publish`).set(headers).send({}), 200, label);
}

async function draftSections() {
  return (await MealBuilderConfig.findOne({ status: "draft", isCurrent: true }).lean()).sections;
}

async function testCloseAndOpenOption(f) {
  let live = expectStatus(await api.get(`${BASE}/live-items`).set(headers), 200, "live items");
  assert.deepEqual(live.cards.map((card) => [card.key, card.role, card.items.length]), [
    ["chicken", "protein", 2],
    ["carbs", "carbs", 1],
    ["meals", "product", 2],
  ]);
  assert.equal(live.hasUnpublishedChanges, false);
  assert.deepEqual(live.cards[1].addable.map((row) => row.key), ["red_pasta"]);

  await assertCustomerSees(f.bbq, true, "BBQ chicken starts open");
  const versions = await MealBuilderConfig.countDocuments({});
  const closed = await setOpen("option", f.bbq, false);
  assert.equal(closed.isOpen, false);
  assert.deepEqual(closed.closedReasons, ["CLOSED_FOR_SUBSCRIPTION"]);
  await assertCustomerSees(f.bbq, false, "closing applies on the very next read, without publishing");
  await assertCustomerSees(f.grilled, true, "other proteins stay open");
  assert.equal(await MealBuilderConfig.countDocuments({}), versions, "closing does not touch cards");
  assert.equal((await MenuOption.findById(f.bbq._id).lean()).isAvailable, true, "one-time orders keep selling it");

  live = expectStatus(await api.get(`${BASE}/live-items`).set(headers), 200, "live items after close");
  assert.equal(live.cards[0].items.find((item) => item.key === "bbq_chicken").isOpen, false, "a closed item stays listed so it can be reopened");
  assert.equal(await MenuAuditLog.countDocuments({ entityId: f.bbq._id, action: "subscription_closed" }), 1);

  await setOpen("option", f.bbq, true);
  await assertCustomerSees(f.bbq, true, "opening applies immediately");
}

async function testOpenClearsEveryClosure(f) {
  await MenuOption.updateOne({ _id: f.bbq._id }, { $set: { isAvailable: false, isVisible: false } });
  await ProductGroupOption.updateOne({ optionId: f.bbq._id }, { $set: { isAvailable: false } });
  const opened = await setOpen("option", f.bbq, true);
  assert.equal(opened.isOpen, true);
  await assertCustomerSees(f.bbq, true, "one click opens an item closed from any screen");
}

async function testProductLevelClosure(f) {
  const path = `/api/dashboard/menu/products/${f.basicMeal._id}/option-groups/${f.proteins._id}/options/${f.bbq._id}/availability`;
  expectStatus(await api.patch(path).set(headers).send({ isAvailable: false }), 200, "close inside product");
  const catalog = await mealBuilderConfigService.buildPlannerCatalogFromPublishedBuilder({ lang: "ar" });
  assert(!JSON.stringify(catalog).includes(String(f.bbq._id)), "closing a protein inside the product hides it from subscribers");

  // Saving the card again must not silently reopen it.
  expectStatus(
    await api.put(`${BASE}/sections/chicken/items`).set(headers).send({ optionIds: [String(f.bbq._id), String(f.grilled._id)] }),
    200,
    "save card holding a closed item"
  );
  assert.equal((await ProductGroupOption.findOne({ optionId: f.bbq._id }).lean()).isAvailable, false);
  await setOpen("option", f.bbq, true);
}

async function testClosedItemDoesNotBlockTheRest(f) {
  await setOpen("option", f.bbq, false);
  await setOpen("product", f.burger, false);

  expectStatus(
    await api.post(`${BASE}/sections/carbs/options`).set(headers).send({ optionIds: [String(f.pasta._id)] }),
    200,
    "edit another card"
  );
  expectStatus(
    await api.patch(`${BASE}/sections/chicken`).set(headers).send({ titleOverride: { ar: "الدجاج", en: "Chicken" } }),
    200,
    "edit the card that holds the closed item"
  );
  expectStatus(
    await api.patch(`${BASE}/sections/meals`).set(headers).send({ titleOverride: { ar: "وجبات", en: "Meals" } }),
    200,
    "edit the card that holds the closed product"
  );
  const live = expectStatus(await api.get(`${BASE}/live-items`).set(headers), 200, "live items with a draft");
  assert.equal(live.hasUnpublishedChanges, true);

  const result = await publish("publish while an item is closed");
  const warnings = result.validation.warnings.filter((issue) => issue.code === "MEAL_BUILDER_ITEM_CLOSED");
  assert.deepEqual(warnings.map((issue) => issue.itemKey).sort(), ["bbq_chicken", "live_burger"]);
  await assertCustomerSees(f.pasta, true, "the new carb is live");
  await assertCustomerSees(f.bbq, false, "publishing does not reopen the closed protein");

  await setOpen("option", f.bbq, true);
  await setOpen("product", f.burger, true);
  await assertCustomerSees(f.bbq, true, "reopened after publish");
}

async function testRenamedOption(f) {
  const name = { ar: "دجاج باربكيو الأسبوع", en: "Weekly BBQ" };
  const published = { status: "published", isCurrent: true, "sections.key": "chicken" };
  const field = "sections.$.metadata.optionNameOverrides";
  await MealBuilderConfig.updateOne(published, { $set: { [field]: { [String(f.bbq._id)]: name } } });
  const live = expectStatus(await api.get(`${BASE}/live-items`).set(headers), 200, "renamed option");
  assert.deepEqual(live.cards[0].items.find((item) => item.key === "bbq_chicken").name, name, "staff see the customer name");
  assert.deepEqual((await setOpen("option", f.bbq, true)).name, name);
  await MealBuilderConfig.updateOne(published, { $unset: { [field]: 1 } });
}

async function testDraftFlag() {
  const flag = async () => expectStatus(await api.get(`${BASE}/live-items`).set(headers), 200, "draft flag").hasUnpublishedChanges;
  const rename = async (ar) => expectStatus(
    await api.patch(`${BASE}/sections/chicken`).set(headers).send({ titleOverride: { ar, en: "Chicken" } }),
    200,
    "rename card"
  );
  await publish("clean state");
  assert.equal(await flag(), false);
  await rename("دجاج مشكل");
  assert.equal(await flag(), true, "a title-only draft edit is still an unpublished change");
  await publish("publish title");
  assert.equal(await flag(), false);

  const reversed = [...(await draftSections()).find((section) => section.key === "chicken").selectedOptionIds].reverse().map(String);
  expectStatus(await api.put(`${BASE}/sections/chicken/items`).set(headers).send({ optionIds: reversed }), 200, "reorder card");
  assert.equal(await flag(), true, "a new item order is an unpublished change");
  await publish("publish order");
  assert.equal(await flag(), false);
}

async function testAddOptionWithClosedCatalogItem(f) {
  const catalogItem = await CatalogItem.create({ key: "live_closed_carb", nameI18n: { ar: "كينوا", en: "Quinoa" }, itemKind: "carb", isAvailable: false });
  const option = await MenuOption.create({
    groupId: f.carbs._id,
    key: "quinoa",
    name: { ar: "كينوا", en: "Quinoa" },
    displayCategoryKey: "standard_carbs",
    selectionType: "standard_meal",
    catalogItemId: catalogItem._id,
    publishedAt: new Date(),
  });
  const versions = await MealBuilderConfig.countDocuments({});
  const add = () => api.post(`${BASE}/live-items`).set(headers).send({ sectionKey: "carbs", optionId: String(option._id) });
  const refused = await add();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error.code, "MEAL_PLANNER_CATALOG_ITEM_CLOSED");
  assert.equal(await MealBuilderConfig.countDocuments({}), versions, "a refused add publishes nothing");
  assert.equal(await ProductGroupOption.countDocuments({ optionId: option._id }), 0, "a refused add links nothing");

  await CatalogItem.updateOne({ _id: catalogItem._id }, { $set: { isAvailable: true } });
  expectStatus(await add(), 201, "add once the catalog item is open");
  await assertCustomerSees(option, true, "added option is live");
}

async function testDirectProducts(f) {
  await setOpen("product", f.burger, false);
  await setOpen("product", f.wrap, false);
  await assertCustomerSees(f.burger, false, "closed product hidden");
  await assertCustomerSees(f.wrap, false, "closed subscription-only product hidden");
  assert.deepEqual((await MenuProduct.findById(f.burger._id).lean()).availableFor, ["one_time"]);
  await setOpen("product", f.burger, true);
  await setOpen("product", f.wrap, true);
  await assertCustomerSees(f.burger, true, "product reopened");
  await assertCustomerSees(f.wrap, true, "subscription-only product reopened");
  assert.deepEqual((await MenuProduct.findById(f.wrap._id).lean()).availableFor, ["subscription"]);
}

async function testAddItems(f) {
  // An unrelated draft edit must stay unpublished.
  expectStatus(
    await api.delete(`${BASE}/sections/chicken/options/${f.grilled._id}`).set(headers),
    200,
    "unpublished draft edit"
  );

  const body = { sectionKey: "carbs", name: { ar: "برغل", en: "Bulgur" }, nutrition: { calories: 120, carbGrams: 25 } };
  const added = expectStatus(await api.post(`${BASE}/live-items`).set(headers).send(body), 201, "add new carb");
  assert.equal(added.isOpen, true);
  await assertCustomerSees(added.id, true, "a new carb is live in one step");
  await assertCustomerSees(f.grilled, true, "other draft edits are not published");
  assert((await draftSections()).find((section) => section.key === "carbs").selectedOptionIds.map(String).includes(added.id));
  assert.equal((await MenuOption.findById(added.id).lean()).nutrition.calories, 120);
  assert.equal(await MealBuilderConfig.countDocuments({ status: "published", isCurrent: true }), 1);

  const duplicate = await api.post(`${BASE}/live-items`).set(headers).send(body);
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "MEAL_PLANNER_ITEM_DUPLICATE");

  const protein = expectStatus(
    await api.post(`${BASE}/live-items`).set(headers).send({ sectionKey: "chicken", name: { ar: "دجاج ليمون" } }),
    201,
    "add new protein"
  );
  await assertCustomerSees(protein.id, true, "a new protein is live in one step");
}

async function testGuards(f) {
  const send = (path, body) => api.patch(`${BASE}/live-items/${path}`).set(headers).send(body);
  assert.equal((await send(`option/${f.bbq._id}`, {})).status, 400);
  assert.equal((await send("option/not-an-id", { isOpen: false })).status, 400);
  assert.equal((await send(`option/${new mongoose.Types.ObjectId()}`, { isOpen: false })).status, 404);
  assert.equal((await api.get(`${BASE}/live-items`)).status, 401);

  // A brand-new card made only of closed items is still an error.
  const validation = await mealBuilderConfigService.validateConfigObject({
    sections: [{
      key: "new_card",
      sectionType: "product_list",
      sourceKind: "product_list",
      selectionType: "full_meal_product",
      availableFor: ["subscription"],
      selectedProductIds: [(await MenuProduct.create({
        categoryId: f.burger.categoryId,
        key: "never_live",
        priceHalala: 1900,
        name: { ar: "جديد", en: "New" },
        itemType: "full_meal_product",
        isAvailable: false,
        publishedAt: new Date(),
      }))._id],
    }],
  });
  assert(validation.errors.some((issue) => issue.code === "MEAL_BUILDER_PRODUCT_UNAVAILABLE"));
}

async function run() {
  const server = await MongoMemoryServer.create();
  try {
    await mongoose.connect(server.getUri(`meal_planner_live_items_${Date.now()}`));
    api = request(createApp());
    headers = (await dashboardAuth("admin", "meal-planner-live-items")).headers;
    const fixture = await createFixture();
    expectStatus(await api.post(`${BASE}/draft`).set(headers).send({ sections: [] }), 201, "draft");
    for (const section of cards(fixture)) {
      expectStatus(await api.post(`${BASE}/sections`).set(headers).send(section), 201, `card ${section.key}`);
    }
    await publish("first publish");

    await testCloseAndOpenOption(fixture);
    await testOpenClearsEveryClosure(fixture);
    await testProductLevelClosure(fixture);
    await testClosedItemDoesNotBlockTheRest(fixture);
    await testRenamedOption(fixture);
    await testDirectProducts(fixture);
    await testDraftFlag();
    await testAddOptionWithClosedCatalogItem(fixture);
    await testAddItems(fixture);
    await testGuards(fixture);
    console.log("mealPlannerLiveItems: PASS");
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await server.stop();
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
