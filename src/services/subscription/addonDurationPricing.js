"use strict";

// Lets a subscription be sold with an add-on (salad / snack / juice) that runs
// for a different length than the meal package, e.g. 26 or 30 days of meals
// with only 7 days of salad.
//
// The length options and their prices come only from the price matrix the
// business already maintains: an AddonPlanPrice row per (add-on, base plan),
// where the base plan's daysCount is the add-on subscription length. The same
// rule is used by the dashboard add-on purchase on an existing subscription.

const AddonPlanPrice = require("../../models/AddonPlanPrice");
const Plan = require("../../models/Plan");

function addonDurationError(code, message, field, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.status = code === "INVALID_ADDON_SELECTION" ? 400 : 422;
  error.field = field;
  error.details = { field, ...details };
  return error;
}

// Optional per add-on length in days: `durationDays` (or `days`). Absent means
// "same as the package", which keeps every existing client unchanged.
function normalizeAddonDurationDays(raw, index = 0) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw.durationDays !== undefined && raw.durationDays !== null && raw.durationDays !== ""
    ? raw.durationDays
    : raw.days !== undefined && raw.days !== null && raw.days !== ""
      ? raw.days
      : undefined;
  if (value === undefined) return null;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1) {
    throw addonDurationError(
      "INVALID_ADDON_SELECTION",
      "durationDays must be an integer >= 1",
      `addons[${index}].durationDays`
    );
  }
  return days;
}

// The independent add-on length is a dashboard (in-restaurant / cashier)
// feature only. Every other caller (mobile app checkout, renewal, app
// stacking) gets the add-on selections without any length field, so the app
// flow stays exactly as it was even if a client sends one.
function stripAddonDurationsUnlessAllowed(payload, allowAddonDuration) {
  if (allowAddonDuration === true) return payload;
  if (!payload || !Array.isArray(payload.addons)) return payload;
  let changed = false;
  const addons = payload.addons.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    if (!("durationDays" in item) && !("days" in item)) return item;
    changed = true;
    const { durationDays: _durationDays, days: _days, ...rest } = item;
    return rest;
  });
  return changed ? { ...payload, addons } : payload;
}

function idOf(value) {
  if (!value) return "";
  if (typeof value === "object" && value._id) return String(value._id);
  return String(value);
}

const defaultRuntime = {
  async loadAddonPrices(addonPlanIds) {
    if (!addonPlanIds.length) return [];
    return AddonPlanPrice.find({ addonPlanId: { $in: addonPlanIds }, isActive: true }).lean();
  },
  async loadBasePlans(planIds) {
    if (!planIds.length) return [];
    return Plan.find({ _id: { $in: planIds } }).select("_id daysCount").lean();
  },
};

// Map of addonPlanId -> Map(days -> priceHalala). A length is offered only when
// its price is unambiguous (all base plans of that length agree on the price).
async function loadAddonDurationPriceTable(addonPlanIds, runtimeOverrides = {}) {
  const runtime = { ...defaultRuntime, ...(runtimeOverrides || {}) };
  const ids = [...new Set((addonPlanIds || []).map(idOf).filter(Boolean))];
  const table = new Map();
  if (!ids.length) return table;

  const prices = await runtime.loadAddonPrices(ids);
  const basePlanIds = [...new Set((prices || []).map((row) => idOf(row.basePlanId)).filter(Boolean))];
  const basePlans = await runtime.loadBasePlans(basePlanIds);
  const daysByPlanId = new Map((basePlans || []).map((plan) => [idOf(plan._id), Number(plan.daysCount || 0)]));

  const candidates = new Map();
  for (const row of prices || []) {
    const addonPlanId = idOf(row.addonPlanId);
    const days = daysByPlanId.get(idOf(row.basePlanId)) || 0;
    const priceHalala = Number(row.priceHalala);
    if (!Number.isInteger(days) || days < 1) continue;
    if (!Number.isSafeInteger(priceHalala) || priceHalala < 0) continue;
    if (row.currency && String(row.currency).trim().toUpperCase() !== "SAR") continue;
    if (!candidates.has(addonPlanId)) candidates.set(addonPlanId, new Map());
    const byDays = candidates.get(addonPlanId);
    if (!byDays.has(days)) byDays.set(days, new Set());
    byDays.get(days).add(priceHalala);
  }

  for (const [addonPlanId, byDays] of candidates.entries()) {
    const resolved = new Map();
    for (const [days, priceSet] of byDays.entries()) {
      if (priceSet.size === 1) resolved.set(days, [...priceSet][0]);
    }
    table.set(addonPlanId, resolved);
  }
  return table;
}

// Returns null when the add-on simply follows the package length (caller keeps
// its existing price lookup); otherwise { durationDays, unitPriceHalala }.
function resolveAddonDurationPriceOrThrow({ addonPlanId, durationDays, planDaysCount, table }) {
  const planDays = Number(planDaysCount || 0);
  if (durationDays === null || durationDays === undefined || Number(durationDays) === planDays) {
    return null;
  }
  const days = Number(durationDays);
  if (planDays > 0 && days > planDays) {
    throw addonDurationError(
      "ADDON_DURATION_EXCEEDS_PLAN",
      `Add-on length (${days} days) cannot be longer than the package (${planDays} days)`,
      "durationDays",
      { addonPlanId: idOf(addonPlanId), durationDays: days, planDaysCount: planDays }
    );
  }
  const byDays = table && table.get(idOf(addonPlanId));
  const available = byDays ? [...byDays.keys()].sort((a, b) => a - b) : [];
  if (!byDays || !byDays.has(days)) {
    throw addonDurationError(
      "ADDON_DURATION_NOT_AVAILABLE",
      `Add-on is not priced for ${days} days`,
      "durationDays",
      { addonPlanId: idOf(addonPlanId), durationDays: days, availableDurations: available }
    );
  }
  return { durationDays: days, unitPriceHalala: byDays.get(days) };
}

module.exports = {
  stripAddonDurationsUnlessAllowed,
  normalizeAddonDurationDays,
  loadAddonDurationPriceTable,
  resolveAddonDurationPriceOrThrow,
};
