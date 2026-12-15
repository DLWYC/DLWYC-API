const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const config = require("../config/index");
const logger = require("../config/logger");
const { EventModel } = require("../models/events");
const {
  RegistrationUnitMemberModel,
} = require("../models/registrationUnitMember");
const { getEventCheckInRoster } = require("../services/adminService");
const {
  performOfficerCheckIn,
  syncOfficerOfflineCheckIns,
} = require("../services/registrationUnitService");

const officerCookieOptions = {
  httpOnly: true,
  secure: config.env === "production",
  sameSite: config.env === "production" ? "none" : "lax",
  maxAge: 24 * 60 * 60 * 1000,
};

function generateOfficerToken(officer) {
  return jwt.sign(
    {
      officerId: String(officer._id),
      uniqueID: officer.uniqueID,
      fullName: officer.fullName,
      role: "registration_unit",
    },
    config.security.jwtSecret,
    { expiresIn: "24h" },
  );
}

const OfficerLoginController = async (req, res) => {
  try {
    const { uniqueID, password } = req.body || {};
    if (!uniqueID || !password) {
      return res
        .status(400)
        .json({ message: "Unique ID and password are required" });
    }

    const normalizedId = String(uniqueID).trim().toUpperCase();
    const officer = await RegistrationUnitMemberModel.findOne({
      uniqueID: normalizedId,
    }).select("+passwordHash");

    if (!officer) {
      return res
        .status(401)
        .json({ message: "Invalid Unique ID or password" });
    }

    if (!officer.isActive) {
      return res.status(403).json({
        message: "Your Registration Unit account is currently deactivated.",
      });
    }

    const isMatch = await officer.comparePassword(password);
    if (!isMatch) {
      return res
        .status(401)
        .json({ message: "Invalid Unique ID or password" });
    }

    const now = new Date();
    await RegistrationUnitMemberModel.findByIdAndUpdate(officer._id, {
      $set: { lastLoginAt: now },
      $inc: { loginCount: 1 },
      $push: {
        loginHistory: {
          $each: [{ loggedInAt: now }],
          $slice: -20,
        },
      },
    });

    const token = generateOfficerToken(officer);
    res.cookie("regUnitAccessToken", token, officerCookieOptions);

    return res.status(200).json({
      message: "Logged in successfully",
      token,
      officer: {
        _id: String(officer._id),
        fullName: officer.fullName,
        uniqueID: officer.uniqueID,
        role: "registration_unit",
      },
    });
  } catch (error) {
    logger.error(`[Registration Unit Login Error] ${error.message}`);
    return res.status(500).json({ message: "Internal Server Error" });
  }
};

const OfficerLogoutController = async (req, res) => {
  res.clearCookie("regUnitAccessToken", {
    httpOnly: true,
    secure: config.env === "production",
    path: "/",
  });
  return res.status(200).json({ message: "Logged out successfully" });
};

const GetOfficerMeController = async (req, res) => {
  return res.status(200).json({
    officer: {
      _id: req.officer.officerId,
      fullName: req.officer.fullName,
      uniqueID: req.officer.uniqueID,
      role: req.officer.role,
    },
  });
};

const GetOfficerEventsController = async (req, res) => {
  try {
    const events = await EventModel.find()
      .sort({ eventDate: -1, _id: -1 })
      .limit(100)
      .select("eventTitle eventDate eventLocation eventTime eventType")
      .lean();
    return res.status(200).json({ data: { events } });
  } catch (error) {
    logger.error(`[Officer Events Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to load events" });
  }
};

const GetOfficerEventRosterController = async (req, res) => {
  const { eventId } = req.params;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }

  try {
    const data = await getEventCheckInRoster(eventId);
    if (!data) {
      return res.status(404).json({ message: "Event not found" });
    }
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Officer Roster Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to fetch event roster" });
  }
};

const OfficerCheckInController = async (req, res) => {
  const { eventId } = req.params;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }

  const { userId, ticketId, qrEventId, fullName, checkedInTime, method } =
    req.body || {};

  if (!userId && !ticketId && !qrEventId && !fullName) {
    return res.status(400).json({
      message: "Provide a ticketId, qrEventId, fullName, or userId to check in",
    });
  }

  try {
    const result = await performOfficerCheckIn({
      eventId,
      userId,
      ticketId,
      qrEventId,
      fullName,
      checkedInTime,
      method,
      officer: req.officer,
    });

    if (result.status !== 200) {
      return res.status(result.status).json({
        code: result.code,
        message: result.message,
      });
    }

    return res.status(200).json({
      message: result.duplicateFlagged
        ? `WARNING: ${result.attendee.fullName} was already checked in! Duplicate attempt flagged.`
        : `${result.attendee.fullName} checked in successfully`,
      alreadyCheckedIn: result.alreadyCheckedIn,
      duplicateFlagged: result.duplicateFlagged,
      data: {
        event: result.event,
        attendee: result.attendee,
      },
    });
  } catch (error) {
    logger.error(`[Officer Check-In Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to check in attendee" });
  }
};

const OfficerSyncCheckInsController = async (req, res) => {
  const { eventId } = req.params;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }

  const records = Array.isArray(req.body?.records) ? req.body.records : [];
  if (records.length === 0) {
    return res.status(200).json({
      message: "Nothing to sync",
      data: {
        processed: 0,
        checkedIn: 0,
        duplicateFlagged: 0,
        failed: 0,
        results: [],
      },
    });
  }

  try {
    const data = await syncOfficerOfflineCheckIns({
      eventId,
      records,
      officer: req.officer,
    });
    return res.status(200).json({
      message: `Synced ${data.processed} check-in record(s)`,
      data,
    });
  } catch (error) {
    logger.error(`[Officer Check-In Sync Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to sync check-ins" });
  }
};

module.exports = {
  OfficerLoginController,
  OfficerLogoutController,
  GetOfficerMeController,
  GetOfficerEventsController,
  GetOfficerEventRosterController,
  OfficerCheckInController,
  OfficerSyncCheckInsController,
};
