const mongoose = require("../config/mongooseCompat");

const MealsOptionSchema = new mongoose.Schema(
  {
    mealsPerDay: { type: Number, required: true },
    priceHalala: { type: Number, required: true },
    // Deprecated display field. Kept in storage for backward compatibility;
    // new dashboard writes always normalize it to zero.
    compareAtHalala: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
  },
  { _id: false }
);

const GramsOptionSchema = new mongoose.Schema(
  {
    grams: { type: Number, required: true },
    mealsOptions: { type: [MealsOptionSchema], default: [] },
    isActive: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0 },
  },
  { _id: false }
);

const PlanSchema = new mongoose.Schema(
  {
    key: { type: String, trim: true, unique: true, sparse: true },
    name: {
      ar: { type: String, default: "" },
      en: { type: String, default: "" },
    },
    description: {
      ar: { type: String, default: "" },
      en: { type: String, default: "" },
    },
    daysCount: { type: Number, required: true },
    timelineExtraDays: { type: Number, min: 0, max: 365 },
    durationDays: { type: Number, min: 1 },
    currency: { type: String, default: "SAR" },
    gramsOptions: { type: [GramsOptionSchema], default: [] },
    skipPolicy: {
      enabled: { type: Boolean, default: true },
      maxDays: { type: Number, default: 0, min: 0 },
    },
    freezePolicy: {
      enabled: { type: Boolean, default: true },
      maxDays: { type: Number, default: 31 },
      maxTimes: { type: Number, default: 1 },
    },
    active: { type: Boolean, default: true },
    available: { type: Boolean, default: true },
    isAvailable: { type: Boolean, default: true },
    isActive: { type: Boolean, default: true },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    category: { type: String, trim: true },
    sortOrder: { type: Number, default: 0 },
  },
  { timestamps: true }
);

PlanSchema.statics.isViable = function (plan) {
  if (!plan) return false;
  const activeGramsOptions = (plan.gramsOptions || []).filter((g) => g.isActive !== false);
  if (activeGramsOptions.length === 0) return false;

  return activeGramsOptions.every((gramsOption) => {
    const activeMealsOptions = (gramsOption.mealsOptions || []).filter((mealOption) => mealOption.isActive !== false);
    if (activeMealsOptions.length === 0) return false;

    return activeMealsOptions.every((mealOption) => Number.isInteger(mealOption.priceHalala) && mealOption.priceHalala > 0);
  });
};

PlanSchema.methods.isViable = function () {
  return this.constructor.isViable(this);
};

// Define the rule for sellable / customer-facing base plans.
// This excludes test, dev, contract, and internal delivery plans.
PlanSchema.statics.getSellableQuery = function () {
  return {
    isActive: true,
    isDeleted: { $ne: true },
    isAvailable: { $ne: false },
    active: { $ne: false },
    available: { $ne: false },
    durationDays: { $gte: 1 },
    "name.en": { $not: /(delivery|contract|test|dev|unpaid|happy|empty)/i }
  };
};

module.exports = mongoose.model("Plan", PlanSchema);
