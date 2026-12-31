"use strict";
const mongoose = require("../config/mongooseCompat");

const signature = {
  employeeId: { type: String, required: true },
  name: { type: String, required: true },
  at: { type: Date, required: true },
  // false = this employee had no PIN when signing, so only the login proves it.
  pinVerified: { type: Boolean, required: true },
  accountId: { type: mongoose.Schema.Types.ObjectId, ref: "DashboardUser", required: true },
  accountEmail: { type: String, default: null },
};

// One signed handover per employee shift. `_id` is "<shiftDate>:<employeeId>":
// production never builds indexes at startup, so the built-in _id index is what
// makes a second handover of the same shift impossible and history range-scannable.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  shiftDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  // The schedule as it was when signed; later schedule edits must not rewrite it.
  shift: {
    employeeId: { type: String, required: true },
    employeeName: { type: String, required: true },
    receiverId: { type: String, required: true },
    receiverName: { type: String, required: true },
    start: { type: String, required: true },
    end: { type: String, required: true },
  },
  status: { type: String, enum: ["handed_over", "received"], required: true },
  items: [{ _id: false,
    key: { type: String, required: true },
    title: { type: String, required: true },
    status: { type: String, enum: ["ok", "issue"], required: true },
    note: { type: String, default: "", maxlength: 300 },
  }],
  notes: { type: String, default: "", maxlength: 1000 },
  handedOver: { type: new mongoose.Schema(signature, { _id: false }), required: true },
  received: {
    type: new mongoose.Schema({ ...signature,
      // What the receiver found that the sender did not write down.
      findings: [{ _id: false, key: { type: String, required: true },
        note: { type: String, required: true, maxlength: 300 } }],
      notes: { type: String, default: "", maxlength: 1000 },
    }, { _id: false }),
    default: null,
  },
}, { collection: "shift_handovers", timestamps: true, versionKey: false });

module.exports = mongoose.model("ShiftHandover", schema);
