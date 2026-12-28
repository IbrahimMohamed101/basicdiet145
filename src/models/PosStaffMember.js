"use strict";
const mongoose = require("../config/mongooseCompat");
// D-100: a restaurant employee who gets staff benefits at the cashier. This is
// not a login: `dashboardUserId` only links the profile to one, when it exists,
// so an operator cannot serve themselves.
const schema = new mongoose.Schema({
  code: { type: String, required: true, unique: true, immutable: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  jobTitle: { type: String, trim: true, maxlength: 60, default: null },
  phone: { type: String, trim: true, maxlength: 20, default: null },
  discountPercent: { type: Number, required: true, default: 50, min: 0, max: 100, validate: Number.isSafeInteger },
  mealsPerDay: { type: Number, required: true, default: 1, min: 0, max: 3, validate: Number.isSafeInteger },
  isActive: { type: Boolean, required: true, default: true },
  dashboardUserId: { type: mongoose.Schema.Types.ObjectId, ref: "DashboardUser", default: null },
  // Bumped inside every staff sale so two tills cannot give the same meal twice.
  saleFence: { type: Number, default: 0 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "DashboardUser", default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "DashboardUser", default: null },
}, { collection: "pos_staff_members", timestamps: true, versionKey: false });
schema.index({ isActive: 1, name: 1 });
module.exports = mongoose.model("PosStaffMember", schema);
