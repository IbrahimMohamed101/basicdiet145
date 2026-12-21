"use strict";

// Mongoose 9 compatibility settings, applied once on the shared mongoose
// singleton. Every model loads mongoose through this module, so the settings
// are in place before any query runs (app, scripts and tests alike).
const mongoose = require("mongoose");

// Mongoose 9 refuses update pipelines (`updateOne(filter, [ ... ])`) unless
// enabled. The codebase relies on them (manual / quick-day deductions,
// cancellation, ...), with the same behaviour as Mongoose 8.
mongoose.set("updatePipeline", true);

// Driver 7 rejects concurrent first commands in a transaction; see the guard.
require("./mongoTransactionStartGuard").installMongoTransactionStartGuard();

module.exports = mongoose;
