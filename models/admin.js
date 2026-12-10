const mongoose = require("mongoose");
const { isEmail } = require("validator");
const bcrypt = require("bcrypt");
const logger = require("../config/logger");

const AdminSchema = new mongoose.Schema(
  {
    fullName: {
      type: String,
      required: [true, "Full name is required"],
      trim: true,
    },
    email: {
      type: String,
      required: [true, "Email is required"],
      lowercase: true,
      trim: true,
      validate: [isEmail, "Please enter a valid email"],
    },
    password: {
      type: String,
      required: [true, "Password is required"],
      select: false,
    },
  },
  { timestamps: true },
);

AdminSchema.index({ email: 1 }, { unique: true });

AdminSchema.pre("save", async function () {
  if (!this.isModified("password")) return;
  this.password = await bcrypt.hash(this.password, 10);
});

AdminSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password) {
    throw new Error("No active password found for this admin");
  }
  return bcrypt.compare(candidatePassword, this.password);
};

const AdminModel = mongoose.model("admin", AdminSchema);

async function ensureDefaultAdmin() {
  try {
    const exists = await AdminModel.exists({ email: "admin@gmail.com" });
    if (!exists) {
      await AdminModel.create({
        fullName: "admin",
        email: "admin@gmail.com",
        password: "$zRqPbU8jzrz6",
      });
      logger.info("Default admin account seeded (admin@gmail.com)");
    }
  } catch (error) {
    if (error?.code !== 11000) {
      logger.error(`Failed to seed default admin: ${error.message}`);
    }
  }
}

module.exports = { AdminModel, ensureDefaultAdmin };
