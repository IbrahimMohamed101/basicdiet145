"use strict";
const mongoose = require("../config/mongooseCompat");

// Single document (_id "default").
const schema = new mongoose.Schema({
  _id: { type: String, default: "default" },
  // Removed employees stay with isActive=false so old days keep their names.
  employees: [{ _id: false,
    id: { type: String, required: true },
    name: { type: String, required: true, maxlength: 60 },
    isActive: { type: Boolean, default: true },
    pinHash: { type: String, default: null },
    pinFailures: { type: Number, default: 0 },
    pinLockedUntil: { type: Date, default: null },
  }],
  // Dated versions: editing the times today must not turn last week into misses.
  schedules: [{ _id: false,
    effectiveFrom: { type: String, required: true },
    shifts: [{ _id: false,
      employeeId: { type: String, required: true },
      receiverId: { type: String, required: true },
      start: { type: String, required: true },
      end: { type: String, required: true },
    }],
    savedBy: { type: mongoose.Schema.Types.ObjectId, ref: "DashboardUser" },
    savedAt: { type: Date, required: true },
  }],
  startedAt: { type: Date, required: true },
}, { collection: "shift_handover_settings", timestamps: true, versionKey: false });

module.exports = mongoose.model("ShiftHandoverSettings", schema);
