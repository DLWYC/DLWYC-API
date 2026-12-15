const mongoose = require("mongoose");
const bcrypt = require("bcrypt");

const RegistrationUnitMemberSchema = new mongoose.Schema(
  {
    fullName: {
      type: String,
      required: [true, "Full name is required"],
      trim: true,
    },
    uniqueID: {
      type: String,
      required: [true, "Unique ID is required"],
      unique: true,
      trim: true,
      uppercase: true,
    },
    phoneNumber: {
      type: String,
      trim: true,
      default: "",
    },
    passwordHash: {
      type: String,
      required: true,
      select: false,
    },
    passwordEncrypted: {
      type: String,
      required: true,
      select: false,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    lastLoginAt: {
      type: Date,
      default: null,
    },
    loginCount: {
      type: Number,
      default: 0,
    },
    loginHistory: [
      {
        loggedInAt: { type: Date, default: Date.now },
      },
    ],
    createdBy: {
      type: String,
      default: "admin",
    },
  },
  { timestamps: true },
);

RegistrationUnitMemberSchema.methods.comparePassword = async function (
  candidatePassword,
) {
  return bcrypt.compare(candidatePassword, this.passwordHash);
};

const RegistrationUnitMemberModel = mongoose.model(
  "registration_unit_member",
  RegistrationUnitMemberSchema,
);

module.exports = { RegistrationUnitMemberModel };
