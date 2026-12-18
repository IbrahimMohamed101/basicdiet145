const mongoose = require("mongoose");

const MenuProduct = require("../../models/MenuProduct");
const MenuOption = require("../../models/MenuOption");
const { loadCatalogItemsByIdForDocs } = require("../catalog/catalogAvailabilityService");

/**
 * Adds the same nutrition shape /api/orders/menu returns
 * ({ nutrition, calories, nutritionBasis }) to the subscription menu payloads:
 * on every product card (any object with `optionGroups`) and on every option
 * inside `optionGroups[].options[]`. Walks the whole tree so every catalog
 * builder (published Meal Builder, canonical V3, legacy) is covered in one place.
 */

function normalizeNutrition(source) {
  const raw = source && typeof source === "object" ? source : {};
  return {
    calories: Number(raw.calories || 0),
    proteinGrams: Number(raw.proteinGrams || 0),
    carbGrams: Number(raw.carbGrams ?? raw.carbsGrams ?? 0),
    fatGrams: Number(raw.fatGrams || 0),
  };
}

// Same source precedence as the one-time menu (catalog record first), but a
// record with no calories must not hide values stored on the document itself.
function resolveNutrition(doc, catalogItem) {
  const fromCatalog = normalizeNutrition(catalogItem && catalogItem.nutrition);
  if (fromCatalog.calories > 0) return fromCatalog;
  const fromDoc = normalizeNutrition(doc && doc.nutrition);
  return fromDoc.calories > 0 ? fromDoc : fromCatalog;
}

const isObjectId = (value) => typeof value === "string" && mongoose.Types.ObjectId.isValid(value) && /^[a-f0-9]{24}$/i.test(value);
const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);

function visitCards(node, onCard, onOption) {
  if (Array.isArray(node)) {
    node.forEach((child) => visitCards(child, onCard, onOption));
    return;
  }
  if (!isObject(node)) return;
  if (Array.isArray(node.optionGroups)) {
    onCard(node);
    for (const group of node.optionGroups) {
      if (isObject(group) && Array.isArray(group.options)) {
        group.options.forEach((option) => isObject(option) && onOption(option));
      }
    }
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === "object") visitCards(value, onCard, onOption);
  }
}

const cardProductId = (card) => [card.productId, card.id].find(isObjectId) || null;
const cardOptionId = (card) => (cardProductId(card) ? null : [card.optionId].find(isObjectId) || null);
const optionId = (option) => [option.optionId, option.id].find(isObjectId) || null;
const hasCalories = (entry) => Number(entry.nutrition && entry.nutrition.calories) > 0 || Number(entry.calories) > 0;

function applyNutrition(entry, doc, catalogItem, basis) {
  if (!doc || hasCalories(entry)) return;
  const nutrition = resolveNutrition(doc, catalogItem);
  entry.nutrition = nutrition;
  entry.calories = nutrition.calories;
  entry.nutritionBasis = basis;
}

/** Mutates and returns `body`, which must be a plain JSON-safe object (not a shared cache). */
async function enrichSubscriptionMenuNutrition(body) {
  const cards = [];
  const options = [];
  visitCards(body, (card) => cards.push(card), (option) => options.push(option));

  const productIds = new Set();
  const optionIds = new Set();
  cards.forEach((card) => {
    const pid = cardProductId(card);
    const oid = cardOptionId(card);
    if (pid) productIds.add(pid);
    if (oid) optionIds.add(oid);
  });
  options.forEach((option) => {
    const id = optionId(option);
    if (id) optionIds.add(id);
  });
  if (!productIds.size && !optionIds.size) return body;

  const [products, optionDocs] = await Promise.all([
    productIds.size ? MenuProduct.find({ _id: { $in: [...productIds] } }).select("catalogItemId nutrition pricingModel").lean() : [],
    optionIds.size ? MenuOption.find({ _id: { $in: [...optionIds] } }).select("catalogItemId nutrition").lean() : [],
  ]);
  const catalogItemsById = await loadCatalogItemsByIdForDocs(products, optionDocs);
  const productsById = new Map(products.map((row) => [String(row._id), row]));
  const optionsById = new Map(optionDocs.map((row) => [String(row._id), row]));
  const catalogOf = (doc) => (doc && doc.catalogItemId ? catalogItemsById.get(String(doc.catalogItemId)) : null);

  for (const card of cards) {
    const pid = cardProductId(card);
    if (pid) {
      const product = productsById.get(pid);
      applyNutrition(card, product, catalogOf(product), product && product.pricingModel === "per_100g" ? "per_100g" : "per_serving");
      continue;
    }
    const oid = cardOptionId(card);
    if (oid) {
      const option = optionsById.get(oid);
      applyNutrition(card, option, catalogOf(option), "per_serving");
    }
  }
  for (const entry of options) {
    const id = optionId(entry);
    const option = id ? optionsById.get(id) : null;
    applyNutrition(entry, option, catalogOf(option), "per_serving");
  }
  return body;
}

/** Enriches flat entries whose `id` is a MenuOption id (e.g. legacy premiumMeals rows). */
async function enrichOptionEntries(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter((entry) => isObject(entry) && optionId(entry));
  if (!list.length) return entries;
  const docs = await MenuOption.find({ _id: { $in: [...new Set(list.map(optionId))] } }).select("catalogItemId nutrition").lean();
  const catalogItemsById = await loadCatalogItemsByIdForDocs(docs);
  const byId = new Map(docs.map((row) => [String(row._id), row]));
  for (const entry of list) {
    const doc = byId.get(optionId(entry));
    applyNutrition(entry, doc, doc && doc.catalogItemId ? catalogItemsById.get(String(doc.catalogItemId)) : null, "per_serving");
  }
  return entries;
}

module.exports = { enrichOptionEntries, enrichSubscriptionMenuNutrition, resolveNutrition, normalizeNutrition };
