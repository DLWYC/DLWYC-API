const mongoose = require("mongoose");

const CheckInLogSchema = new mongoose.Schema(
  {
    eventId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "events",
      required: true,
      index: true,
    },
    eventTitle: {
      type: String,
      required: true,
    },
    attendeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "user",
      required: true,
      index: true,
    },
    attendeeName: {
      type: String,
      required: true,
    },
    attendeeUniqueID: {
      type: String,
      default: "",
    },
    ticketId: {
      type: String,
      default: "",
    },
    officerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "registration_unit_member",
      required: true,
      index: true,
    },
    officerUniqueID: {
      type: String,
      required: true,
    },
    officerName: {
      type: String,
      required: true,
    },
    method: {
      type: String,
      enum: ["QR Code", "Ticket ID", "Manual"],
      required: true,
    },
    checkedInAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    isDuplicateAttempt: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true },
);

CheckInLogSchema.index({ checkedInAt: -1 });

const CheckInLogModel = mongoose.model("check_in_log", CheckInLogSchema);

module.exports = { CheckInLogModel };
