const mongoose = require("mongoose");
const UserEventRegistrationSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "user",
    require: true,
  },
  events: [
    {
      eventId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Events",
        require: true,
      },
      registrationStatus: {
        type: Boolean,
        default: false,
      },
      paymentOption: {
        type: String,
      },
      registrationCode: {
        type: String,
      },
      amountOfPeople: {
        type: String,
      },
      reference: {
        type: String,
        default: null,
      },
      modeOfPayment: {
        type: String,
        default: null,
      },
      paymentTime: {
        type: String,
      },
      checkedInStatus: {
        type: Boolean,
        default: false,
      },
      checkedInTime: {
        type: Date,
      },
      checkedInByOfficerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "registration_unit_member",
        default: null,
      },
      checkedInByOfficerName: {
        type: String,
        default: null,
      },
      checkedInByOfficerUniqueID: {
        type: String,
        default: null,
      },
      checkedInMethod: {
        type: String,
        enum: ["QR Code", "Ticket ID", "Manual", null],
        default: null,
      },
      flaggedDuplicate: {
        type: Boolean,
        default: false,
      },
      duplicateAttempts: {
        type: Number,
        default: 0,
      },
      registerTime: {
        type: Date,
        default: Date.now(),
      },
    },
  ],
});

UserEventRegistrationSchema.index({ user: 1 }, { unique: true });

const UserEventRegistrationModel = mongoose.model(
  "user_event_registration",
  UserEventRegistrationSchema,
);

module.exports = { UserEventRegistrationModel };
