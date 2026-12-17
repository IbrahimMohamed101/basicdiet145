process.env.JWT_SECRET = process.env.JWT_SECRET || "testsecret";
process.env.DASHBOARD_JWT_SECRET = process.env.DASHBOARD_JWT_SECRET || "dashboardsecret";

const assert = require("assert");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const CatalogItem = require("../src/models/CatalogItem");
const MenuCategory = require("../src/models/MenuCategory");
const MenuProduct = require("../src/models/MenuProduct");
const catalogItemService = require("../src/services/catalog/catalogItemService");
const menuCatalogService = require("../src/services/orders/menuCatalogService");

let mongoServer;
const results = { passed: 0, failed: 0 };

async function test(name, fn) {
  try {
    await fn();
    results.passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    results.failed += 1;
    console.error(`FAIL ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

async function rejectsWith(fn, code) {
  let caught = null;
  try { await fn(); } catch (err) { caught = err; }
  assert(caught, `expected rejection ${code}`);
  assert.strictEqual(caught.code, code);
  return caught;
}

async function category() {
  return MenuCategory.create({
    key: `cat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: { en: "Cat", ar: "تصنيف" },
    isActive: true, isVisible: true, isAvailable: true, publishedAt: new Date(),
  });
}

function productBody(categoryId, name, extra = {}) {
  return { categoryId: String(categoryId), name, pricingModel: "fixed", priceHalala: 1000, ...extra };
}

async function main() {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri("catalog_dup_autolink_test"));

  await test("create catalog item accepts explicit key and nutrition", async () => {
    const row = await catalogItemService.createCatalogItem({
      key: "crunchy_chocolate",
      nameI18n: { ar: "كرانشي شوكولاتة", en: "Crunchy Chocolate" },
      itemKind: "dessert",
      nutrition: { calories: 320, proteinGrams: 5, carbsGrams: 40, fatGrams: 15 },
    });
    assert.strictEqual(row.key, "crunchy_chocolate");
    assert.strictEqual(row.nutritionStatus, "complete");
  });

  await test("duplicate name or key is rejected with matches, allowDuplicate overrides name only", async () => {
    const byName = await rejectsWith(() => catalogItemService.createCatalogItem({
      nameI18n: { ar: " كرانشي  شوكولاتة ", en: "other" },
    }), "CATALOG_ITEM_DUPLICATE");
    assert.strictEqual(byName.status, 409);
    assert.strictEqual(byName.details.duplicates[0].key, "crunchy_chocolate");
    assert(byName.details.duplicates[0].matchedBy.includes("name.ar"));

    await rejectsWith(() => catalogItemService.createCatalogItem({
      key: "crunchy_chocolate", nameI18n: { en: "Totally different" },
    }), "CATALOG_ITEM_DUPLICATE");

    const forced = await catalogItemService.createCatalogItem({
      nameI18n: { en: "Crunchy Chocolate" }, allowDuplicate: true,
    });
    assert.notStrictEqual(forced.key, "crunchy_chocolate");

    await rejectsWith(() => catalogItemService.createCatalogItem({
      key: "crunchy_chocolate", nameI18n: { en: "x" }, allowDuplicate: true,
    }), "CATALOG_ITEM_KEY_EXISTS");
  });

  await test("new product gets an empty auto-created record and is flagged incomplete", async () => {
    const cat = await category();
    const product = await menuCatalogService.createProduct(productBody(cat._id, { ar: "كرواسون", en: "Croissant" }), {});
    assert(product.catalogItemId, "catalogItemId set");
    const item = await CatalogItem.findById(product.catalogItemId).lean();
    assert.strictEqual(item.autoCreated, true);
    assert.strictEqual(item.nutrition.calories, 0);
    const list = await menuCatalogService.listProducts({ nutritionStatus: "incomplete" });
    const row = list.find((p) => p.key === product.key);
    assert.strictEqual(row.nutritionStatus, "incomplete");
  });

  await test("autoCreateCatalogItem=false leaves product unlinked (status missing)", async () => {
    const cat = await category();
    const product = await menuCatalogService.createProduct(
      productBody(cat._id, { en: "Plain" }, { autoCreateCatalogItem: false }), {});
    assert.strictEqual(product.catalogItemId, null);
    const missing = await menuCatalogService.listProducts({ nutritionStatus: "missing" });
    assert(missing.some((p) => p.key === product.key));
    const summary = (await menuCatalogService.listProducts({ page: 1, limit: 50 })).nutritionSummary;
    assert(summary.missing >= 1 && summary.total === summary.missing + summary.incomplete + summary.complete);
  });

  await test("placeholder can be swapped for an existing record, then link becomes immutable", async () => {
    const cat = await category();
    const existing = await CatalogItem.findOne({ key: "crunchy_chocolate" });
    const product = await menuCatalogService.createProduct(productBody(cat._id, { en: "Crunchy Choc Product" }), {});
    const placeholderId = product.catalogItemId;
    const updated = await menuCatalogService.updateProduct(product.id, { catalogItemId: String(existing._id) }, {});
    assert.strictEqual(String(updated.catalogItemId), String(existing._id));
    assert.strictEqual(await CatalogItem.exists({ _id: placeholderId }), null, "unused placeholder removed");
    const other = await catalogItemService.createCatalogItem({ nameI18n: { en: "Another Record" } });
    await rejectsWith(
      () => menuCatalogService.updateProduct(product.id, { catalogItemId: other.id }, {}),
      "IMMUTABLE_CATALOG_ITEM_LINK"
    );
    const listed = await menuCatalogService.listProducts({ nutritionStatus: "complete" });
    assert(listed.some((p) => p.id === product.id));
  });

  await test("needs_data filter returns missing and incomplete products only", async () => {
    const rows = await menuCatalogService.listProducts({ nutritionStatus: "needs_data" });
    assert(rows.length > 0);
    assert(rows.every((p) => p.nutritionStatus === "missing" || p.nutritionStatus === "incomplete"));
  });

  await test("invalid nutritionStatus filter is rejected", async () => {
    await rejectsWith(() => menuCatalogService.listProducts({ nutritionStatus: "nope" }), "INVALID_NUTRITION_STATUS");
  });

  await mongoose.disconnect();
  await mongoServer.stop();
  console.log(`\n${results.passed} passed, ${results.failed} failed`);
  process.exit(results.failed ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  try { await mongoose.disconnect(); if (mongoServer) await mongoServer.stop(); } catch (_) {}
  process.exit(1);
});
