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
const {
  isMenuItemEnabledForSubscription,
  isSubscriptionPremiumMealProtein,
} = require("./subscriptionMenuEligibilityPolicyService");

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
  const upgrades = await PremiumUpgradeConfig.find({
    sourceType: "menu_option",
    sourceId: { $in: options.map((option) => option._id) },
    status: { $ne: "archived" },
  }).select("sourceId isEnabled isVisible").lean();
  const sellsPremium = (upgrade) => upgrade.isEnabled !== false && upgrade.isVisible !== false;
  const readyIds = new Set(relations.filter(relationReady).map((relation) => String(relation.optionId)));

  return {
    product,
    group,
    attachedIds: new Set(options.map((option) => String(option._id))),
    premiumIds: new Set(upgrades.filter(sellsPremium).map((upgrade) => String(upgrade.sourceId))),
    switchedOffIds: new Set(upgrades.filter((upgrade) => !sellsPremium(upgrade)).map((upgrade) => String(upgrade.sourceId))),
    selectable: options.filter((option) => (
      readyIds.has(String(option._id))
      && option.publishedAt
      && isMenuItemEnabledForSubscription(option)
      && isLinkedDocGloballyAvailable(option, catalogItemsById)
    )),
  };
}

/**
 * Finds the protein a one-time product stands for, or null rather than a guess.
 *
 * The meal can hold two proteins for one dish: the seeded one and the one staff
 * created later. Customers cannot see a built-in premium key without an active
 * upgrade, nor a protein whose upgrade was switched off, so a visible protein is
 * preferred over the hidden one even when the product is linked to the latter.
 */
function matchProteinForProduct(product, baseMeal) {
  if (!product || !baseMeal) return null;
  const catalogItemId = product.catalogItemId ? String(product.catalogItemId) : "";
  const name = normalizedName(product.name && product.name.ar);
  const isLinked = (option) => Boolean(catalogItemId) && String(option.catalogItemId || "") === catalogItemId;
  const isNamesake = (option) => Boolean(name) && normalizedName(option.name && option.name.ar) === name;
  const isPremium = (option) => baseMeal.premiumIds.has(String(option._id));
  const isVisible = (option) => isPremium(option) || (
    !isSubscriptionPremiumMealProtein(option)
    && !baseMeal.switchedOffIds.has(String(option._id))
  );
  const only = (options) => (options.length === 1 ? options[0] : null);

  const linked = baseMeal.selectable.filter(isLinked);
  const namesakes = baseMeal.selectable.filter(isNamesake);
  // Among namesakes the one already sold as premium wins, so that the same dish
  // is never listed twice. A different name never gets that preference.
  const pickNamesake = (options) => only(options.filter(isPremium)) || only(options.filter(isVisible));

  return pickNamesake(linked.filter(isNamesake))
    || only(linked.filter(isVisible))
    || pickNamesake(namesakes)
    || only([...new Set([...linked, ...namesakes])]);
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
    const [namesakes, held] = await Promise.all([
      PremiumUpgradeConfig.find({
        _id: { $ne: config._id },
        $or: [{ premiumKey: fields.premiumKey }, { sourceType: "menu_option", sourceId: option._id }],
      }).lean(),
      Subscription.exists({ "premiumBalance.premiumKey": config.premiumKey }),
    ]);
    const archived = namesakes.length === 1 && namesakes[0].status === "archived" ? namesakes[0] : null;
    if ((namesakes.length && !archived) || held) {
      summary.skipped.push({
        premiumKey: config.premiumKey,
        reason: held ? "CREDITS_HELD_BY_CUSTOMERS" : "PROTEIN_ALREADY_LINKED",
      });
      continue;
    }
    const converted = {
      ...fields,
      "metadata.convertedFromProduct": {
        sourceId: String(config.sourceId),
        premiumKey: config.premiumKey,
      },
    };
    if (archived) {
      // Keys and sources stay unique across archived rows. Revive the old row
      // with the current settings and retire this one, so no history is lost.
      await PremiumUpgradeConfig.updateOne(
        { _id: archived._id, status: "archived" },
        {
          $set: {
            ...converted,
            upgradeDeltaHalala: config.upgradeDeltaHalala,
            currency: config.currency,
            isEnabled: config.isEnabled,
            isVisible: config.isVisible,
            sortOrder: config.sortOrder,
            displayGroupKey: config.displayGroupKey,
            status: "active",
            archiveReason: null,
          },
          $inc: { revision: 1 },
        }
      );
      await PremiumUpgradeConfig.updateOne(
        { _id: config._id },
        {
          $set: { status: "archived", isEnabled: false, archiveReason: `Replaced by ${fields.premiumKey}` },
          $inc: { revision: 1 },
        }
      );
    } else {
      await PremiumUpgradeConfig.updateOne(
        { _id: config._id, sourceType: "menu_product" },
        { $set: converted, $inc: { revision: 1 } }
      );
    }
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
