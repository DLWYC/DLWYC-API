const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const config = require("../config/index");
const logger = require("../config/logger");
const { AdminModel, ensureDefaultAdmin } = require("../models/admin");
const {
  getAdminDashboardStats,
  getPaginatedUsers,
  getAdminEvents,
  createAdminEvent,
  getEventRegistrations,
  exportEventRegistrationsCsv,
  exportFamilyMembersCsv,
  getHostelsSummary,
  seedHostelsForEvent,
  getFamiliesSummary,
  seedFamiliesForEvent,
  getAdminFamilies,
  getAdminFamilyDetail,
  getAdminHostelDetail,
} = require("../services/adminService");

const adminCookieOptions = {
  httpOnly: true,
  secure: config.env === "production",
  sameSite: config.env === "production" ? "none" : "lax",
  maxAge: 24 * 60 * 60 * 1000,
};

function generateAdminToken(admin) {
  return jwt.sign(
    {
      adminId: String(admin._id),
      email: admin.email,
      fullName: admin.fullName,
      role: "admin",
    },
    config.security.jwtSecret,
    { expiresIn: "24h" },
  );
}

const AdminLoginController = async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res
        .status(400)
        .json({ message: "Email and password are required" });
    }

    await ensureDefaultAdmin();

    const admin = await AdminModel.findOne({
      email: String(email).trim().toLowerCase(),
    }).select("+password");

    if (!admin) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const isMatch = await admin.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const token = generateAdminToken(admin);
    res.cookie("adminAccessToken", token, adminCookieOptions);

    return res.status(200).json({
      message: "Admin logged in successfully",
      token,
      admin: {
        _id: admin._id,
        fullName: admin.fullName,
        email: admin.email,
      },
    });
  } catch (error) {
    logger.error(`[Admin Login Error] ${error.message}`);
    return res.status(500).json({ message: "Internal Server Error" });
  }
};

const AdminLogoutController = async (req, res) => {
  res.clearCookie("adminAccessToken", {
    httpOnly: true,
    secure: config.env === "production",
    path: "/",
  });
  return res.status(200).json({ message: "Admin logged out successfully" });
};

const GetAdminMeController = async (req, res) => {
  return res.status(200).json({
    admin: {
      _id: req.admin.adminId,
      fullName: req.admin.fullName,
      email: req.admin.email,
      role: req.admin.role,
    },
  });
};

const GetAdminStatsController = async (req, res) => {
  try {
    const stats = await getAdminDashboardStats();
    return res.status(200).json({ data: stats });
  } catch (error) {
    logger.error(`[Admin Stats Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to load statistics" });
  }
};

const GetAdminUsersController = async (req, res) => {
  try {
    const { search, archdeaconry, page, limit } = req.query;
    const data = await getPaginatedUsers({ search, archdeaconry, page, limit });
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Users Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to fetch users" });
  }
};

const GetAdminEventsController = async (req, res) => {
  try {
    const { search, eventType, page, limit } = req.query;
    const data = await getAdminEvents({ search, eventType, page, limit });
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Events Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to fetch events" });
  }
};

const CreateAdminEventController = async (req, res) => {
  try {
    const {
      eventTitle,
      eventDate,
      eventLocation,
      eventTime,
      eventDescription,
      eventType,
    } = req.body || {};

    if (
      !eventTitle ||
      !eventDate ||
      !eventLocation ||
      !eventTime ||
      !eventDescription ||
      !eventType
    ) {
      return res
        .status(400)
        .json({ message: "All required event fields must be provided" });
    }

    const created = await createAdminEvent(req.body);
    return res.status(201).json({
      message: "Event created successfully",
      data: created,
    });
  } catch (error) {
    logger.error(`[Admin Create Event Error] ${error.message}`);
    return res
      .status(400)
      .json({ message: error.message || "Failed to create event" });
  }
};

const GetEventRegistrationsController = async (req, res) => {
  const { eventId } = req.params;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }

  try {
    const { search, page, limit } = req.query;
    const data = await getEventRegistrations({ eventId, search, page, limit });
    if (!data) {
      return res.status(404).json({ message: "Event not found" });
    }
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Event Registrations Error] ${error.message}`);
    return res
      .status(500)
      .json({ message: "Failed to fetch event registrations" });
  }
};

const ExportRegistrationsCsvController = async (req, res) => {
  const { eventId } = req.params;
  if (eventId && !mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }

  try {
    const csv = await exportEventRegistrationsCsv({
      eventId: eventId || null,
    });
    const filename = eventId
      ? `event-${eventId}-registrations.csv`
      : "all-events-registrations.csv";

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(csv);
  } catch (error) {
    logger.error(`[Admin CSV Export Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to export registrations" });
  }
};

const ExportFamilyMembersCsvController = async (req, res) => {
  const { familyId } = req.params;
  const eventId = req.query?.eventId || process.env.CAMP_EVENT_ID;

  if (familyId && !mongoose.isValidObjectId(familyId)) {
    return res.status(400).json({ message: "Invalid family ID" });
  }
  if (!familyId && eventId && !mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }

  try {
    const csv = await exportFamilyMembersCsv({
      familyId: familyId || null,
      eventId: familyId ? null : eventId || null,
    });
    const filename = familyId
      ? `family-${familyId}-members.csv`
      : `camp-families-members.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(csv);
  } catch (error) {
    logger.error(`[Admin Family CSV Export Error] ${error.message}`);
    return res
      .status(500)
      .json({ message: "Failed to export family members" });
  }
};

const GetHostelsSummaryController = async (req, res) => {
  const eventId = req.query?.eventId || process.env.CAMP_EVENT_ID;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Valid eventId is required" });
  }

  try {
    const data = await getHostelsSummary(eventId);
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Hostels Summary Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to load hostel summary" });
  }
};

const SeedHostelsController = async (req, res) => {
  const eventId = req.body?.eventId || process.env.CAMP_EVENT_ID;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Valid eventId is required" });
  }

  try {
    const data = await seedHostelsForEvent(eventId);
    return res.status(200).json({
      message: "Hostels seeded successfully",
      data,
    });
  } catch (error) {
    logger.error(`[Admin Seed Hostels Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to seed hostels" });
  }
};

const GetFamiliesSummaryController = async (req, res) => {
  const eventId = req.query?.eventId || process.env.CAMP_EVENT_ID;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Valid eventId is required" });
  }

  try {
    const data = await getFamiliesSummary(eventId);
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Families Summary Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to load family summary" });
  }
};

const SeedFamiliesController = async (req, res) => {
  const eventId = req.body?.eventId || process.env.CAMP_EVENT_ID;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Valid eventId is required" });
  }

  try {
    const data = await seedFamiliesForEvent(eventId);
    return res.status(200).json({
      message: "Families seeded successfully",
      data,
    });
  } catch (error) {
    logger.error(`[Admin Seed Families Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to seed families" });
  }
};

const GetAdminFamiliesController = async (req, res) => {
  const eventId = req.query?.eventId || process.env.CAMP_EVENT_ID;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Valid eventId is required" });
  }

  try {
    const data = await getAdminFamilies(eventId);
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Families Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to load families" });
  }
};

const GetAdminFamilyDetailController = async (req, res) => {
  const { familyId } = req.params;
  if (!mongoose.isValidObjectId(familyId)) {
    return res.status(400).json({ message: "Invalid family ID" });
  }

  try {
    const data = await getAdminFamilyDetail(familyId);
    if (!data) {
      return res.status(404).json({ message: "Family not found" });
    }
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Family Detail Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to load family details" });
  }
};

const GetAdminHostelDetailController = async (req, res) => {
  const { hostelId } = req.params;
  if (!mongoose.isValidObjectId(hostelId)) {
    return res.status(400).json({ message: "Invalid hostel ID" });
  }

  try {
    const data = await getAdminHostelDetail(hostelId);
    if (!data) {
      return res.status(404).json({ message: "Hostel room not found" });
    }
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Hostel Detail Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to load hostel details" });
  }
};

module.exports = {
  AdminLoginController,
  AdminLogoutController,
  GetAdminMeController,
  GetAdminStatsController,
  GetAdminUsersController,
  GetAdminEventsController,
  CreateAdminEventController,
  GetEventRegistrationsController,
  ExportRegistrationsCsvController,
  ExportFamilyMembersCsvController,
  GetHostelsSummaryController,
  SeedHostelsController,
  GetFamiliesSummaryController,
  SeedFamiliesController,
  GetAdminFamiliesController,
  GetAdminFamilyDetailController,
  GetAdminHostelDetailController,
};
