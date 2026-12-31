"use strict";

/**
 * A closed Meal Planner item stays in its card and simply disappears from the
 * customer menu until it is opened again. Closing one item must therefore
 * never lock its card or block publishing unrelated changes.
 *
 * Items that are missing, unpublished, premium or in the wrong group are not
 * "closed": those stay hard errors.
 */
const CLOSED_REASON_CODES = new Set([
  "OPTION_INACTIVE",
  "OPTION_HIDDEN",
  "OPTION_UNAVAILABLE",
  "OPTION_NOT_SUBSCRIPTION_ENABLED",
  "PRODUCT_INACTIVE",
  "PRODUCT_HIDDEN",
  "PRODUCT_UNAVAILABLE",
  "PRODUCT_NOT_SUBSCRIPTION_ENABLED",
  "CATALOG_ITEM_UNAVAILABLE",
]);

function token(value) {
  return String(value || "").trim().toLowerCase();
}

function itemIds(section = {}) {
  return [
    ...(section.selectedOptionIds || section.optionIds || []),
    ...(section.selectedProductIds || section.productIds || []),
  ].map(String);
}

/** Item ids already saved in the card that is being edited. */
function existingCardItemIds(sections = [], sectionKey = "") {
  const key = token(sectionKey);
  if (!key) return new Set();
  const section = (sections || []).find(
    (item) => token(item.key || item.sectionKey) === key
  );
  return new Set(section ? itemIds(section) : []);
}

function isOnlyClosed(reasonCodes = []) {
  return reasonCodes.length > 0 && reasonCodes.every((code) => CLOSED_REASON_CODES.has(code));
}

/** The product link still exists; it was only switched off temporarily. */
function isRelationPaused(relation) {
  return Boolean(relation)
    && relation.isActive !== false
    && (relation.isVisible === false || relation.isAvailable === false);
}

function isEnabledForSubscription(doc = {}) {
  if (doc.availableForSubscription === false) return false;
  return !Array.isArray(doc.availableFor)
    || doc.availableFor.length === 0
    || doc.availableFor.includes("subscription");
}

/** Why customers cannot see this record; empty when it is open. */
function closedReasons(doc = {}, { relation = null, catalogItemAvailable = true } = {}) {
  const reasons = [];
  if (!isEnabledForSubscription(doc)) reasons.push("CLOSED_FOR_SUBSCRIPTION");
  if (doc.isAvailable === false) reasons.push("UNAVAILABLE");
  if (doc.isVisible === false) reasons.push("HIDDEN");
  if (doc.isActive === false) reasons.push("INACTIVE");
  if (!catalogItemAvailable) reasons.push("CATALOG_ITEM_UNAVAILABLE");
  if (relation && (relation.isActive === false || relation.isVisible === false || relation.isAvailable === false)) {
    reasons.push("CLOSED_IN_PRODUCT");
  }
  return reasons;
}

/** The same record as it would be once opened, for structural validation. */
function asOpen(doc) {
  if (!doc) return doc;
  return {
    ...doc,
    catalogItemId: null,
    isActive: true,
    isVisible: true,
    isAvailable: true,
    availableForSubscription: true,
    availableFor: ["subscription"],
  };
}

module.exports = {
  asOpen,
  closedReasons,
  existingCardItemIds,
  isOnlyClosed,
  isRelationPaused,
};
