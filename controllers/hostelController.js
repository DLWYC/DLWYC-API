const mongoose = require("mongoose");
const logger = require("../config/logger");
const { UserModel } = require("../models/users");
const {
  allocateHostelForUser,
  getMyRoomDetails,
  HostelAllocationError,
} = require("../services/hostelAllocator");

/**
 * Resolves the camp eventId from request or environment config.
 */
function resolveCampEventId(req) {
  return req.body?.eventId || req.query?.eventId || process.env.CAMP_EVENT_ID;
}

/**
 * GET /api/room/me
 * Fetches the authenticated camper's hostel/room details.
 * If registered for camp before this feature was added and not yet allocated,
 * allocates a room lazily without reassigning already-allocated campers.
 */
const GetMyRoomController = async (req, res) => {
  const eventId = resolveCampEventId(req);
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid camp event ID" });
  }

  try {
    const user = await UserModel.findOne({ uniqueID: req.user?.uniqueId })
      .select("_id")
      .lean();

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const result = await getMyRoomDetails({ eventId, userId: user._id });

    if (result.status === "not_registered" || !result.data) {
      return res.status(404).json({
        status: result.status,
        message:
          result.status === "hostel_full"
            ? "All hostel rooms for your gender are currently full"
            : "No room assigned yet",
        data: null,
      });
    }

    return res.status(200).json({
      status: "ok",
      data: result.data,
    });
  } catch (error) {
    logger.error(`[Hostel Fetch Error] ${error.code || ""} ${error.message}`);
    const statusCode =
      error instanceof HostelAllocationError && error.code === "BAD_INPUT"
        ? 400
        : 500;
    return res.status(statusCode).json({
      message:
        error instanceof HostelAllocationError
          ? error.message
          : "Internal Server Error",
    });
  }
};

/**
 * POST /api/room/allocate
 * Allocates a hostel room for a registered camper based on gender.
 */
const AllocateHostelController = async (req, res) => {
  const eventId = resolveCampEventId(req);
  if (!mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ message: "Invalid camp event ID" });
  }

  try {
    let targetUserId = req.body?.userId;
    console.log(`Allocating hostel for userId: ${targetUserId || "self"}, EventId: ${eventId}`);
    if (!targetUserId) {
      const user = await UserModel.findOne({ uniqueID: req.user?.uniqueId })
        .select("_id")
        .lean();
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }
      targetUserId = user._id;
    }

    const result = await allocateHostelForUser({
      eventId,
      userId: targetUserId,
      source: req.body?.source || "manual",
      reference: req.body?.reference || null,
    });

    if (result.status === "not_registered") {
      return res.status(403).json({
        status: result.status,
        message: "Camper is not registered for this camp event",
      });
    }
    if (result.status === "hostel_full") {
      return res.status(409).json({
        status: result.status,
        message: "No available rooms remaining for this gender",
      });
    }
    if (
      result.status === "user_not_found" ||
      result.status === "invalid_gender"
    ) {
      return res.status(400).json({
        status: result.status,
        message: "Unable to allocate room due to missing or invalid user profile",
      });
    }

    const roomResult = await getMyRoomDetails({
      eventId,
      userId: targetUserId,
    });

    return res.status(result.status === "allocated" ? 201 : 200).json({
      status: result.status,
      data: roomResult.data,
    });
  } catch (error) {
    logger.error(
      `[Hostel Allocation Error] ${error.code || ""} ${error.message}`,
    );
    const statusCode =
      error instanceof HostelAllocationError && error.code === "BAD_INPUT"
        ? 400
        : 500;
    return res.status(statusCode).json({
      message:
        error instanceof HostelAllocationError
          ? error.message
          : "Internal Server Error",
    });
  }
};

module.exports = {
  GetMyRoomController,
  AllocateHostelController,
};
