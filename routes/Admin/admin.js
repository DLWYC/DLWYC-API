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
  ExportRegistrationsCsvController,
  ExportFamilyMembersCsvController,
  GetHostelsSummaryController,
  SeedHostelsController,
  GetFamiliesSummaryController,
  SeedFamiliesController,
  GetAdminFamiliesController,
  GetAdminFamilyDetailController,
  GetAdminHostelDetailController,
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

module.exports = router;
