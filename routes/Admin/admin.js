const express = require("express");
const router = express.Router();
const authenticateAdmin = require("../../middlewares/adminAuth");
const {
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
} = require("../../controllers/adminController");

// Public admin auth routes
router.post("/login", AdminLoginController);
router.post("/logout", AdminLogoutController);

// Protected admin routes
router.get("/me", authenticateAdmin, GetAdminMeController);
router.get("/stats", authenticateAdmin, GetAdminStatsController);
router.get("/users", authenticateAdmin, GetAdminUsersController);

router.get("/events", authenticateAdmin, GetAdminEventsController);
router.post("/events", authenticateAdmin, CreateAdminEventController);
router.get("/events/export", authenticateAdmin, ExportRegistrationsCsvController);
router.get(
  "/events/:eventId/registrations",
  authenticateAdmin,
  GetEventRegistrationsController,
);
router.get(
  "/events/:eventId/check-in/roster",
  authenticateAdmin,
  GetEventCheckInRosterController,
);
router.post(
  "/events/:eventId/check-in",
  authenticateAdmin,
  CheckInAttendeeController,
);
router.post(
  "/events/:eventId/check-in/sync",
  authenticateAdmin,
  SyncOfflineCheckInsController,
);
router.get(
  "/events/:eventId/export",
  authenticateAdmin,
  ExportRegistrationsCsvController,
);

router.get("/seed/hostels", authenticateAdmin, GetHostelsSummaryController);
router.post("/seed/hostels", authenticateAdmin, SeedHostelsController);
router.get("/seed/families", authenticateAdmin, GetFamiliesSummaryController);
router.post("/seed/families", authenticateAdmin, SeedFamiliesController);

router.get("/families", authenticateAdmin, GetAdminFamiliesController);
router.get("/families/export", authenticateAdmin, ExportFamilyMembersCsvController);
router.get("/families/:familyId/export", authenticateAdmin, ExportFamilyMembersCsvController);
router.get("/families/:familyId", authenticateAdmin, GetAdminFamilyDetailController);
router.get("/hostels/:hostelId", authenticateAdmin, GetAdminHostelDetailController);
router.get(
  "/users/by-unique-id/:uniqueID",
  authenticateAdmin,
  LookupUserByUniqueIdController,
);
router.post(
  "/hostels/:hostelId/members",
  authenticateAdmin,
  AddUserToHostelRoomController,
);
router.delete(
  "/hostels/:hostelId/members/:userId",
  authenticateAdmin,
  RemoveUserFromHostelRoomController,
);

// Registration Unit Management & Real-Time Activity
router.get(
  "/registration-unit/members",
  authenticateAdmin,
  GetAdminRegistrationUnitOverviewController,
);
router.post(
  "/registration-unit/members",
  authenticateAdmin,
  CreateRegistrationUnitMemberController,
);
router.post(
  "/registration-unit/members/:memberId/reveal-password",
  authenticateAdmin,
  RevealRegistrationUnitPasswordController,
);
router.patch(
  "/registration-unit/members/:memberId/status",
  authenticateAdmin,
  ToggleRegistrationUnitMemberStatusController,
);
router.get(
  "/registration-unit/activity",
  authenticateAdmin,
  GetLiveCheckInActivityController,
);

// Defaulters / Duplicate Check-In Flags
router.get("/defaulters", authenticateAdmin, GetDefaultersController);
router.patch(
  "/defaulters/:defaulterId",
  authenticateAdmin,
  UpdateDefaulterStatusController,
);

module.exports = router;
