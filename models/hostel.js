const mongoose = require("mongoose");
const { Schema } = mongoose;

/**
 * Represents a single hostel room/space for a camp event.
 * Rooms marked with status "RESERVED" (from the camp accommodation schedule)
 * must never be allocated to campers.
 */
const HostelSchema = new Schema(
  {
    eventId: {
      type: Schema.Types.ObjectId,
      ref: "events",
      required: true,
    },
    hostelName: {
      type: String,
      required: true,
      trim: true,
    },
    gender: {
      type: String,
      required: true,
      enum: ["Male", "Female"],
    },
    floor: {
      type: String,
      default: null,
      trim: true,
    },
    direction: {
      type: String,
      enum: ["Left", "Right", null],
      default: null,
    },
    roomName: {
      type: String,
      required: true,
      trim: true,
    },
    capacity: {
      type: Number,
      required: true,
      min: 0,
    },
    occupiedCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ["AVAILABLE", "RESERVED", "FULL"],
      default: "AVAILABLE",
    },
    note: {
      type: String,
      default: null,
      trim: true,
    },
  },
  { timestamps: true },
);

HostelSchema.index({ eventId: 1, gender: 1, status: 1 });
HostelSchema.index(
  { eventId: 1, gender: 1, floor: 1, roomName: 1 },
  { unique: true },
);

const HostelModel = mongoose.model("hostel", HostelSchema);
module.exports = { HostelModel };
