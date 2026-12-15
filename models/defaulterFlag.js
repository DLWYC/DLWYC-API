const mongoose = require("mongoose");

const DefaulterFlagSchema = new mongoose.Schema(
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
    method: {
      type: String,
      enum: ["QR Code", "Ticket ID", "Manual"],
      required: true,
    },
    originalCheckInAt: {
      type: Date,
      default: null,
    },
    originalOfficerName: {
      type: String,
      default: "Unknown",
    },
    originalOfficerUniqueID: {
      type: String,
      default: "",
    },
    duplicateAttemptAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    attemptedByOfficerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "registration_unit_member",
      default: null,
    },
    attemptedByOfficerName: {
      type: String,
      default: "Unknown",
    },
    attemptedByOfficerUniqueID: {
      type: String,
      default: "",
    },
    timeDifferenceSeconds: {
      type: Number,
      default: 0,
    },
    possibleOutcome: {
      type: String,
      default: "User shared QR Code / Ticket ID details",
    },
    status: {
      type: String,
      enum: ["Open", "Reviewed", "Resolved"],
      default: "Open",
      index: true,
    },
    adminNote: {
      type: String,
      default: "",
    },
  },
  { timestamps: true },
);

DefaulterFlagSchema.index({ duplicateAttemptAt: -1 });

const DefaulterFlagModel = mongoose.model("defaulter_flag", DefaulterFlagSchema);

module.exports = { DefaulterFlagModel };
