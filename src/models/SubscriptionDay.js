const mongoose = require("../config/mongooseCompat");
const {
  LEGACY_PROTEIN_FAMILY_ALIASES,
  PREMIUM_LARGE_SALAD_PRESET_KEY,
  PROTEIN_FAMILY_KEYS,
} = require("../config/mealPlannerContract");
const {
  addonSelectionLifecycleFields,
} = require("./schemaFragments/subscriptionAddonLifecycleFields");

const MealSlotSchema = new mongoose.Schema(
  {
    slotIndex: { type: Number, required: true, min: 1 },
    slotKey: {
      type: String,
      required: true,
      trim: true,
      default() {
        return Number.isInteger(this.slotIndex) && this.slotIndex > 0 ? `slot_${this.slotIndex}` : undefined;
      },
    },
    status: {
      type: String,
      enum: ["empty", "partial", "complete"],
      default: "empty",
      required: true,
    },
    proteinId: { type: mongoose.Schema.Types.ObjectId, ref: "BuilderProtein", default: null },
    proteinDisplayCategoryKey: { type: String, default: null, trim: true },
    proteinFamilyKey: {
      type: String,
      enum: [...PROTEIN_FAMILY_KEYS, ...Object.keys(LEGACY_PROTEIN_FAMILY_ALIASES)],
      default: null,
    },
    proteinRuleTags: { type: [String], default: [] },
    // Legacy fallback fields kept only for backward-compatible reads of old records.
    carbId: { type: mongoose.Schema.Types.ObjectId, ref: "BuilderCarb", default: null },
    carbSelections: {
      type: [
        {
          carbId: { type: mongoose.Schema.Types.ObjectId, ref: "BuilderCarb", required: true },
          grams: { type: Number, min: 0, default: 0 },
        }
      ],
      // Legacy fallback retained for old planner records only.
      default: undefined,
    },
    carbDisplayCategoryKey: { type: String, default: null, trim: true },

    // Selection Type Fields
    selectionType: {
      type: String,
      enum: ["standard_meal", "premium_meal", "premium_large_salad", "sandwich"],
      default: "standard_meal",
    },
    contractVersion: { type: String, default: null, trim: true },
    productId: { type: mongoose.Schema.Types.ObjectId, ref: "MenuProduct", default: null },
    productKey: { type: String, default: null, trim: true },
    selectedOptions: {
      type: [
        {
          groupId: { type: mongoose.Schema.Types.ObjectId, ref: "MenuOptionGroup", required: true },
          groupKey: { type: String, required: true, trim: true },
          canonicalGroupKey: { type: String, default: null, trim: true },
          optionId: { type: mongoose.Schema.Types.ObjectId, ref: "MenuOption", required: true },
          optionKey: { type: String, required: true, trim: true },
          quantity: { type: Number, min: 1, default: 1 },
          grams: { type: Number, min: 0, default: null },
          unitPriceHalala: { type: Number, min: 0, default: 0 },
          totalPriceHalala: { type: Number, min: 0, default: 0 },
          extraWeightUnitGrams: { type: Number, min: 0, default: 0 },
          extraWeightPriceHalala: { type: Number, min: 0, default: 0 },
        },
      ],
      default: undefined,
    },
    pricingSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
    entitlementSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
    displaySnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
    fulfillmentSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
    confirmationSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
    sandwichId: { type: mongoose.Schema.Types.ObjectId, ref: "Meal", default: null },
    carbs: {
      type: [
        {
          carbId: { type: mongoose.Schema.Types.ObjectId, ref: "BuilderCarb", required: true },
          grams: { type: Number, min: 0, default: 0 },
        },
      ],
      default: undefined,
    },
    salad: {
      type: {
        presetKey: { type: String, trim: true, default: PREMIUM_LARGE_SALAD_PRESET_KEY },
        groups: { type: mongoose.Schema.Types.Mixed }, // Temporary Mixed fallback for migration
      },
      default: null,
    },
    customSalad: { type: mongoose.Schema.Types.Mixed, default: null }, // Legacy fallback for old slot records only.

    isPremium: { type: Boolean, default: false },
    premiumKey: { type: String, default: null, trim: true },
    premiumCreditCost: { type: Number, min: 0, default: 0 },
    premiumSource: {
      type: String,
      enum: ["none", "balance", "pending_payment", "paid_extra", "paid"],
      default: "none",
    },
    premiumExtraFeeHalala: { type: Number, min: 0, default: 0 },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const PlannerMetaSchema = new mongoose.Schema(
  {
    requiredSlotCount: { type: Number, min: 0, default: 0 },
    emptySlotCount: { type: Number, min: 0, default: 0 },
    partialSlotCount: { type: Number, min: 0, default: 0 },
    completeSlotCount: { type: Number, min: 0, default: 0 },
    beefSlotCount: { type: Number, min: 0, default: 0 },
    premiumSlotCount: { type: Number, min: 0, default: 0 },
    premiumCoveredByBalanceCount: { type: Number, min: 0, default: 0 },
    premiumPendingPaymentCount: { type: Number, min: 0, default: 0 },
    premiumPaidExtraCount: { type: Number, min: 0, default: 0 },
    premiumTotalHalala: { type: Number, min: 0, default: 0 },
    isDraftValid: { type: Boolean, default: true },
    isConfirmable: { type: Boolean, default: false },
    lastEditedAt: { type: Date, default: Date.now },
    confirmedAt: { type: Date, default: null },
    confirmedByRole: { type: String, default: null },
  },
  { _id: false }
);

const MaterializedMealSchema = new mongoose.Schema(
  {
    slotKey: { type: String, required: true, trim: true },
    selectionType: {
      type: String,
      enum: ["standard_meal", "premium_meal", "premium_large_salad", "sandwich"],
      default: "standard_meal",
    },
    sandwichId: { type: mongoose.Schema.Types.ObjectId, ref: "Meal", default: null },
    proteinId: { type: mongoose.Schema.Types.ObjectId, ref: "BuilderProtein", default: null },
    carbId: { type: mongoose.Schema.Types.ObjectId, ref: "BuilderCarb", default: null },
    isPremium: { type: Boolean, default: false },
    premiumSource: {
      type: String,
      enum: ["none", "balance", "pending_payment", "paid_extra", "paid"],
      default: "none",
    },
    premiumKey: { type: String, default: null },
    premiumExtraFeeHalala: { type: Number, default: 0 },
    comboKey: { type: String, trim: true, default: null },
    operationalSku: { type: String, required: true, trim: true },
    generatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const PremiumExtraPaymentSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["none", "pending", "paid", "failed", "expired", "revision_mismatch"],
      default: "none",
    },
    paymentId: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", default: null },
    providerInvoiceId: { type: String, trim: true, default: null },
    amountHalala: { type: Number, min: 0, default: 0 },
    currency: { type: String, default: "SAR" },
    expiresAt: { type: Date, default: null },
    reused: { type: Boolean, default: false },
    revisionHash: { type: String, trim: true, default: "" },
    extraPremiumCount: { type: Number, min: 0, default: 0 },
    createdAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
  },
  { _id: false }
);

const SubscriptionDaySchema = new mongoose.Schema(
  {
    subscriptionId: { type: mongoose.Schema.Types.ObjectId, ref: "Subscription", required: true },
    date: { type: String, required: true }, // YYYY-MM-DD (KSA)
    status: {
      type: String,
      enum: [
        "open",
        "frozen",
        "locked",
        "in_preparation",
        "ready_for_delivery",
        "out_for_delivery",
        "ready_for_pickup",
        "fulfilled",
        "consumed_without_preparation",
        // Item 11: Terminal delivery failures.
        // These statuses do NOT trigger automatic compensation.
        // Compensation is strictly admin-controlled via explicit addition of days.
        "delivery_canceled",
        "canceled_at_branch",
        "no_show",
        "skipped",
      ],
      default: "open",
    },
    selections: [{ type: mongoose.Schema.Types.ObjectId, ref: "Meal" }],
    addonSelections: [
      {
        addonId: { type: mongoose.Schema.Types.ObjectId, ref: "Addon", required: true },
        productId: { type: mongoose.Schema.Types.ObjectId, default: null },
        menuProductId: { type: mongoose.Schema.Types.ObjectId, default: null },
        addonPlanId: { type: mongoose.Schema.Types.ObjectId, ref: "Addon", default: null },
        addonKey: { type: String, default: "", trim: true },
        productKey: { type: String, default: "", trim: true },
        name: { type: String, default: "" },
        nameI18n: { type: mongoose.Schema.Types.Mixed, default: undefined },
        imageUrl: { type: String, default: "" },
        category: { type: String, required: true },
        entitlementCategory: { type: String, default: "" },
        entitlementKey: { type: String, default: "" },
        balanceBucketId: { type: mongoose.Schema.Types.ObjectId, default: null },
        ownedSnapshot: { type: Boolean, default: false },
        snapshotMissing: { type: Boolean, default: false },
        liveCatalogMissing: { type: Boolean, default: false },
        legacyRecovered: { type: Boolean, default: false },
        legacySourceProductId: { type: mongoose.Schema.Types.ObjectId, default: null },
        available: { type: Boolean, default: true },
        active: { type: Boolean, default: true },
        availableForNewSale: { type: Boolean, default: true },
        catalogAvailable: { type: Boolean, default: true },
        catalogActive: { type: Boolean, default: true },
        liveCatalogAvailable: { type: Boolean, default: true },
        liveCatalogActive: { type: Boolean, default: true },
        selectable: { type: Boolean, default: true },
        selectionAvailable: { type: Boolean, default: true },
        disabled: { type: Boolean, default: false },
        disableReason: { type: String, default: null },
        isEligibleForAllowance: { type: Boolean, default: false },
        requestedQty: { type: Number, min: 1, default: 1 },
        includedTotalQty: { type: Number, min: 0, default: 0 },
        remainingQty: { type: Number, min: 0, default: 0 },
        freeQtyAvailable: { type: Number, min: 0, default: 0 },
        remainingBefore: { type: Number, min: 0, default: 0 },
        remainingAfter: { type: Number, min: 0, default: 0 },
        pricingMode: {
          type: String,
          enum: ["allowance_covered", "allowance_partial", "paid_overage", "paid_no_entitlement", ""],
          default: "",
        },
        maxPerDay: { type: Number, min: 1, default: 1 },
        source: {
          type: String,
          enum: ["subscription", "wallet", "pending_payment", "paid"],
          default: "pending_payment",
        },
        qty: { type: Number, min: 1, default: 1 },
        quantity: { type: Number, min: 1, default: 1 },
        coveredQty: { type: Number, min: 0, default: 0 },
        paidQty: { type: Number, min: 0, default: 0 },
        priceHalala: { type: Number, min: 0, default: 0 },
        unitPriceHalala: { type: Number, min: 0, default: 0 },
        payableTotalHalala: { type: Number, min: 0, default: 0 },
        currency: { type: String, default: "SAR" },
        paymentId: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", default: null },
        consumedAt: { type: Date, default: Date.now },
        ...addonSelectionLifecycleFields(mongoose),
      },
    ],
    premiumUpgradeSelections: [
      {
        baseSlotKey: { type: String, required: true },
        proteinId: { type: mongoose.Schema.Types.ObjectId, ref: "BuilderProtein", default: null },
        premiumKey: { type: String, default: null, trim: true },
        configId: { type: mongoose.Schema.Types.ObjectId, ref: "PremiumUpgradeConfig", default: null },
        revision: { type: Number, min: 0, default: 0 },
        kind: { type: String, trim: true, default: "" },
        entityType: { type: String, trim: true, default: "" },
        selectionType: { type: String, trim: true, default: "" },
        sourceType: { type: String, trim: true, default: "" },
        sourceModel: { type: String, trim: true, default: "" },
        sourceId: { type: String, trim: true, default: "" },
        sourceProductId: { type: String, trim: true, default: "" },
        sourceGroupId: { type: String, trim: true, default: "" },
        sourceGroupKey: { type: String, trim: true, default: "" },
        sourceKey: { type: String, trim: true, default: "" },
        name: { type: mongoose.Schema.Types.Mixed, default: "" },
        nameI18n: { type: mongoose.Schema.Types.Mixed, default: undefined },
        imageUrl: { type: String, default: "" },
        quantity: { type: Number, min: 1, default: 1 },
        coveredQty: { type: Number, min: 0, default: 0 },
        paidQty: { type: Number, min: 0, default: 0 },
        unitExtraFeeHalala: { type: Number, min: 0, default: 0 },
        payableTotalHalala: { type: Number, min: 0, default: 0 },
        currency: { type: String, default: "SAR" },
        balanceBucketId: { type: mongoose.Schema.Types.ObjectId, default: null },
        premiumSource: {
          type: String,
          enum: ["balance", "pending_payment", "paid_extra", "paid"],
          default: "paid",
        },
        source: {
          type: String,
          enum: ["subscription", "pending_payment", "paid", ""],
          default: "",
        },
        premiumWalletRowId: { type: mongoose.Schema.Types.ObjectId, default: null },
        paymentId: { type: mongoose.Schema.Types.ObjectId, ref: "Payment", default: null },
        consumedAt: { type: Date, default: Date.now },
        paidAt: { type: Date, default: null },
      },
    ],
    skippedByUser: { type: Boolean, default: false },
    skipCompensated: { type: Boolean, default: false },
    canonicalDayActionType: {
      type: String,
      enum: ["freeze", "skip"],
      // P2-S7-S1: Written only by canonical freeze/skip write paths going forward.
      // Legacy days will have this absent — that is valid and expected.
      // Read paths must treat absence as valid; no default, no required.
    },
    assignedByKitchen: { type: Boolean, default: false },
    pickupRequested: { type: Boolean, default: false },
    pickupRequestedAt: { type: Date, default: null },
    pickupPreparationStartedAt: { type: Date, default: null },
    pickupPreparedAt: { type: Date, default: null },
    pickupCode: { type: String, trim: true, default: null },
    pickupCodeIssuedAt: { type: Date, default: null },
    pickupVerifiedAt: { type: Date, default: null },
    pickupVerifiedByDashboardUserId: { type: mongoose.Schema.Types.ObjectId, ref: "DashboardUser", default: null },
    pickupNoShowAt: { type: Date, default: null },
    dayEndConsumptionReason: { type: String, trim: true, default: null },
    autoSettled: { type: Boolean, default: false },
    settledAt: { type: Date, default: null },
    settlementReason: { type: String, trim: true, default: null },
    settledBy: { type: String, trim: true, default: null },
    cancellationReason: { type: String, trim: true, default: null },
    cancellationCategory: { type: String, enum: ["customer_issue", "delivery_issue"], default: null },
    cancellationNote: { type: String, trim: true, default: null },
    canceledBy: { type: String, trim: true, default: null },
    canceledAt: { type: Date, default: null },
    operationAuditLog: {
      type: [
        {
          action: { type: String, required: true },
          by: { type: String, default: "" },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    creditsDeducted: { type: Boolean, default: false },
    // Internal projection only; removed by the mobile compatibility adapter.
    baseAllocationKeys: { type: [String], default: undefined },
    entitlementTransitionState: { type: String, default: undefined, trim: true },
    premiumReservationMode: { type: String, enum: ["deferred"], default: undefined },
    // Internal P3 ledger projection. Never serialized to mobile clients.
    stackingExtraSelectionState: { type: mongoose.Schema.Types.Mixed, default: undefined },
    addonCreditsReleased: { type: Boolean, default: false },
    premiumCreditsReleased: { type: Boolean, default: false },
    autoLocked: { type: Boolean, default: false },
    deliveryAddressOverride: {
      line1: { type: String },
      line2: { type: String },
      city: { type: String },
      district: { type: String },
      street: { type: String },
      building: { type: String },
      apartment: { type: String },
      lat: { type: Number },
      lng: { type: Number },
      notes: { type: String },
    },
    deliveryWindowOverride: { type: String },
    fulfillmentModeOverride: { type: String, enum: ["pickup", "delivery", null], default: null },
    pickupLocationIdOverride: { type: String, default: null },
    customSalads: [
      {
        items: [
          {
            ingredientId: { type: mongoose.Schema.Types.ObjectId, ref: "SaladIngredient" },
            name_en: { type: String },
            name_ar: { type: String },
            unitPriceSar: { type: Number },
            unitPrice: { type: Number }, // halalas
            quantity: { type: Number },
            calories: { type: Number },
          },
        ],
        basePriceSar: { type: Number, default: 0 },
        basePrice: { type: Number, default: 0 }, // halalas
        totalPriceSar: { type: Number },
        totalPrice: { type: Number }, // halalas
        currency: { type: String, default: "SAR" },
      },
    ],
    customMeals: [
      {
        items: [
          {
            ingredientId: { type: mongoose.Schema.Types.ObjectId, ref: "MealIngredient" },
            name_en: { type: String },
            name_ar: { type: String },
            category: { type: String, default: "" },
            unitPriceSar: { type: Number },
            unitPrice: { type: Number }, // halalas
            quantity: { type: Number },
            calories: { type: Number },
          },
        ],
        basePriceSar: { type: Number, default: 0 },
        basePrice: { type: Number, default: 0 }, // halalas
        totalPriceSar: { type: Number },
        totalPrice: { type: Number }, // halalas
        currency: { type: String, default: "SAR" },
      },
    ],
    // V1 meal-slot planner source of truth.
    // These fields stay optional at the top level so legacy creation paths are not
    // silently opted into the new planner before service-layer rollout.
    plannerVersion: { type: String, trim: true },
    plannerState: {
      type: String,
      enum: ["draft", "confirmed"],
    },
    plannerRevisionHash: { type: String, trim: true, default: "" },
    mealSlots: {
      type: [MealSlotSchema],
      default: undefined,
    },
    plannerMeta: {
      type: PlannerMetaSchema,
      default: undefined,
    },
    premiumExtraPayment: {
      type: PremiumExtraPaymentSchema,
      default: undefined,
    },
    // Derived operational bridge for complete slots only. This is the preferred
    // compatibility surface for downstream ops while legacy meal-id consumers exist.
    materializedMeals: {
      type: [MaterializedMealSchema],
      default: undefined,
    },
    // Legacy canonical planning fields retained during migration.
    planningVersion: { type: String, trim: true },
    planningState: {
      type: String,
      enum: ["draft", "confirmed"],
    },
    baseMealSlots: [
      {
        slotKey: { type: String, required: true },
        mealId: { type: mongoose.Schema.Types.ObjectId, ref: "Meal", required: true },
        assignmentSource: { type: String, default: "client" },
        assignedAt: { type: Date, default: Date.now },
      },
    ],
    planningMeta: {
      requiredMealCount: { type: Number, min: 0 },
      selectedBaseMealCount: { type: Number, min: 0 },
      selectedPremiumMealCount: { type: Number, min: 0 },
      selectedTotalMealCount: { type: Number, min: 0 },
      isExactCountSatisfied: { type: Boolean },
      lastEditedAt: { type: Date },
      confirmedAt: { type: Date },
      confirmedByRole: { type: String },
    },
    premiumOverageCount: { type: Number, min: 0 },
    premiumOverageStatus: {
      type: String,
      enum: ["pending", "paid"],
    },
    lockedSnapshot: { type: mongoose.Schema.Types.Mixed },
    fulfilledSnapshot: { type: mongoose.Schema.Types.Mixed },
    lockedAt: { type: Date },
    fulfilledAt: { type: Date },
    mealReminderSentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Performance: Frequent queries filter by subscriptionId, status (e.g. counting frozen days)
// and/or date. A compound index supports these access patterns without requiring full collection scans.
SubscriptionDaySchema.index({ subscriptionId: 1, status: 1, date: 1 });
SubscriptionDaySchema.index({ subscriptionId: 1, canonicalDayActionType: 1, skipCompensated: 1, date: 1 });
SubscriptionDaySchema.index({ date: 1, pickupCode: 1 });

SubscriptionDaySchema.index({ date: 1, status: 1, updatedAt: -1 }, { background: true });

// Unique index to quickly lookup or upsert per-subscription per-day rows.
SubscriptionDaySchema.index({ subscriptionId: 1, date: 1 }, { unique: true });

module.exports = mongoose.model("SubscriptionDay", SubscriptionDaySchema);
