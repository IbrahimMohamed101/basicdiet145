"use strict";

const crypto = require("node:crypto");
const mongoose = require("mongoose");
const ActivityLog = require("../../../models/ActivityLog");
const Subscription = require("../../../models/Subscription");
const SubscriptionEntitlementBatch = require("../../../models/SubscriptionEntitlementBatch");
const SubscriptionEntitlementAllocation = require("../../../models/SubscriptionEntitlementAllocation");
const SubscriptionExtraEntitlementBucket = require("../../../models/SubscriptionExtraEntitlementBucket");
const { startSafeSession } = require("../../../utils/mongoTransactionSupport");
const { buildContainerMirror } = require("../../subscription/subscriptionStackingActivationService");
const {
  isBatchProjectableOnDate,
  resolveBatchDailyContribution,
} = require("../../subscription/subscriptionEntitlementProjectionService");
const { compareBatchesForAllocation } = require("../../subscription/subscriptionEntitlementSlotBlueprintService");
const {
  consumeBatchThroughAllocationLedgerTransactional,
} = require("../subscriptionQuickDayDeductionLedgerAdapter");
const {
  buildPremiumAllocation,
  resolveAddonBalances,
  resolveBalances,
  validateBalances,
  validateSubscriptionCanDeduct,
} = require("./manualDeductionPolicy");
const {
  buildDeductionLog,
  buildDeductionResponse,
} = require("./manualDeductionPresenter");
const { ManualDeductionError } = require("./ManualDeductionError");
const {
  MANUAL_DEDUCTION_ACTION,
  MANUAL_BATCH_JOURNAL: JOURNAL_KEY,
  DELIVERY_BATCH_JOURNAL: DELIVERY_JOURNAL_KEY,
} = require("./constants");

const LEASE_MS = 30000;
const PARENT_OPERATION_FIELD = "legacyMealBalanceOperationKeys";

function manualError(code, message, status = 409, details = {}) {
  return new ManualDeductionError(code, message, status, details);
}

function asInt(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function deductibleBatchMeals(batch) {
  return asInt(batch && batch.remainingMeals) + asInt(batch && batch.reservedMeals);
}

function normalizeKey(value) {
  const key = String(value || "").trim();
  return key || `manual-${crypto.randomUUID()}`;
}

function fingerprintRequest({ subscriptionId, counts, reason, notes }) {
  const addons = (Array.isArray(counts.addons) ? counts.addons : [])
    .map((row) => ({ addonId: String(row.addonId), qty: asInt(row.qty) }))
    .sort((a, b) => a.addonId.localeCompare(b.addonId));
  return crypto.createHash("sha256").update(JSON.stringify({
    subscriptionId: String(subscriptionId),
    regularMeals: asInt(counts.regularMeals),
    premiumMeals: asInt(counts.premiumMeals),
    addons,
    reason: String(reason || ""),
    notes: String(notes || ""),
  })).digest("hex");
}

function parentOperationKey(idempotencyKey) {
  return `manual-deduction:${idempotencyKey}`;
}

function operationObjectId(subscriptionId, idempotencyKey) {
  const hex = crypto.createHash("sha256")
    .update(`${subscriptionId}:${idempotencyKey}`)
    .digest("hex")
    .slice(0, 24);
  return new mongoose.Types.ObjectId(hex);
}

function journalRows(document, journalKey = JOURNAL_KEY) {
  const metadata = document && document.metadata && typeof document.metadata === "object"
    ? document.metadata
    : {};
  return Array.isArray(metadata[journalKey]) ? metadata[journalKey] : [];
}

function journalFor(document, idempotencyKey, journalKey = JOURNAL_KEY) {
  return journalRows(document, journalKey).find((row) => (
    String(row && row.idempotencyKey || "") === String(idempotencyKey)
  )) || null;
}

function assertJournal(journal, fingerprint) {
  if (!journal || String(journal.fingerprint || "") !== String(fingerprint || "")) {
    throw manualError(
      "IDEMPOTENCY_KEY_CONFLICT",
      "Idempotency key was already used for a different manual deduction",
      409
    );
  }
}

function dateWindow(businessDate) {
  const start = new Date(`${businessDate}T00:00:00+03:00`);
  return { start, end: new Date(start.getTime() + 86400000 - 1) };
}

function buildEligibleBaseMealBatchQuery(subscriptionId, businessDate) {
  const window = dateWindow(businessDate);
  return {
    containerSubscriptionId: subscriptionId,
    applicationState: "applied",
    status: { $in: ["active", "paid_scheduled"] },
    effectiveStartDate: { $lte: window.end },
    validityEndDate: { $gte: window.start },
    $or: [
      { remainingMeals: { $gt: 0 } },
      { reservedMeals: { $gt: 0 } },
    ],
  };
}

async function acquireLease(subscriptionId, idempotencyKey) {
  const now = new Date();
  const token = crypto.randomUUID();
  const leased = await Subscription.findOneAndUpdate(
    {
      _id: subscriptionId,
      status: "active",
      $or: [
        { "stackingActivationLease.expiresAt": null },
        { "stackingActivationLease.expiresAt": { $exists: false } },
        { "stackingActivationLease.expiresAt": { $lte: now } },
      ],
    },
    {
      $set: {
        stackingActivationLease: {
          token,
          sourceKey: `manual-deduction:${idempotencyKey}`,
          acquiredAt: now,
          expiresAt: new Date(now.getTime() + LEASE_MS),
        },
      },
    },
    { returnDocument: "after" }
  );
  if (!leased) {
    throw manualError(
      "SUBSCRIPTION_UPDATE_BUSY",
      "Another subscription update is already running for this customer",
      409
    );
  }
  return { subscriptionId: String(subscriptionId), token };
}

async function releaseLease(lease) {
  if (!lease) return;
  await Subscription.updateOne(
    { _id: lease.subscriptionId, "stackingActivationLease.token": lease.token },
    {
      $set: {
        stackingActivationLease: {
          token: "",
          sourceKey: "",
          acquiredAt: null,
          expiresAt: null,
        },
      },
      $inc: { stackingRevision: 1 },
    }
  );
}

async function hasEntitlementBatches(subscriptionId) {
  return Boolean(await SubscriptionEntitlementBatch.exists({
    containerSubscriptionId: subscriptionId,
    applicationState: "applied",
  }));
}

function buildPendingMeta({ subscription, counts, before, businessDate, idempotencyKey, fingerprint, actorId, actorRole, reason, notes }) {
  return {
    status: "applying",
    idempotencyKey,
    fingerprint,
    businessDate,
    subscriptionId: String(subscription._id),
    customerId: String(subscription.userId),
    deductedRegularMeals: counts.regularMeals,
    deductedPremiumMeals: counts.premiumMeals,
    deductedTotalMeals: counts.total,
    requestedAddons: counts.addons,
    beforeSnapshot: before,
    actorId: actorId ? String(actorId) : null,
    actorRole,
    reason: String(reason || ""),
    notes: String(notes || ""),
    fulfillmentMethod: subscription.deliveryMode === "pickup" ? "pickup" : "delivery",
    isPickup: subscription.deliveryMode === "pickup",
    isDelivery: subscription.deliveryMode === "delivery",
  };
}

async function reserveOperation({ subscription, counts, before, businessDate, idempotencyKey, fingerprint, actorId, actorRole, reason, notes }) {
  const _id = operationObjectId(subscription._id, idempotencyKey);
  let operation = await ActivityLog.findById(_id).lean();
  if (operation) {
    const meta = operation.meta || {};
    if (String(meta.fingerprint || "") !== fingerprint) {
      throw manualError(
        "IDEMPOTENCY_KEY_CONFLICT",
        "Idempotency key was already used for a different manual deduction",
        409
      );
    }
    return { operation, existing: true };
  }

  try {
    [operation] = await ActivityLog.create([{
      _id,
      entityType: "subscription",
      entityId: subscription._id,
      action: MANUAL_DEDUCTION_ACTION,
      byUserId: actorId,
      byRole: actorRole,
      meta: buildPendingMeta({
        subscription,
        counts,
        before,
        businessDate,
        idempotencyKey,
        fingerprint,
        actorId,
        actorRole,
        reason,
        notes,
      }),
    }]);
    return { operation, existing: false };
  } catch (error) {
    if (!(error && error.code === 11000)) throw error;
    operation = await ActivityLog.findById(_id).lean();
    if (operation) {
      const meta = operation.meta || {};
      if (String(meta.fingerprint || "") !== fingerprint) {
        throw manualError(
          "IDEMPOTENCY_KEY_CONFLICT",
          "Idempotency key was already used for a different manual deduction",
          409
        );
      }
      return { operation, existing: true };
    }
    throw manualError(
      "DELIVERY_ALREADY_DEDUCTED_TODAY",
      "Delivery subscription already deducted today",
      409
    );
  }
}

function buildManualBatchJournalEntry({
  idempotencyKey,
  fingerprint,
  quantity,
  businessDate,
  actorId,
  actorRole,
  allocationKeys = [],
  consumedReservedMeals = 0,
  consumedAvailableMeals = 0,
  requestedQuantity,
  appliedAt = new Date(),
}) {
  return {
    idempotencyKey,
    fingerprint,
    kind: "base_meal",
    quantity,
    businessDate,
    actorId: actorId ? String(actorId) : null,
    actorRole: String(actorRole || ""),
    allocationKeys: allocationKeys.map(String),
    consumedReservedMeals: asInt(consumedReservedMeals),
    consumedAvailableMeals: asInt(consumedAvailableMeals),
    ...(requestedQuantity === undefined ? {} : { requestedQuantity }),
    appliedAt,
  };
}

async function applyAvailableOnlyBatchDebit({
  batch, quantity, idempotencyKey, fingerprint, businessDate, actorId, actorRole,
  journalKey = JOURNAL_KEY, batchGuard = {}, requestedQuantity,
}) {
  const now = new Date();
  const updated = await SubscriptionEntitlementBatch.findOneAndUpdate(
    {
      _id: batch._id,
      containerSubscriptionId: batch.containerSubscriptionId,
      applicationState: "applied",
      status: { $in: ["active", "paid_scheduled", "exhausted"] },
      ...batchGuard,
      remainingMeals: { $gte: quantity },
      [`metadata.${journalKey}.idempotencyKey`]: { $ne: idempotencyKey },
    },
    [
      {
        $set: {
          metadata: {
            $cond: [{ $eq: [{ $type: "$metadata" }, "object"] }, "$metadata", {}],
          },
        },
      },
      {
        $set: {
          [`metadata.${journalKey}`]: {
            $concatArrays: [
              {
                $cond: [
                  { $isArray: `$metadata.${journalKey}` },
                  `$metadata.${journalKey}`,
                  [],
                ],
              },
              [buildManualBatchJournalEntry({
                idempotencyKey,
                fingerprint,
                quantity,
                businessDate,
                actorId,
                actorRole,
                consumedAvailableMeals: quantity,
                requestedQuantity,
                appliedAt: now,
              })],
            ],
          },
          remainingMeals: { $subtract: ["$remainingMeals", quantity] },
          consumedMeals: { $add: [{ $ifNull: ["$consumedMeals", 0] }, quantity] },
          stackVersion: { $add: [{ $ifNull: ["$stackVersion", 1] }, 1] },
        },
      },
      {
        $set: {
          status: {
            $cond: [
              {
                $and: [
                  { $eq: ["$remainingMeals", 0] },
                  { $eq: [{ $ifNull: ["$reservedMeals", 0] }, 0] },
                ],
              },
              "exhausted",
              "$status",
            ],
          },
          exhaustedAt: {
            $cond: [
              {
                $and: [
                  { $eq: ["$remainingMeals", 0] },
                  { $eq: [{ $ifNull: ["$reservedMeals", 0] }, 0] },
                ],
              },
              now,
              "$exhaustedAt",
            ],
          },
        },
      },
    ],
    { returnDocument: "after" }
  ).lean();

  if (updated) return updated;
  const current = await SubscriptionEntitlementBatch.findById(batch._id).lean();
  const journal = journalFor(current, idempotencyKey, journalKey);
  if (journal) {
    assertJournal(journal, fingerprint);
    return current;
  }
  throw manualError(
    "INSUFFICIENT_REMAINING_MEALS",
    "Subscription package balance changed; not enough remaining meals",
    409
  );
}

// The day ID is the retry key. Debit only free delivery credits and record the
// debit on the same batch write, including when MongoDB has no transactions.
async function consumeStackedChefChoiceDelivery({ day, subscription, quantity, actor, mirrorDate }) {
  const subscriptionId = subscription._id;
  const idempotencyKey = String(day._id);
  const businessDate = day.date;
  const batchFilter = {
    containerSubscriptionId: subscriptionId,
    userId: subscription.userId,
    applicationState: "applied",
  };
  const readBatches = () => SubscriptionEntitlementBatch.find(batchFilter).lean();
  const readBatchesWithoutAllocations = async () => {
    if (await SubscriptionEntitlementAllocation.exists({
      containerSubscriptionId: subscriptionId,
      $or: [{ subscriptionDayId: day._id }, { date: businessDate }],
    })) return [];
    return readBatches();
  };
  const batches = await readBatchesWithoutAllocations();
  if (!batches.length || (day.creditsDeducted &&
    !batches.some((batch) => journalFor(batch, idempotencyKey, DELIVERY_JOURNAL_KEY)))) return null;

  const lease = await acquireLease(subscriptionId, `chef-choice:${idempotencyKey}`);
  try {
    const current = await readBatchesWithoutAllocations();
    if (!current.length) return null;
    const journals = current.map((batch) => journalFor(batch, idempotencyKey, DELIVERY_JOURNAL_KEY)).filter(Boolean);
    const requested = journals[0]?.requestedQuantity ?? quantity;
    if (!Number.isSafeInteger(requested) || requested <= 0) {
      throw manualError("DATA_INTEGRITY_ERROR", "Delivery deduction has an invalid meal count", 409);
    }
    const fingerprint = crypto.createHash("sha256")
      .update(JSON.stringify([String(subscriptionId), businessDate, requested]))
      .digest("hex");
    let alreadyApplied = 0;
    for (const journal of journals) {
      assertJournal(journal, fingerprint);
      alreadyApplied += asInt(journal.quantity);
    }
    let remaining = requested - alreadyApplied;
    if (remaining < 0 || (day.creditsDeducted && remaining > 0)) {
      throw manualError("DATA_INTEGRITY_ERROR", "Delivery deduction does not match the recorded day", 409);
    }

    const { start, end } = dateWindow(businessDate);
    const eligible = current
      .filter((batch) => isBatchProjectableOnDate(batch, businessDate)
        && String(batch.deliverySnapshot?.mode || batch.deliverySnapshot?.type || "").toLowerCase() === "delivery"
        && !journalFor(batch, idempotencyKey, DELIVERY_JOURNAL_KEY))
      .sort(compareBatchesForAllocation);
    const available = eligible.reduce((total, batch) => total + resolveBatchDailyContribution(batch), 0);
    if (remaining > available) {
      throw manualError("INSUFFICIENT_CREDITS", "Not enough credits", 422, { requested, available: available + alreadyApplied });
    }
    for (const batch of eligible) {
      if (remaining === 0) break;
      const debit = Math.min(remaining, resolveBatchDailyContribution(batch));
      if (!debit) continue;
      await applyAvailableOnlyBatchDebit({
        batch, quantity: debit, idempotencyKey, fingerprint, businessDate,
        actorId: actor?.userId, actorRole: actor?.role,
        journalKey: DELIVERY_JOURNAL_KEY,
        requestedQuantity: requested,
        batchGuard: {
          status: { $in: ["active", "paid_scheduled"] },
          effectiveStartDate: { $lte: end },
          validityEndDate: { $gte: start },
          userId: subscription.userId,
        },
      });
      remaining -= debit;
    }

    const mirror = buildContainerMirror({ container: subscription, batches: await readBatches(), businessDate: mirrorDate });
    const updated = await Subscription.updateOne(
      { _id: subscriptionId, "stackingActivationLease.token": lease.token },
      { $set: { ...mirror, entitlementVersion: 2 } }
    );
    if (!updated.matchedCount) {
      throw manualError("SUBSCRIPTION_UPDATE_BUSY", "Another subscription update is already running for this customer", 409);
    }
    return { handled: true, changedCount: requested };
  } finally {
    await releaseLease(lease).catch(() => {});
  }
}

async function applyReservedAwareBatchDebit({ batch, quantity, idempotencyKey, fingerprint, businessDate, actorId, actorRole }) {
  const session = await startSafeSession();
  if (!session || session.supportsTransactions === false) {
    if (session && typeof session.endSession === "function") await session.endSession();
    throw manualError(
      "SUBSCRIPTION_STACKING_TRANSACTION_REQUIRED",
      "Consuming reserved subscription meals requires MongoDB transaction support",
      503
    );
  }

  let result;
  try {
    await session.withTransaction(async () => {
      const current = await SubscriptionEntitlementBatch.findOne({
        _id: batch._id,
        containerSubscriptionId: batch.containerSubscriptionId,
        applicationState: "applied",
        status: { $in: ["active", "paid_scheduled"] },
      }).session(session).lean();
      if (!current) {
        throw manualError(
          "ENTITLEMENT_BATCH_NOT_ELIGIBLE",
          "Subscription package is no longer eligible for manual deduction",
          409
        );
      }

      const existing = journalFor(current, idempotencyKey);
      if (existing) {
        assertJournal(existing, fingerprint);
        result = current;
        return;
      }
      if (deductibleBatchMeals(current) < quantity) {
        throw manualError(
          "INSUFFICIENT_REMAINING_MEALS",
          "Subscription package balance changed; not enough unconsumed meals",
          409,
          {
            remainingMeals: asInt(current.remainingMeals),
            reservedMeals: asInt(current.reservedMeals),
            requestedMeals: quantity,
          }
        );
      }

      const consumption = await consumeBatchThroughAllocationLedgerTransactional({
        subscription: {
          _id: current.containerSubscriptionId,
          userId: current.userId,
        },
        batch: current,
        businessDate,
        mealsToDeduct: quantity,
        idempotencyKey: `manual:${idempotencyKey}:${String(current._id)}`,
        session,
      });

      const journalEntry = buildManualBatchJournalEntry({
        idempotencyKey,
        fingerprint,
        quantity,
        businessDate,
        actorId,
        actorRole,
        allocationKeys: consumption.allocationKeys,
        consumedReservedMeals: consumption.consumedReservedMeals,
        consumedAvailableMeals: consumption.consumedAvailableMeals,
      });

      const journaled = await SubscriptionEntitlementBatch.findOneAndUpdate(
        {
          _id: current._id,
          [`metadata.${JOURNAL_KEY}.idempotencyKey`]: { $ne: idempotencyKey },
        },
        [
          {
            $set: {
              metadata: {
                $cond: [{ $eq: [{ $type: "$metadata" }, "object"] }, "$metadata", {}],
              },
            },
          },
          {
            $set: {
              [`metadata.${JOURNAL_KEY}`]: {
                $concatArrays: [
                  {
                    $cond: [
                      { $isArray: `$metadata.${JOURNAL_KEY}` },
                      `$metadata.${JOURNAL_KEY}`,
                      [],
                    ],
                  },
                  [journalEntry],
                ],
              },
            },
          },
        ],
        { returnDocument: "after", session }
      ).lean();

      if (!journaled) {
        const raced = await SubscriptionEntitlementBatch.findById(current._id)
          .session(session)
          .lean();
        const racedJournal = journalFor(raced, idempotencyKey);
        if (!racedJournal) {
          throw manualError(
            "SUBSCRIPTION_BALANCE_CONFLICT",
            "Subscription package changed while recording manual deduction",
            409
          );
        }
        assertJournal(racedJournal, fingerprint);
        result = raced;
        return;
      }
      result = journaled;
    });
    return result;
  } finally {
    await session.endSession();
  }
}

async function applyBatchDebit({ batch, quantity, idempotencyKey, fingerprint, businessDate, actorId, actorRole }) {
  if (quantity <= 0) return batch;
  const existing = journalFor(batch, idempotencyKey);
  if (existing) {
    assertJournal(existing, fingerprint);
    return batch;
  }

  // Reservations are selections, not receipts. If the selected package has
  // reserved credits, consume those allocation rows first in a transaction.
  // This keeps allocation state and batch counters aligned and prevents a
  // later fulfillment path from charging the same reserved credit again.
  if (asInt(batch.reservedMeals) > 0) {
    return applyReservedAwareBatchDebit({
      batch,
      quantity,
      idempotencyKey,
      fingerprint,
      businessDate,
      actorId,
      actorRole,
    });
  }

  return applyAvailableOnlyBatchDebit({
    batch,
    quantity,
    idempotencyKey,
    fingerprint,
    businessDate,
    actorId,
    actorRole,
  });
}

async function debitBaseMeals({ subscriptionId, quantity, businessDate, idempotencyKey, fingerprint, actorId, actorRole }) {
  if (quantity <= 0) return [];
  // Only batches whose validity window covers the business date are
  // eligible for manual deduction. Historical/expired package remainder must
  // remain visible for audit, but can never be consumed by this operation.
  const batches = await SubscriptionEntitlementBatch.find(
    buildEligibleBaseMealBatchQuery(subscriptionId, businessDate)
  ).sort({ validityEndDate: 1, effectiveStartDate: 1, createdAt: 1, _id: 1 }).lean();

  let alreadyApplied = 0;
  for (const batch of batches) {
    const journal = journalFor(batch, idempotencyKey);
    if (!journal) continue;
    assertJournal(journal, fingerprint);
    if (journal.kind === "base_meal") alreadyApplied += asInt(journal.quantity);
  }
  if (alreadyApplied > quantity) {
    throw manualError("IDEMPOTENCY_KEY_CONFLICT", "Stored manual deduction exceeds the requested amount", 409);
  }

  let remaining = quantity - alreadyApplied;
  const touched = [];
  for (const batch of batches) {
    if (remaining <= 0) break;
    if (!["active", "paid_scheduled", "exhausted"].includes(String(batch.status || ""))) continue;
    if (journalFor(batch, idempotencyKey)) continue;
    const available = deductibleBatchMeals(batch);
    if (available <= 0) continue;
    const debit = Math.min(remaining, available);
    touched.push(await applyBatchDebit({
      batch,
      quantity: debit,
      idempotencyKey,
      fingerprint,
      businessDate,
      actorId,
      actorRole,
    }));
    remaining -= debit;
  }
  if (remaining > 0) {
    throw manualError(
      "INSUFFICIENT_REMAINING_MEALS",
      "Not enough unconsumed meals across subscription packages",
      409,
      { requestedMeals: quantity, missingMeals: remaining }
    );
  }
  return touched;
}

async function applyBucketDebit({ bucket, quantity, idempotencyKey, fingerprint, businessDate, kind, identity }) {
  if (quantity <= 0) return bucket;
  const existing = journalFor(bucket, idempotencyKey);
  if (existing) {
    assertJournal(existing, fingerprint);
    return bucket;
  }
  const now = new Date();
  const updated = await SubscriptionExtraEntitlementBucket.findOneAndUpdate(
    {
      _id: bucket._id,
      containerSubscriptionId: bucket.containerSubscriptionId,
      applicationState: "applied",
      remainingQty: { $gte: quantity },
      [`metadata.${JOURNAL_KEY}.idempotencyKey`]: { $ne: idempotencyKey },
    },
    [
      {
        $set: {
          metadata: {
            $cond: [{ $eq: [{ $type: "$metadata" }, "object"] }, "$metadata", {}],
          },
        },
      },
      {
        $set: {
          [`metadata.${JOURNAL_KEY}`]: {
            $concatArrays: [
              {
                $cond: [
                  { $isArray: `$metadata.${JOURNAL_KEY}` },
                  `$metadata.${JOURNAL_KEY}`,
                  [],
                ],
              },
              [{
                idempotencyKey,
                fingerprint,
                kind,
                identity: String(identity || ""),
                quantity,
                businessDate,
                appliedAt: now,
              }],
            ],
          },
          remainingQty: { $subtract: ["$remainingQty", quantity] },
          consumedQty: { $add: [{ $ifNull: ["$consumedQty", 0] }, quantity] },
        },
      },
    ],
    { returnDocument: "after" }
  ).lean();
  if (updated) return updated;
  const current = await SubscriptionExtraEntitlementBucket.findById(bucket._id).lean();
  const journal = journalFor(current, idempotencyKey);
  if (journal) {
    assertJournal(journal, fingerprint);
    return current;
  }
  throw manualError("EXTRA_BALANCE_CONFLICT", "Extra entitlement balance changed during manual deduction", 409);
}

async function debitMatchingBuckets({ subscriptionId, businessDate, idempotencyKey, fingerprint, kind, identity, quantity, match }) {
  if (quantity <= 0) return;
  const window = dateWindow(businessDate);
  const buckets = await SubscriptionExtraEntitlementBucket.find({
    containerSubscriptionId: subscriptionId,
    kind,
    applicationState: "applied",
    effectiveStartDate: { $lte: window.end },
    validityEndDate: { $gte: window.start },
    ...match,
  }).sort({ validityEndDate: 1, effectiveStartDate: 1, createdAt: 1, _id: 1 }).lean();

  let alreadyApplied = 0;
  for (const bucket of buckets) {
    const journal = journalFor(bucket, idempotencyKey);
    if (!journal) continue;
    assertJournal(journal, fingerprint);
    if (journal.kind === kind && String(journal.identity || "") === String(identity || "")) {
      alreadyApplied += asInt(journal.quantity);
    }
  }
  let remaining = Math.max(0, quantity - alreadyApplied);
  for (const bucket of buckets) {
    if (remaining <= 0) break;
    if (journalFor(bucket, idempotencyKey)) continue;
    const available = asInt(bucket.remainingQty);
    if (available <= 0) continue;
    const debit = Math.min(remaining, available);
    await applyBucketDebit({
      bucket,
      quantity: debit,
      idempotencyKey,
      fingerprint,
      businessDate,
      kind,
      identity,
    });
    remaining -= debit;
  }
  // A stacked container can include a legacy seed that has no extra bucket.
  // Parent wallet validation remains authoritative for that legacy remainder,
  // so absence of a bucket is not an error here.
}

function buildAddonParentAllocations(subscription, addonRequests) {
  const rows = Array.isArray(subscription.addonBalance) ? subscription.addonBalance : [];
  const allocations = [];
  for (const request of addonRequests || []) {
    let remaining = asInt(request.qty);
    const matching = rows
      .filter((row) => row && row._id && String(row.addonId) === String(request.addonId) && asInt(row.remainingQty) > 0)
      .sort((a, b) => {
        const aTime = a.purchasedAt ? new Date(a.purchasedAt).getTime() : 0;
        const bTime = b.purchasedAt ? new Date(b.purchasedAt).getTime() : 0;
        if (aTime !== bTime) return aTime - bTime;
        return String(a._id).localeCompare(String(b._id));
      });
    for (const row of matching) {
      if (remaining <= 0) break;
      const qty = Math.min(remaining, asInt(row.remainingQty));
      allocations.push({ rowId: row._id, addonId: request.addonId, qty });
      remaining -= qty;
    }
    if (remaining > 0) {
      throw manualError("INSUFFICIENT_ADDON_BALANCE", `Not enough balance for addon: ${request.addonId}`, 409);
    }
  }
  return allocations;
}

async function debitExtraBuckets({ subscription, businessDate, idempotencyKey, fingerprint, premiumAllocations, addonAllocations }) {
  const premiumRowMap = new Map(
    (Array.isArray(subscription.premiumBalance) ? subscription.premiumBalance : [])
      .map((row) => [String(row._id), row])
  );
  const premiumDemands = new Map();
  for (const allocation of premiumAllocations) {
    const row = premiumRowMap.get(String(allocation.rowId));
    if (!row) continue;
    const identity = `${String(row.premiumKey || "").toLowerCase()}:${String(row.configId || "")}:${asInt(row.revision)}`;
    const demand = premiumDemands.get(identity) || {
      quantity: 0,
      match: {
        premiumKey: String(row.premiumKey || "").toLowerCase(),
        revision: asInt(row.revision),
      },
    };
    if (row.configId) demand.match.configId = row.configId;
    demand.quantity += allocation.qty;
    premiumDemands.set(identity, demand);
  }
  for (const [identity, demand] of premiumDemands.entries()) {
    await debitMatchingBuckets({
      subscriptionId: subscription._id,
      businessDate,
      idempotencyKey,
      fingerprint,
      kind: "premium",
      identity,
      quantity: demand.quantity,
      match: demand.match,
    });
  }

  const addonDemands = new Map();
  for (const allocation of addonAllocations) {
    const identity = String(allocation.addonId);
    addonDemands.set(identity, (addonDemands.get(identity) || 0) + allocation.qty);
  }
  for (const [identity, quantity] of addonDemands.entries()) {
    await debitMatchingBuckets({
      subscriptionId: subscription._id,
      businessDate,
      idempotencyKey,
      fingerprint,
      kind: "addon",
      identity,
      quantity,
      match: {
        $or: [
          { addonId: identity },
          { addonPlanId: identity },
        ],
      },
    });
  }
}

async function applyParentMirrorAndExtras({ subscription, batches, businessDate, idempotencyKey, premiumAllocations, addonAllocations }) {
  const mirror = buildContainerMirror({ container: subscription, batches, businessDate });
  const filter = {
    _id: subscription._id,
    status: "active",
    [PARENT_OPERATION_FIELD]: { $ne: parentOperationKey(idempotencyKey) },
  };
  const update = {
    $set: {
      ...mirror,
      entitlementVersion: 2,
    },
    $addToSet: { [PARENT_OPERATION_FIELD]: parentOperationKey(idempotencyKey) },
    $inc: { stackingRevision: 1 },
  };
  const arrayFilters = [];

  premiumAllocations.forEach((allocation, index) => {
    update.$inc[`premiumBalance.$[p${index}].remainingQty`] = -allocation.qty;
    update.$inc[`premiumBalance.$[p${index}].consumedQty`] = allocation.qty;
    arrayFilters.push({ [`p${index}._id`]: allocation.rowId, [`p${index}.remainingQty`]: { $gte: allocation.qty } });
  });
  addonAllocations.forEach((allocation, index) => {
    update.$inc[`addonBalance.$[a${index}].remainingQty`] = -allocation.qty;
    update.$inc[`addonBalance.$[a${index}].consumedQty`] = allocation.qty;
    arrayFilters.push({ [`a${index}._id`]: allocation.rowId, [`a${index}.remainingQty`]: { $gte: allocation.qty } });
  });

  const options = { returnDocument: "after" };
  if (arrayFilters.length) options.arrayFilters = arrayFilters;
  let updated = await Subscription.findOneAndUpdate(filter, update, options);
  if (updated) return { subscription: updated, idempotent: false };

  updated = await Subscription.findById(subscription._id);
  if (updated && Array.isArray(updated[PARENT_OPERATION_FIELD])
    && updated[PARENT_OPERATION_FIELD].includes(parentOperationKey(idempotencyKey))) {
    // Base counters are a projection and can always be repaired idempotently.
    updated = await Subscription.findOneAndUpdate(
      { _id: subscription._id, status: "active" },
      { $set: { ...mirror, entitlementVersion: 2 }, $inc: { stackingRevision: 1 } },
      { returnDocument: "after" }
    );
    return { subscription: updated, idempotent: true };
  }
  throw manualError("SUBSCRIPTION_BALANCE_CONFLICT", "Subscription balance changed during manual deduction", 409);
}

async function finalizeOperation({ operationId, subscription, counts, before, after, addonBalances, businessDate, actorId, actorRole, reason, notes, idempotencyKey, fingerprint }) {
  const response = buildDeductionResponse({
    subscription,
    counts,
    balances: after,
    addonBalances,
    businessDate,
  });
  const log = buildDeductionLog({
    subscription,
    counts,
    before,
    after,
    actorId,
    actorRole,
    reason,
    notes,
    businessDate,
  });
  await ActivityLog.updateOne(
    { _id: operationId },
    {
      $set: {
        byUserId: actorId,
        byRole: actorRole,
        meta: {
          ...log.meta,
          status: "committed",
          idempotencyKey,
          fingerprint,
          responseSnapshot: response,
        },
      },
    }
  );
  return response;
}

async function executeStackedManualDeduction({ subscriptionId, counts, body, actorId, actorRole, businessDate, idempotencyKey }) {
  const key = normalizeKey(idempotencyKey);
  const fingerprint = fingerprintRequest({
    subscriptionId,
    counts,
    reason: body && body.reason,
    notes: body && body.notes,
  });
  const operationId = operationObjectId(subscriptionId, key);

  const replay = await ActivityLog.findById(operationId).lean();
  if (replay) {
    const meta = replay.meta || {};
    if (String(meta.fingerprint || "") !== fingerprint) {
      throw manualError("IDEMPOTENCY_KEY_CONFLICT", "Idempotency key was already used for a different manual deduction", 409);
    }
    if (meta.status === "committed" && meta.responseSnapshot) {
      return meta.responseSnapshot;
    }
  }

  const lease = await acquireLease(subscriptionId, key);
  try {
    let subscription = await Subscription.findOne({ _id: subscriptionId, status: "active" });
    if (!subscription) {
      validateSubscriptionCanDeduct(subscription, businessDate);
    }

    // The parent subscription counters can be stale for stacked subscriptions.
    // Build the same batch-derived mirror used by the external balance projection
    // before validating the manual deduction request.
    const validationBatches = await SubscriptionEntitlementBatch.find({
      containerSubscriptionId: subscriptionId,
      applicationState: "applied",
    }).sort({ effectiveStartDate: 1, createdAt: 1, _id: 1 }).lean();
    if (validationBatches.length) {
      const validationMirror = buildContainerMirror({
        container: subscription,
        batches: validationBatches,
        businessDate,
      });
      subscription = await Subscription.findOneAndUpdate(
        { _id: subscriptionId, status: "active" },
        { $set: { ...validationMirror, entitlementVersion: 2 } },
        { returnDocument: "after" }
      );
    }
    validateSubscriptionCanDeduct(subscription, businessDate);

    const existingOperation = await ActivityLog.findById(operationId).lean();
    let before;
    if (existingOperation) {
      const meta = existingOperation.meta || {};
      if (String(meta.fingerprint || "") !== fingerprint) {
        throw manualError("IDEMPOTENCY_KEY_CONFLICT", "Idempotency key was already used for a different manual deduction", 409);
      }
      if (meta.status === "committed" && meta.responseSnapshot) return meta.responseSnapshot;
      before = meta.beforeSnapshot || validateBalances(subscription, counts);
    } else {
      before = validateBalances(subscription, counts);
      await reserveOperation({
        subscription,
        counts,
        before,
        businessDate,
        idempotencyKey: key,
        fingerprint,
        actorId,
        actorRole,
        reason: body && body.reason,
        notes: body && body.notes,
      });
    }

    const parentAlreadyApplied = Array.isArray(subscription[PARENT_OPERATION_FIELD])
      && subscription[PARENT_OPERATION_FIELD].includes(parentOperationKey(key));

    let premiumAllocations = [];
    let addonAllocations = [];
    if (!parentAlreadyApplied) {
      premiumAllocations = buildPremiumAllocation(subscription, counts.premiumMeals);
      addonAllocations = buildAddonParentAllocations(subscription, counts.addons);

      await debitBaseMeals({
        subscriptionId,
        quantity: counts.total,
        businessDate,
        idempotencyKey: key,
        fingerprint,
        actorId,
        actorRole,
      });
      await debitExtraBuckets({
        subscription,
        businessDate,
        idempotencyKey: key,
        fingerprint,
        premiumAllocations,
        addonAllocations,
      });
    }

    const batches = await SubscriptionEntitlementBatch.find({
      containerSubscriptionId: subscriptionId,
    }).sort({ effectiveStartDate: 1, createdAt: 1, _id: 1 }).lean();

    if (!parentAlreadyApplied) {
      const parentResult = await applyParentMirrorAndExtras({
        subscription,
        batches,
        businessDate,
        idempotencyKey: key,
        premiumAllocations,
        addonAllocations,
      });
      subscription = parentResult.subscription;
    } else {
      const mirror = buildContainerMirror({ container: subscription, batches, businessDate });
      subscription = await Subscription.findOneAndUpdate(
        { _id: subscriptionId, status: "active" },
        { $set: { ...mirror, entitlementVersion: 2 } },
        { returnDocument: "after" }
      );
    }

    const after = resolveBalances(subscription);
    const afterAddonBalances = resolveAddonBalances(subscription);
    return finalizeOperation({
      operationId,
      subscription,
      counts,
      before,
      after,
      addonBalances: afterAddonBalances,
      businessDate,
      actorId,
      actorRole,
      reason: body && body.reason,
      notes: body && body.notes,
      idempotencyKey: key,
      fingerprint,
    });
  } finally {
    await releaseLease(lease).catch(() => {});
  }
}

module.exports = {
  buildEligibleBaseMealBatchQuery,
  dateWindow,
  deductibleBatchMeals,
  executeStackedManualDeduction,
  consumeStackedChefChoiceDelivery,
  hasEntitlementBatches,
};
