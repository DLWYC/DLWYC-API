const mongoose = require("mongoose");
const logger = require("../config/logger");
const { UserModel } = require("../models/users");
const { getMyFamily, AllocationError } = require("../services/familyAllocator");

/** GET /families/events/:eventId/my-family   (camper) */
const GetMyFamilyController = async (req, res) => {
  // const { eventId } = req.params;
  const eventId = process.env.CAMP_EVENT_ID;
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid event ID" });
  }
  try {
    const me = await UserModel.findOne({ uniqueID: req.user?.uniqueId })
      .select("_id")
      .lean();
    if (!me) return res.status(404).json({ message: "User not found" });

    const response = await getMyFamily({ eventId, userId: me._id });
    // console.log("response: ", response)
    return res
      .status(response.status === "event_not_found" ? 404 : 200)
      .json(response);
  } catch (error) {
    logger.error(`[Family Error] ${error.code || ""} ${error.message}`);
    const status =
      error instanceof AllocationError
        ? error.code === "BAD_INPUT"
          ? 400
          : 409
        : 500;
    return res.status(status).json({
      message:
        error instanceof AllocationError
          ? error.message
          : "Internal Server Error",
      code: error.code,
    });
    // return fail(res, error, "my-family");
  }
};

module.exports = { GetMyFamilyController };
