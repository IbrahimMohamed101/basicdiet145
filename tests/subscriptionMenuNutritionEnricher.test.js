process.env.JWT_SECRET = process.env.JWT_SECRET || "testsecret";
const assert = require("assert");
const mongoose = require("mongoose");

const MenuProduct = require("../src/models/MenuProduct");
const MenuOption = require("../src/models/MenuOption");
const CatalogItem = require("../src/models/CatalogItem");
const { enrichSubscriptionMenuNutrition, enrichOptionEntries } = require("../src/services/subscription/subscriptionMenuNutritionEnricher");

const oid = () => String(new mongoose.Types.ObjectId());
const chain = (rows) => ({ select: () => ({ lean: async () => rows }), lean: async () => rows });

async function main() {
  const catalogId = new mongoose.Types.ObjectId();
  const productFixed = { _id: new mongoose.Types.ObjectId(), pricingModel: "fixed", catalogItemId: catalogId };
  const productWeighted = { _id: new mongoose.Types.ObjectId(), pricingModel: "per_100g", nutrition: { calories: 165, proteinGrams: 31, carbsGrams: 0, fatGrams: 3.6 } };
  const productEmpty = { _id: new mongoose.Types.ObjectId(), pricingModel: "fixed" };
  const optionOwn = { _id: new mongoose.Types.ObjectId(), nutrition: { calories: 130, proteinGrams: 2.7, carbsGrams: 28, fatGrams: 0.3 } };
  const optionLinked = { _id: new mongoose.Types.ObjectId(), catalogItemId: catalogId };

  MenuProduct.find = () => chain([productFixed, productWeighted, productEmpty]);
  MenuOption.find = () => chain([optionOwn, optionLinked]);
  CatalogItem.find = () => ({ lean: async () => [{ _id: catalogId, nutrition: { calories: 410, proteinGrams: 6, carbsGrams: 45, fatGrams: 22 } }] });

  const body = {
    plannerCatalog: {
      sections: [{
        products: [
          { id: String(productFixed._id), productId: String(productFixed._id), optionGroups: [
            { options: [
              { id: String(optionOwn._id), optionId: String(optionOwn._id) },
              { id: String(optionLinked._id), optionId: String(optionLinked._id) },
              { id: "premium:abc", optionId: "not-an-id" },
            ] },
          ] },
          { id: String(productWeighted._id), productId: String(productWeighted._id), optionGroups: [] },
          { id: String(productEmpty._id), productId: String(productEmpty._id), optionGroups: [] },
          { id: "virtual", optionGroups: [] },
        ],
      }],
    },
  };
  await enrichSubscriptionMenuNutrition(body);
  const [fixed, weighted, empty, virtual] = body.plannerCatalog.sections[0].products;

  assert.deepStrictEqual(fixed.nutrition, { calories: 410, proteinGrams: 6, carbGrams: 45, fatGrams: 22 });
  assert.strictEqual(fixed.calories, 410);
  assert.strictEqual(fixed.nutritionBasis, "per_serving");
  assert.strictEqual(weighted.calories, 165);
  assert.strictEqual(weighted.nutritionBasis, "per_100g");
  assert.strictEqual(weighted.nutrition.fatGrams, 3.6);
  assert.strictEqual(empty.calories, 0, "no data stays zero (app renders nothing)");
  assert.strictEqual(virtual.nutrition, undefined, "non-ObjectId cards are left alone");

  const [own, linked, bad] = fixed.optionGroups[0].options;
  assert.strictEqual(own.calories, 130);
  assert.strictEqual(own.nutrition.carbGrams, 28);
  assert.strictEqual(own.nutritionBasis, "per_serving");
  assert.strictEqual(linked.calories, 410);
  assert.strictEqual(bad.nutrition, undefined);

  // Existing positive values are never overwritten.
  const keep = { id: String(productFixed._id), optionGroups: [], nutrition: { calories: 99 }, calories: 99 };
  await enrichSubscriptionMenuNutrition({ items: [keep] });
  assert.strictEqual(keep.calories, 99);

  const premium = [{ id: String(optionOwn._id) }, { id: "x" }];
  await enrichOptionEntries(premium);
  assert.strictEqual(premium[0].calories, 130);
  assert.strictEqual(premium[0].nutritionBasis, "per_serving");
  assert.strictEqual(premium[1].nutrition, undefined);

  console.log("PASS subscription menu nutrition enrichment");
}

main().then(() => process.exit(0)).catch((err) => { console.error("FAIL", err); process.exit(1); });
