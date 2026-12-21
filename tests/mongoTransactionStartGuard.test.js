"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createGuardedExecuteOperation } = require("../src/config/mongoTransactionStartGuard");

function fakeDriver({ failFirst = false } = {}) {
  const log = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  async function executeOperation(_client, operation) {
    calls += 1;
    const n = calls;
    const startedTxn = operation.session && operation.session.transaction.state === "STARTING_TRANSACTION";
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    log.push(`start:${operation.name}:${startedTxn ? "startTransaction" : "inTxn"}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    if (failFirst && n === 1) {
      throw new Error("first failed");
    }
    if (startedTxn) operation.session.transaction.state = "TRANSACTION_IN_PROGRESS";
    return operation.name;
  }
  return { executeOperation, log, stats: () => ({ maxInFlight }) };
}

const session = () => ({ transaction: { state: "STARTING_TRANSACTION" } });

test("concurrent first commands of a transaction: only one starts it", async () => {
  const driver = fakeDriver();
  const guarded = createGuardedExecuteOperation(driver.executeOperation);
  const s = session();
  const result = await Promise.all([
    guarded({}, { name: "a", session: s }),
    guarded({}, { name: "b", session: s }),
    guarded({}, { name: "c", session: s }),
  ]);
  assert.deepEqual(result, ["a", "b", "c"]);
  assert.equal(driver.log.filter((line) => line.endsWith("startTransaction")).length, 1);
  assert.equal(driver.log[0], "start:a:startTransaction");
});

test("commands inside an open transaction or without a session still run in parallel", async () => {
  const driver = fakeDriver();
  const guarded = createGuardedExecuteOperation(driver.executeOperation);
  const s = { transaction: { state: "TRANSACTION_IN_PROGRESS" } };
  await Promise.all([
    guarded({}, { name: "a", session: s }),
    guarded({}, { name: "b", session: s }),
    guarded({}, { name: "c" }),
  ]);
  assert.equal(driver.stats().maxInFlight, 3);
});

test("if the first command fails, exactly one waiter starts the transaction", async () => {
  const driver = fakeDriver({ failFirst: true });
  const guarded = createGuardedExecuteOperation(driver.executeOperation);
  const s = session();
  const results = await Promise.allSettled([
    guarded({}, { name: "a", session: s }),
    guarded({}, { name: "b", session: s }),
    guarded({}, { name: "c", session: s }),
  ]);
  assert.equal(results[0].status, "rejected");
  assert.deepEqual(results.slice(1).map((r) => r.value), ["b", "c"]);
  assert.deepEqual(driver.log, [
    "start:a:startTransaction",
    "start:b:startTransaction",
    "start:c:inTxn",
  ]);
});
