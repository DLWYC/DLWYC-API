const mongoose = require("mongoose");
const { UserModel } = require("../models/users");
const { EventModel } = require("../models/events");
const {
  UserEventRegistrationModel,
} = require("../models/userRegisteredEvents");
const { FamilyModel } = require("../models/family");
const { FamilyAssignmentModel } = require("../models/familyAssignment");
const { HostelModel } = require("../models/hostel");
const { HostelAssignmentModel } = require("../models/hostelAssignment");
const { seedHostelRooms } = require("./hostelAllocator");
const { seedFamilies } = require("./familyAllocator");

const escapeRegex = (text) =>
  String(text).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");

const csvEscape = (value) => {
  const str = value == null ? "" : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

async function getAdminDashboardStats() {
  const campEventId = process.env.CAMP_EVENT_ID;
  const campObjectId = mongoose.isValidObjectId(campEventId)
    ? new mongoose.Types.ObjectId(campEventId)
    : null;

  const [
    totalUsers,
    genderAgg,
    archdeaconryAgg,
    eventsSummary,
    totalFamilies,
    totalFamilyAssignments,
    hostelAgg,
    totalHostelAssignments,
  ] = await Promise.all([
    UserModel.countDocuments(),
    UserModel.aggregate([
      { $group: { _id: "$gender", count: { $sum: 1 } } },
    ]),
    UserModel.aggregate([
      {
        $group: {
          _id: { $ifNull: ["$archdeaconry", "Unspecified"] },
          count: { $sum: 1 },
        },
      },
      { $sort: { count: -1 } },
    ]),
    EventModel.aggregate([
      {
        $group: {
          _id: null,
          totalEvents: { $sum: 1 },
          totalRegistrations: { $sum: { $ifNull: ["$registeredCount", 0] } },
          totalCapacity: { $sum: { $ifNull: ["$eventCapacity", 0] } },
        },
      },
    ]),
    FamilyModel.countDocuments(campObjectId ? { eventId: campObjectId } : {}),
    FamilyAssignmentModel.countDocuments(
      campObjectId ? { eventId: campObjectId } : {},
    ),
    HostelModel.aggregate([
      ...(campObjectId ? [{ $match: { eventId: campObjectId } }] : []),
      {
        $group: {
          _id: "$status",
          rooms: { $sum: 1 },
          capacity: { $sum: "$capacity" },
          occupied: { $sum: "$occupiedCount" },
        },
      },
    ]),
    HostelAssignmentModel.countDocuments(
      campObjectId ? { eventId: campObjectId } : {},
    ),
  ]);

  const genderCounts = { Male: 0, Female: 0 };
  for (const row of genderAgg) {
    if (row._id === "Male" || row._id === "Female") {
      genderCounts[row._id] = row.count;
    }
  }

  const archdeaconries = archdeaconryAgg.map((a) => ({
    name: a._id || "Unspecified",
    count: a.count,
  }));

  const eventStats = eventsSummary[0] || {
    totalEvents: 0,
    totalRegistrations: 0,
    totalCapacity: 0,
  };

  const hostelStats = {
    totalRooms: 0,
    availableRooms: 0,
    reservedRooms: 0,
    fullRooms: 0,
    allocatableCapacity: 0,
    occupiedBeds: 0,
    assignedCampers: totalHostelAssignments,
  };

  for (const h of hostelAgg) {
    hostelStats.totalRooms += h.rooms;
    hostelStats.occupiedBeds += h.occupied;
    if (h._id === "AVAILABLE") {
      hostelStats.availableRooms += h.rooms;
      hostelStats.allocatableCapacity += h.capacity;
    } else if (h._id === "RESERVED") {
      hostelStats.reservedRooms += h.rooms;
    } else if (h._id === "FULL") {
      hostelStats.fullRooms += h.rooms;
      hostelStats.allocatableCapacity += h.capacity;
    }
  }

  return {
    campEventId: campEventId || null,
    users: {
      total: totalUsers,
      male: genderCounts.Male,
      female: genderCounts.Female,
    },
    events: {
      total: eventStats.totalEvents,
      totalRegistrations: eventStats.totalRegistrations,
      totalCapacity: eventStats.totalCapacity,
    },
    families: {
      totalFamilies,
      assignedCampers: totalFamilyAssignments,
    },
    hostels: hostelStats,
    archdeaconries,
  };
}

async function getPaginatedUsers({
  search = "",
  archdeaconry = "",
  page = 1,
  limit = 20,
}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = (safePage - 1) * safeLimit;

  const query = {};
  if (archdeaconry && archdeaconry !== "ALL") {
    query.archdeaconry = archdeaconry;
  }

  const trimmedSearch = String(search || "").trim();
  if (trimmedSearch) {
    const regex = new RegExp(escapeRegex(trimmedSearch), "i");
    const matchingFamilyRows = await FamilyAssignmentModel.find({
      familyName: regex,
    })
      .select("userId")
      .lean();
    const familyUserIds = matchingFamilyRows.map((r) => r.userId);

    query.$or = [
      { fullName: regex },
      { uniqueID: regex },
      { archdeaconry: regex },
      ...(familyUserIds.length > 0 ? [{ _id: { $in: familyUserIds } }] : []),
    ];
  }

  const [users, total, archdeaconryList] = await Promise.all([
    UserModel.find(query)
      .select("-password -cloudinaryPublicId")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
    UserModel.countDocuments(query),
    UserModel.distinct("archdeaconry"),
  ]);

  const userIds = users.map((u) => u._id);
  const familyAssignments =
    userIds.length > 0
      ? await FamilyAssignmentModel.find({ userId: { $in: userIds } })
          .select("userId familyName")
          .lean()
      : [];

  const familyByUser = new Map(
    familyAssignments.map((f) => [String(f.userId), f.familyName]),
  );

  const enriched = users.map((u) => ({
    ...u,
    family: familyByUser.get(String(u._id)) || null,
  }));

  return {
    users: enriched,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    },
    archdeaconries: archdeaconryList.filter(Boolean).sort(),
  };
}

async function getAdminEvents({
  search = "",
  eventType = "",
  page = 1,
  limit = 20,
}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = (safePage - 1) * safeLimit;

  const query = {};
  if (search && String(search).trim()) {
    const regex = new RegExp(escapeRegex(String(search).trim()), "i");
    query.$or = [{ eventTitle: regex }, { eventLocation: regex }];
  }
  if (eventType && eventType !== "ALL") {
    query.eventType = eventType;
  }

  const [events, total] = await Promise.all([
    EventModel.find(query)
      .sort({ eventDate: -1, _id: -1 })
      .skip(skip)
      .limit(safeLimit)
      .lean(),
    EventModel.countDocuments(query),
  ]);

  return {
    events,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    },
  };
}

async function createAdminEvent(payload) {
  const {
    eventTitle,
    eventDate,
    eventLocation,
    eventTime,
    eventDescription,
    eventType,
    eventPrice,
    eventCapacity,
    hasFamilies,
  } = payload;

  const created = await EventModel.create({
    eventTitle,
    eventDate,
    eventLocation,
    eventTime,
    eventDescription,
    eventType,
    eventPrice: eventType === "Paid" ? String(eventPrice || "0") : "0",
    eventCapacity: Number(eventCapacity) || 500,
    hasFamilies: Boolean(hasFamilies),
  });

  return created.toObject();
}

async function getEventRegistrations({
  eventId,
  search = "",
  page = 1,
  limit = 25,
}) {
  const eId = new mongoose.Types.ObjectId(eventId);
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 25));

  const [event, registrationDocs] = await Promise.all([
    EventModel.findById(eId).lean(),
    UserEventRegistrationModel.find({
      events: { $elemMatch: { eventId: eId, registrationStatus: true } },
    })
      .select("user events")
      .lean(),
  ]);

  if (!event) return null;

  const userIds = registrationDocs.map((d) => d.user).filter(Boolean);

  const [users, families] =
    userIds.length > 0
      ? await Promise.all([
          UserModel.find({ _id: { $in: userIds } })
            .select(
              "fullName uniqueID profilePicture archdeaconry email phoneNumber gender",
            )
            .lean(),
          FamilyAssignmentModel.find({ eventId: eId, userId: { $in: userIds } })
            .select("userId familyName")
            .lean(),
        ])
      : [[], []];

  const userById = new Map(users.map((u) => [String(u._id), u]));
  const familyByUser = new Map(
    families.map((f) => [String(f.userId), f.familyName]),
  );

  let rows = registrationDocs
    .map((doc) => {
      const user = userById.get(String(doc.user));
      if (!user) return null;
      const entry = (doc.events || []).find(
        (ev) => String(ev.eventId) === String(eId) && ev.registrationStatus,
      );
      return {
        _id: String(user._id),
        fullName: user.fullName,
        uniqueID: user.uniqueID,
        profilePicture: user.profilePicture || null,
        archdeaconry: user.archdeaconry || null,
        email: user.email,
        phoneNumber: user.phoneNumber,
        gender: user.gender,
        family: familyByUser.get(String(user._id)) || null,
        registrationCode: entry?.registrationCode || null,
        reference: entry?.reference || null,
        modeOfPayment: entry?.modeOfPayment || null,
        checkedInStatus: Boolean(entry?.checkedInStatus),
        checkedInTime: entry?.checkedInTime || null,
        registerTime: entry?.registerTime || null,
      };
    })
    .filter(Boolean);

  const trimmed = String(search || "").trim().toLowerCase();
  if (trimmed) {
    rows = rows.filter(
      (r) =>
        (r.fullName && r.fullName.toLowerCase().includes(trimmed)) ||
        (r.uniqueID && r.uniqueID.toLowerCase().includes(trimmed)) ||
        (r.family && r.family.toLowerCase().includes(trimmed)) ||
        (r.archdeaconry && r.archdeaconry.toLowerCase().includes(trimmed)),
    );
  }

  rows.sort((a, b) => {
    if (a.checkedInStatus !== b.checkedInStatus) {
      return a.checkedInStatus ? -1 : 1;
    }
    const timeA = a.registerTime ? new Date(a.registerTime).getTime() : 0;
    const timeB = b.registerTime ? new Date(b.registerTime).getTime() : 0;
    if (timeB !== timeA) return timeB - timeA;
    return String(a.fullName || "").localeCompare(String(b.fullName || ""));
  });

  const total = rows.length;
  const start = (safePage - 1) * safeLimit;
  const paginated = rows.slice(start, start + safeLimit);

  return {
    event,
    registrations: paginated,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    },
  };
}

async function exportEventRegistrationsCsv({ eventId = null }) {
  const filter = eventId
    ? {
        events: {
          $elemMatch: {
            eventId: new mongoose.Types.ObjectId(eventId),
            registrationStatus: true,
          },
        },
      }
    : { "events.registrationStatus": true };

  const [registrationDocs, events] = await Promise.all([
    UserEventRegistrationModel.find(filter).select("user events").lean(),
    EventModel.find(eventId ? { _id: eventId } : {})
      .select("_id eventTitle")
      .lean(),
  ]);

  const eventTitleById = new Map(
    events.map((e) => [String(e._id), e.eventTitle]),
  );
  const userIds = registrationDocs.map((d) => d.user).filter(Boolean);

  const [users, families] =
    userIds.length > 0
      ? await Promise.all([
          UserModel.find({ _id: { $in: userIds } })
            .select(
              "fullName uniqueID archdeaconry gender phoneNumber email",
            )
            .lean(),
          FamilyAssignmentModel.find(
            eventId ? { eventId, userId: { $in: userIds } } : { userId: { $in: userIds } },
          )
            .select("eventId userId familyName")
            .lean(),
        ])
      : [[], []];

  const userById = new Map(users.map((u) => [String(u._id), u]));
  const familyByKey = new Map(
    families.map((f) => [`${String(f.eventId)}:${String(f.userId)}`, f.familyName]),
  );

  const headers = [
    "Event Title",
    "Full Name",
    "Unique ID",
    "Family",
    "Archdeaconry",
    "Gender",
    "Phone Number",
    "Email",
    "Registration Code",
    "Payment Mode",
    "Checked In",
    "Registered At",
  ];

  const lines = [headers.map(csvEscape).join(",")];

  for (const doc of registrationDocs) {
    const user = userById.get(String(doc.user));
    if (!user) continue;

    for (const ev of doc.events || []) {
      if (!ev.registrationStatus) continue;
      if (eventId && String(ev.eventId) !== String(eventId)) continue;

      const eventTitle = eventTitleById.get(String(ev.eventId)) || "Unknown Event";
      const familyName =
        familyByKey.get(`${String(ev.eventId)}:${String(user._id)}`) || "";

      const row = [
        eventTitle,
        user.fullName,
        user.uniqueID,
        familyName,
        user.archdeaconry || "",
        user.gender || "",
        user.phoneNumber || "",
        user.email || "",
        ev.registrationCode || "",
        ev.modeOfPayment || "",
        ev.checkedInStatus ? "Yes" : "No",
        ev.registerTime ? new Date(ev.registerTime).toISOString() : "",
      ];

      lines.push(row.map(csvEscape).join(","));
    }
  }

  return lines.join("\r\n");
}

async function getHostelsSummary(eventId) {
  const eId = new mongoose.Types.ObjectId(eventId);
  const rooms = await HostelModel.find({ eventId: eId })
    .select("hostelName gender floor direction roomName capacity occupiedCount status")
    .sort({ gender: 1, floor: 1, roomName: 1 })
    .lean();

  const summary = {
    seeded: rooms.length > 0,
    totalRooms: rooms.length,
    maleRooms: rooms.filter((r) => r.gender === "Male").length,
    femaleRooms: rooms.filter((r) => r.gender === "Female").length,
    reservedRooms: rooms.filter((r) => r.status === "RESERVED").length,
    availableRooms: rooms.filter((r) => r.status === "AVAILABLE").length,
    totalCapacity: rooms.reduce((acc, r) => acc + r.capacity, 0),
    occupiedBeds: rooms.reduce((acc, r) => acc + r.occupiedCount, 0),
  };

  return { summary, rooms };
}

async function seedHostelsForEvent(eventId) {
  await seedHostelRooms(eventId);
  return getHostelsSummary(eventId);
}

async function getFamiliesSummary(eventId) {
  const eId = new mongoose.Types.ObjectId(eventId);
  const families = await FamilyModel.find({ eventId: eId })
    .select("name code memberCount")
    .sort({ code: 1 })
    .lean();

  return {
    seeded: families.length > 0,
    totalFamilies: families.length,
    totalMembers: families.reduce((acc, f) => acc + (f.memberCount || 0), 0),
    families,
  };
}

async function seedFamiliesForEvent(eventId) {
  const seedResult = await seedFamilies(eventId);
  const summary = await getFamiliesSummary(eventId);
  return { ...seedResult, ...summary };
}

async function getAdminFamilies(eventId) {
  const eId = new mongoose.Types.ObjectId(eventId);
  const families = await FamilyModel.find({ eventId: eId })
    .select("name code color memberCount leader asstLeader archdeaconryCounts ageBandCounts")
    .sort({ code: 1 })
    .lean();

  const leaderIds = [];
  for (const f of families) {
    if (f.leader) leaderIds.push(f.leader);
    if (f.asstLeader) leaderIds.push(f.asstLeader);
  }

  const leaders =
    leaderIds.length > 0
      ? await UserModel.find({ _id: { $in: leaderIds } })
          .select("fullName archdeaconry profilePicture")
          .lean()
      : [];
  const leaderById = new Map(leaders.map((l) => [String(l._id), l]));

  return families.map((f) => ({
    ...f,
    _id: String(f._id),
    leader: f.leader ? leaderById.get(String(f.leader)) || null : null,
    asstLeader: f.asstLeader
      ? leaderById.get(String(f.asstLeader)) || null
      : null,
  }));
}

async function getAdminFamilyDetail(familyId) {
  const fId = new mongoose.Types.ObjectId(familyId);
  const [family, assignments] = await Promise.all([
    FamilyModel.findById(fId)
      .select("eventId name code color memberCount leader asstLeader archdeaconryCounts ageBandCounts")
      .lean(),
    FamilyAssignmentModel.find({ familyId: fId })
      .select("userId archdeaconry ageBand source")
      .lean(),
  ]);

  if (!family) return null;

  const userIds = new Set(assignments.map((a) => String(a.userId)));
  if (family.leader) userIds.add(String(family.leader));
  if (family.asstLeader) userIds.add(String(family.asstLeader));

  const users =
    userIds.size > 0
      ? await UserModel.find({
          _id: { $in: Array.from(userIds, (id) => new mongoose.Types.ObjectId(id)) },
        })
          .select("fullName archdeaconry profilePicture uniqueID gender phoneNumber email parish age profession")
          .lean()
      : [];

  const userById = new Map(users.map((u) => [String(u._id), u]));

  const members = assignments
    .map((a) => {
      const u = userById.get(String(a.userId));
      if (!u) return null;
      return {
        _id: String(u._id),
        fullName: u.fullName,
        archdeaconry: u.archdeaconry || "Not set",
        profilePicture: u.profilePicture || "",
        uniqueID: u.uniqueID,
        gender: u.gender,
        phoneNumber: u.phoneNumber,
        email: u.email,
        parish: u.parish,
        age: u.age,
        profession: u.profession,
      };
    })
    .filter(Boolean);

  return {
    family: {
      ...family,
      _id: String(family._id),
      leader: family.leader ? userById.get(String(family.leader)) || null : null,
      asstLeader: family.asstLeader
        ? userById.get(String(family.asstLeader)) || null
        : null,
    },
    members,
  };
}

async function getAdminHostelDetail(hostelId) {
  const hId = new mongoose.Types.ObjectId(hostelId);
  const [room, assignments] = await Promise.all([
    HostelModel.findById(hId).lean(),
    HostelAssignmentModel.find({ hostelId: hId })
      .select("userId bedNumber source")
      .sort({ bedNumber: 1 })
      .lean(),
  ]);

  if (!room) return null;

  const userIds = assignments.map((a) => a.userId);
  const users =
    userIds.length > 0
      ? await UserModel.find({ _id: { $in: userIds } })
          .select("fullName archdeaconry profilePicture uniqueID gender phoneNumber")
          .lean()
      : [];
  const userById = new Map(users.map((u) => [String(u._id), u]));

  const members = assignments
    .map((a) => {
      const u = userById.get(String(a.userId));
      if (!u) return null;
      return {
        _id: String(u._id),
        fullName: u.fullName,
        archdeaconry: u.archdeaconry || "Not set",
        profilePicture: u.profilePicture || "",
        uniqueID: u.uniqueID,
        bedNumber: a.bedNumber ?? null,
        phoneNumber: u.phoneNumber,
      };
    })
    .filter(Boolean);

  return { room, members };
}

async function lookupUserByUniqueId({ uniqueID, eventId }) {
  const cleanId = String(uniqueID || "").trim();
  if (!cleanId) {
    return { status: 400, message: "Unique ID is required" };
  }

  const user = await UserModel.findOne({
    uniqueID: new RegExp(`^${escapeRegex(cleanId)}$`, "i"),
  })
    .select(
      "fullName uniqueID gender archdeaconry parish phoneNumber email profilePicture",
    )
    .lean();

  if (!user) {
    return {
      status: 404,
      message: `No user found with Unique ID "${cleanId}"`,
    };
  }

  let currentRoom = null;
  if (eventId && mongoose.isValidObjectId(eventId)) {
    const assignment = await HostelAssignmentModel.findOne({
      eventId: new mongoose.Types.ObjectId(eventId),
      userId: user._id,
    })
      .select("hostelId bedNumber")
      .lean();
    if (assignment) {
      const room = await HostelModel.findById(assignment.hostelId)
        .select("hostelName roomName status")
        .lean();
      if (room) {
        currentRoom = {
          _id: String(room._id),
          hostelName: room.hostelName,
          roomName: room.roomName,
          status: room.status,
          bedNumber: assignment.bedNumber,
        };
      }
    }
  }

  return {
    status: 200,
    data: {
      _id: String(user._id),
      fullName: user.fullName,
      uniqueID: user.uniqueID,
      gender: user.gender,
      archdeaconry: user.archdeaconry || null,
      parish: user.parish || null,
      phoneNumber: user.phoneNumber || null,
      email: user.email || null,
      profilePicture: user.profilePicture || null,
      currentRoom,
    },
  };
}

async function addUserToHostelRoom({ hostelId, uniqueID }) {
  const hId = new mongoose.Types.ObjectId(hostelId);
  const cleanId = String(uniqueID || "").trim();
  if (!cleanId) {
    return { status: 400, message: "Attendee Unique ID is required" };
  }

  const [room, user] = await Promise.all([
    HostelModel.findById(hId).lean(),
    UserModel.findOne({
      uniqueID: new RegExp(`^${escapeRegex(cleanId)}$`, "i"),
    })
      .select("fullName uniqueID gender archdeaconry profilePicture phoneNumber")
      .lean(),
  ]);

  if (!room) {
    return { status: 404, message: "Hostel room not found" };
  }
  if (!user) {
    return {
      status: 404,
      message: `No attendee found with Unique ID "${cleanId}"`,
    };
  }

  const existingAssignment = await HostelAssignmentModel.findOne({
    eventId: room.eventId,
    userId: user._id,
  }).lean();

  if (existingAssignment) {
    if (String(existingAssignment.hostelId) === String(hId)) {
      return {
        status: 400,
        message: `${user.fullName} is already assigned to ${room.roomName}`,
      };
    }
    const otherRoom = await HostelModel.findById(existingAssignment.hostelId)
      .select("roomName hostelName")
      .lean();
    return {
      status: 400,
      message: `${user.fullName} is already assigned to ${otherRoom ? `${otherRoom.roomName} (${otherRoom.hostelName})` : "another room"}. Remove them first before reassigning.`,
    };
  }

  const currentCount = await HostelAssignmentModel.countDocuments({
    hostelId: hId,
  });

  if (room.status !== "RESERVED" && currentCount >= room.capacity) {
    return {
      status: 400,
      message: `${room.roomName} is already at full capacity (${currentCount}/${room.capacity})`,
    };
  }

  const existingBeds = await HostelAssignmentModel.find({ hostelId: hId })
    .select("bedNumber")
    .lean();
  const takenBeds = new Set(
    existingBeds.map((b) => b.bedNumber).filter((n) => typeof n === "number"),
  );
  let bedNumber = 1;
  while (takenBeds.has(bedNumber)) {
    bedNumber += 1;
  }

  await HostelAssignmentModel.create({
    eventId: room.eventId,
    userId: user._id,
    hostelId: hId,
    gender: user.gender || room.gender,
    bedNumber,
    source: "admin",
  });

  const nextCount = currentCount + 1;
  const updateFields = { occupiedCount: nextCount };
  if (room.status === "RESERVED") {
    if (nextCount > room.capacity) {
      updateFields.capacity = nextCount;
    }
  } else if (nextCount >= room.capacity) {
    updateFields.status = "FULL";
  } else {
    updateFields.status = "AVAILABLE";
  }

  await HostelModel.findByIdAndUpdate(hId, { $set: updateFields });

  return {
    status: 201,
    message: `${user.fullName} added to ${room.roomName} (Bed ${bedNumber})`,
    data: {
      _id: String(user._id),
      fullName: user.fullName,
      uniqueID: user.uniqueID,
      bedNumber,
    },
  };
}

async function removeUserFromHostelRoom({ hostelId, userId }) {
  const hId = new mongoose.Types.ObjectId(hostelId);
  const uId = new mongoose.Types.ObjectId(userId);

  const [room, removed] = await Promise.all([
    HostelModel.findById(hId).lean(),
    HostelAssignmentModel.findOneAndDelete({
      hostelId: hId,
      userId: uId,
    }).lean(),
  ]);

  if (!room) {
    return { status: 404, message: "Hostel room not found" };
  }
  if (!removed) {
    return {
      status: 404,
      message: "User is not assigned to this room",
    };
  }

  const nextCount = await HostelAssignmentModel.countDocuments({
    hostelId: hId,
  });
  const updateFields = { occupiedCount: nextCount };
  if (room.status === "FULL" && nextCount < room.capacity) {
    updateFields.status = "AVAILABLE";
  }

  await HostelModel.findByIdAndUpdate(hId, { $set: updateFields });

  return {
    status: 200,
    message: "User removed from room successfully",
  };
}

async function exportFamilyMembersCsv({ eventId = null, familyId = null }) {
  const familyFilter = familyId
    ? { _id: new mongoose.Types.ObjectId(familyId) }
    : eventId
      ? { eventId: new mongoose.Types.ObjectId(eventId) }
      : {};

  const families = await FamilyModel.find(familyFilter)
    .select("_id name code leader asstLeader")
    .sort({ code: 1 })
    .lean();

  const headers = [
    "Family Code",
    "Family Name",
    "Role",
    "Full Name",
    "Unique ID",
    "Gender",
    "Age",
    "Archdeaconry",
    "Parish",
    "Phone Number",
    "Email",
    "Profession",
  ];

  const lines = [headers.map(csvEscape).join(",")];
  if (families.length === 0) {
    return lines.join("\r\n");
  }

  const familyIds = families.map((f) => f._id);
  const assignments = await FamilyAssignmentModel.find({
    familyId: { $in: familyIds },
  })
    .select("familyId userId")
    .lean();

  const userIds = Array.from(
    new Set(assignments.map((a) => String(a.userId)).filter(Boolean)),
    (id) => new mongoose.Types.ObjectId(id),
  );

  const users =
    userIds.length > 0
      ? await UserModel.find({ _id: { $in: userIds } })
          .select(
            "fullName uniqueID gender age archdeaconry parish phoneNumber email profession",
          )
          .lean()
      : [];

  const userById = new Map(users.map((u) => [String(u._id), u]));
  const assignmentsByFamily = new Map();
  for (const a of assignments) {
    const key = String(a.familyId);
    if (!assignmentsByFamily.has(key)) assignmentsByFamily.set(key, []);
    assignmentsByFamily.get(key).push(String(a.userId));
  }

  for (const fam of families) {
    const memberIds = assignmentsByFamily.get(String(fam._id)) || [];
    const leaderId = fam.leader ? String(fam.leader) : null;
    const asstId = fam.asstLeader ? String(fam.asstLeader) : null;

    const famMembers = memberIds
      .map((uid) => userById.get(uid))
      .filter(Boolean)
      .sort((a, b) => String(a.fullName || "").localeCompare(String(b.fullName || "")));

    for (const u of famMembers) {
      const uid = String(u._id);
      const role =
        uid === leaderId
          ? "Family Leader"
          : uid === asstId
            ? "Asst. Family Leader"
            : "Member";
      lines.push(
        [
          fam.code,
          fam.name,
          role,
          u.fullName || "",
          u.uniqueID || "",
          u.gender || "",
          u.age ?? "",
          u.archdeaconry || "",
          u.parish || "",
          u.phoneNumber || "",
          u.email || "",
          u.profession || "",
        ]
          .map(csvEscape)
          .join(","),
      );
    }
  }

  return lines.join("\r\n");
}

function normalizeText(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

async function getEventCheckInRoster(eventId) {
  const eId = new mongoose.Types.ObjectId(eventId);

  const [event, registrationDocs] = await Promise.all([
    EventModel.findById(eId).lean(),
    UserEventRegistrationModel.find({
      events: { $elemMatch: { eventId: eId, registrationStatus: true } },
    })
      .select("user events")
      .lean(),
  ]);

  if (!event) return null;

  const userIds = registrationDocs.map((d) => d.user).filter(Boolean);
  const [users, families] =
    userIds.length > 0
      ? await Promise.all([
          UserModel.find({ _id: { $in: userIds } })
            .select(
              "fullName uniqueID profilePicture archdeaconry email phoneNumber gender",
            )
            .lean(),
          FamilyAssignmentModel.find({ eventId: eId, userId: { $in: userIds } })
            .select("userId familyName")
            .lean(),
        ])
      : [[], []];

  const userById = new Map(users.map((u) => [String(u._id), u]));
  const familyByUser = new Map(
    families.map((f) => [String(f.userId), f.familyName]),
  );

  const attendees = registrationDocs
    .map((doc) => {
      const user = userById.get(String(doc.user));
      if (!user) return null;
      const entry = (doc.events || []).find(
        (ev) => String(ev.eventId) === String(eId) && ev.registrationStatus,
      );
      if (!entry) return null;
      const ticketId = entry.reference || entry.registrationCode || null;
      return {
        _id: String(user._id),
        registrationSubId: entry._id ? String(entry._id) : null,
        fullName: user.fullName,
        uniqueID: user.uniqueID,
        registrationCode: entry.registrationCode || null,
        reference: entry.reference || null,
        ticketId,
        family: familyByUser.get(String(user._id)) || null,
        archdeaconry: user.archdeaconry || null,
        phoneNumber: user.phoneNumber || null,
        gender: user.gender || null,
        profilePicture: user.profilePicture || null,
        checkedInStatus: Boolean(entry.checkedInStatus),
        checkedInTime: entry.checkedInTime || null,
      };
    })
    .filter(Boolean);

  return {
    event: {
      _id: String(event._id),
      eventTitle: event.eventTitle,
      eventDate: event.eventDate,
      eventLocation: event.eventLocation,
      eventTime: event.eventTime,
    },
    syncedAt: new Date().toISOString(),
    attendees,
  };
}

async function checkInAttendee({
  eventId,
  userId,
  ticketId,
  qrEventId,
  fullName,
  checkedInTime,
}) {
  const eId = new mongoose.Types.ObjectId(eventId);
  const event = await EventModel.findById(eId).lean();
  if (!event) {
    return { status: 404, code: "EVENT_NOT_FOUND", message: "Event not found" };
  }

  const registrationDocs = await UserEventRegistrationModel.find({
    events: { $elemMatch: { eventId: eId, registrationStatus: true } },
  })
    .select("user events")
    .lean();

  const userIds = registrationDocs.map((d) => d.user).filter(Boolean);
  const users =
    userIds.length > 0
      ? await UserModel.find({ _id: { $in: userIds } })
          .select(
            "fullName uniqueID profilePicture archdeaconry phoneNumber gender",
          )
          .lean()
      : [];

  const userById = new Map(users.map((u) => [String(u._id), u]));

  let matchedDoc = null;
  let matchedEntry = null;
  let matchedUser = null;

  if (userId) {
    matchedDoc = registrationDocs.find((d) => String(d.user) === String(userId));
    if (matchedDoc) {
      matchedEntry = (matchedDoc.events || []).find(
        (ev) => String(ev.eventId) === String(eId) && ev.registrationStatus,
      );
      matchedUser = userById.get(String(matchedDoc.user)) || null;
    }
  } else if (ticketId) {
    const targetCode = normalizeText(ticketId);
    for (const doc of registrationDocs) {
      const entry = (doc.events || []).find(
        (ev) => String(ev.eventId) === String(eId) && ev.registrationStatus,
      );
      if (!entry) continue;
      const user = userById.get(String(doc.user));
      if (!user) continue;
      if (
        normalizeText(entry.registrationCode) === targetCode ||
        normalizeText(entry.reference) === targetCode ||
        normalizeText(user.uniqueID) === targetCode
      ) {
        matchedDoc = doc;
        matchedEntry = entry;
        matchedUser = user;
        break;
      }
    }
  } else if (qrEventId || fullName) {
    const normalizedQrEventId = String(qrEventId || "").trim();
    const normalizedName = normalizeText(fullName);

    // Verify if QR eventId matches either the Event._id or a registration subdocument _id for this event
    const isDirectEventMatch =
      !normalizedQrEventId || normalizedQrEventId === String(eId);

    for (const doc of registrationDocs) {
      const entry = (doc.events || []).find(
        (ev) => String(ev.eventId) === String(eId) && ev.registrationStatus,
      );
      if (!entry) continue;
      const user = userById.get(String(doc.user));
      if (!user) continue;

      const isSubDocMatch =
        normalizedQrEventId && String(entry._id) === normalizedQrEventId;

      if (!isDirectEventMatch && !isSubDocMatch) {
        continue;
      }

      if (!normalizedName || normalizeText(user.fullName) === normalizedName) {
        matchedDoc = doc;
        matchedEntry = entry;
        matchedUser = user;
        break;
      }
    }

    if (!matchedUser && normalizedQrEventId && !isDirectEventMatch) {
      // Check if qrEventId belongs to another event or another event's registration
      const otherEvent = mongoose.isValidObjectId(normalizedQrEventId)
        ? await EventModel.findById(normalizedQrEventId).select("eventTitle").lean()
        : null;
      if (otherEvent) {
        return {
          status: 400,
          code: "WRONG_EVENT",
          message: `This QR code is for "${otherEvent.eventTitle}", not "${event.eventTitle}".`,
        };
      }
    }
  }

  if (!matchedDoc || !matchedEntry || !matchedUser) {
    return {
      status: 404,
      code: "ATTENDEE_NOT_FOUND",
      message: "No matching registration found for this event.",
    };
  }

  const familyAssignment = await FamilyAssignmentModel.findOne({
    eventId: eId,
    userId: matchedUser._id,
  })
    .select("familyName")
    .lean();

  const alreadyCheckedIn = Boolean(matchedEntry.checkedInStatus);
  const effectiveTime = alreadyCheckedIn
    ? matchedEntry.checkedInTime || new Date()
    : checkedInTime
      ? new Date(checkedInTime)
      : new Date();

  if (!alreadyCheckedIn) {
    await UserEventRegistrationModel.findOneAndUpdate(
      {
        user: matchedUser._id,
        "events._id": matchedEntry._id,
      },
      {
        $set: {
          "events.$.checkedInStatus": true,
          "events.$.checkedInTime": effectiveTime,
        },
      },
    );
  }

  return {
    status: 200,
    alreadyCheckedIn,
    event: {
      _id: String(event._id),
      eventTitle: event.eventTitle,
    },
    attendee: {
      _id: String(matchedUser._id),
      registrationSubId: matchedEntry._id ? String(matchedEntry._id) : null,
      fullName: matchedUser.fullName,
      uniqueID: matchedUser.uniqueID,
      registrationCode: matchedEntry.registrationCode || null,
      reference: matchedEntry.reference || null,
      ticketId:
        matchedEntry.reference || matchedEntry.registrationCode || null,
      family: familyAssignment?.familyName || null,
      archdeaconry: matchedUser.archdeaconry || null,
      phoneNumber: matchedUser.phoneNumber || null,
      gender: matchedUser.gender || null,
      profilePicture: matchedUser.profilePicture || null,
      checkedInStatus: true,
      checkedInTime: effectiveTime,
    },
  };
}

async function syncOfflineCheckIns({ eventId, records = [] }) {
  const results = [];
  let checkedIn = 0;
  let alreadyCheckedIn = 0;
  let failed = 0;

  for (const record of records) {
    const res = await checkInAttendee({
      eventId,
      userId: record.userId,
      ticketId: record.ticketId,
      qrEventId: record.qrEventId,
      fullName: record.fullName,
      checkedInTime: record.checkedInTime,
    });

    if (res.status === 200) {
      if (res.alreadyCheckedIn) alreadyCheckedIn += 1;
      else checkedIn += 1;
    } else {
      failed += 1;
    }
    results.push({
      clientId: record.clientId || null,
      status: res.status,
      alreadyCheckedIn: Boolean(res.alreadyCheckedIn),
      code: res.code || null,
      message: res.message || null,
      attendeeId: res.attendee?._id || record.userId || null,
    });
  }

  return {
    processed: records.length,
    checkedIn,
    alreadyCheckedIn,
    failed,
    results,
  };
}

module.exports = {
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
};
