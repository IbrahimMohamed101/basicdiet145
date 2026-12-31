"use strict";

/**
 * Subscriptions sell a Premium meal as the configurable base meal plus an
 * upgraded protein. The customer catalog can therefore only show a Premium
 * upgrade whose source is a protein option of that meal.
 *
 * The dashboard also lists one-time products that carry the same name as those
 * proteins ("وجبة جمبري 100 جرام" exists as both). Linking the product used to
 * be accepted, counted on the Premium card, and then silently dropped from the
 * customer menu. This service maps such a product to the protein it stands for.
 */

const MenuOption = require("../../models/MenuOption");
const MenuOptionGroup = require("../../models/MenuOptionGroup");
const MenuProduct = require("../../models/MenuProduct");
const PremiumUpgradeConfig = require("../../models/PremiumUpgradeConfig");
const ProductGroupOption = require("../../models/ProductGroupOption");
const Subscription = require("../../models/Subscription");
const {
  isLinkedDocGloballyAvailable,
  loadCatalogItemsByIdForDocs,
} = require("../catalog/catalogAvailabilityService");
const { isMenuItemEnabledForSubscription } = require("./subscriptionMenuEligibilityPolicyService");

const BASE_MEAL_PRODUCT_KEY = "basic_meal";
const PROTEIN_GROUP_KEY = "proteins";

function normalizedName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function relationReady(relation) {
  return relation.isActive !== false
    && relation.isVisible !== false
    && relation.isAvailable !== false;
}

/** The base meal and every protein attached to it, or null before it exists. */
async function loadBaseMealProteins() {
  const [product, group] = await Promise.all([
    MenuProduct.findOne({ key: BASE_MEAL_PRODUCT_KEY }).lean(),
    MenuOptionGroup.findOne({ key: PROTEIN_GROUP_KEY }).lean(),
  ]);
  if (!product || !group) return null;

  const relations = await ProductGroupOption.find({
    productId: product._id,
    groupId: group._id,
  }).lean();
  const options = await MenuOption.find({
    _id: { $in: relations.map((relation) => relation.optionId) },
  }).lean();
  const catalogItemsById = await loadCatalogItemsByIdForDocs(options);
  const readyIds = new Set(relations.filter(relationReady).map((relation) => String(relation.optionId)));

  return {
    product,
    group,
    attachedIds: new Set(options.map((option) => String(option._id))),
    selectable: options.filter((option) => (
      readyIds.has(String(option._id))
      && option.publishedAt
      && isMenuItemEnabledForSubscription(option)
      && isLinkedDocGloballyAvailable(option, catalogItemsById)
    )),
  };
}

/**
 * Same catalog item first, then the same Arabic name. Anything but exactly one
 * match is not guessed.
 */
function matchProteinForProduct(product, baseMeal) {
  if (!product || !baseMeal) return null;
  const catalogItemId = product.catalogItemId ? String(product.catalogItemId) : "";
  const byCatalogItem = catalogItemId
    ? baseMeal.selectable.filter((option) => String(option.catalogItemId || "") === catalogItemId)
    : [];
  if (byCatalogItem.length === 1) return byCatalogItem[0];

  const name = normalizedName(product.name && product.name.ar);
  if (!name) return null;
  const candidates = byCatalogItem.length ? byCatalogItem : baseMeal.selectable;
  const byName = candidates.filter((option) => normalizedName(option.name && option.name.ar) === name);
  return byName.length === 1 ? byName[0] : null;
}

function premiumKeyOf(option) {
  return String(option.premiumKey || option.key || "").trim().toLowerCase();
}

function proteinSourceFields(option, baseMeal) {
  return {
    sourceType: "menu_option",
    sourceId: option._id,
    sourceProductId: baseMeal.product._id,
    sourceGroupId: baseMeal.group._id,
    selectionType: "premium_meal",
    premiumKey: premiumKeyOf(option),
    sourceSnapshot: {
      key: option.key || premiumKeyOf(option),
      name: {
        ar: String(option.name && option.name.ar || ""),
        en: String(option.name && option.name.en || ""),
      },
      context: { productKey: baseMeal.product.key, groupKey: baseMeal.group.key },
    },
  };
}

/**
 * Repairs upgrades saved before the mapping existed. Idempotent, and leaves a
 * row untouched when the match is not certain, when the protein already has its
 * own upgrade, or when a customer already holds credits under the old key.
 */
async function repairUnreachablePremiumMealConfigs() {
  const summary = { converted: [], contextAdded: [], skipped: [] };
  const configs = await PremiumUpgradeConfig.find({
    status: "active",
    selectionType: "premium_meal",
    $or: [
      { sourceType: "menu_product" },
      { sourceType: "menu_option", sourceProductId: null },
    ],
  }).lean();
  if (!configs.length) return summary;
  const baseMeal = await loadBaseMealProteins();
  if (!baseMeal) return summary;

  for (const config of configs) {
    if (config.sourceType === "menu_option") {
      if (!baseMeal.attachedIds.has(String(config.sourceId))) {
        summary.skipped.push({ premiumKey: config.premiumKey, reason: "OPTION_NOT_IN_BASE_MEAL" });
        continue;
      }
      await PremiumUpgradeConfig.updateOne(
        { _id: config._id, sourceProductId: null },
        {
          $set: { sourceProductId: baseMeal.product._id, sourceGroupId: baseMeal.group._id },
          $inc: { revision: 1 },
        }
      );
      summary.contextAdded.push(config.premiumKey);
      continue;
    }

    const product = await MenuProduct.findById(config.sourceId).lean();
    const option = matchProteinForProduct(product, baseMeal);
    if (!option) {
      summary.skipped.push({ premiumKey: config.premiumKey, reason: "NO_MATCHING_PROTEIN" });
      continue;
    }
    const fields = proteinSourceFields(option, baseMeal);
    const [conflict, held] = await Promise.all([
      PremiumUpgradeConfig.exists({
        _id: { $ne: config._id },
        $or: [{ premiumKey: fields.premiumKey }, { sourceType: "menu_option", sourceId: option._id }],
      }),
      Subscription.exists({ "premiumBalance.premiumKey": config.premiumKey }),
    ]);
    if (conflict || held) {
      summary.skipped.push({
        premiumKey: config.premiumKey,
        reason: conflict ? "PROTEIN_ALREADY_LINKED" : "CREDITS_HELD_BY_CUSTOMERS",
      });
      continue;
    }
    await PremiumUpgradeConfig.updateOne(
      { _id: config._id, sourceType: "menu_product" },
      {
        $set: {
          ...fields,
          "metadata.convertedFromProduct": {
            sourceId: String(config.sourceId),
            premiumKey: config.premiumKey,
          },
        },
        $inc: { revision: 1 },
      }
    );
    summary.converted.push({ from: config.premiumKey, to: fields.premiumKey });
  }
  return summary;
}

module.exports = {
  loadBaseMealProteins,
  matchProteinForProduct,
  proteinSourceFields,
  repairUnreachablePremiumMealConfigs,
};
