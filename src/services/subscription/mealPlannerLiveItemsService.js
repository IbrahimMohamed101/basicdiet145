"use strict";

/**
 * The everyday controls of the subscription menu: see what customers see now,
 * close or open one item, and add one item to a live card. Everything here
 * applies immediately; card layout changes still go through draft and publish.
 */

const mongoose = require("mongoose");

const MealBuilderConfig = require("../../models/MealBuilderConfig");
const MenuAuditLog = require("../../models/MenuAuditLog");
const MenuOption = require("../../models/MenuOption");
const MenuOptionGroup = require("../../models/MenuOptionGroup");
const MenuProduct = require("../../models/MenuProduct");
const ProductGroupOption = require("../../models/ProductGroupOption");
const { resolveProteinFamilyClassification } = require("../../config/mealPlannerContract");
const {
  isLinkedDocGloballyAvailable,
  loadCatalogItemsByIdForDocs,
} = require("../catalog/catalogAvailabilityService");
const menuCatalogService = require("../orders/menuCatalogService");
const mealBuilderConfigService = require("./mealBuilderConfigService");
const { asOpen, closedReasons } = require("./mealPlannerClosedItemPolicy");

const CARB_GROUP_KEYS = new Set(["carb", "carbs"]);
const PREMIUM_SELECTION_TYPES = new Set(["premium_meal", "premium_large_salad"]);
const ITEM_MODELS = { option: MenuOption, product: MenuProduct };

function liveItemError(message, code, status, details) {
  const error = new Error(message);
  Object.assign(error, { code, status }, details === undefined ? {} : { details });
  return error;
}

function token(value) {
  return String(value || "").trim().toLowerCase();
}

function isPremiumOption(option = {}) {
  return option.isPremium === true
    || Boolean(String(option.premiumKey || "").trim())
    || PREMIUM_SELECTION_TYPES.has(token(option.selectionType));
}

function isEditableCard(section = {}) {
  const metadata = section.metadata || {};
  return section.visible !== false
    && token(metadata.cardType) !== "system_premium"
    && section.sourceKind !== "premium_visual"
    && !PREMIUM_SELECTION_TYPES.has(token(section.selectionType));
}

function isOptionCard(section = {}) {
  return section.sectionType === "option_group";
}

function relationKey(productId, groupId, optionId) {
  return `${String(productId)}:${String(groupId)}:${String(optionId)}`;
}

function cardFamilyKey(section = {}) {
  const metadata = section.metadata || {};
  return token(metadata.proteinFamilyKey || metadata.familyKey || section.key);
}

function reasonsFor(doc, relation, catalogItemsById) {
  const catalogItemAvailable = isLinkedDocGloballyAvailable(
    { ...asOpen(doc), catalogItemId: doc.catalogItemId },
    catalogItemsById
  );
  return closedReasons(doc, { relation, catalogItemAvailable });
}

function serializeItem({ type, doc, section, relation = null, catalogItemsById }) {
  // A card can rename an option, so staff see the name customers see.
  const name = type === "option" ? mealBuilderConfigService.sectionOptionName(doc, section) : doc.name;
  const reasons = reasonsFor(doc, relation, catalogItemsById);
  if (!doc.publishedAt) reasons.push("UNPUBLISHED");
  return {
    id: String(doc._id),
    type,
    key: doc.key || "",
    name: { ar: name?.ar || "", en: name?.en || "" },
    imageUrl: doc.imageUrl || "",
    isOpen: reasons.length === 0,
    closedReasons: reasons,
  };
}

/** Equal only when publishing would change nothing, item order included. */
function cardsRevision(sections = []) {
  const itemOrder = sections
    .map((section) => [
      token(section.key),
      (section.selectedOptionIds || []).map(String),
      (section.selectedProductIds || []).map(String),
    ])
    .sort((left, right) => left[0].localeCompare(right[0]));
  return JSON.stringify([mealBuilderConfigService.computeRevisionHash({ sections }), itemOrder]);
}

function assertCatalogItemOpen(option, catalogItemsById) {
  if (!reasonsFor(option, null, catalogItemsById).includes("CATALOG_ITEM_UNAVAILABLE")) return;
  throw liveItemError(
    "The linked catalog item is closed; open it from the catalog first",
    "MEAL_PLANNER_CATALOG_ITEM_CLOSED",
    409
  );
}

async function getLiveItems() {
  const [published, draft] = await Promise.all([
    mealBuilderConfigService.getCurrentPublishedConfig(),
    MealBuilderConfig.findOne({ status: "draft", isCurrent: true }).sort({ updatedAt: -1 }).lean(),
  ]);
  if (!published) return { published: false, hasUnpublishedChanges: Boolean(draft), cards: [] };

  const sections = (published.sections || []).filter(isEditableCard);
  const optionIds = sections.flatMap((section) => (section.selectedOptionIds || []).map(String));
  const productIds = sections.flatMap((section) => (section.selectedProductIds || []).map(String));
  const groupIds = sections.map((section) => section.sourceGroupId).filter(Boolean);
  const [options, products, groups, relations] = await Promise.all([
    MenuOption.find({ $or: [{ _id: { $in: optionIds } }, { groupId: { $in: groupIds } }] })
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean(),
    MenuProduct.find({ _id: { $in: productIds } }).lean(),
    MenuOptionGroup.find({ _id: { $in: groupIds } }).lean(),
    ProductGroupOption.find({ groupId: { $in: groupIds } }).lean(),
  ]);
  const catalogItemsById = await loadCatalogItemsByIdForDocs(options, products);
  const optionsById = new Map(options.map((row) => [String(row._id), row]));
  const productsById = new Map(products.map((row) => [String(row._id), row]));
  const groupsById = new Map(groups.map((row) => [String(row._id), row]));
  const relationsByKey = new Map(relations.map((row) => [
    relationKey(row.productId, row.groupId, row.optionId),
    row,
  ]));
  const assigned = new Set(sections.flatMap((section) => (section.selectedOptionIds || []).map((id) => (
    relationKey(section.productContextId, section.sourceGroupId, id)
  ))));

  const cards = sections.map((section) => {
    const base = {
      key: section.key || "",
      title: { ar: section.titleOverride?.ar || "", en: section.titleOverride?.en || "" },
    };
    if (!isOptionCard(section)) {
      return {
        ...base,
        role: "product",
        canAdd: false,
        items: (section.selectedProductIds || [])
          .map((id) => productsById.get(String(id)))
          .filter(Boolean)
          .map((doc) => serializeItem({ type: "product", doc, section, catalogItemsById })),
        addable: [],
      };
    }
    const role = CARB_GROUP_KEYS.has(token(groupsById.get(String(section.sourceGroupId))?.key))
      ? "carbs"
      : "protein";
    const familyKey = role === "protein" ? cardFamilyKey(section) : "";
    const relationOf = (option) => relationsByKey.get(
      relationKey(section.productContextId, section.sourceGroupId, option._id)
    ) || null;
    return {
      ...base,
      role,
      canAdd: true,
      items: (section.selectedOptionIds || [])
        .map((id) => optionsById.get(String(id)))
        .filter(Boolean)
        .map((doc) => serializeItem({ type: "option", doc, section, relation: relationOf(doc), catalogItemsById })),
      addable: options
        .filter((option) => String(option.groupId) === String(section.sourceGroupId))
        .filter((option) => option.isActive !== false && !isPremiumOption(option))
        .filter((option) => !token(option.key).startsWith("extra_"))
        .filter((option) => !assigned.has(relationKey(section.productContextId, section.sourceGroupId, option._id)))
        .filter((option) => role !== "protein"
          || resolveProteinFamilyClassification(option).familyKey === familyKey)
        .map((option) => ({ id: String(option._id), key: option.key || "", name: option.name || {} })),
    };
  });

  return {
    published: true,
    publishedAt: published.publishedAt || null,
    hasUnpublishedChanges: Boolean(draft)
      && cardsRevision(draft.sections) !== cardsRevision(published.sections),
    cards,
  };
}

async function writeAudit({ entityType, before, after, action, actor }) {
  await MenuAuditLog.create({
    entityType,
    entityId: after._id,
    action,
    before,
    after,
    actorId: mongoose.Types.ObjectId.isValid(String(actor.userId || "")) ? actor.userId : null,
    actorRole: actor.role || "",
    meta: { source: "subscription_live_items" },
  });
}

/**
 * Closing touches the subscription channel only, so one-time orders keep
 * selling the item. Opening clears every switch that could still hide it.
 */
function channelPatch(type, doc, isOpen) {
  const channels = Array.isArray(doc.availableFor) ? doc.availableFor : [];
  if (isOpen) {
    return {
      isActive: true,
      isVisible: true,
      isAvailable: true,
      ...(doc.publishedAt ? {} : { publishedAt: new Date() }),
      ...(type === "option" ? { availableForSubscription: true } : {}),
      ...(channels.length && !channels.includes("subscription")
        ? { availableFor: [...channels, "subscription"] }
        : {}),
    };
  }
  if (type === "option") return { availableForSubscription: false };
  // An empty channel list means "sold everywhere", so a product sold only in
  // subscriptions is closed through its availability switch instead.
  const remaining = (channels.length ? channels : ["one_time", "subscription"])
    .filter((channel) => channel !== "subscription");
  return remaining.length ? { availableFor: remaining } : { isAvailable: false };
}

async function setLiveItemOpen({ type, itemId, isOpen, actor = {} }) {
  const Model = ITEM_MODELS[type];
  if (!Model || !mongoose.Types.ObjectId.isValid(String(itemId || ""))) {
    throw liveItemError("Unknown Meal Planner item", "MEAL_PLANNER_ITEM_INVALID", 400);
  }
  if (typeof isOpen !== "boolean") {
    throw liveItemError("isOpen must be a boolean", "MEAL_PLANNER_ITEM_STATE_INVALID", 400);
  }
  const published = await mealBuilderConfigService.getCurrentPublishedConfig();
  const field = type === "option" ? "selectedOptionIds" : "selectedProductIds";
  const cards = (published?.sections || []).filter((section) => (
    isEditableCard(section) && (section[field] || []).map(String).includes(String(itemId))
  ));
  const row = await Model.findById(itemId);
  if (!row || !cards.length) {
    throw liveItemError("Item is not in the subscription menu", "MEAL_PLANNER_ITEM_NOT_FOUND", 404);
  }

  const catalogItemsById = await loadCatalogItemsByIdForDocs([row.toObject()]);
  if (isOpen) assertCatalogItemOpen(row.toObject(), catalogItemsById);

  const entityType = type === "option" ? "menu_option" : "menu_product";
  const before = row.toObject();
  row.set(channelPatch(type, before, isOpen));
  if (row.isModified()) {
    await row.save();
    await writeAudit({
      entityType,
      before,
      after: row.toObject(),
      action: isOpen ? "subscription_opened" : "subscription_closed",
      actor,
    });
  }

  const relations = [];
  if (type === "option") {
    for (const card of cards) {
      const filter = {
        productId: card.productContextId,
        groupId: card.sourceGroupId,
        optionId: row._id,
      };
      const relation = await ProductGroupOption.findOne(filter);
      if (!relation) continue;
      const relationBefore = relation.toObject();
      if (isOpen) relation.set({ isActive: true, isVisible: true, isAvailable: true });
      if (relation.isModified()) {
        await relation.save();
        await writeAudit({
          entityType: "menu_product_group_option",
          before: relationBefore,
          after: relation.toObject(),
          action: "subscription_opened",
          actor,
        });
      }
      relations.push(relation.toObject());
    }
  }
  return serializeItem({
    type,
    doc: row.toObject(),
    section: cards[0],
    relation: relations.find((relation) => closedReasons({}, { relation }).length) || relations[0] || null,
    catalogItemsById,
  });
}

async function addLiveItem({ sectionKey, optionId, name, nutrition, actor = {} }) {
  const published = await mealBuilderConfigService.getCurrentPublishedConfig();
  const card = (published?.sections || []).find((section) => token(section.key) === token(sectionKey));
  if (!card || !isEditableCard(card) || !isOptionCard(card)) {
    throw liveItemError("Meal Planner card not found", "MEAL_BUILDER_CARD_NOT_FOUND", 404, { sectionKey });
  }
  const group = await MenuOptionGroup.findById(card.sourceGroupId).lean();
  const isCarbs = CARB_GROUP_KEYS.has(token(group?.key));

  let addedId = optionId ? String(optionId) : "";
  if (addedId) {
    const option = mongoose.Types.ObjectId.isValid(addedId)
      ? await MenuOption.findOne({ _id: addedId, groupId: card.sourceGroupId }).lean()
      : null;
    if (!option || option.isActive === false || isPremiumOption(option)) {
      throw liveItemError("Option cannot be added to this card", "MEAL_BUILDER_OPTION_NOT_FOUND", 404, { optionId });
    }
    if (!isCarbs && resolveProteinFamilyClassification(option).familyKey !== cardFamilyKey(card)) {
      throw liveItemError("Protein belongs to another card", "MEAL_BUILDER_OPTION_FAMILY_MISMATCH", 422, { optionId });
    }
    // Refuse before anything is linked or published.
    assertCatalogItemOpen(option, await loadCatalogItemsByIdForDocs([option]));
  } else {
    const ar = String(name?.ar || "").trim();
    const en = String(name?.en || "").trim() || ar;
    if (!ar) throw liveItemError("Arabic name is required", "MEAL_PLANNER_ITEM_NAME_REQUIRED", 400);
    // A second option with the same name is how staff end up closing one copy
    // while customers keep seeing the other.
    const duplicate = await MenuOption.findOne({
      groupId: card.sourceGroupId,
      "name.ar": ar,
      isActive: { $ne: false },
    }).select("_id key name").lean();
    if (duplicate) {
      throw liveItemError("An item with this name already exists", "MEAL_PLANNER_ITEM_DUPLICATE", 409, {
        optionId: String(duplicate._id),
        name: duplicate.name,
      });
    }
    const validation = await mealBuilderConfigService.validateConfigObject(published);
    if (!validation.ready) {
      throw liveItemError("The live menu has errors that must be fixed first", "MEAL_BUILDER_VALIDATION_FAILED", 422, validation);
    }
    const familyKey = isCarbs ? "" : cardFamilyKey(card);
    const created = await menuCatalogService.createOption({
      groupId: String(card.sourceGroupId),
      name: { ar, en },
      availableFor: ["subscription"],
      selectionType: "standard_meal",
      ...(familyKey ? { proteinFamilyKey: familyKey } : {}),
      displayCategoryKey: isCarbs ? "standard_carbs" : familyKey,
      ...(nutrition ? { nutrition } : {}),
    }, actor);
    addedId = String(created.id || created._id);
  }

  await menuCatalogService.createProductGroupOption(
    String(card.productContextId),
    String(card.sourceGroupId),
    { optionId: addedId, isActive: true, isVisible: true, isAvailable: true },
    actor
  );
  await mealBuilderConfigService.addOptionToPublishedCard({ sectionKey: card.key, optionId: addedId, actor });
  // Adding an item means selling it now, even if it was closed elsewhere.
  return setLiveItemOpen({ type: "option", itemId: addedId, isOpen: true, actor });
}

module.exports = { addLiveItem, getLiveItems, setLiveItemOpen };
