const express = require("express");
const router = express.Router();
const authenticateRegistrationUnit = require("../../middlewares/registrationUnitAuth");
const {
  OfficerLoginController,
  OfficerLogoutController,
  GetOfficerMeController,
  GetOfficerEventsController,
  GetOfficerEventRosterController,
  OfficerCheckInController,
  OfficerSyncCheckInsController,
} = require("../../controllers/registrationUnitController");

// Public registration unit auth routes
router.post("/login", OfficerLoginController);
router.post("/logout", OfficerLogoutController);

// Protected registration unit routes
router.get("/me", authenticateRegistrationUnit, GetOfficerMeController);
router.get("/events", authenticateRegistrationUnit, GetOfficerEventsController);
router.get(
  "/events/:eventId/roster",
  authenticateRegistrationUnit,
  GetOfficerEventRosterController,
);
router.post(
  "/events/:eventId/check-in",
  authenticateRegistrationUnit,
  OfficerCheckInController,
);
router.post(
  "/events/:eventId/check-in/sync",
  authenticateRegistrationUnit,
  OfficerSyncCheckInsController,
);

module.exports = router;
