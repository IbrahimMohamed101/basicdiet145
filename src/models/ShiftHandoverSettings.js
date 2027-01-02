"use strict";
const mongoose = require("../config/mongooseCompat");

// Single document (_id "default"). Older ones also hold `schedules`, which nothing reads.
const schema = new mongoose.Schema({
  _id: { type: String, default: "default" },
  // Whoever may sign.
  employees: [{ _id: false,
    id: { type: String, required: true },
    name: { type: String, required: true, maxlength: 60 },
    pinHash: { type: String, default: null },
    pinFailures: { type: Number, default: 0 },
    pinLockedUntil: { type: Date, default: null },
  }],
}, { collection: "shift_handover_settings", timestamps: true, versionKey: false });

module.exports = mongoose.model("ShiftHandoverSettings", schema);
