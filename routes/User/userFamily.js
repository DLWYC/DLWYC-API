const express = require("express");
const router = express.Router();
const authenticateToken = require("../../middlewares/authentication");
const { GetMyFamilyController } = require("../../controllers/familyController");

router.get("/my-family", authenticateToken, GetMyFamilyController);

module.exports = router;
