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
  getEventCheckInRoster,
  checkInAttendee,
  syncOfflineCheckIns,
  exportEventRegistrationsCsv,
  exportFamilyMembersCsv,
  getHostelsSummary,
  seedHostelsForEvent,
  getFamiliesSummary,
  seedFamiliesForEvent,
  getAdminFamilies,
  getAdminFamilyDetail,
  getAdminHostelDetail,
  lookupUserByUniqueId,
  addUserToHostelRoom,
  removeUserFromHostelRoom,
} = require("../services/adminService");
const {
  RegistrationUnitMemberModel,
} = require("../models/registrationUnitMember");
const {
  createRegistrationUnitMember,
  revealRegistrationUnitPassword,
  getAdminRegistrationUnitOverview,
  getLiveCheckInActivity,
  getDefaultersList,
  updateDefaulterStatus,
} = require("../services/registrationUnitService");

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

const GetEventCheckInRosterController = async (req, res) => {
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
    logger.error(`[Admin Check-In Roster Error] ${error.message}`);
    return res
      .status(500)
      .json({ message: "Failed to fetch event check-in roster" });
  }
};

const CheckInAttendeeController = async (req, res) => {
  const { eventId } = req.params;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }

  const { userId, ticketId, qrEventId, fullName, checkedInTime } =
    req.body || {};

  if (!userId && !ticketId && !qrEventId && !fullName) {
    return res.status(400).json({
      message: "Provide a ticketId, qrEventId, fullName, or userId to check in",
    });
  }

  try {
    const result = await checkInAttendee({
      eventId,
      userId,
      ticketId,
      qrEventId,
      fullName,
      checkedInTime,
    });

    if (result.status !== 200) {
      return res.status(result.status).json({
        code: result.code,
        message: result.message,
      });
    }

    return res.status(200).json({
      message: result.alreadyCheckedIn
        ? `${result.attendee.fullName} is already checked in`
        : `${result.attendee.fullName} checked in successfully`,
      alreadyCheckedIn: result.alreadyCheckedIn,
      data: {
        event: result.event,
        attendee: result.attendee,
      },
    });
  } catch (error) {
    logger.error(`[Admin Check-In Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to check in attendee" });
  }
};

const SyncOfflineCheckInsController = async (req, res) => {
  const { eventId } = req.params;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }

  const records = Array.isArray(req.body?.records) ? req.body.records : [];
  if (records.length === 0) {
    return res.status(200).json({
      message: "Nothing to sync",
      data: { processed: 0, checkedIn: 0, alreadyCheckedIn: 0, failed: 0, results: [] },
    });
  }

  try {
    const data = await syncOfflineCheckIns({ eventId, records });
    return res.status(200).json({
      message: `Synced ${data.processed} check-in record(s)`,
      data,
    });
  } catch (error) {
    logger.error(`[Admin Check-In Sync Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to sync check-ins" });
  }
};

const GetAdminRegistrationUnitOverviewController = async (req, res) => {
  try {
    const data = await getAdminRegistrationUnitOverview();
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Reg Unit Overview Error] ${error.message}`);
    return res
      .status(500)
      .json({ message: "Failed to load registration unit members" });
  }
};

const CreateRegistrationUnitMemberController = async (req, res) => {
  try {
    const { fullName, uniqueID, phoneNumber } = req.body || {};
    const result = await createRegistrationUnitMember({
      fullName,
      uniqueID,
      phoneNumber,
      createdBy: req.admin?.email || "admin",
    });
    return res.status(201).json({
      message: "Registration unit member created successfully",
      data: result,
    });
  } catch (error) {
    logger.error(`[Admin Create Reg Unit Member Error] ${error.message}`);
    return res
      .status(400)
      .json({ message: error.message || "Failed to create member" });
  }
};

const RevealRegistrationUnitPasswordController = async (req, res) => {
  const { memberId } = req.params;
  if (!mongoose.isValidObjectId(memberId)) {
    return res.status(400).json({ message: "Invalid member ID" });
  }

  try {
    const { pin } = req.body || {};
    const result = await revealRegistrationUnitPassword({ memberId, pin });
    if (result.status !== 200) {
      return res.status(result.status).json({ message: result.message });
    }
    return res.status(200).json({ data: result.data });
  } catch (error) {
    logger.error(`[Admin Reveal Password Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to reveal password" });
  }
};

const ToggleRegistrationUnitMemberStatusController = async (req, res) => {
  const { memberId } = req.params;
  if (!mongoose.isValidObjectId(memberId)) {
    return res.status(400).json({ message: "Invalid member ID" });
  }

  try {
    const isActive = Boolean(req.body?.isActive);
    const updated = await RegistrationUnitMemberModel.findByIdAndUpdate(
      memberId,
      { $set: { isActive } },
      { new: true },
    ).lean();
    if (!updated) {
      return res.status(404).json({ message: "Member not found" });
    }
    return res.status(200).json({
      message: isActive ? "Account activated" : "Account deactivated",
      data: updated,
    });
  } catch (error) {
    logger.error(`[Admin Toggle Reg Unit Status Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to update status" });
  }
};

const GetLiveCheckInActivityController = async (req, res) => {
  try {
    const { eventId, officerId, method, limit } = req.query;
    const data = await getLiveCheckInActivity({
      eventId,
      officerId,
      method,
      limit,
    });
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Live Check-In Activity Error] ${error.message}`);
    return res
      .status(500)
      .json({ message: "Failed to load check-in activity" });
  }
};

const GetDefaultersController = async (req, res) => {
  try {
    const { status, eventId } = req.query;
    const data = await getDefaultersList({ status, eventId });
    return res.status(200).json({ data });
  } catch (error) {
    logger.error(`[Admin Defaulters Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to load defaulters" });
  }
};

const UpdateDefaulterStatusController = async (req, res) => {
  const { defaulterId } = req.params;
  if (!mongoose.isValidObjectId(defaulterId)) {
    return res.status(400).json({ message: "Invalid defaulter ID" });
  }

  try {
    const { status, adminNote } = req.body || {};
    const result = await updateDefaulterStatus({
      defaulterId,
      status,
      adminNote,
    });
    if (result.status !== 200) {
      return res.status(result.status).json({ message: result.message });
    }
    return res.status(200).json({
      message: "Defaulter status updated",
      data: result.data,
    });
  } catch (error) {
    logger.error(`[Admin Update Defaulter Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to update defaulter" });
  }
};

const LookupUserByUniqueIdController = async (req, res) => {
  try {
    const { uniqueID } = req.params;
    const { eventId } = req.query;
    const result = await lookupUserByUniqueId({ uniqueID, eventId });
    if (result.status !== 200) {
      return res.status(result.status).json({ message: result.message });
    }
    return res.status(200).json({ data: result.data });
  } catch (error) {
    logger.error(`[Admin Lookup User Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to lookup user" });
  }
};

const AddUserToHostelRoomController = async (req, res) => {
  const { hostelId } = req.params;
  if (!mongoose.isValidObjectId(hostelId)) {
    return res.status(400).json({ message: "Invalid hostel ID" });
  }

  try {
    const { uniqueID } = req.body || {};
    const result = await addUserToHostelRoom({ hostelId, uniqueID });
    if (result.status !== 201) {
      return res.status(result.status).json({ message: result.message });
    }
    return res.status(201).json({
      message: result.message,
      data: result.data,
    });
  } catch (error) {
    logger.error(`[Admin Add To Room Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to add user to room" });
  }
};

const RemoveUserFromHostelRoomController = async (req, res) => {
  const { hostelId, userId } = req.params;
  if (!mongoose.isValidObjectId(hostelId) || !mongoose.isValidObjectId(userId)) {
    return res.status(400).json({ message: "Invalid hostel or user ID" });
  }

  try {
    const result = await removeUserFromHostelRoom({ hostelId, userId });
    if (result.status !== 200) {
      return res.status(result.status).json({ message: result.message });
    }
    return res.status(200).json({ message: result.message });
  } catch (error) {
    logger.error(`[Admin Remove From Room Error] ${error.message}`);
    return res.status(500).json({ message: "Failed to remove user from room" });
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
  GetEventCheckInRosterController,
  CheckInAttendeeController,
  SyncOfflineCheckInsController,
  ExportRegistrationsCsvController,
  ExportFamilyMembersCsvController,
  GetHostelsSummaryController,
  SeedHostelsController,
  GetFamiliesSummaryController,
  SeedFamiliesController,
  GetAdminFamiliesController,
  GetAdminFamilyDetailController,
  GetAdminHostelDetailController,
  LookupUserByUniqueIdController,
  AddUserToHostelRoomController,
  RemoveUserFromHostelRoomController,
  GetAdminRegistrationUnitOverviewController,
  CreateRegistrationUnitMemberController,
  RevealRegistrationUnitPasswordController,
  ToggleRegistrationUnitMemberStatusController,
  GetLiveCheckInActivityController,
  GetDefaultersController,
  UpdateDefaulterStatusController,
};
