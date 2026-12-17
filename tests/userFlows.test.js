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

const { UserModel } = require("../models/users");
const { EventModel } = require("../models/events");
const { UserEventRegistrationModel } = require("../models/userRegisteredEvents");
const { EventAttendeeModel } = require("../models/eventsAttendees");
const { MembersCodeModel } = require("../models/membersCode");
const { FamilyModel } = require("../models/family");
const { FamilyAssignmentModel } = require("../models/familyAssignment");
const { HostelModel } = require("../models/hostel");
const { HostelAssignmentModel } = require("../models/hostelAssignment");

const {
  GetUserProfileController,
  GetDashboardStatsControllers,
} = require("../controllers/userController");
const {
  eventCodeVerificationController,
} = require("../controllers/eventsController");
const { computeExpectedAmountKobo } = require("../services/paymentService");
const {
  getMyFamily,
  ensureFamilyForRegistration,
  syncLeaderFamilyOnLogin,
  reconcile,
} = require("../services/familyAllocator");
const { getMyRoomDetails } = require("../services/hostelAllocator");
const {
  getEventRegistrations,
  exportFamilyMembersCsv,
} = require("../services/adminService");

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
    send(data) {
      this.body = data;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
  };
  return res;
}

function chainableLean(value) {
  const obj = {
    select: () => obj,
    sort: () => obj,
    limit: () => obj,
    session: () => obj,
    lean: async () => value,
  };
  return obj;
}

test("1. User login & dashboard stats return profile and upcoming events smoothly", async (t) => {
  const origFindOne = UserModel.findOne;
  const origEventFind = EventModel.find;
  const origEventCount = EventModel.countDocuments;

  t.after(() => {
    UserModel.findOne = origFindOne;
    EventModel.find = origEventFind;
    EventModel.countDocuments = origEventCount;
  });

  UserModel.findOne = () =>
    chainableLean({
      uniqueID: "DLW-001",
      fullName: "Adaeze Okafor",
      email: "ada@example.com",
      gender: "Female",
      age: 22,
      archdeaconry: "Ikeja",
      parish: "St. Peter",
      profession: "Engineer",
    });

  const profileReq = { user: { uniqueId: "DLW-001" } };
  const profileRes = mockRes();
  await GetUserProfileController(profileReq, profileRes);
  assert.equal(profileRes.statusCode, 200);
  assert.equal(profileRes.body.fullName, "Adaeze Okafor");
  assert.equal(profileRes.body.uniqueID, "DLW-001");

  EventModel.find = () =>
    chainableLean([{ _id: "e1", eventTitle: "Youth Camp 2026" }]);
  EventModel.countDocuments = async () => 1;

  const statsRes = mockRes();
  await GetDashboardStatsControllers({}, statsRes);
  assert.equal(statsRes.statusCode, 200);
  assert.equal(statsRes.body.totalEvents, 1);
  assert.equal(statsRes.body.latestEvent.length, 1);
});

test("2. Payment price calculation handles formatted naira amounts and rejects invalid prices", () => {
  assert.equal(
    computeExpectedAmountKobo({ eventPrice: "5,000" }, 2),
    1000000,
  );
  assert.equal(
    computeExpectedAmountKobo({ eventPrice: "₦2500" }, 3),
    750000,
  );
  assert.equal(computeExpectedAmountKobo({ eventPrice: "0" }, 1), null);
  assert.equal(computeExpectedAmountKobo({ eventPrice: "" }, 1), null);
});

test("3. Code verification (check-in) returns 404 when user is missing instead of crashing", async (t) => {
  const origStartSession = mongoose.startSession;
  const origUserFindOne = UserModel.findOne;

  t.after(() => {
    mongoose.startSession = origStartSession;
    UserModel.findOne = origUserFindOne;
  });

  mongoose.startSession = async () => ({
    startTransaction() {},
    async abortTransaction() {},
    async commitTransaction() {},
    async endSession() {},
  });
  UserModel.findOne = () => chainableLean(null);

  const req = {
    user: { uniqueId: "MISSING-USER" },
    body: { eventId: new mongoose.Types.ObjectId().toString(), code: "ABC123" },
  };
  const res = mockRes();
  await eventCodeVerificationController(req, res);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.error, "User profile context not found");
});

test("4. Admin event registrations sort checked-in and newest registrants first", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const u1 = new mongoose.Types.ObjectId();
  const u2 = new mongoose.Types.ObjectId();
  const u3 = new mongoose.Types.ObjectId();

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

  EventModel.findById = () => chainableLean({ _id: eventId, eventTitle: "Camp" });
  UserEventRegistrationModel.find = () =>
    chainableLean([
      {
        user: u1,
        events: [
          {
            eventId,
            registrationStatus: true,
            checkedInStatus: false,
            registerTime: "2026-01-02T00:00:00Z",
          },
        ],
      },
      {
        user: u2,
        events: [
          {
            eventId,
            registrationStatus: true,
            checkedInStatus: true,
            registerTime: "2026-01-01T00:00:00Z",
          },
        ],
      },
      {
        user: u3,
        events: [
          {
            eventId,
            registrationStatus: true,
            checkedInStatus: true,
            registerTime: "2026-01-03T00:00:00Z",
          },
        ],
      },
    ]);
  UserModel.find = () =>
    chainableLean([
      { _id: u1, fullName: "Zainab", uniqueID: "1" },
      { _id: u2, fullName: "Bola", uniqueID: "2" },
      { _id: u3, fullName: "Chidi", uniqueID: "3" },
    ]);
  FamilyAssignmentModel.find = () => chainableLean([]);

  const result = await getEventRegistrations({ eventId: String(eventId) });
  assert.deepEqual(
    result.registrations.map((r) => r.fullName),
    ["Chidi", "Bola", "Zainab"],
  );
});

test("5. Family data uniquely identifies current user (isMe: true) and places them first", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const meId = new mongoose.Types.ObjectId();
  const otherId = new mongoose.Types.ObjectId();
  const familyId = new mongoose.Types.ObjectId();

  const origInit = FamilyModel.init;
  const origDrop = FamilyAssignmentModel.collection.dropIndex;
  const origSync = FamilyAssignmentModel.syncIndexes;
  const origEventFindById = EventModel.findById;
  const origFamAssignFindOne = FamilyAssignmentModel.findOne;
  const origFamFindOne = FamilyModel.findOne;
  const origFamFindById = FamilyModel.findById;
  const origFamAssignFind = FamilyAssignmentModel.find;
  const origUserFind = UserModel.find;

  t.after(() => {
    FamilyModel.init = origInit;
    FamilyAssignmentModel.collection.dropIndex = origDrop;
    FamilyAssignmentModel.syncIndexes = origSync;
    EventModel.findById = origEventFindById;
    FamilyAssignmentModel.findOne = origFamAssignFindOne;
    FamilyModel.findOne = origFamFindOne;
    FamilyModel.findById = origFamFindById;
    FamilyAssignmentModel.find = origFamAssignFind;
    UserModel.find = origUserFind;
  });

  FamilyModel.init = async () => {};
  FamilyAssignmentModel.collection.dropIndex = async () => {};
  FamilyAssignmentModel.syncIndexes = async () => {};

  EventModel.findById = () => chainableLean({ _id: eventId, hasFamilies: true });
  FamilyAssignmentModel.findOne = () => chainableLean({ familyId });
  FamilyModel.findOne = () => chainableLean(null);
  FamilyModel.findById = () =>
    chainableLean({
      _id: familyId,
      name: "Eagle Family",
      memberCount: 2,
      leader: otherId,
    });
  FamilyAssignmentModel.find = () =>
    chainableLean([{ userId: otherId }, { userId: meId }]);
  UserModel.find = () =>
    chainableLean([
      { _id: otherId, fullName: "Other Member", archdeaconry: "Ikeja" },
      { _id: meId, fullName: "Current User", archdeaconry: "Badagry" },
    ]);

  const res = await getMyFamily({ eventId, userId: meId });
  assert.equal(res.status, "allocated");
  assert.equal(res.family.members.length, 2);
  assert.equal(res.family.members[0].fullName, "Current User");
  assert.equal(res.family.members[0].isMe, true);
  assert.equal(res.family.members[1].fullName, "Other Member");
  assert.equal(res.family.members[1].isMe, false);
});

test("6. Hostel display returns room and roommates cleanly", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const mateId = new mongoose.Types.ObjectId();
  const hostelId = new mongoose.Types.ObjectId();

  const origHostelAssignFindOne = HostelAssignmentModel.findOne;
  const origHostelFindById = HostelModel.findById;
  const origHostelAssignFind = HostelAssignmentModel.find;
  const origUserFind = UserModel.find;
  const origFamAssignFind = FamilyAssignmentModel.find;

  t.after(() => {
    HostelAssignmentModel.findOne = origHostelAssignFindOne;
    HostelModel.findById = origHostelFindById;
    HostelAssignmentModel.find = origHostelAssignFind;
    UserModel.find = origUserFind;
    FamilyAssignmentModel.find = origFamAssignFind;
  });

  HostelAssignmentModel.findOne = () =>
    chainableLean({ eventId, userId, hostelId, bedNumber: 2 });
  HostelModel.findById = () =>
    chainableLean({
      _id: hostelId,
      hostelName: "Grace Hall",
      direction: "East",
      floor: "1st Floor",
      roomName: "Room 101",
      capacity: 6,
      occupiedCount: 2,
    });
  HostelAssignmentModel.find = () =>
    chainableLean([{ userId: mateId, bedNumber: 1 }]);
  UserModel.find = () =>
    chainableLean([
      { _id: mateId, fullName: "Tunde Bakare", archdeaconry: "Yaba" },
    ]);
  FamilyAssignmentModel.find = () =>
    chainableLean([{ userId: mateId, familyName: "Eagle Family" }]);

  const roomRes = await getMyRoomDetails({ eventId, userId });
  assert.equal(roomRes.status, "ok");
  assert.equal(roomRes.data.hostelName, "Grace Hall");
  assert.equal(roomRes.data.roomNumber, "Room 101");
  assert.equal(roomRes.data.bedNumber, 2);
  assert.equal(roomRes.data.roommates.length, 1);
  assert.equal(roomRes.data.roommates[0].family, "Eagle Family");
});

test("7. Admin camp families CSV export includes family, role, and member details", async (t) => {
  const familyId = new mongoose.Types.ObjectId();
  const leaderId = new mongoose.Types.ObjectId();
  const memberId = new mongoose.Types.ObjectId();

  const origFamFind = FamilyModel.find;
  const origAssignFind = FamilyAssignmentModel.find;
  const origUserFind = UserModel.find;

  t.after(() => {
    FamilyModel.find = origFamFind;
    FamilyAssignmentModel.find = origAssignFind;
    UserModel.find = origUserFind;
  });

  FamilyModel.find = () =>
    chainableLean([
      {
        _id: familyId,
        code: 1,
        name: "Eagle Family",
        leader: leaderId,
        asstLeader: null,
      },
    ]);
  FamilyAssignmentModel.find = () =>
    chainableLean([
      { familyId, userId: leaderId },
      { familyId, userId: memberId },
    ]);
  UserModel.find = () =>
    chainableLean([
      {
        _id: leaderId,
        fullName: "Leader One",
        uniqueID: "DLW-100",
        gender: "Male",
        age: 24,
        archdeaconry: "Ikeja",
        parish: "St. Jude",
        phoneNumber: "08011111111",
        email: "leader@example.com",
        profession: "Doctor",
      },
      {
        _id: memberId,
        fullName: "Member Two",
        uniqueID: "DLW-101",
        gender: "Female",
        age: 19,
        archdeaconry: "Badagry",
        parish: "All Saints",
        phoneNumber: "08022222222",
        email: "member@example.com",
        profession: "Student",
      },
    ]);

  const csv = await exportFamilyMembersCsv({ familyId: String(familyId) });
  const lines = csv.split("\r\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /Family Code,Family Name,Role,Full Name/);
  assert.match(lines[1], /1,Eagle Family,Family Leader,Leader One,DLW-100/);
  assert.match(lines[2], /1,Eagle Family,Member,Member Two,DLW-101/);
});

test("8. Family leader and asst leader are allocated to their headed family without taking a camper seat", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const asstLeaderId = new mongoose.Types.ObjectId();
  const headedFamilyId = new mongoose.Types.ObjectId();

  const origEventFindById = EventModel.findById;
  const origUserFindById = UserModel.findById;
  const origFamAssignFindOne = FamilyAssignmentModel.findOne;
  const origFamAssignCreate = FamilyAssignmentModel.create;
  const origFamFindOne = FamilyModel.findOne;
  const origFamFindOneAndUpdate = FamilyModel.findOneAndUpdate;

  t.after(() => {
    EventModel.findById = origEventFindById;
    UserModel.findById = origUserFindById;
    FamilyAssignmentModel.findOne = origFamAssignFindOne;
    FamilyAssignmentModel.create = origFamAssignCreate;
    FamilyModel.findOne = origFamFindOne;
    FamilyModel.findOneAndUpdate = origFamFindOneAndUpdate;
  });

  let createdPayload = null;
  let familyCounterIncCalled = false;

  EventModel.findById = () => chainableLean({ _id: eventId, hasFamilies: true });
  UserModel.findById = () =>
    chainableLean({ _id: asstLeaderId, archdeaconry: "Ikeja", age: 27 });
  FamilyAssignmentModel.findOne = () => chainableLean(null);
  FamilyModel.findOne = () =>
    chainableLean({
      _id: headedFamilyId,
      name: "Restore",
      code: 1,
      memberCount: 60, // even when full, leader/asstLeader still gets placed without taking a seat
      asstLeader: asstLeaderId,
    });
  FamilyModel.findOneAndUpdate = () => {
    familyCounterIncCalled = true;
    throw new Error("Should not increment family seat counters for leader");
  };
  FamilyAssignmentModel.create = async (doc) => {
    createdPayload = doc;
    return { toObject: () => doc };
  };

  const res = await ensureFamilyForRegistration({
    eventId,
    userId: asstLeaderId,
    source: "payment",
    reference: "PAY-123",
  });

  assert.equal(res.status, "allocated");
  assert.equal(res.family.name, "Restore");
  assert.equal(String(res.family.id), String(headedFamilyId));
  assert.equal(familyCounterIncCalled, false);
  assert.equal(createdPayload.source, "leader");
  assert.equal(createdPayload.countsTowardCapacity, false);
});

test("9. Misallocated leader is corrected to their headed family on login and old seat is released", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const leaderId = new mongoose.Types.ObjectId();
  const wrongFamilyId = new mongoose.Types.ObjectId();
  const headedFamilyId = new mongoose.Types.ObjectId();

  const origEventFindById = EventModel.findById;
  const origFamFindOne = FamilyModel.findOne;
  const origFamAssignFindOne = FamilyAssignmentModel.findOne;
  const origFamAssignFindOneAndUpdate = FamilyAssignmentModel.findOneAndUpdate;
  const origFamUpdateOne = FamilyModel.updateOne;

  t.after(() => {
    EventModel.findById = origEventFindById;
    FamilyModel.findOne = origFamFindOne;
    FamilyAssignmentModel.findOne = origFamAssignFindOne;
    FamilyAssignmentModel.findOneAndUpdate = origFamAssignFindOneAndUpdate;
    FamilyModel.updateOne = origFamUpdateOne;
  });

  let releasedFilter = null;
  let releasedUpdate = null;
  let updatedAssignment = null;

  EventModel.findById = () => chainableLean({ _id: eventId, hasFamilies: true });
  FamilyModel.findOne = () =>
    chainableLean({
      _id: headedFamilyId,
      name: "Renew",
      code: 2,
      leader: leaderId,
    });
  FamilyAssignmentModel.findOne = () =>
    chainableLean({
      eventId,
      userId: leaderId,
      familyId: wrongFamilyId,
      familyName: "Rebuild",
      familyCode: 3,
      archKey: "yaba",
      ageBand: "young_professional",
      source: "payment",
      countsTowardCapacity: true,
    });
  FamilyModel.updateOne = async (filter, update) => {
    releasedFilter = filter;
    releasedUpdate = update;
    return { modifiedCount: 1 };
  };
  FamilyAssignmentModel.findOneAndUpdate = (_filter, update) => {
    updatedAssignment = {
      eventId,
      userId: leaderId,
      ...update.$set,
    };
    return chainableLean(updatedAssignment);
  };

  const res = await syncLeaderFamilyOnLogin(leaderId, eventId);
  assert.equal(res.status, "allocated");
  assert.equal(String(res.family.id), String(headedFamilyId));
  assert.equal(res.family.name, "Renew");
  assert.equal(String(releasedFilter._id), String(wrongFamilyId));
  assert.equal(releasedUpdate.$inc.memberCount, -1);
  assert.equal(updatedAssignment.source, "leader");
  assert.equal(updatedAssignment.countsTowardCapacity, false);
});

test("10. reconcile() excludes leader assignments (countsTowardCapacity: false) from family counters", async (t) => {
  const eventId = new mongoose.Types.ObjectId();
  const famId = new mongoose.Types.ObjectId();

  const origFamFind = FamilyModel.find;
  const origFamAssignAgg = FamilyAssignmentModel.aggregate;

  t.after(() => {
    FamilyModel.find = origFamFind;
    FamilyAssignmentModel.aggregate = origFamAssignAgg;
  });

  let aggPipeline = null;
  FamilyModel.find = () =>
    chainableLean([
      {
        _id: famId,
        name: "Restore",
        memberCount: 1,
        archdeaconryCounts: { ikeja: 1 },
        ageBandCounts: { teens: 1, university_age: 0, young_professional: 0, thirty_plus: 0, unknown: 0 },
      },
    ]);
  FamilyAssignmentModel.aggregate = async (pipeline) => {
    aggPipeline = pipeline;
    return [{ _id: { f: famId, a: "ikeja", b: "teens" }, n: 1 }];
  };

  const report = await reconcile(eventId);
  assert.equal(report.drift.length, 0);
  assert.deepEqual(aggPipeline[0].$match.countsTowardCapacity, { $ne: false });
});
