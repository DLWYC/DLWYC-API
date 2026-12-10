const express = require("express");
const router = express.Router();
const authenticateToken = require("../../middlewares/authentication");
const {
  GetMyRoomController,
  AllocateHostelController,
} = require("../../controllers/hostelController");

router.get("/me", authenticateToken, GetMyRoomController);
router.post("/allocate", authenticateToken, AllocateHostelController);

module.exports = router;
