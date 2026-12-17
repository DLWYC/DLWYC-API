const mongoose = require("mongoose");
const logger = require("../config/logger");
const cfg = require("../config/familyAllocation");
const { FamilyModel } = require("../models/family");
const { FamilyAssignmentModel } = require("../models/familyAssignment");
const { EventModel } = require("../models/events");
const { UserModel } = require("../models/users");
const {
  UserEventRegistrationModel,
} = require("../models/userRegisteredEvents");
const { computeAgeBand } = require("../utils/ageBand");

class AllocationError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "AllocationError";
    this.code = code; // CAMP_FULL | ARCHDEACONRY_OVERFLOW | NOT_SEEDED | CONTENTION_EXHAUSTED | BAD_INPUT
  }
}

const UNSPECIFIED = "unspecified";
const ObjectId = mongoose.Types.ObjectId;

const toId = (v) => {
  if (v instanceof ObjectId) return v;
  try {
    return new ObjectId(String(v));
  } catch {
    throw new AllocationError("Invalid ObjectId", "BAD_INPUT");
  }
};

/**
 * Counter key for an archdeaconry. MongoDB reads '.' in an update path as nesting and '$' as an operator,
 * so counters are stored under a normalised key, never the raw name. "St. Peter" -> "st_peter".
 */
const archKey = (name) => {
  const k = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return k || UNSPECIFIED;
};

const isExempt = (key) =>
  cfg.EXEMPT_UNSPECIFIED_ARCHDEACONRY && key === UNSPECIFIED;
const archCount = (f, key) =>
  (f.archdeaconryCounts && f.archdeaconryCounts[key]) || 0;
const bandCount = (f, band) =>
  (band && f.ageBandCounts && f.ageBandCounts[band]) || 0;

function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Pure ranking (no I/O), exported so it can be tested directly.
 */
function rankCandidates(
  families,
  key,
  band,
  { overflow = false, rng = Math.random } = {},
) {
  const exempt = isExempt(key);
  return shuffle(families, rng).sort((a, b) => {
    if (overflow) {
      const d = archCount(a, key) - archCount(b, key);
      if (d !== 0) return d;
    } else if (!exempt) {
      const aSoft = archCount(a, key) >= cfg.SOFT_TARGET_PER_ARCHDEACONRY;
      const bSoft = archCount(b, key) >= cfg.SOFT_TARGET_PER_ARCHDEACONRY;
      if (aSoft !== bSoft) return aSoft ? 1 : -1;
    }
    const byBand = bandCount(a, band) - bandCount(b, band);
    if (byBand !== 0) return byBand;
    if (!exempt && !overflow) {
      const byArch = archCount(a, key) - archCount(b, key);
      if (byArch !== 0) return byArch;
    }
    return a.memberCount - b.memberCount;
  });
}

/** Under contention, randomise within the top few so simultaneous callers spread out instead of stampeding. */
function orderForAttempt(ranked, inFlightNow, rng = Math.random) {
  if (inFlightNow < cfg.CONTENTION_THRESHOLD) return ranked;
  const pool = Math.min(inFlightNow, cfg.CONTENTION_MAX_POOL, ranked.length);
  if (pool <= 1) return ranked;
  return [...shuffle(ranked.slice(0, pool), rng), ...ranked.slice(pool)];
}

let inFlight = 0; // allocations currently running in THIS process (per-instance by design)

/**
 * Atomically takes one seat. Excludes unbounded `ruleRelaxations` from the returned projection.
 */
function tryClaim(eventId, familyId, key, band, { overflow = false } = {}) {
  const archField = `archdeaconryCounts.${key}`;
  const bandField = `ageBandCounts.${band || "unknown"}`;
  const filter = {
    _id: familyId,
    eventId,
    memberCount: { $lt: cfg.MAX_FAMILY_SIZE },
  };
  if (!overflow && !isExempt(key)) {
    filter.$or = [
      { [archField]: { $exists: false } },
      { [archField]: { $lt: cfg.MAX_PER_ARCHDEACONRY } },
    ];
  }
  return FamilyModel.findOneAndUpdate(
    filter,
    { $inc: { memberCount: 1, [archField]: 1, [bandField]: 1 } },
    { returnDocument: "after", projection: { ruleRelaxations: 0 } },
  ).lean();
}

/**
 * Guarded decrement: counters can never go negative, even if they had already drifted.
 * When `returnCounts` is true, returns the updated `{ ageBandCounts }` doc in the same RTT.
 */
async function releaseSeat(
  { familyId, archKey: key, ageBand },
  { returnCounts = false } = {},
) {
  const archField = `archdeaconryCounts.${key}`;
  const bandField = `ageBandCounts.${ageBand || "unknown"}`;
  const filter = {
    _id: familyId,
    memberCount: { $gt: 0 },
    [archField]: { $gt: 0 },
    [bandField]: { $gt: 0 },
  };
  const update = {
    $inc: { memberCount: -1, [archField]: -1, [bandField]: -1 },
  };

  if (returnCounts) {
    const updated = await FamilyModel.findOneAndUpdate(filter, update, {
      returnDocument: "after",
      projection: { ageBandCounts: 1 },
    }).lean();
    if (!updated) {
      logger.warn(
        `[family] releaseSeat matched nothing for family ${familyId} (${key}/${ageBand}); run reconcile`,
      );
    }
    return updated;
  }

  const res = await FamilyModel.updateOne(filter, update);
  if (res.modifiedCount !== 1) {
    logger.warn(
      `[family] releaseSeat matched nothing for family ${familyId} (${key}/${ageBand}); run reconcile`,
    );
  }
  return res.modifiedCount === 1;
}

async function safeFindAssignment(eventId, userId) {
  try {
    return {
      known: true,
      row: await FamilyAssignmentModel.findOne({ eventId, userId }).lean(),
    };
  } catch {
    return { known: false, row: null };
  }
}

/**
 * Core seat-claim and assignment-creation flow. Expects validated ObjectIds and that
 * the caller has already verified no assignment exists (unless racing concurrently).
 */
async function allocateCore({
  eventId,
  userId,
  archdeaconry,
  age,
  source = "payment",
  reference = null,
  rng = Math.random,
}) {
  const key = archKey(archdeaconry);
  const band = computeAgeBand(age); // null => 'unknown'
  const exempt = isExempt(key);

  inFlight += 1;
  try {
    for (let attempt = 0; attempt < cfg.MAX_ALLOCATION_ATTEMPTS; attempt += 1) {
      const families = await FamilyModel.find({ eventId })
        .select("_id name code memberCount archdeaconryCounts ageBandCounts")
        .lean();
      if (families.length === 0) {
        throw new AllocationError(
          "Families have not been set up for this event",
          "NOT_SEEDED",
        );
      }

      const withSpace = families.filter(
        (f) => f.memberCount < cfg.MAX_FAMILY_SIZE,
      );
      if (withSpace.length === 0) {
        throw new AllocationError(
          "All families are at full capacity",
          "CAMP_FULL",
        );
      }

      let candidates = exempt
        ? withSpace
        : withSpace.filter((f) => archCount(f, key) < cfg.MAX_PER_ARCHDEACONRY);
      let overflow = false;
      if (candidates.length === 0) {
        if (!cfg.ALLOW_SOFT_ARCHDEACONRY_RELAXATION) {
          throw new AllocationError(
            `Archdeaconry "${archdeaconry}" is at its cap in every family with space`,
            "ARCHDEACONRY_OVERFLOW",
          );
        }
        candidates = withSpace;
        overflow = true;
      }

      const ranked = rankCandidates(candidates, key, band, { overflow, rng });
      for (const cand of orderForAttempt(ranked, inFlight, rng)) {
        const claimed = await tryClaim(eventId, cand._id, key, band, {
          overflow,
        });
        if (!claimed) continue;

        const claimToken = new ObjectId().toString();
        const rowData = {
          eventId,
          userId,
          familyId: claimed._id,
          familyName: claimed.name,
          familyCode: claimed.code,
          archdeaconry: archdeaconry || "",
          archKey: key,
          ageBand: band || "unknown",
          source,
          reference,
          relaxed: overflow && !exempt,
          claimToken,
        };

        try {

          const created = await FamilyAssignmentModel.create(rowData);
          if (rowData.relaxed) {
            await FamilyModel.updateOne(
              { _id: claimed._id },
              {
                $push: {
                  ruleRelaxations: {
                    userId,
                    archdeaconry,
                    reason: `Rule 1 relaxed: cap ${cfg.MAX_PER_ARCHDEACONRY} reached in every family with space`,
                  },
                },
              },
            ).catch((e) =>
              logger.error(`[family] could not log relaxation: ${e.message}`),
            );
            logger.warn(
              `[family] RULE 1 RELAXED for user ${userId} (${archdeaconry}) -> ${claimed.name}`,
            );
          }
          return {
            assignment: created.toObject(),
            family: claimed,
            created: true,
            relaxed: rowData.relaxed,
          };
        } catch (err) {
          if (err && err.code === 11000) {
            await releaseSeat({
              familyId: claimed._id,
              archKey: key,
              ageBand: band,
            });
            const winner =
              (await safeFindAssignment(eventId, userId)).row ||
              (await FamilyAssignmentModel.findOne({ userId }).lean());
            if (winner) {
              return {
                assignment: winner,
                created: false,
                relaxed: !!winner.relaxed,
              };
            }
            throw err;
          }

          const check = await safeFindAssignment(eventId, userId);
          if (check.known) {
            if (check.row && check.row.claimToken === claimToken) {
              return {
                assignment: check.row,
                created: true,
                relaxed: !!check.row.relaxed,
              };
            }
            await releaseSeat({
              familyId: claimed._id,
              archKey: key,
              ageBand: band,
            });
            if (check.row) {
              return {
                assignment: check.row,
                created: false,
                relaxed: !!check.row.relaxed,
              };
            }
          }
          throw err;
        }
      }
    }
    throw new AllocationError(
      "Could not allocate a family after repeated contention. Retry.",
      "CONTENTION_EXHAUSTED",
    );
  } finally {
    inFlight -= 1;
  }
}

/**
 * Returns the family document if `userId` is the leader or assistant leader
 * of any family in `eventId`, otherwise null.
 */
async function findHeadedFamily(eventId, userId) {
  return FamilyModel.findOne({
    eventId,
    $or: [{ leader: userId }, { asstLeader: userId }],
  })
    .select("_id name code color memberCount leader asstLeader")
    .lean();
}

/**
 * Assigns a camp family leader or assistant leader to the family they head
 * without taking up a camper seat (countsTowardCapacity: false, no counter increments).
 * If they were previously assigned to another family (or counted toward capacity),
 * releases the old seat and corrects their assignment to their headed family.
 */
async function assignLeaderToHeadedFamily({
  eventId,
  userId,
  headedFamily,
  existingRow = null,
  archdeaconry = "",
  age = null,
  reference = null,
}) {
  const existing =
    existingRow ||
    (await FamilyAssignmentModel.findOne({ eventId, userId }).lean());

  if (existing) {
    const sameFamily = String(existing.familyId) === String(headedFamily._id);
    if (sameFamily && existing.countsTowardCapacity === false) {
      return {
        assignment: existing,
        family: headedFamily,
        created: false,
        relaxed: false,
      };
    }

    // Free the camper seat they were previously occupying (in a wrong family or their own).
    if (existing.countsTowardCapacity !== false) {
      await releaseSeat({
        familyId: existing.familyId,
        archKey: existing.archKey,
        ageBand: existing.ageBand,
      });
    }

    const updated = await FamilyAssignmentModel.findOneAndUpdate(
      { eventId, userId },
      {
        $set: {
          familyId: headedFamily._id,
          familyName: headedFamily.name,
          familyCode: headedFamily.code,
          source: "leader",
          countsTowardCapacity: false,
          relaxed: false,
        },
      },
      { returnDocument: "after" },
    ).lean();

    if (updated) {
      return {
        assignment: updated,
        family: headedFamily,
        created: false,
        relaxed: false,
      };
    }
  }

  const key = archKey(archdeaconry);
  const band = computeAgeBand(age);
  const rowData = {
    eventId,
    userId,
    familyId: headedFamily._id,
    familyName: headedFamily.name,
    familyCode: headedFamily.code,
    archdeaconry: archdeaconry || "",
    archKey: key,
    ageBand: band || "unknown",
    source: "leader",
    reference,
    relaxed: false,
    countsTowardCapacity: false,
    claimToken: new ObjectId().toString(),
  };

  try {
    const created = await FamilyAssignmentModel.create(rowData);
    return {
      assignment: created.toObject(),
      family: headedFamily,
      created: true,
      relaxed: false,
    };
  } catch (err) {
    if (err && err.code === 11000) {
      const winner = await FamilyAssignmentModel.findOne({
        eventId,
        userId,
      }).lean();
      if (winner) {
        if (
          String(winner.familyId) !== String(headedFamily._id) ||
          winner.countsTowardCapacity !== false
        ) {
          return assignLeaderToHeadedFamily({
            eventId,
            userId,
            headedFamily,
            existingRow: winner,
            archdeaconry,
            age,
            reference,
          });
        }
        return {
          assignment: winner,
          family: headedFamily,
          created: false,
          relaxed: false,
        };
      }
    }
    throw err;
  }
}

/**
 * Idempotent. Safe to call any number of times, concurrently, for the same (event, user).
 */
async function allocateFamilyForUser({
  eventId,
  userId,
  archdeaconry,
  age,
  source = "payment",
  reference = null,
  rng = Math.random,
}) {
  if (!eventId || !userId) {
    throw new AllocationError("eventId and userId are required", "BAD_INPUT");
  }
  eventId = toId(eventId);
  userId = toId(userId);

  const [existing, headedFamily] = await Promise.all([
    FamilyAssignmentModel.findOne({ eventId, userId }).lean(),
    findHeadedFamily(eventId, userId),
  ]);

  if (headedFamily) {
    return assignLeaderToHeadedFamily({
      eventId,
      userId,
      headedFamily,
      existingRow: existing,
      archdeaconry,
      age,
      reference,
    });
  }

  if (existing) {
    return {
      assignment: existing,
      created: false,
      relaxed: !!existing.relaxed,
    };
  }

  return allocateCore({
    eventId,
    userId,
    archdeaconry,
    age,
    source,
    reference,
    rng,
  });
}

const publicFamily = (a) => ({
  id: String(a.familyId),
  name: a.familyName,
  code: a.familyCode,
});

const formatAllocationSuccess = (r) => ({
  status: "allocated",
  created: r.created,
  relaxed: r.relaxed,
  family: publicFamily(r.assignment),
});

const formatAllocationError = (eventId, userId, err) => {
  logger.error(
    `[family] allocation failed for user ${userId} event ${eventId}: ${err.code || ""} ${err.message}`,
  );
  return {
    status: "unallocated",
    code: err.code || "ERROR",
    message: err.message,
  };
};

/**
 * Called after registration commits. Never throws.
 */
async function ensureFamilyForRegistration({
  eventId,
  userId,
  source = "payment",
  reference = null,
}) {
  if (!eventId) return { status: "not_applicable" };
  if (!userId) return { status: "unallocated", code: "USER_NOT_FOUND" };

  try {
    const eId = toId(eventId);
    const uId = toId(userId);

    // Parallelize independent lookups (1 RTT instead of 4)
    const [event, user, existing, headedFamily] = await Promise.all([
      EventModel.findById(eId).select("hasFamilies").lean(),
      UserModel.findById(uId).select("archdeaconry age").lean(),
      FamilyAssignmentModel.findOne({ eventId: eId, userId: uId }).lean(),
      findHeadedFamily(eId, uId),
    ]);

    if (!event || !event.hasFamilies) return { status: "not_applicable" };
    if (!user) return { status: "unallocated", code: "USER_NOT_FOUND" };

    if (headedFamily) {
      const r = await assignLeaderToHeadedFamily({
        eventId: eId,
        userId: uId,
        headedFamily,
        existingRow: existing,
        archdeaconry: user.archdeaconry,
        age: user.age,
        reference,
      });
      return formatAllocationSuccess(r);
    }

    if (existing) {
      return formatAllocationSuccess({
        assignment: existing,
        created: false,
        relaxed: !!existing.relaxed,
      });
    }

    const r = await allocateCore({
      eventId: eId,
      userId: uId,
      archdeaconry: user.archdeaconry,
      age: user.age,
      source,
      reference,
    });
    return formatAllocationSuccess(r);
  } catch (err) {
    return formatAllocationError(eventId, userId, err);
  }
}

/** What the camper's dashboard polls. Allocates lazily if they are registered but have no family yet. */
async function getMyFamily({ eventId, userId }) {
  await ensureFamilyIndexes();
  const eId = toId(eventId);
  const uId = toId(userId);

  // 1. Check event eligibility, existing assignment, and headed family in parallel
  const [event, row, headedFamily] = await Promise.all([
    EventModel.findById(eId).select("hasFamilies").lean(),
    FamilyAssignmentModel.findOne({ eventId: eId, userId: uId })
      .select("familyId archKey ageBand source countsTowardCapacity")
      .lean(),
    findHeadedFamily(eId, uId),
  ]);

  if (!event) return { status: "event_not_found" };
  if (!event.hasFamilies) return { status: "not_applicable" };

  let targetFamilyId = row?.familyId;

  // 2. Leader / Asst. Leader path: always place in their headed family without taking a camper seat
  if (headedFamily) {
    if (!row?.familyId) {
      const [registered, user] = await Promise.all([
        UserEventRegistrationModel.exists({
          user: uId,
          events: { $elemMatch: { eventId: eId, registrationStatus: true } },
        }),
        UserModel.findById(uId).select("archdeaconry age").lean(),
      ]);

      if (!registered) return { status: "not_registered" };
      if (!user) return { status: "unallocated", code: "USER_NOT_FOUND" };

      try {
        await assignLeaderToHeadedFamily({
          eventId: eId,
          userId: uId,
          headedFamily,
          archdeaconry: user.archdeaconry,
          age: user.age,
        });
      } catch (err) {
        return formatAllocationError(eId, uId, err);
      }
    } else if (
      String(row.familyId) !== String(headedFamily._id) ||
      row.countsTowardCapacity !== false
    ) {
      await assignLeaderToHeadedFamily({
        eventId: eId,
        userId: uId,
        headedFamily,
        existingRow: row,
      });
    }
    targetFamilyId = headedFamily._id;
  } else if (!row?.familyId) {
    // 2b. Regular camper lazy allocation path (avoids re-querying EventModel & FamilyAssignmentModel)
    const [registered, user] = await Promise.all([
      UserEventRegistrationModel.exists({
        user: uId,
        events: { $elemMatch: { eventId: eId, registrationStatus: true } },
      }),
      UserModel.findById(uId).select("archdeaconry age").lean(),
    ]);

    if (!registered) return { status: "not_registered" };
    if (!user) return { status: "unallocated", code: "USER_NOT_FOUND" };

    try {
      await allocateCore({
        eventId: eId,
        userId: uId,
        archdeaconry: user.archdeaconry,
        age: user.age,
        source: "lazy",
        reference: null,
      });
      return getMyFamily({ eventId: eId, userId: uId });
    } catch (err) {
      return formatAllocationError(eId, uId, err);
    }
  }

  const familyId = toId(targetFamilyId);

  // 3. Fetch family header & member IDs in parallel, then resolve all users in one indexed $in query
  const [family, memberRows] = await Promise.all([
    FamilyModel.findById(familyId)
      .select("name color memberCount leader asstLeader")
      .lean(),
    FamilyAssignmentModel.find({ familyId }).select("userId -_id").lean(),
  ]);

  const uniqueUserIds = new Set();
  for (const m of memberRows) {
    if (m.userId) uniqueUserIds.add(String(m.userId));
  }
  if (family?.leader) uniqueUserIds.add(String(family.leader));
  if (family?.asstLeader) uniqueUserIds.add(String(family.asstLeader));

  const users =
    uniqueUserIds.size > 0
      ? await UserModel.find({
          _id: { $in: Array.from(uniqueUserIds, toId) },
        })
          .select("fullName archdeaconry profilePicture")
          .lean()
      : [];

  const userById = new Map(users.map((u) => [String(u._id), u]));

  const resolveLeader = (id) => {
    if (!id) return null;
    const u = userById.get(String(id));
    if (!u) return null;
    return {
      ...u,
      isMe: String(u._id) === String(uId),
    };
  };

  const members = [];
  for (const m of memberRows) {
    const u = userById.get(String(m.userId));
    if (u) {
      members.push({
        _id: String(u._id),
        fullName: u.fullName,
        archdeaconry: u.archdeaconry,
        profilePicture: u.profilePicture,
        isMe: String(u._id) === String(uId),
      });
    }
  }

  // Always show the current user first, then other family members
  members.sort((a, b) => (a.isMe === b.isMe ? 0 : a.isMe ? -1 : 1));

  return {
    status: "allocated",
    family: {
      name: family?.name,
      color: family?.color,
      memberCount: family?.memberCount,
      leader: resolveLeader(family?.leader),
      asstLeader: resolveLeader(family?.asstLeader),
      members,
    },
  };
}

let familyModelInitPromise = null;
function ensureFamilyIndexes() {
  if (!familyModelInitPromise) {
    familyModelInitPromise = (async () => {
      await FamilyModel.init();
      // Drop legacy single-field userId_1 unique index if present so (eventId, userId) is used
      await FamilyAssignmentModel.collection
        .dropIndex("userId_1")
        .catch(() => {});
      await FamilyAssignmentModel.syncIndexes().catch(() => {});
    })().catch((err) => {
      familyModelInitPromise = null;
      throw err;
    });
  }
  return familyModelInitPromise;
}

/** Idempotent: creates the 12 families for an event in a single bulkWrite if missing. */
async function seedFamilies(eventId) {
  eventId = toId(eventId);
  await ensureFamilyIndexes();

  const ops = cfg.FAMILY_NAMES.map((name, i) => ({
    updateOne: {
      filter: { eventId, code: i + 1 },
      update: {
        $setOnInsert: {
          eventId,
          code: i + 1,
          name,
          memberCount: 0,
        },
      },
      upsert: true,
    },
  }));

  const [bulkRes, event] = await Promise.all([
    FamilyModel.bulkWrite(ops, { ordered: false }),
    EventModel.findById(eventId).select("eventCapacity").lean(),
  ]);

  const created = bulkRes.upsertedCount || 0;
  const totalSeats = cfg.FAMILY_NAMES.length * cfg.MAX_FAMILY_SIZE;
  const warning =
    event && event.eventCapacity > totalSeats
      ? `eventCapacity (${event.eventCapacity}) exceeds total family seats (${totalSeats})`
      : null;

  return { created, total: cfg.FAMILY_NAMES.length, warning };
}

/** Frees a seat (cancellation / admin removal). */
async function releaseAssignment({ eventId, userId }) {
  const row = await FamilyAssignmentModel.findOneAndDelete({
    eventId: toId(eventId),
    userId: toId(userId),
  }).lean();
  if (!row) return { released: false };
  if (row.countsTowardCapacity !== false) {
    await releaseSeat(row);
  }
  return { released: true, family: publicFamily(row) };
}

/** Admin move. Respects both caps unless force is set. */
async function moveAssignment({ eventId, userId, toFamilyId, force = false }) {
  eventId = toId(eventId);
  userId = toId(userId);
  toFamilyId = toId(toFamilyId);

  const row = await FamilyAssignmentModel.findOne({ eventId, userId }).lean();
  if (!row) {
    throw new AllocationError("User has no family assignment", "BAD_INPUT");
  }
  if (String(row.familyId) === String(toFamilyId)) {
    return { moved: false, reason: "ALREADY_THERE" };
  }

  const target = await tryClaim(
    eventId,
    toFamilyId,
    row.archKey,
    row.ageBand === "unknown" ? null : row.ageBand,
    { overflow: force },
  );
  if (!target) {
    throw new AllocationError(
      "Target family is full or would break Rule 1 (use force to override)",
      "ARCHDEACONRY_OVERFLOW",
    );
  }

  const upd = await FamilyAssignmentModel.findOneAndUpdate(
    { eventId, userId, familyId: row.familyId },
    {
      $set: {
        familyId: target._id,
        familyName: target.name,
        familyCode: target.code,
        source: "admin",
        relaxed: !!force,
      },
    },
    { returnDocument: "after" },
  ).lean();

  if (!upd) {
    await releaseSeat({
      familyId: target._id,
      archKey: row.archKey,
      ageBand: row.ageBand,
    });
    throw new AllocationError(
      "Assignment changed during the move; retry",
      "CONTENTION_EXHAUSTED",
    );
  }

  // Decrement and read updated ageBandCounts in 1 RTT (fallback only if counters drifted)
  const old =
    (await releaseSeat(row, { returnCounts: true })) ||
    (row.ageBand !== "unknown"
      ? await FamilyModel.findById(row.familyId).select("ageBandCounts").lean()
      : null);

  const warning =
    old &&
    row.ageBand !== "unknown" &&
    ((old.ageBandCounts && old.ageBandCounts[row.ageBand]) || 0) === 0
      ? `Old family now has no ${row.ageBand}`
      : null;

  return { moved: true, family: publicFamily(upd), warning };
}

async function stats(eventId) {
  eventId = toId(eventId);
  const families = await FamilyModel.find({ eventId }).sort({ code: 1 }).lean();
  const sizes = families.map((f) => f.memberCount);
  const out = families.map((f) => {
    const arch = f.archdeaconryCounts || {};
    const maxArch = Math.max(0, ...Object.values(arch));
    return {
      name: f.name,
      code: f.code,
      memberCount: f.memberCount,
      ageBandCounts: f.ageBandCounts,
      missingAgeBands: cfg.AGE_BANDS.filter(
        (b) => !(f.ageBandCounts && f.ageBandCounts[b]),
      ),
      maxFromOneArchdeaconry: maxArch,
      overSoftTarget: Object.entries(arch)
        .filter(([, n]) => n > cfg.SOFT_TARGET_PER_ARCHDEACONRY)
        .map(([k, n]) => ({ archdeaconry: k, count: n })),
      relaxations: (f.ruleRelaxations || []).length,
    };
  });
  return {
    total: sizes.reduce((s, n) => s + n, 0),
    sizeSpread: families.length ? Math.max(...sizes) - Math.min(...sizes) : 0,
    families: out,
  };
}

/**
 * Rebuilds counters from FamilyAssignment (the source of truth). Dry-run unless apply:true.
 */
async function reconcile(eventId, { apply = false, now = Date.now() } = {}) {
  eventId = toId(eventId);
  const [families, groups] = await Promise.all([
    FamilyModel.find({ eventId }).lean(),
    FamilyAssignmentModel.aggregate([
      { $match: { eventId, countsTowardCapacity: { $ne: false } } },
      {
        $group: {
          _id: { f: "$familyId", a: "$archKey", b: "$ageBand" },
          n: { $sum: 1 },
        },
      },
    ]),
  ]);

  const truth = new Map(
    families.map((f) => [
      String(f._id),
      { memberCount: 0, arch: {}, band: {} },
    ]),
  );
  for (const g of groups) {
    const t = truth.get(String(g._id.f));
    if (!t) continue;
    t.memberCount += g.n;
    t.arch[g._id.a] = (t.arch[g._id.a] || 0) + g.n;
    t.band[g._id.b] = (t.band[g._id.b] || 0) + g.n;
  }

  const report = {
    checked: families.length,
    drift: [],
    applied: 0,
    skippedBusy: 0,
  };
  const bands = Array.from(
    new Set([
      ...(cfg.AGE_BANDS || [
        "teens",
        "university_age",
        "young_professional",
        "thirty_plus",
      ]),
      "unknown",
    ]),
  );

  const updateOps = [];
  for (const f of families) {
    const t = truth.get(String(f._id));
    const arch = f.archdeaconryCounts || {};
    const keys = new Set([...Object.keys(arch), ...Object.keys(t.arch)]);
    const archDiff = [...keys].filter(
      (k) => (arch[k] || 0) !== (t.arch[k] || 0),
    );
    const bandDiff = bands.filter(
      (b) => ((f.ageBandCounts || {})[b] || 0) !== (t.band[b] || 0),
    );

    if (
      f.memberCount === t.memberCount &&
      archDiff.length === 0 &&
      bandDiff.length === 0
    ) {
      continue;
    }

    const entry = {
      family: f.name,
      memberCountStored: f.memberCount,
      memberCountActual: t.memberCount,
      archdeaconriesOff: archDiff,
      ageBandsOff: bandDiff,
    };
    report.drift.push(entry);
    if (!apply) continue;

    if (now - new Date(f.updatedAt).getTime() < cfg.RECONCILE_QUIET_MS) {
      report.skippedBusy += 1;
      entry.skipped = "busy";
      continue;
    }

    const ageBandCounts = Object.fromEntries(
      bands.map((b) => [b, t.band[b] || 0]),
    );
    updateOps.push(
      FamilyModel.updateOne(
        { _id: f._id, updatedAt: f.updatedAt },
        {
          $set: {
            memberCount: t.memberCount,
            archdeaconryCounts: t.arch,
            ageBandCounts,
          },
        },
      ).then((r) => {
        if (r.modifiedCount === 1) report.applied += 1;
        else {
          report.skippedBusy += 1;
          entry.skipped = "changed-while-reading";
        }
      }),
    );
  }

  if (updateOps.length > 0) {
    await Promise.all(updateOps);
  }
  return report;
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await fn(items[idx], idx);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/** Sweeps registered-but-unassigned people using batched user lookup and bounded concurrency. */
async function backfill(eventId, { limit = 500 } = {}) {
  eventId = toId(eventId);

  const [event, regs, assignedRows] = await Promise.all([
    EventModel.findById(eventId).select("hasFamilies").lean(),
    UserEventRegistrationModel.find({
      events: { $elemMatch: { eventId, registrationStatus: true } },
    })
      .select("user -_id")
      .lean(),
    FamilyAssignmentModel.find({ eventId }).select("userId -_id").lean(),
  ]);

  const assigned = new Set(assignedRows.map((r) => String(r.userId)));
  const missing = regs
    .map((r) => String(r.user))
    .filter((u) => !assigned.has(u))
    .slice(0, limit);

  const result = { missing: missing.length, allocated: 0, failed: [] };
  if (missing.length === 0) return result;

  if (!event || !event.hasFamilies) {
    result.failed = missing.map((userId) => ({
      userId,
      status: "not_applicable",
    }));
    return result;
  }

  const [users, families] = await Promise.all([
    UserModel.find({ _id: { $in: missing.map(toId) } })
      .select("archdeaconry age")
      .lean(),
    FamilyModel.find({ eventId })
      .select("_id name code leader asstLeader")
      .lean(),
  ]);
  const userMap = new Map(users.map((u) => [String(u._id), u]));
  const headedFamilyByUser = new Map();
  for (const fam of families) {
    if (fam.leader) headedFamilyByUser.set(String(fam.leader), fam);
    if (fam.asstLeader) headedFamilyByUser.set(String(fam.asstLeader), fam);
  }

  const concurrency = cfg.BACKFILL_CONCURRENCY || 8;
  const outcomes = await runWithConcurrency(
    missing,
    concurrency,
    async (userId) => {
      const user = userMap.get(userId);
      if (!user) return { userId, status: "unallocated", code: "USER_NOT_FOUND" };
      try {
        const headedFamily = headedFamilyByUser.get(userId);
        const r = headedFamily
          ? await assignLeaderToHeadedFamily({
              eventId,
              userId: toId(userId),
              headedFamily,
              archdeaconry: user.archdeaconry,
              age: user.age,
            })
          : await allocateCore({
              eventId,
              userId: toId(userId),
              archdeaconry: user.archdeaconry,
              age: user.age,
              source: "backfill",
              reference: null,
            });
        return { userId, ...formatAllocationSuccess(r) };
      } catch (err) {
        return { userId, ...formatAllocationError(eventId, userId, err) };
      }
    },
  );

  for (const r of outcomes) {
    if (r.status === "allocated") result.allocated += 1;
    else result.failed.push(r);
  }
  return result;
}

/**
 * Called on user login. If the user is a camp family leader or assistant leader
 * for `CAMP_EVENT_ID` and has registered/paid (or was previously misallocated),
 * ensures they are assigned to their headed family without taking a camper seat.
 * Never throws so login is never blocked.
 */
async function syncLeaderFamilyOnLogin(userId, eventId = process.env.CAMP_EVENT_ID) {
  if (!userId || !eventId || !mongoose.isValidObjectId(eventId)) {
    return null;
  }

  try {
    const eId = toId(eventId);
    const uId = toId(userId);

    const [event, headedFamily] = await Promise.all([
      EventModel.findById(eId).select("hasFamilies").lean(),
      findHeadedFamily(eId, uId),
    ]);

    if (!event?.hasFamilies || !headedFamily) {
      return null;
    }

    const existing = await FamilyAssignmentModel.findOne({
      eventId: eId,
      userId: uId,
    }).lean();

    if (existing) {
      if (
        String(existing.familyId) === String(headedFamily._id) &&
        existing.countsTowardCapacity === false
      ) {
        return formatAllocationSuccess({
          assignment: existing,
          created: false,
          relaxed: false,
        });
      }

      const r = await assignLeaderToHeadedFamily({
        eventId: eId,
        userId: uId,
        headedFamily,
        existingRow: existing,
      });
      return formatAllocationSuccess(r);
    }

    const [registered, user] = await Promise.all([
      UserEventRegistrationModel.exists({
        user: uId,
        events: { $elemMatch: { eventId: eId, registrationStatus: true } },
      }),
      UserModel.findById(uId).select("archdeaconry age").lean(),
    ]);

    if (!registered || !user) {
      return null;
    }

    const r = await assignLeaderToHeadedFamily({
      eventId: eId,
      userId: uId,
      headedFamily,
      archdeaconry: user.archdeaconry,
      age: user.age,
    });
    return formatAllocationSuccess(r);
  } catch (err) {
    logger.error(`[family] syncLeaderFamilyOnLogin failed for user ${userId}: ${err.message}`);
    return null;
  }
}

module.exports = {
  AllocationError,
  archKey,
  rankCandidates,
  orderForAttempt,
  allocateFamilyForUser,
  ensureFamilyForRegistration,
  getMyFamily,
  syncLeaderFamilyOnLogin,
  seedFamilies,
  releaseAssignment,
  moveAssignment,
  stats,
  reconcile,
  backfill,
};