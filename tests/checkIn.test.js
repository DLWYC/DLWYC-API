process.env.DATABASE_URL =
  process.env.DATABASE_URL || "mongodb://127.0.0.1:27017/dlwyc_test";
process.env.SECRET_KEY = process.env.SECRET_KEY || "test_secret_key";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test_jwt_secret";
process.env.REFRESH_TOKEN_SECRET =
  process.env.REFRESH_TOKEN_SECRET || "test_refresh_secret";
process.env.PAYSTACK_SECRET_KEY =
  process.env.PAYSTACK_SECRET_KEY || "sk_test_dummy";
process.env.RESEND_API_KEY =
  process.env.RESEND_API_KEY || "re_test_dummy";

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const { EventModel } = require("../models/events");
const { UserModel } = require("../models/users");
const { UserEventRegistrationModel } = require("../models/userRegisteredEvents");
const { FamilyAssignmentModel } = require("../models/familyAssignment");
const {
  RegistrationUnitMemberModel,
} = require("../models/registrationUnitMember");
const { CheckInLogModel } = require("../models/checkInLog");
const { DefaulterFlagModel } = require("../models/defaulterFlag");
const {
  getEventCheckInRoster,
  checkInAttendee,
  syncOfflineCheckIns,
  addUserToHostelRoom,
  removeUserFromHostelRoom,
} = require("../services/adminService");
const { HostelModel } = require("../models/hostel");
const { HostelAssignmentModel } = require("../models/hostelAssignment");
const {
  VIEW_PASSWORD_PIN,
  createRegistrationUnitMember,
  revealRegistrationUnitPassword,
  performOfficerCheckIn,
} = require("../services/registrationUnitService");

function chainableLean(value) {
  return {
    select() {
      return this;
    },
    lean() {
      return Promise.resolve(value);
    },
  };
}

test("1. getEventCheckInRoster returns event details and attendee ticket fields", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const subId = new mongoose.Types.ObjectId();

  const origEventFindById = EventModel.findById;
  const origRegFind = UserEventRegistrationModel.find;
  const origUserFind = UserModel.find;
  const origFamFind = FamilyAssignmentModel.find;

  t.after(() => {
    EventModel.findById = origEventFindById;
    UserEventRegistrationModel.find = origRegFind;
    UserModel.find = origUserFind;
    FamilyAssignmentModel.find = origFamFind;
  });

  EventModel.findById = () =>
    chainableLean({
      _id: eventId,
      eventTitle: "2026 Diocesan Youth Conference - RESET",
      eventDate: new Date("2026-12-20"),
      eventLocation: "Cathedral Ground",
      eventTime: "9:00 AM",
    });

  UserEventRegistrationModel.find = () =>
    chainableLean([
      {
        user: userId,
        events: [
          {
            _id: subId,
            eventId,
            registrationStatus: true,
            registrationCode: "87986",
            reference: null,
            checkedInStatus: false,
          },
        ],
      },
    ]);

  UserModel.find = () =>
    chainableLean([
      {
        _id: userId,
        fullName: "Timilehin Emmanuel",
        uniqueID: "DLW-001",
        archdeaconry: "Ikeja",
        phoneNumber: "08012345678",
        gender: "Male",
      },
    ]);

  FamilyAssignmentModel.find = () =>
    chainableLean([{ userId, familyName: "Eagle Family" }]);

  const roster = await getEventCheckInRoster(String(eventId));
  assert.equal(roster.event.eventTitle, "2026 Diocesan Youth Conference - RESET");
  assert.equal(roster.attendees.length, 1);
  assert.equal(roster.attendees[0].ticketId, "87986");
  assert.equal(roster.attendees[0].registrationSubId, String(subId));
  assert.equal(roster.attendees[0].family, "Eagle Family");
  assert.equal(roster.attendees[0].checkedInStatus, false);
});

test("2. checkInAttendee checks in via QR code (matching subId or eventId) and Ticket ID", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const subId = new mongoose.Types.ObjectId();
  let dbCheckedIn = false;

  const origEventFindById = EventModel.findById;
  const origRegFind = UserEventRegistrationModel.find;
  const origRegUpdate = UserEventRegistrationModel.findOneAndUpdate;
  const origUserFind = UserModel.find;
  const origFamFindOne = FamilyAssignmentModel.findOne;

  t.after(() => {
    EventModel.findById = origEventFindById;
    UserEventRegistrationModel.find = origRegFind;
    UserEventRegistrationModel.findOneAndUpdate = origRegUpdate;
    UserModel.find = origUserFind;
    FamilyAssignmentModel.findOne = origFamFindOne;
  });

  EventModel.findById = () =>
    chainableLean({
      _id: eventId,
      eventTitle: "2026 Diocesan Youth Conference - RESET",
    });

  UserEventRegistrationModel.find = () =>
    chainableLean([
      {
        user: userId,
        events: [
          {
            _id: subId,
            eventId,
            registrationStatus: true,
            registrationCode: "87986",
            reference: null,
            checkedInStatus: dbCheckedIn,
            checkedInTime: dbCheckedIn ? new Date("2026-12-20T09:00:00Z") : null,
          },
        ],
      },
    ]);

  UserEventRegistrationModel.findOneAndUpdate = async () => {
    dbCheckedIn = true;
    return {};
  };

  UserModel.find = () =>
    chainableLean([
      {
        _id: userId,
        fullName: "Timilehin Emmanuel",
        uniqueID: "DLW-001",
        archdeaconry: "Ikeja",
        phoneNumber: "08012345678",
        gender: "Male",
      },
    ]);

  FamilyAssignmentModel.findOne = () => chainableLean({ familyName: "Eagle Family" });

  // Method A: QR code with registrationSubId (as generated by Ticket.tsx)
  const qrRes = await checkInAttendee({
    eventId: String(eventId),
    qrEventId: String(subId),
    fullName: "Timilehin Emmanuel",
  });
  assert.equal(qrRes.status, 200);
  assert.equal(qrRes.alreadyCheckedIn, false);
  assert.equal(qrRes.attendee.fullName, "Timilehin Emmanuel");
  assert.equal(qrRes.attendee.checkedInStatus, true);
  assert.equal(dbCheckedIn, true);

  // Method B: Ticket ID lookup when already checked in is idempotent
  const ticketRes = await checkInAttendee({
    eventId: String(eventId),
    ticketId: "87986",
  });
  assert.equal(ticketRes.status, 200);
  assert.equal(ticketRes.alreadyCheckedIn, true);
  assert.equal(ticketRes.attendee.ticketId, "87986");
});

test("3. checkInAttendee rejects QR code from a different event", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const otherEventId = new mongoose.Types.ObjectId();

  const origEventFindById = EventModel.findById;
  const origRegFind = UserEventRegistrationModel.find;

  t.after(() => {
    EventModel.findById = origEventFindById;
    UserEventRegistrationModel.find = origRegFind;
  });

  EventModel.findById = (id) =>
    chainableLean(
      String(id) === String(eventId)
        ? { _id: eventId, eventTitle: "RESET 2026" }
        : { _id: otherEventId, eventTitle: "Other Event" },
    );

  UserEventRegistrationModel.find = () => chainableLean([]);

  const res = await checkInAttendee({
    eventId: String(eventId),
    qrEventId: String(otherEventId),
    fullName: "Timilehin Emmanuel",
  });

  assert.equal(res.status, 400);
  assert.equal(res.code, "WRONG_EVENT");
  assert.match(res.message, /Other Event/);
});

test("4. syncOfflineCheckIns processes queued offline records", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const subId = new mongoose.Types.ObjectId();
  let dbCheckedIn = false;

  const origEventFindById = EventModel.findById;
  const origRegFind = UserEventRegistrationModel.find;
  const origRegUpdate = UserEventRegistrationModel.findOneAndUpdate;
  const origUserFind = UserModel.find;
  const origFamFindOne = FamilyAssignmentModel.findOne;

  t.after(() => {
    EventModel.findById = origEventFindById;
    UserEventRegistrationModel.find = origRegFind;
    UserEventRegistrationModel.findOneAndUpdate = origRegUpdate;
    UserModel.find = origUserFind;
    FamilyAssignmentModel.findOne = origFamFindOne;
  });

  EventModel.findById = () =>
    chainableLean({ _id: eventId, eventTitle: "RESET 2026" });
  UserEventRegistrationModel.find = () =>
    chainableLean([
      {
        user: userId,
        events: [
          {
            _id: subId,
            eventId,
            registrationStatus: true,
            registrationCode: "87986",
            checkedInStatus: dbCheckedIn,
          },
        ],
      },
    ]);
  UserEventRegistrationModel.findOneAndUpdate = async () => {
    dbCheckedIn = true;
    return {};
  };
  UserModel.find = () =>
    chainableLean([{ _id: userId, fullName: "Timilehin Emmanuel", uniqueID: "DLW-001" }]);
  FamilyAssignmentModel.findOne = () => chainableLean(null);

  const syncRes = await syncOfflineCheckIns({
    eventId: String(eventId),
    records: [
      {
        clientId: "q-1",
        ticketId: "87986",
        checkedInTime: "2026-12-20T09:05:00.000Z",
      },
      {
        clientId: "q-2",
        ticketId: "99999",
        checkedInTime: "2026-12-20T09:06:00.000Z",
      },
    ],
  });

  assert.equal(syncRes.processed, 2);
  assert.equal(syncRes.checkedIn, 1);
  assert.equal(syncRes.failed, 1);
  assert.equal(syncRes.results[0].status, 200);
  assert.equal(syncRes.results[1].status, 404);
});

test("5. Registration unit member creation & 5-digit PIN password reveal", async (t) => {
  const memberId = new mongoose.Types.ObjectId();
  let savedDoc = null;

  const origCount = RegistrationUnitMemberModel.countDocuments;
  const origExists = RegistrationUnitMemberModel.exists;
  const origFindOne = RegistrationUnitMemberModel.findOne;
  const origCreate = RegistrationUnitMemberModel.create;
  const origFindById = RegistrationUnitMemberModel.findById;

  t.after(() => {
    RegistrationUnitMemberModel.countDocuments = origCount;
    RegistrationUnitMemberModel.exists = origExists;
    RegistrationUnitMemberModel.findOne = origFindOne;
    RegistrationUnitMemberModel.create = origCreate;
    RegistrationUnitMemberModel.findById = origFindById;
  });

  RegistrationUnitMemberModel.countDocuments = async () => 0;
  RegistrationUnitMemberModel.exists = async () => null;
  RegistrationUnitMemberModel.findOne = () => chainableLean(null);
  RegistrationUnitMemberModel.create = async (doc) => {
    savedDoc = { _id: memberId, ...doc, isActive: true, loginCount: 0 };
    return savedDoc;
  };
  RegistrationUnitMemberModel.findById = () => chainableLean(savedDoc);

  const created = await createRegistrationUnitMember({
    fullName: "Chidi Registration",
    phoneNumber: "08099999999",
  });

  assert.equal(created.member.uniqueID, "REG-1001");
  assert.equal(created.generatedPassword.length, 8);

  const wrongPin = await revealRegistrationUnitPassword({
    memberId: String(memberId),
    pin: "00000",
  });
  assert.equal(wrongPin.status, 403);

  const rightPin = await revealRegistrationUnitPassword({
    memberId: String(memberId),
    pin: VIEW_PASSWORD_PIN,
  });
  assert.equal(rightPin.status, 200);
  assert.equal(rightPin.data.password, created.generatedPassword);
});

test("6. performOfficerCheckIn logs officer+method and flags duplicate attempts as Defaulters", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const subId = new mongoose.Types.ObjectId();
  const officer1Id = new mongoose.Types.ObjectId();
  const officer2Id = new mongoose.Types.ObjectId();

  let dbCheckedIn = false;
  let dbCheckedInTime = null;
  const createdLogs = [];
  const createdDefaulters = [];

  const origEventFindById = EventModel.findById;
  const origRegFind = UserEventRegistrationModel.find;
  const origRegUpdate = UserEventRegistrationModel.findOneAndUpdate;
  const origUserFind = UserModel.find;
  const origFamFindOne = FamilyAssignmentModel.findOne;
  const origLogCreate = CheckInLogModel.create;
  const origDefaulterCreate = DefaulterFlagModel.create;

  t.after(() => {
    EventModel.findById = origEventFindById;
    UserEventRegistrationModel.find = origRegFind;
    UserEventRegistrationModel.findOneAndUpdate = origRegUpdate;
    UserModel.find = origUserFind;
    FamilyAssignmentModel.findOne = origFamFindOne;
    CheckInLogModel.create = origLogCreate;
    DefaulterFlagModel.create = origDefaulterCreate;
  });

  EventModel.findById = () =>
    chainableLean({ _id: eventId, eventTitle: "RESET 2026" });
  UserEventRegistrationModel.find = () =>
    chainableLean([
      {
        user: userId,
        events: [
          {
            _id: subId,
            eventId,
            registrationStatus: true,
            registrationCode: "87986",
            checkedInStatus: dbCheckedIn,
            checkedInTime: dbCheckedInTime,
            checkedInByOfficerName: "Officer One",
            checkedInByOfficerUniqueID: "REG-1001",
          },
        ],
      },
    ]);
  UserEventRegistrationModel.findOneAndUpdate = async (_q, update) => {
    if (update.$set?.["events.$.checkedInStatus"]) {
      dbCheckedIn = true;
      dbCheckedInTime = update.$set["events.$.checkedInTime"];
    }
    return {};
  };
  UserModel.find = () =>
    chainableLean([
      { _id: userId, fullName: "Timilehin Emmanuel", uniqueID: "DLW-001" },
    ]);
  FamilyAssignmentModel.findOne = () => chainableLean(null);
  CheckInLogModel.create = async (doc) => {
    createdLogs.push(doc);
    return doc;
  };
  DefaulterFlagModel.create = async (doc) => {
    createdDefaulters.push(doc);
    return doc;
  };

  // First check-in by Officer 1 via QR Code
  const first = await performOfficerCheckIn({
    eventId: String(eventId),
    qrEventId: String(subId),
    fullName: "Timilehin Emmanuel",
    method: "QR Code",
    officer: {
      officerId: String(officer1Id),
      uniqueID: "REG-1001",
      fullName: "Officer One",
    },
  });
  assert.equal(first.status, 200);
  assert.equal(first.alreadyCheckedIn, false);
  assert.equal(first.duplicateFlagged, false);
  assert.equal(createdLogs.length, 1);
  assert.equal(createdLogs[0].method, "QR Code");
  assert.equal(createdLogs[0].officerUniqueID, "REG-1001");
  assert.equal(createdDefaulters.length, 0);

  // Duplicate attempt by Officer 2 via Ticket ID
  const second = await performOfficerCheckIn({
    eventId: String(eventId),
    ticketId: "87986",
    method: "Ticket ID",
    officer: {
      officerId: String(officer2Id),
      uniqueID: "REG-1002",
      fullName: "Officer Two",
    },
  });
  assert.equal(second.status, 200);
  assert.equal(second.alreadyCheckedIn, true);
  assert.equal(second.duplicateFlagged, true);
  assert.equal(second.attendee.flaggedDuplicate, true);
  assert.equal(createdLogs.length, 2);
  assert.equal(createdLogs[1].isDuplicateAttempt, true);
  assert.equal(createdDefaulters.length, 1);
  assert.equal(createdDefaulters[0].attemptedByOfficerUniqueID, "REG-1002");
  assert.equal(createdDefaulters[0].method, "Ticket ID");
  assert.match(createdDefaulters[0].possibleOutcome, /shared QR Code/i);
});

test("7. Admin can add user by UniqueID to any room (including RESERVED) and remove user from room", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const hostelId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();

  let assigned = null;
  let roomUpdate = null;

  const origHostelFindById = HostelModel.findById;
  const origHostelUpdate = HostelModel.findByIdAndUpdate;
  const origUserFindOne = UserModel.findOne;
  const origAssignFindOne = HostelAssignmentModel.findOne;
  const origAssignFind = HostelAssignmentModel.find;
  const origAssignCount = HostelAssignmentModel.countDocuments;
  const origAssignCreate = HostelAssignmentModel.create;
  const origAssignDelete = HostelAssignmentModel.findOneAndDelete;

  t.after(() => {
    HostelModel.findById = origHostelFindById;
    HostelModel.findByIdAndUpdate = origHostelUpdate;
    UserModel.findOne = origUserFindOne;
    HostelAssignmentModel.findOne = origAssignFindOne;
    HostelAssignmentModel.find = origAssignFind;
    HostelAssignmentModel.countDocuments = origAssignCount;
    HostelAssignmentModel.create = origAssignCreate;
    HostelAssignmentModel.findOneAndDelete = origAssignDelete;
  });

  HostelModel.findById = () =>
    chainableLean({
      _id: hostelId,
      eventId,
      roomName: "VIP Reserved 1",
      hostelName: "Main Hostel",
      gender: "Male",
      capacity: 0,
      occupiedCount: 0,
      status: "RESERVED",
    });

  UserModel.findOne = () =>
    chainableLean({
      _id: userId,
      fullName: "Timilehin Emmanuel",
      uniqueID: "DLW-001",
      gender: "Male",
    });

  HostelAssignmentModel.findOne = () => chainableLean(assigned);
  HostelAssignmentModel.find = () => chainableLean([]);
  HostelAssignmentModel.countDocuments = async () => (assigned ? 1 : 0);
  HostelAssignmentModel.create = async (doc) => {
    assigned = doc;
    return doc;
  };
  HostelAssignmentModel.findOneAndDelete = () => {
    const prev = assigned;
    assigned = null;
    return chainableLean(prev);
  };
  HostelModel.findByIdAndUpdate = async (_id, update) => {
    roomUpdate = update.$set;
    return {};
  };

  const addRes = await addUserToHostelRoom({
    hostelId: String(hostelId),
    uniqueID: "dlw-001",
  });
  assert.equal(addRes.status, 201);
  assert.equal(addRes.data.bedNumber, 1);
  assert.equal(roomUpdate.occupiedCount, 1);
  assert.equal(roomUpdate.capacity, 1);

  const removeRes = await removeUserFromHostelRoom({
    hostelId: String(hostelId),
    userId: String(userId),
  });
  assert.equal(removeRes.status, 200);
  assert.equal(roomUpdate.occupiedCount, 0);
});


