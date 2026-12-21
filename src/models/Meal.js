const mongoose = require("../config/mongooseCompat");

const MealSchema = new mongoose.Schema(
  {
    name: {
      ar: { type: String, default: "" },
      en: { type: String, default: "" },
    },
    description: {
      ar: { type: String, default: "" },
      en: { type: String, default: "" },
    },
    imageUrl: { type: String, default: "" },
    calories: { type: Number, default: 0, min: 0 },
    proteinGrams: { type: Number, default: 33, min: 0 },
    carbGrams: { type: Number, default: 37, min: 0 },
    fatGrams: { type: Number, default: 19, min: 0 },
    categoryId: { type: mongoose.Schema.Types.ObjectId, ref: "MealCategory", default: null, index: true },
    type: { type: String, enum: ["regular", "premium"], default: "regular" },
    // Compatibility rows are identified canonically before business logic.
    premiumKey: { type: String, trim: true, lowercase: true, default: null },
    availableForOrder: { type: Boolean, default: true },
    availableForSubscription: { type: Boolean, default: true },
    price: { type: Number, default: 0, min: 0 },
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

MealSchema.index({ categoryId: 1, sortOrder: 1, createdAt: -1 });

module.exports = mongoose.model("Meal", MealSchema);
