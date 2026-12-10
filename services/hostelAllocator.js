const mongoose = require("mongoose");
const logger = require("../config/logger");
const { ALL_HOSTEL_ROOMS } = require("../config/hostelRooms");
const { HostelModel } = require("../models/hostel");
const { HostelAssignmentModel } = require("../models/hostelAssignment");
const { UserModel } = require("../models/users");
const {
  UserEventRegistrationModel,
} = require("../models/userRegisteredEvents");
const { FamilyAssignmentModel } = require("../models/familyAssignment");

const ObjectId = mongoose.Types.ObjectId;

class HostelAllocationError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "HostelAllocationError";
    this.code = code;
  }
}

function toObjectId(value) {
  if (value instanceof ObjectId) return value;
  try {
    return new ObjectId(String(value));
  } catch {
    throw new HostelAllocationError("Invalid ObjectId", "BAD_INPUT");
  }
}

function shuffleRooms(rooms, rng = Math.random) {
  const copy = rooms.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Idempotently seeds all Male and Female hostel rooms for a camp event.
 * Reserved rooms are inserted with status: "RESERVED" and are never allocated.
 */
async function seedHostelRooms(eventId) {
  const eId = toObjectId(eventId);
  const alreadySeeded = await HostelModel.exists({ eventId: eId });
  if (alreadySeeded) return;

  const ops = ALL_HOSTEL_ROOMS.map((room) => ({
    updateOne: {
      filter: {
        eventId: eId,
        gender: room.gender,
        floor: room.floor,
        roomName: room.roomName,
      },
      update: {
        $setOnInsert: {
          eventId: eId,
          hostelName: room.hostelName,
          gender: room.gender,
          floor: room.floor,
          direction: room.direction ?? null,
          roomName: room.roomName,
          capacity: room.capacity,
          occupiedCount: 0,
          status: room.status,
          note: room.note ?? null,
        },
      },
      upsert: true,
    },
  }));

  await HostelModel.bulkWrite(ops, { ordered: false });
}

function findExistingAssignment(eventId, userId) {
  return HostelAssignmentModel.findOne({ eventId, userId }).lean();
}

async function isUserRegisteredForEvent(eventId, userId) {
  const match = await UserEventRegistrationModel.exists({
    user: userId,
    events: { $elemMatch: { eventId, registrationStatus: true } },
  });
  return Boolean(match);
}

async function releaseRoomSeat(hostelId) {
  await HostelModel.findOneAndUpdate(
    { _id: hostelId, occupiedCount: { $gt: 0 } },
    { $inc: { occupiedCount: -1 }, $set: { status: "AVAILABLE" } },
  );
}

/**
 * Picks a random AVAILABLE room matching the camper's gender that still has capacity
 * and atomically increments its occupiedCount. Never touches RESERVED rooms.
 */
async function claimRandomAvailableRoom(eventId, gender, rng = Math.random) {
  const candidates = await HostelModel.find({
    eventId,
    gender,
    status: "AVAILABLE",
    $expr: { $lt: ["$occupiedCount", "$capacity"] },
  }).lean();

  if (candidates.length === 0) return null;

  const randomized = shuffleRooms(candidates, rng);
  for (const candidate of randomized) {
    const claimed = await HostelModel.findOneAndUpdate(
      {
        _id: candidate._id,
        status: "AVAILABLE",
        $expr: { $lt: ["$occupiedCount", "$capacity"] },
      },
      { $inc: { occupiedCount: 1 } },
      { returnDocument: "after" },
    ).lean();

    if (!claimed) continue;

    if (claimed.occupiedCount >= claimed.capacity) {
      await HostelModel.updateOne(
        { _id: claimed._id, occupiedCount: { $gte: claimed.capacity } },
        { $set: { status: "FULL" } },
      );
    }

    return claimed;
  }

  return null;
}

/**
 * Allocates a randomized hostel room for a registered camper based on gender.
 * Idempotent: returns existing assignment without reassigning if already allocated.
 */
async function allocateHostelForUser({
  eventId,
  userId,
  source = "lazy",
  reference = null,
}) {
  const eId = toObjectId(eventId);
  const uId = toObjectId(userId);

  const existing = await findExistingAssignment(eId, uId);
  if (existing) {
    return { status: "already_allocated", assignment: existing };
  }

  const [registered, user] = await Promise.all([
    isUserRegisteredForEvent(eId, uId),
    UserModel.findById(uId).select("gender").lean(),
  ]);

  if (!registered) {
    return { status: "not_registered", assignment: null };
  }
  if (!user) {
    return { status: "user_not_found", assignment: null };
  }
  if (user.gender !== "Male" && user.gender !== "Female") {
    return { status: "invalid_gender", assignment: null };
  }

  await seedHostelRooms(eId);

  const claimedRoom = await claimRandomAvailableRoom(eId, user.gender);
  if (!claimedRoom) {
    return { status: "hostel_full", assignment: null };
  }

  try {
    const created = await HostelAssignmentModel.create({
      eventId: eId,
      userId: uId,
      hostelId: claimedRoom._id,
      gender: user.gender,
      bedNumber: claimedRoom.occupiedCount,
      source,
      reference,
    });
    return { status: "allocated", assignment: created.toObject() };
  } catch (err) {
    if (err && err.code === 11000) {
      await releaseRoomSeat(claimedRoom._id);
      const winner = await findExistingAssignment(eId, uId);
      if (winner) {
        return { status: "already_allocated", assignment: winner };
      }
    }
    await releaseRoomSeat(claimedRoom._id);
    throw err;
  }
}

/**
 * Non-throwing wrapper called immediately after camp registration commits.
 */
async function ensureHostelForRegistration({
  eventId,
  userId,
  source = "payment",
  reference = null,
}) {
  if (!eventId || !userId) return { status: "not_applicable" };
  const campEventId = process.env.CAMP_EVENT_ID;
  if (campEventId && String(eventId) !== String(campEventId)) {
    return { status: "not_applicable" };
  }

  try {
    return await allocateHostelForUser({ eventId, userId, source, reference });
  } catch (err) {
    logger.error(
      `[Hostel Allocation] Post-registration allocation failed for user=${userId}: ${err.message}`,
    );
    return { status: "error", message: err.message };
  }
}

/**
 * Formats a camper's room and roommates payload to match the frontend Accommodation UI.
 */
async function buildRoomPayload(assignment) {
  const [room, mateAssignments] = await Promise.all([
    HostelModel.findById(assignment.hostelId).lean(),
    HostelAssignmentModel.find({
      hostelId: assignment.hostelId,
      userId: { $ne: assignment.userId },
    })
      .select("userId bedNumber")
      .lean(),
  ]);

  if (!room) return null;

  const mateIds = mateAssignments.map((m) => m.userId);
  const [mateUsers, mateFamilies] =
    mateIds.length > 0
      ? await Promise.all([
          UserModel.find({ _id: { $in: mateIds } })
            .select("fullName archdeaconry phoneNumber profilePicture")
            .lean(),
          FamilyAssignmentModel.find({
            eventId: assignment.eventId,
            userId: { $in: mateIds },
          })
            .select("userId familyName")
            .lean(),
        ])
      : [[], []];

  const userById = new Map(mateUsers.map((u) => [String(u._id), u]));
  const familyByUserId = new Map(
    mateFamilies.map((f) => [String(f.userId), f.familyName]),
  );

  const roommates = mateAssignments
    .map((m) => {
      const u = userById.get(String(m.userId));
      if (!u) return null;
      return {
        _id: String(u._id),
        fullName: u.fullName,
        archdeaconry: u.archdeaconry || undefined,
        family: familyByUserId.get(String(m.userId)) || undefined,
        phone: u.phoneNumber || undefined,
        bedNumber: m.bedNumber ?? undefined,
        profilePicture: u.profilePicture || undefined,
      };
    })
    .filter(Boolean);

  return {
    hostelName: room.hostelName,
    block: room.direction ? `${room.direction} Wing` : "Main Block",
    direction: room.direction || null,
    floor: room.floor || "Ground Floor",
    roomNumber: room.roomName,
    bedNumber: assignment.bedNumber ?? undefined,
    capacity: room.capacity,
    occupiedCount: room.occupiedCount,
    roommates,
  };
}

/**
 * Fetches the authenticated camper's room details.
 * If registered for camp but not yet allocated, allocates a room lazily and returns it.
 * Never reassigns an already-allocated camper.
 */
async function getMyRoomDetails({ eventId, userId }) {
  const eId = toObjectId(eventId);
  const uId = toObjectId(userId);

  let assignment = await findExistingAssignment(eId, uId);
  if (!assignment) {
    const result = await allocateHostelForUser({
      eventId: eId,
      userId: uId,
      source: "lazy",
    });

    console.log(`Lazy allocation result for userId: ${uId}, EventId: ${eId}:`, result);

    if (result.status === "not_registered") {
      return { status: "not_registered", data: null };
    }
    if (result.status === "hostel_full") {
      return { status: "hostel_full", data: null };
    }
    if (!result.assignment) {
      return { status: result.status, data: null };
    }
    assignment = result.assignment;
  }

  const payload = await buildRoomPayload(assignment);
  return { status: "ok", data: payload };
}

module.exports = {
  HostelAllocationError,
  seedHostelRooms,
  allocateHostelForUser,
  ensureHostelForRegistration,
  getMyRoomDetails,
};
