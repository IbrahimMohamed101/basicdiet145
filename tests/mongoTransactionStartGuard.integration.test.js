"use strict";

// Real replica set: parallel first commands inside a transaction must work
// (mongodb driver 7 rejects them without the start guard).
process.env.NODE_ENV = "test";

const assert = require("node:assert/strict");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const mongoose = require("../src/config/mongooseCompat");
const PromoCode = require("../src/models/PromoCode");
const ActivityLog = require("../src/models/ActivityLog");

async function main() {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  try {
    await mongoose.connect(replSet.getUri(), { serverSelectionTimeoutMS: 10000 });
    await PromoCode.createCollection();
    await ActivityLog.createCollection();

    for (let round = 0; round < 3; round += 1) {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const [promos, logs, count] = await Promise.all([
            PromoCode.find({}).session(session).lean(),
            ActivityLog.find({}).session(session).lean(),
            ActivityLog.countDocuments({}).session(session),
          ]);
          assert.ok(Array.isArray(promos));
          assert.ok(Array.isArray(logs));
          assert.equal(typeof count, "number");
          await Promise.all([
            ActivityLog.create([{ entityType: "test", entityId: new mongoose.Types.ObjectId(), action: `round_${round}_a` }], { session }),
            ActivityLog.create([{ entityType: "test", entityId: new mongoose.Types.ObjectId(), action: `round_${round}_b` }], { session }),
          ]);
        });
      } finally {
        await session.endSession();
      }
    }
    assert.equal(await ActivityLog.countDocuments({ entityType: "test" }), 6);

    // An update pipeline still works (enabled in mongooseCompat).
    await ActivityLog.updateMany({ entityType: "test" }, [{ $set: { action: { $concat: ["$action", "_x"] } } }]);
    assert.equal(await ActivityLog.countDocuments({ action: /_x$/ }), 6);

    console.log("mongoTransactionStartGuard integration passed");
  } finally {
    await mongoose.disconnect();
    await replSet.stop();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
