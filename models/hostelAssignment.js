const mongoose = require("mongoose");
const { Schema } = mongoose;

/**
 * Idempotency ledger and source of truth for camper-to-hostel-room assignments.
 * The unique index on (eventId, userId) guarantees a camper is never allocated
 * more than one room or reassigned on subsequent visits.
 */
const HostelAssignmentSchema = new Schema(
  {
    eventId: {
      type: Schema.Types.ObjectId,
      ref: "events",
      required: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "user",
      required: true,
    },
    hostelId: {
      type: Schema.Types.ObjectId,
      ref: "hostel",
      required: true,
    },
    gender: {
      type: String,
      required: true,
      enum: ["Male", "Female"],
    },
    bedNumber: {
      type: Number,
      default: null,
    },
    source: {
      type: String,
      enum: ["payment", "code", "free", "lazy", "manual", "admin"],
      default: "lazy",
    },
    reference: {
      type: String,
      default: null,
    },
  },
  { timestamps: true },
);

HostelAssignmentSchema.index({ eventId: 1, userId: 1 }, { unique: true });
HostelAssignmentSchema.index({ hostelId: 1 });

const HostelAssignmentModel = mongoose.model(
  "hostel_assignment",
  HostelAssignmentSchema,
);
module.exports = { HostelAssignmentModel };
