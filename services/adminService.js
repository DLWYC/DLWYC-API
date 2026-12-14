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
        modeOfPayment: entry?.modeOfPayment || null,
        checkedInStatus: Boolean(entry?.checkedInStatus),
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

module.exports = {
  getAdminDashboardStats,
  getPaginatedUsers,
  getAdminEvents,
  createAdminEvent,
  getEventRegistrations,
  exportEventRegistrationsCsv,
  exportFamilyMembersCsv,
  getHostelsSummary,
  seedHostelsForEvent,
  getFamiliesSummary,
  seedFamiliesForEvent,
  getAdminFamilies,
  getAdminFamilyDetail,
  getAdminHostelDetail,
};
