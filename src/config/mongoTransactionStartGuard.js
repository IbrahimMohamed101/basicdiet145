"use strict";

// MongoDB Node driver 7 marks a transaction as "in progress" only when the
// server answers the transaction's first command. If two commands are sent at
// once at the start of a transaction (e.g. `Promise.all([A.findById(id)
// .session(s), B.findById(id).session(s)])`), both carry `startTransaction:
// true` with the same txnNumber and the server rejects the second one:
//   "Only servers in a sharded cluster can start a new transaction at the
//    active transaction number".
// Driver 6 tolerated this pattern, and the codebase uses it in many places.
//
// This guard restores that behaviour in one place: while a session's
// transaction is starting, its first command runs alone and any command sent
// alongside waits for it to finish, then runs inside the now-open transaction.
// Commands outside transactions, and later commands in a transaction, are
// untouched.

const path = require("path");

const STARTING = "STARTING_TRANSACTION";
const PATCHED = Symbol.for("basicdiet.mongoTransactionStartGuard.patched");

function createGuardedExecuteOperation(original) {
  const firstCommandBySession = new WeakMap();

  return async function guardedExecuteOperation(client, operation, ...rest) {
    const session = operation && operation.session;
    if (!session || !session.transaction) {
      return original.call(this, client, operation, ...rest);
    }

    // Wait while another command is opening this session's transaction. The
    // check and the claim below run without an await between them, so exactly
    // one waiter becomes the next "first command" if the previous one failed.
    while (session.transaction.state === STARTING && firstCommandBySession.has(session)) {
      try {
        await firstCommandBySession.get(session);
      } catch (_) {
        // The first command's own caller handles its error.
      }
    }

    if (session.transaction.state !== STARTING) {
      return original.call(this, client, operation, ...rest);
    }

    const run = original.call(this, client, operation, ...rest);
    firstCommandBySession.set(session, run);
    try {
      return await run;
    } finally {
      if (firstCommandBySession.get(session) === run) firstCommandBySession.delete(session);
    }
  };
}

function patchModule(mod) {
  if (!mod || typeof mod.executeOperation !== "function" || mod.executeOperation[PATCHED]) return false;
  const guarded = createGuardedExecuteOperation(mod.executeOperation);
  guarded[PATCHED] = true;
  mod.executeOperation = guarded;
  return true;
}

// Patch every copy of the driver that may be loaded: mongoose's own and the
// top-level one used by scripts.
function installMongoTransactionStartGuard() {
  const bases = [__dirname];
  try {
    bases.push(path.dirname(require.resolve("mongoose")));
  } catch (_) {
    // mongoose not installed
  }
  const seen = new Set();
  for (const base of bases) {
    let file;
    try {
      file = require.resolve("mongodb/lib/operations/execute_operation", { paths: [base] });
    } catch (_) {
      continue;
    }
    if (seen.has(file)) continue;
    seen.add(file);
    patchModule(require(file));
  }
  return [...seen];
}

module.exports = {
  createGuardedExecuteOperation,
  installMongoTransactionStartGuard,
};
