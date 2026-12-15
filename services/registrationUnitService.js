const crypto = require("crypto");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const config = require("../config/index");
const { EventModel } = require("../models/events");
const { UserModel } = require("../models/users");
const { UserEventRegistrationModel } = require("../models/userRegisteredEvents");
const { FamilyAssignmentModel } = require("../models/familyAssignment");
const {
  RegistrationUnitMemberModel,
} = require("../models/registrationUnitMember");
const { CheckInLogModel } = require("../models/checkInLog");
const { DefaulterFlagModel } = require("../models/defaulterFlag");

const VIEW_PASSWORD_PIN =
  process.env.REGISTRATION_UNIT_VIEW_PIN || "48291";

function getEncryptionKey() {
  return crypto
    .createHash("sha256")
    .update(String(config.security.jwtSecret || "dlwyc_fallback_secret"))
    .digest();
}

function encryptPassword(plainText) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(String(plainText), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

function decryptPassword(payload) {
  const [ivHex, tagHex, dataHex] = String(payload || "").split(":");
  if (!ivHex || !tagHex || !dataHex) {
    throw new Error("Invalid encrypted password format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getEncryptionKey(),
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

function generateReadablePassword(length = 8) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

async function generateNextUniqueID() {
  const count = await RegistrationUnitMemberModel.countDocuments();
  let seq = 1001 + count;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = `REG-${seq + attempt}`;
    const exists = await RegistrationUnitMemberModel.exists({
      uniqueID: candidate,
    });
    if (!exists) return candidate;
  }
  return `REG-${crypto.randomInt(10000, 99999)}`;
}

async function createRegistrationUnitMember({
  fullName,
  uniqueID,
  phoneNumber,
  createdBy,
}) {
  const cleanName = String(fullName || "").trim();
  if (!cleanName) {
    throw new Error("Full name is required");
  }

  const finalUniqueID = uniqueID
    ? String(uniqueID).trim().toUpperCase()
    : await generateNextUniqueID();

  const existing = await RegistrationUnitMemberModel.findOne({
    uniqueID: finalUniqueID,
  }).lean();
  if (existing) {
    throw new Error(`Unique ID "${finalUniqueID}" is already in use`);
  }

  const plainPassword = generateReadablePassword(8);
  const passwordHash = await bcrypt.hash(plainPassword, 10);
  const passwordEncrypted = encryptPassword(plainPassword);

  const created = await RegistrationUnitMemberModel.create({
    fullName: cleanName,
    uniqueID: finalUniqueID,
    phoneNumber: String(phoneNumber || "").trim(),
    passwordHash,
    passwordEncrypted,
    createdBy: createdBy || "admin",
  });

  return {
    member: {
      _id: String(created._id),
      fullName: created.fullName,
      uniqueID: created.uniqueID,
      phoneNumber: created.phoneNumber,
      isActive: created.isActive,
      lastLoginAt: created.lastLoginAt,
      loginCount: created.loginCount,
      createdAt: created.createdAt,
    },
    generatedPassword: plainPassword,
  };
}

async function revealRegistrationUnitPassword({ memberId, pin }) {
  if (String(pin || "").trim() !== VIEW_PASSWORD_PIN) {
    return {
      status: 403,
      message: "Invalid 5-digit security code. Access denied.",
    };
  }

  const member = await RegistrationUnitMemberModel.findById(memberId)
    .select("+passwordEncrypted fullName uniqueID")
    .lean();

  if (!member) {
    return { status: 404, message: "Registration unit member not found" };
  }

  const password = decryptPassword(member.passwordEncrypted);
  return {
    status: 200,
    data: {
      _id: String(member._id),
      fullName: member.fullName,
      uniqueID: member.uniqueID,
      password,
    },
  };
}

async function getAdminRegistrationUnitOverview() {
  const [members, logs] = await Promise.all([
    RegistrationUnitMemberModel.find()
      .sort({ createdAt: -1 })
      .lean(),
    CheckInLogModel.find()
      .sort({ checkedInAt: -1 })
      .limit(500)
      .lean(),
  ]);

  const logsByOfficer = new Map();
  for (const log of logs) {
    const key = String(log.officerId);
    if (!logsByOfficer.has(key)) {
      logsByOfficer.set(key, []);
    }
    logsByOfficer.get(key).push(log);
  }

  const enrichedMembers = members.map((m) => {
    const officerLogs = logsByOfficer.get(String(m._id)) || [];
    const validLogs = officerLogs.filter((l) => !l.isDuplicateAttempt);
    const methodBreakdown = {
      "QR Code": 0,
      "Ticket ID": 0,
      Manual: 0,
    };
    for (const l of validLogs) {
      if (methodBreakdown[l.method] !== undefined) {
        methodBreakdown[l.method] += 1;
      }
    }

    return {
      _id: String(m._id),
      fullName: m.fullName,
      uniqueID: m.uniqueID,
      phoneNumber: m.phoneNumber || "",
      isActive: Boolean(m.isActive),
      lastLoginAt: m.lastLoginAt || null,
      loginCount: m.loginCount || 0,
      loginHistory: (m.loginHistory || []).slice(-10).reverse(),
      createdAt: m.createdAt,
      totalCheckedIn: validLogs.length,
      duplicateFlagsTriggered: officerLogs.filter((l) => l.isDuplicateAttempt)
        .length,
      methodBreakdown,
      recentCheckIns: validLogs.slice(0, 15).map((l) => ({
        _id: String(l._id),
        attendeeName: l.attendeeName,
        attendeeUniqueID: l.attendeeUniqueID,
        ticketId: l.ticketId,
        eventTitle: l.eventTitle,
        method: l.method,
        checkedInAt: l.checkedInAt,
      })),
    };
  });

  return {
    members: enrichedMembers,
    summary: {
      totalMembers: members.length,
      activeMembers: members.filter((m) => m.isActive).length,
      totalCheckInsLogged: logs.filter((l) => !l.isDuplicateAttempt).length,
    },
  };
}

async function getLiveCheckInActivity({
  eventId = "",
  officerId = "",
  method = "",
  limit = 100,
}) {
  const query = {};
  if (eventId && mongoose.isValidObjectId(eventId)) {
    query.eventId = new mongoose.Types.ObjectId(eventId);
  }
  if (officerId && mongoose.isValidObjectId(officerId)) {
    query.officerId = new mongoose.Types.ObjectId(officerId);
  }
  if (method && ["QR Code", "Ticket ID", "Manual"].includes(method)) {
    query.method = method;
  }

  const safeLimit = Math.min(250, Math.max(1, Number(limit) || 100));
  const logs = await CheckInLogModel.find(query)
    .sort({ checkedInAt: -1 })
    .limit(safeLimit)
    .lean();

  return logs.map((l) => ({
    _id: String(l._id),
    eventId: String(l.eventId),
    eventTitle: l.eventTitle,
    attendeeId: String(l.attendeeId),
    attendeeName: l.attendeeName,
    attendeeUniqueID: l.attendeeUniqueID,
    ticketId: l.ticketId,
    officerId: String(l.officerId),
    officerUniqueID: l.officerUniqueID,
    officerName: l.officerName,
    method: l.method,
    checkedInAt: l.checkedInAt,
    isDuplicateAttempt: Boolean(l.isDuplicateAttempt),
  }));
}

function normalizeText(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function normalizeMethod(method) {
  if (method === "QR Code" || method === "Ticket ID" || method === "Manual") {
    return method;
  }
  return "Manual";
}

async function performOfficerCheckIn({
  eventId,
  userId,
  ticketId,
  qrEventId,
  fullName,
  checkedInTime,
  method = "Manual",
  officer,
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

      if (!isDirectEventMatch && !isSubDocMatch) continue;

      if (!normalizedName || normalizeText(user.fullName) === normalizedName) {
        matchedDoc = doc;
        matchedEntry = entry;
        matchedUser = user;
        break;
      }
    }

    if (!matchedUser && normalizedQrEventId && !isDirectEventMatch) {
      const otherEvent = mongoose.isValidObjectId(normalizedQrEventId)
        ? await EventModel.findById(normalizedQrEventId)
            .select("eventTitle")
            .lean()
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

  const resolvedMethod = normalizeMethod(method);
  const effectiveTicketId =
    matchedEntry.reference || matchedEntry.registrationCode || "";
  const attemptDate = checkedInTime ? new Date(checkedInTime) : new Date();
  const officerIdObj = new mongoose.Types.ObjectId(officer.officerId);

  const alreadyCheckedIn = Boolean(matchedEntry.checkedInStatus);

  if (!alreadyCheckedIn) {
    await Promise.all([
      UserEventRegistrationModel.findOneAndUpdate(
        {
          user: matchedUser._id,
          "events._id": matchedEntry._id,
        },
        {
          $set: {
            "events.$.checkedInStatus": true,
            "events.$.checkedInTime": attemptDate,
            "events.$.checkedInByOfficerId": officerIdObj,
            "events.$.checkedInByOfficerName": officer.fullName,
            "events.$.checkedInByOfficerUniqueID": officer.uniqueID,
            "events.$.checkedInMethod": resolvedMethod,
          },
        },
      ),
      CheckInLogModel.create({
        eventId: eId,
        eventTitle: event.eventTitle,
        attendeeId: matchedUser._id,
        attendeeName: matchedUser.fullName,
        attendeeUniqueID: matchedUser.uniqueID || "",
        ticketId: effectiveTicketId,
        officerId: officerIdObj,
        officerUniqueID: officer.uniqueID,
        officerName: officer.fullName,
        method: resolvedMethod,
        checkedInAt: attemptDate,
        isDuplicateAttempt: false,
      }),
    ]);

    return {
      status: 200,
      alreadyCheckedIn: false,
      duplicateFlagged: false,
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
        ticketId: effectiveTicketId || null,
        family: familyAssignment?.familyName || null,
        archdeaconry: matchedUser.archdeaconry || null,
        phoneNumber: matchedUser.phoneNumber || null,
        gender: matchedUser.gender || null,
        profilePicture: matchedUser.profilePicture || null,
        checkedInStatus: true,
        checkedInTime: attemptDate,
        flaggedDuplicate: Boolean(matchedEntry.flaggedDuplicate),
      },
    };
  }

  // Duplicate check-in attempt -> flag warning on attendee & log Defaulter
  const origTime = matchedEntry.checkedInTime
    ? new Date(matchedEntry.checkedInTime)
    : attemptDate;
  const diffSeconds = Math.max(
    0,
    Math.round((attemptDate.getTime() - origTime.getTime()) / 1000),
  );

  await Promise.all([
    UserEventRegistrationModel.findOneAndUpdate(
      {
        user: matchedUser._id,
        "events._id": matchedEntry._id,
      },
      {
        $set: { "events.$.flaggedDuplicate": true },
        $inc: { "events.$.duplicateAttempts": 1 },
      },
    ),
    CheckInLogModel.create({
      eventId: eId,
      eventTitle: event.eventTitle,
      attendeeId: matchedUser._id,
      attendeeName: matchedUser.fullName,
      attendeeUniqueID: matchedUser.uniqueID || "",
      ticketId: effectiveTicketId,
      officerId: officerIdObj,
      officerUniqueID: officer.uniqueID,
      officerName: officer.fullName,
      method: resolvedMethod,
      checkedInAt: attemptDate,
      isDuplicateAttempt: true,
    }),
    DefaulterFlagModel.create({
      eventId: eId,
      eventTitle: event.eventTitle,
      attendeeId: matchedUser._id,
      attendeeName: matchedUser.fullName,
      attendeeUniqueID: matchedUser.uniqueID || "",
      ticketId: effectiveTicketId,
      method: resolvedMethod,
      originalCheckInAt: origTime,
      originalOfficerName:
        matchedEntry.checkedInByOfficerName || "Previous Officer",
      originalOfficerUniqueID: matchedEntry.checkedInByOfficerUniqueID || "",
      duplicateAttemptAt: attemptDate,
      attemptedByOfficerId: officerIdObj,
      attemptedByOfficerName: officer.fullName,
      attemptedByOfficerUniqueID: officer.uniqueID,
      timeDifferenceSeconds: diffSeconds,
      possibleOutcome: "User shared QR Code / Ticket ID details",
      status: "Open",
    }),
  ]);

  return {
    status: 200,
    alreadyCheckedIn: true,
    duplicateFlagged: true,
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
      ticketId: effectiveTicketId || null,
      family: familyAssignment?.familyName || null,
      archdeaconry: matchedUser.archdeaconry || null,
      phoneNumber: matchedUser.phoneNumber || null,
      gender: matchedUser.gender || null,
      profilePicture: matchedUser.profilePicture || null,
      checkedInStatus: true,
      checkedInTime: origTime,
      flaggedDuplicate: true,
    },
  };
}

async function syncOfficerOfflineCheckIns({
  eventId,
  records = [],
  officer,
}) {
  const results = [];
  let checkedIn = 0;
  let duplicateFlagged = 0;
  let failed = 0;

  for (const record of records) {
    const res = await performOfficerCheckIn({
      eventId,
      userId: record.userId,
      ticketId: record.ticketId,
      qrEventId: record.qrEventId,
      fullName: record.fullName,
      checkedInTime: record.checkedInTime,
      method: record.method || "Manual",
      officer,
    });

    if (res.status === 200) {
      if (res.duplicateFlagged) duplicateFlagged += 1;
      else checkedIn += 1;
    } else {
      failed += 1;
    }

    results.push({
      clientId: record.clientId || null,
      status: res.status,
      alreadyCheckedIn: Boolean(res.alreadyCheckedIn),
      duplicateFlagged: Boolean(res.duplicateFlagged),
      code: res.code || null,
      message: res.message || null,
      attendeeId: res.attendee?._id || record.userId || null,
    });
  }

  return {
    processed: records.length,
    checkedIn,
    duplicateFlagged,
    failed,
    results,
  };
}

async function getDefaultersList({ status = "", eventId = "" }) {
  const query = {};
  if (status && ["Open", "Reviewed", "Resolved"].includes(status)) {
    query.status = status;
  }
  if (eventId && mongoose.isValidObjectId(eventId)) {
    query.eventId = new mongoose.Types.ObjectId(eventId);
  }

  const [defaulters, openCount, reviewedCount, resolvedCount] =
    await Promise.all([
      DefaulterFlagModel.find(query)
        .sort({ duplicateAttemptAt: -1 })
        .limit(200)
        .lean(),
      DefaulterFlagModel.countDocuments({ status: "Open" }),
      DefaulterFlagModel.countDocuments({ status: "Reviewed" }),
      DefaulterFlagModel.countDocuments({ status: "Resolved" }),
    ]);

  return {
    defaulters: defaulters.map((d) => ({
      ...d,
      _id: String(d._id),
      eventId: String(d.eventId),
      attendeeId: String(d.attendeeId),
    })),
    counts: {
      open: openCount,
      reviewed: reviewedCount,
      resolved: resolvedCount,
      total: openCount + reviewedCount + resolvedCount,
    },
  };
}

async function updateDefaulterStatus({ defaulterId, status, adminNote }) {
  if (!["Open", "Reviewed", "Resolved"].includes(status)) {
    return { status: 400, message: "Invalid status value" };
  }

  const updated = await DefaulterFlagModel.findByIdAndUpdate(
    defaulterId,
    {
      $set: {
        status,
        ...(adminNote !== undefined ? { adminNote: String(adminNote) } : {}),
      },
    },
    { new: true },
  ).lean();

  if (!updated) {
    return { status: 404, message: "Defaulter record not found" };
  }

  return { status: 200, data: updated };
}

module.exports = {
  VIEW_PASSWORD_PIN,
  createRegistrationUnitMember,
  revealRegistrationUnitPassword,
  getAdminRegistrationUnitOverview,
  getLiveCheckInActivity,
  performOfficerCheckIn,
  syncOfficerOfflineCheckIns,
  getDefaultersList,
  updateDefaulterStatus,
};
