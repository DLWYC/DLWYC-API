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
const toId = (v) => (v instanceof ObjectId ? v : new ObjectId(String(v)));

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
 * Normal mode, best first:
 *   0. families already at the SOFT archdeaconry target go last   (steers away from the cap before it bites)
 *   1. fewest people in the person's age band                     (Rule 2: strengthen the weakest family)
 *   2. fewest from the person's archdeaconry                      (Rule 1: stay well under the ceiling)
 *   3. fewest people overall                                      (keep the 12 families the same size)
 * Ties are broken randomly, never by array order, otherwise concurrent callers that all read identical
 * counts would all pick the same family.
 * Overflow mode (Rule 1 cannot be met anywhere): the smallest archdeaconry count comes first to minimise the breach.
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
 * Atomically takes one seat. BOTH caps are re-checked inside the update filter, so two requests racing for the
 * last seat can never both succeed: MongoDB applies a single-document update atomically and one of them matches
 * nothing and gets null back. This is what enforces Rule 1 even if the ranking above had a bug.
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
    { returnDocument: "after" },
  ).lean();
}

/** Guarded decrement: counters can never go negative, even if they had already drifted. */
async function releaseSeat({ familyId, archKey: key, ageBand }) {
  const archField = `archdeaconryCounts.${key}`;
  const bandField = `ageBandCounts.${ageBand || "unknown"}`;
  const res = await FamilyModel.updateOne(
    {
      _id: familyId,
      memberCount: { $gt: 0 },
      [archField]: { $gt: 0 },
      [bandField]: { $gt: 0 },
    },
    { $inc: { memberCount: -1, [archField]: -1, [bandField]: -1 } },
  );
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
  } catch (e) {
    return { known: false, row: null };
  }
}

/**
 * Idempotent. Safe to call any number of times, concurrently, for the same (event, user):
 * exactly one assignment ever exists and every caller gets that same family back.
 *
 * Crash-safety: the seat is claimed first, then the ledger row is written. If anything fails after the claim:
 *   - duplicate-key error (E11000)        -> someone else's row exists, our claim is surplus, release it
 *   - unknown error, row carries OUR token -> our write landed, return it
 *   - unknown error, no row / other's row  -> our claim is surplus, release it
 *   - we cannot even find out (DB down)   -> keep the seat counted. A family looking fuller than it is is the
 *                                            SAFE direction; reconcile() repairs it. We never under-count.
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
  if (!eventId || !userId)
    throw new AllocationError("eventId and userId are required", "BAD_INPUT");
  eventId = toId(eventId);
  userId = toId(userId);

  console.log(`EventID: ${eventId}, User ID: ${userId}, Age: ${age}`);

  const existing = await FamilyAssignmentModel.findOne({
    eventId,
    userId,
  }).lean();
  if (existing)
    return {
      assignment: existing,
      created: false,
      relaxed: !!existing.relaxed,
    };

  const key = archKey(archdeaconry);
  const band = computeAgeBand(age); // null => 'unknown'
  const exempt = isExempt(key);

  inFlight += 1;
  try {
    for (let attempt = 0; attempt < cfg.MAX_ALLOCATION_ATTEMPTS; attempt += 1) {
      const families = await FamilyModel.find({ eventId }).lean(); // 12 small docs, re-read every attempt
      if (families.length === 0)
        throw new AllocationError(
          "Families have not been set up for this event",
          "NOT_SEEDED",
        );

      const withSpace = families.filter(
        (f) => f.memberCount < cfg.MAX_FAMILY_SIZE,
      );
      if (withSpace.length === 0)
        throw new AllocationError(
          "All families are at full capacity",
          "CAMP_FULL",
        );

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
        if (!claimed) continue; // lost the race for this family; try the next one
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
            // The unique (eventId,userId) index rejected our insert: another caller already has the row, so our claim is surplus.
            await releaseSeat({
              familyId: claimed._id,
              archKey: key,
              ageBand: band,
            });
            const winner = (await safeFindAssignment(eventId, userId)).row;
            if (winner)
              return {
                assignment: winner,
                created: false,
                relaxed: !!winner.relaxed,
              };
            throw err;
          }
          // Unknown failure (timeout, connection reset): the insert may or may not have landed. Find out.
          const check = await safeFindAssignment(eventId, userId);
          if (check.known) {
            if (check.row && check.row.claimToken === claimToken) {
              return {
                assignment: check.row,
                created: true,
                relaxed: !!check.row.relaxed,
              }; // OUR write landed
            }
            await releaseSeat({
              familyId: claimed._id,
              archKey: key,
              ageBand: band,
            }); // ours did not: surplus claim
            if (check.row)
              return {
                assignment: check.row,
                created: false,
                relaxed: !!check.row.relaxed,
              };
          }
          throw err; // outcome unknown: leave the seat counted (safe direction); reconcile() repairs it
        }
      }
      // every candidate lost its race this round: loop and re-read fresh counts
    }
    throw new AllocationError(
      "Could not allocate a family after repeated contention. Retry.",
      "CONTENTION_EXHAUSTED",
    );
  } finally {
    inFlight -= 1;
  }
}

const publicFamily = (a) => ({
  id: String(a.familyId),
  name: a.familyName,
  code: a.familyCode,
});

/**
 * The call the payment / code / free-registration flows make AFTER the registration has committed.
 * It never throws: a person who has paid is registered whether or not a family could be found right now.
 * An 'unallocated' result is self-healing (getMyFamily retries on the next dashboard visit; backfill sweeps the rest).
 */
async function ensureFamilyForRegistration({
  eventId,
  userId,
  source = "payment",
  reference = null,
}) {
  try {
    const event = await EventModel.findById(eventId)
      .select("hasFamilies")
      .lean();
    if (!event || !event.hasFamilies) return { status: "not_applicable" };

    const user = await UserModel.findById(userId)
      .select("archdeaconry age")
      .lean();
    console.log("UUser Found: ", user);
    if (!user) return { status: "unallocated", code: "USER_NOT_FOUND" };
    const r = await allocateFamilyForUser({
      eventId,
      userId,
      archdeaconry: user.archdeaconry,
      age: user.age,
      source,
      reference,
    });
    return {
      status: "allocated",
      created: r.created,
      relaxed: r.relaxed,
      family: publicFamily(r.assignment),
    };
  } catch (err) {
    logger.error(
      `[family] allocation failed for user ${userId} event ${eventId}: ${err.code || ""} ${err.message}`,
    );
    return {
      status: "unallocated",
      code: err.code || "ERROR",
      message: err.message,
    };
  }
}

/** What the camper's dashboard polls. Allocates lazily if they are registered but have no family yet. */
async function getMyFamily({ eventId, userId }) {
  // 1. Ideally wrap this in a short-lived cache (e.g., Redis/NodeCache)
  const event = await EventModel.findById(eventId).select("hasFamilies").lean();
  if (!event) return { status: "event_not_found" };
  if (!event.hasFamilies) return { status: "not_applicable" };

  // 2. Check assignment first and fail fast
  const row = await FamilyAssignmentModel.findOne({ eventId, userId })
    .select("familyId")
    .lean();

  if (!row?.familyId) {
    const registered = await UserEventRegistrationModel.exists({
      user: userId,
      events: { $elemMatch: { eventId, registrationStatus: true } },
    });
    if (!registered) return { status: "not_registered" };
    return ensureFamilyForRegistration({ eventId, userId, source: "lazy" });
  }

  const familyId = row.familyId;

  // 3. Run independent queries in parallel (and cache this block by familyId)
  const [family, members] = await Promise.all([
    FamilyModel.findById(familyId)
      .select("name color memberCount leader asstLeader")
      .populate({
        path: "leader asstLeader",
        select: "fullName archdeaconry profilePicture",
      })
      .lean(),

    FamilyAssignmentModel.aggregate([
      { $match: { familyId: new mongoose.Types.ObjectId(familyId) } },
      {
        $lookup: {
          from: "users",
          localField: "userId",
          foreignField: "_id",
          as: "user",
        },
      },
      { $unwind: "$user" },
      {
        $project: {
          _id: 0,
          fullName: "$user.fullName",
          archdeaconry: "$user.archdeaconry",
          profilePicture: "$user.profilePicture",
        },
      },
    ]),
  ]);

  return {
    status: "allocated",
    family: {
      name: family?.name,
      color: family?.color,
      memberCount: family?.memberCount,
      leader: family?.leader,
      asstLeader: family?.asstLeader,
      members,
    },
  };
}

/** Idempotent: creates the 12 families for an event if missing. */
async function seedFamilies(eventId) {
  eventId = toId(eventId);
  await FamilyModel.init();
  let created = 0;
  for (let i = 0; i < cfg.FAMILY_NAMES.length; i += 1) {
    const r = await FamilyModel.updateOne(
      { eventId, code: i + 1 },
      {
        $setOnInsert: {
          eventId,
          code: i + 1,
          name: cfg.FAMILY_NAMES[i],
          memberCount: 0,
        },
      },
      { upsert: true },
    );
    if (r.upsertedCount) created += 1;
  }
  const event = await EventModel.findById(eventId)
    .select("eventCapacity")
    .lean();
  const totalSeats = cfg.FAMILY_NAMES.length * cfg.MAX_FAMILY_SIZE;
  const warning =
    event && event.eventCapacity > totalSeats
      ? `eventCapacity (${event.eventCapacity}) exceeds total family seats (${totalSeats})`
      : null;
  return { created, total: cfg.FAMILY_NAMES.length, warning };
}

/** Frees a seat (cancellation / admin removal). Atomic: only the caller whose delete actually removed the row decrements. */
async function releaseAssignment({ eventId, userId }) {
  const row = await FamilyAssignmentModel.findOneAndDelete({
    eventId: toId(eventId),
    userId: toId(userId),
  }).lean();
  if (!row) return { released: false };
  await releaseSeat(row);
  return { released: true, family: publicFamily(row) };
}

/** Admin move. Respects both caps unless force is set. Returns a warning if it empties an age band in the old family. */
async function moveAssignment({ eventId, userId, toFamilyId, force = false }) {
  eventId = toId(eventId);
  userId = toId(userId);
  toFamilyId = toId(toFamilyId);
  const row = await FamilyAssignmentModel.findOne({ eventId, userId }).lean();
  if (!row)
    throw new AllocationError("User has no family assignment", "BAD_INPUT");
  if (String(row.familyId) === String(toFamilyId))
    return { moved: false, reason: "ALREADY_THERE" };

  const target = await tryClaim(
    eventId,
    toFamilyId,
    row.archKey,
    row.ageBand === "unknown" ? null : row.ageBand,
    { overflow: force },
  );
  if (!target)
    throw new AllocationError(
      "Target family is full or would break Rule 1 (use force to override)",
      "ARCHDEACONRY_OVERFLOW",
    );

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
    // somebody changed/removed the row meanwhile: give the claimed seat back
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
  await releaseSeat(row);
  const old = await FamilyModel.findById(row.familyId)
    .select("ageBandCounts")
    .lean();
  const warning =
    old &&
    row.ageBand !== "unknown" &&
    (old.ageBandCounts[row.ageBand] || 0) === 0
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
 * Only touches a family that has been quiet for RECONCILE_QUIET_MS and whose updatedAt is unchanged since we read it,
 * so a claim that is mid-flight can never be overwritten with a stale (too low) number.
 */
async function reconcile(eventId, { apply = false, now = Date.now() } = {}) {
  eventId = toId(eventId);
  const [families, groups] = await Promise.all([
    FamilyModel.find({ eventId }).lean(),
    FamilyAssignmentModel.aggregate([
      { $match: { eventId } },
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
  const bands = [
    "teens",
    "university_age",
    "young_professional",
    "thirty_plus",
    "unknown",
  ];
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
    )
      continue;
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
    const r = await FamilyModel.updateOne(
      { _id: f._id, updatedAt: f.updatedAt },
      {
        $set: {
          memberCount: t.memberCount,
          archdeaconryCounts: t.arch,
          ageBandCounts,
        },
      },
    );
    if (r.modifiedCount === 1) report.applied += 1;
    else {
      report.skippedBusy += 1;
      entry.skipped = "changed-while-reading";
    }
  }
  return report;
}

/** Sweeps registered-but-unassigned people (missed allocations, late seeding, earlier CAMP_FULL). Admin tool. */
async function backfill(eventId, { limit = 500 } = {}) {
  eventId = toId(eventId);
  const regs = await UserEventRegistrationModel.find({
    events: { $elemMatch: { eventId, registrationStatus: true } },
  })
    .select("user")
    .lean();
  const assigned = new Set(
    (await FamilyAssignmentModel.find({ eventId }).select("userId").lean()).map(
      (r) => String(r.userId),
    ),
  );
  const missing = regs
    .map((r) => String(r.user))
    .filter((u) => !assigned.has(u))
    .slice(0, limit);
  const result = { missing: missing.length, allocated: 0, failed: [] };
  for (const userId of missing) {
    const r = await ensureFamilyForRegistration({
      eventId,
      userId,
      source: "backfill",
    });
    if (r.status === "allocated") result.allocated += 1;
    else result.failed.push({ userId, ...r });
  }
  return result;
}

module.exports = {
  AllocationError,
  archKey,
  rankCandidates,
  orderForAttempt,
  allocateFamilyForUser,
  ensureFamilyForRegistration,
  getMyFamily,
  seedFamilies,
  releaseAssignment,
  moveAssignment,
  stats,
  reconcile,
  backfill,
};





















































// const logger = require('../config/logger');
// const { InitializeTransaction, ProcessFailedCharge } = require('../services/paymentService')
// const { VerifyPaystackSignature } = require('../utils/crypto')
// const { ProccessSuccessfulCharge } = require('../services/paymentService');
// const { UserEventRegistrationModel } = require('../models/userRegisteredEvents');
// const { UserModel } = require('../models/users')
// const { EventModel } = require('../models/events')
// const { EventReservationModel } = require('../models/eventReservation')
// const mongoose = require('mongoose')
// const axios = require("axios")
// const config = require('../config/index')

// const PaystackWebHookController = async (req, res) => {
//      try {
//           const isHashValid = VerifyPaystackSignature(req)
//           if (!isHashValid) {
//                logger.error(`Security alert: Unauthorized Paystack webhook signature detected`)
//                return res.status(401).json({ error: "Invalid Cryptographic Signature" })
//           }

//           res.status(200).json({ status: "acknowledege" })

//           const { event, data } = req.body
//           if (event == "charge.success") {
//                await ProccessSuccessfulCharge(data)
//           }

//      }
//      catch (error) {
//           logger.error(`Webhook error: ${error.message}`)
//           if (!res.headersSent) {
//                return res.status(500).json({ error: "Internal server error" });
//           }
//      }

// }

// const InitializePaystackTransactionController = async (req, res) => {
//      const { uniqueId } = req.user;
//      const { email, amount, eventId, amountOfPeople, reference, fullName, eventTitle, eventDate, eventTime, eventLocation } = req.body;
//      console.log("Request body: ", req.body)

//      if (!uniqueId) {
//           logger.error("Unauthorized User");
//           return res.status(401).json({ error: "Invalid User", type: "Verify incoming user" });
//      }

//      if (!email || !amount || !reference || !eventId) {
//           logger.error(`Invalid Request Parameters`);
//           return res.status(400).json({ error: "Invalid Request Parameters", type: "Initialize Transaction" });
//      }

//      const session = await mongoose.startSession();
//      const headCount = parseInt(amountOfPeople, 10);
//      let userId = null;

//      try {
//           await session.withTransaction(async () => {

//                // 1. Check If User Exists and Get the User ID
//                const userDoc = await UserModel.findOne({ uniqueID: uniqueId }).select('_id').session(session).lean();
//                if (!userDoc) {
//                     throw { status: 404, error: "USER_NOT_FOUND", type: "PAYMENT INITIALIZATION" };
//                }
//                userId = userDoc._id;

//                // 2. 🟢 CRITICAL CONCURRENCY FIX: Establish a Pessimistic Write-Lock
//                // We make an atomic timestamp update on the parent Event document.
//                // This forces any concurrent threads (out of our 20 users) to halt and wait in line,
//                // ensuring the capacity math checks below are perfectly serialised and 100% accurate.

//                // 3. Check if the user has already completely registered/paid for this event initially
//                const existingRegistration = await UserEventRegistrationModel.findOne({
//                     user: userId,
//                     events: { $elemMatch: { eventId: eventId } }
//                }).session(session).lean();

//                if (existingRegistration) {
//                     throw { status: 409, error: "USER_ALREADY_REGISTERED", type: "PAYMENT INITIALIZATION" };
//                }

//                const lockedEvent = await EventModel.findOneAndUpdate(
//                     { _id: eventId },
//                     { $set: { updatedAt: new Date() } },
//                     { session, returnDocument: 'after' }
//                ).select('eventCapacity registeredCount');

//                if (!lockedEvent) {
//                     throw { status: 404, error: "EVENT_NOT_FOUND", type: "PAYMENT INITIALIZATION" };
//                }

//                // 4. Check if there are active available seats left
//                const eventReservationAggregation = await EventReservationModel.aggregate([
//                     { $match: { eventId: new mongoose.Types.ObjectId(eventId) } },
//                     { $group: { _id: "$eventId", totalReserved: { $sum: "$amountOfPeople" } } } // Fixed aggregation path logic
//                ]).session(session);

//                const totalReserved = eventReservationAggregation.length > 0 ? eventReservationAggregation[0].totalReserved : 0;
//                const absoluteAvailableSeats = lockedEvent.eventCapacity - (lockedEvent.registeredCount + totalReserved);

//                console.log("Available seats: ", absoluteAvailableSeats, "Total Reserved: ", totalReserved, "Head Count: ", headCount, "Event Aggregation: ", eventReservationAggregation);

//                if (headCount > absoluteAvailableSeats) {
//                     logger.error(`Not enough seats available. Requested: ${headCount}, Available: ${absoluteAvailableSeats}`);
//                     throw { status: 400, error: "NOT_ENOUGH_SEATS_AVAILABLE", type: "PAYMENT INITIALIZATION" };
//                }

//                // 5. Check if user already has a pending reservation hold for this event
//                const existingUserReservation = await EventReservationModel.findOne({ userId: userId, eventId: eventId }).session(session).lean();

//                console.log("USer reservation: ", existingUserReservation);

//                if (existingUserReservation) {
//                     throw { status: 409, error: "USER_ALREADY_RESERVED", type: "PAYMENT INITIALIZATION" };
//                }

//                // 6. 🟢 FIXED RESERVATION HOLD INJECTION PATTERN:
//                // To avoid complex query array upsert crashes, we query strictly by the eventId.
//                // If the master event reservation tracking document doesn't exist, it handles initialization safely.
//                // await EventReservationModel.findOneAndUpdate(
//                //      { eventId: eventId },
//                //      {
//                //           userId: userId,
//                //           reference: reference,
//                //           amountOfPeople: headCount,
//                //           createdAt: new Date() // Useful trace marker
//                //      },
//                //      { upsert: true, session }
//                // );
//                // Change to insertOne or include userId in the query
//                await EventReservationModel.create([{
//                     eventId: eventId,
//                     userId: userId,
//                     reference: reference,
//                     amountOfPeople: headCount
//                }], { session });

//                logger.info(`[Reservation Hold] Successfully locked ${headCount} seats for User ID: ${userId}`);
//           });

//           // 7. Outside the session transaction layout block, initialize the Paystack gateway pipeline safely
//           const initializationResponse = await InitializeTransaction(email, amount, reference, userId, eventId, amountOfPeople, fullName, eventTitle, eventDate, eventTime, eventLocation);
//           logger.info(`Response from Paystack: ${initializationResponse}`);
//           return res.status(200).json({ data: initializationResponse });

//      } catch (error) {
//           logger.error(`Validation Error: ${error.error || error.message}`);

//           // Gracefully protect against random unexpected unhandled script rejections
//           const returnStatus = error.status && typeof error.status === 'number' ? error.status : 500;
//           const returnMessage = error.error || "INTERNAL_SERVER_ERROR";

//           return res.status(returnStatus).json({ error: returnMessage, type: error.type || "SYSTEM CRASH BOUNDARY" });
//      } finally {
//           // Explicit cleanup protocol to release thread connections
//           await session.endSession();
//      }
// };

// const VerifyPaymentTransaction = async (req, res) => {
//      const { reference } = req.params
//      let failedRecord;
//      try {
//           if (!reference) {
//                logger.error("Invalid Request Parameters");
//                return res.status(400).json({ error: "Invalid Request Parmeters", type: "Verify Transaction" })
//           }

//           const verifyStatus = await axios.get(`https://api.paystack.co/transaction/verify/${reference}`,
//                {
//                     headers: {
//                          'Authorization': `Bearer ${config.paystack.secret_key}`,
//                          'Content-Type': 'application/json'
//                     }
//                }
//           )
//           console.log("Payment status: ", verifyStatus?.data)

//           const payStackResponse = verifyStatus?.data
//           if (!payStackResponse.status) {
//                logger.error(`Error: Verifying request Failed `)
//                throw new Error(payStackResponse.message || 'Paystack Communication Failed')
//           }

//           // If the payment was not successful, initiate a refund and log the failed registration
//           if (payStackResponse?.data?.status !== "success" && payStackResponse?.data?.gateway_response !== "Successful") {
//                const failedPayment = await ProcessFailedCharge(payStackResponse?.data);
//                return res.status(400).json({ success: false, status: payStackResponse?.data?.status, failedPayment });

//           }

//           const successfulPayment = await ProccessSuccessfulCharge(payStackResponse?.data)

//           return res.status(200).json({ success: successfulPayment?.success, status: payStackResponse?.data?.status })

//      }
//      catch (error) {
//           const err = error.response?.data || error.message
//           return res.status(500).json({ success: false, error: err })
//      }
// }

// module.exports = { PaystackWebHookController, InitializePaystackTransactionController, VerifyPaymentTransaction }

// const config = require("../config/index");
// const logger = require("../config/logger");
// const axios = require("axios");
// const mongoose = require("mongoose");
// const {
//   UserEventRegistrationModel,
// } = require("../models/userRegisteredEvents");
// const { EventCodeGenerator } = require("../utils/codeGenerator");
// const { EventAttendeeModel } = require("../models/eventsAttendees");
// const { EventModel } = require("../models/events");
// const { FailedRegistrationModel } = require("../models/failedRegistration");
// const { MembersCodeModel } = require("../models/membersCode");
// const { EventReservationModel } = require("../models/eventReservation");
// const emailQueue = require("./emailingService");
// const eventRegistrationEmail = require("../utils/eventRegistrationMailTemplate");
// const { PaymentIntentModel } = require("../models/paymentIntent");

// const InitializeTransaction = async (
//   email,
//   amount,
//   reference,
//   userId,
//   eventId,
//   amountOfPeople,
//   fullName,
//   eventTitle,
//   eventDate,
//   eventLocation,
//   eventTime,
// ) => {
//   try {
//     const transactionPayload = {
//       email: email,
//       amount: Number(amount) * 100,
//       reference: reference,
//       metadata: {
//         userId: userId,
//         eventId: eventId,
//         amountOfPeople: amountOfPeople,
//         email: email,
//         fullName: fullName,
//         eventTitle: eventTitle,
//         eventDate: eventDate,
//         eventLocation: eventLocation,
//         eventTime: eventTime,
//       },
//       callback_url:
//         config.paystack.callbackUrl ||
//         `${config.client.domain}/dashboard/events/${eventId}`,
//     };

//     const response = await axios.post(
//       "https://api.paystack.co/transaction/initialize",
//       transactionPayload,
//       {
//         headers: {
//           Authorization: `Bearer ${config.paystack.secret_key}`,
//           "Content-Type": "application/json",
//         },
//       },
//     );
//     logger.info(`Paystack Initalized Successfully`);
//     return await response.data;
//   } catch (err) {
//     logger.error(`Paystack Initialization Failed ${err}`);
//     throw err;
//   }
// };

// const InitiatePaystackRefund = async (reference, amountInKobo) => {
//   try {
//     const response = await axios.post(
//       `https://api.paystack.co/refund`,
//       { transaction: reference, amount: amountInKobo },
//       {
//         headers: {
//           Authorization: `Bearer ${config.paystack.secret_key}`,
//           "Content-Type": "application/json",
//         },
//       },
//     );

//     const payStackResponse = response.data;
//     if (!payStackResponse.status) {
//       logger.error(`Error: Refunding request Failed `);
//       throw new Error(
//         payStackResponse.message || "Paystack Communication Failed",
//       );
//     }

//     logger.info(`Paystack Refund Request Initiated Successfully`);
//     return {
//       success: true,
//       paystackRefundId: payStackResponse.data.id,
//       refundStatus: payStackResponse.data.status,
//     };
//   } catch (error) {
//     const errMessage = error.response?.data?.message || error.message;
//     logger.error(
//       `Paystack Refund Service Error for reference ${reference}: ${errMessage}`,
//     );
//     return { success: false, error: errMessage };
//   }
// };

// const ProccessSuccessfulCharge = async (payload) => {
//   const { reference, channel, paid_at, amount, currency, status } =
//     payload || {};

//   if (!reference) {
//     return { success: false, reason: "NO_REFERENCE" };
//   }
//   if (status && status !== "success") {
//     return { success: false, reason: "NOT_SUCCESSFUL" };
//   }

//   const intent = await PaymentIntentModel.findOne({ reference }).lean();
//   if (!intent) {
//     logger.error(
//       `[payment] charge.success for UNKNOWN reference ${reference} (not created by this app). Ignored.`,
//     );
//     return { success: false, reason: "UNKNOWN_REFERENCE" };
//   }

//   const paidAmountKobo = Number(amount);
//   const paidCurrency = (currency || "NGN").toUpperCase();
//   const expectedCurrency = (intent.currency || "NGN").toUpperCase();

//   // Validate exact amount in kobo and currency
//   if (
//     !Number.isFinite(paidAmountKobo) ||
//     paidAmountKobo !== intent.expectedAmountKobo ||
//     paidCurrency !== expectedCurrency
//   ) {
//     await PaymentIntentModel.updateOne(
//       { reference, status: { $in: ["initialized", "failed"] } },
//       { $set: { status: "amount_mismatch" } },
//     );
//     await recordFailedRegistration({
//       intent,
//       amountKobo: Number.isFinite(paidAmountKobo) ? paidAmountKobo : 0,
//       reason: `Amount mismatch: paid ${amount} ${paidCurrency}, expected ${intent.expectedAmountKobo} ${expectedCurrency}`,
//     });
//     return { success: false, reason: "AMOUNT_MISMATCH", refundRequired: true };
//   }

//   const { userId, eventId, amountOfPeople } = intent;
//   const headCount = Number.parseInt(amountOfPeople, 10);

//   if (!userId || !eventId || !Number.isInteger(headCount) || headCount < 1) {
//     logger.error(
//       `[payment] Corrupted PaymentIntent data for reference ${reference}`,
//       { userId, eventId, amountOfPeople },
//     );
//     return { success: false, reason: "INVALID_INTENT_DATA" };
//   }

//   const paymentTimestamp = paid_at ? new Date(paid_at) : new Date();
//   let outcome = { success: false, reason: "TRANSACTION_ABORTED" };

//   const runTransaction = async () => {
//     const session = await mongoose.startSession();
//     try {
//       await session.withTransaction(async () => {
//         // Reset on every automatic transient retry
//         outcome = { success: false, reason: "TRANSACTION_ABORTED" };

//         // 1. Atomically claim the payment intent
//         const claimed = await PaymentIntentModel.findOneAndUpdate(
//           { reference, status: { $in: ["initialized", "failed"] } },
//           { $set: { status: "paid", paidAt: paymentTimestamp } },
//           { session, returnDocument: "after" },
//         ).lean();

//         if (!claimed) {
//           const cur = await PaymentIntentModel.findOne({ reference })
//             .session(session)
//             .lean();
//           if (cur?.status === "paid") {
//             outcome = { success: true, reason: "ALREADY_PROCESSED" };
//           } else if (
//             cur?.status === "oversold" ||
//             cur?.status === "duplicate_paid"
//           ) {
//             outcome = {
//               success: false,
//               reason: cur.status.toUpperCase(),
//               refundRequired: true,
//             };
//           } else {
//             outcome = {
//               success: false,
//               reason: `INTENT_${cur ? cur.status.toUpperCase() : "MISSING"}`,
//             };
//           }
//           return;
//         }

//         // 2. Check if user already registered for this event via another payment reference
//         const alreadyRegistered = await UserEventRegistrationModel.exists({
//           user: userId,
//           events: { $elemMatch: { eventId } },
//         }).session(session);

//         if (alreadyRegistered) {
//           await PaymentIntentModel.updateOne(
//             { reference },
//             { $set: { status: "duplicate_paid" } },
//             { session },
//           );
//           await recordFailedRegistration(
//             {
//               intent,
//               amountKobo: paidAmountKobo,
//               reason: "Paid but already registered (duplicate payment)",
//             },
//             { session },
//           );
//           outcome = {
//             success: false,
//             reason: "ALREADY_REGISTERED",
//             refundRequired: true,
//           };
//           return;
//         }

//         // 3. Validate event existence & atomically reserve capacity
//         const eventDoc = await EventModel.findById(eventId)
//           .select("eventCapacity")
//           .session(session)
//           .lean();

//         if (!eventDoc) {
//           await PaymentIntentModel.updateOne(
//             { reference },
//             { $set: { status: "event_not_found" } },
//             { session },
//           );
//           await recordFailedRegistration(
//             {
//               intent,
//               amountKobo: paidAmountKobo,
//               reason: "Event not found during registration",
//             },
//             { session },
//           );
//           outcome = {
//             success: false,
//             reason: "EVENT_NOT_FOUND",
//             refundRequired: true,
//           };
//           return;
//         }

//         // Supports both capped events (including capacity === 0) and unlimited events (null/undefined)
//         const capacityFilter =
//           eventDoc.eventCapacity != null
//             ? {
//                 _id: eventId,
//                 $or: [
//                   { registeredCount: { $exists: false } },
//                   {
//                     registeredCount: {
//                       $lte: eventDoc.eventCapacity - headCount,
//                     },
//                   },
//                 ],
//               }
//             : { _id: eventId };

//         const roomReserved = await EventModel.findOneAndUpdate(
//           capacityFilter,
//           { $inc: { registeredCount: headCount } },
//           { session, returnDocument: "after" },
//         )
//           .select("_id")
//           .lean();

//         if (!roomReserved) {
//           await PaymentIntentModel.updateOne(
//             { reference },
//             { $set: { status: "oversold" } },
//             { session },
//           );
//           await recordFailedRegistration(
//             {
//               intent,
//               amountKobo: paidAmountKobo,
//               reason: "EVENT_SOLD_OUT",
//             },
//             { session },
//           );
//           outcome = {
//             success: false,
//             reason: "EVENT_SOLD_OUT",
//             refundRequired: true,
//           };
//           return;
//         }

//         // 4. Generate codes and commit registration records
//         const codes = EventCodeGenerator(headCount);
//         const payersCode = codes[0];

//         await UserEventRegistrationModel.updateOne(
//           { user: userId },
//           {
//             $push: {
//               events: {
//                 eventId,
//                 registrationStatus: true,
//                 paymentOption: headCount === 1 ? "single" : "multiple",
//                 registrationCode: payersCode,
//                 amountOfPeople: String(headCount),
//                 reference,
//                 modeOfPayment: channel,
//                 paymentTime: paymentTimestamp,
//               },
//             },
//           },
//           { session, upsert: true },
//         );

//         await EventAttendeeModel.updateOne(
//           { eventId },
//           { $push: { attendees: { user: userId, code: payersCode } } },
//           { session, upsert: true },
//         );

//         await EventReservationModel.deleteMany({ eventId, userId }).session(
//           session,
//         );

//         if (headCount > 1) {
//           await MembersCodeModel.updateOne(
//             { payerId: userId, eventId },
//             {
//               $setOnInsert: {
//                 codes: codes.slice(1).map((code) => ({
//                   code,
//                   status: "Not Used",
//                   user: null,
//                   usageTime: null,
//                 })),
//               },
//             },
//             { session, upsert: true },
//           );
//         }

//         outcome = {
//           success: true,
//           reason: "REGISTRATION_SUCCESSFUL",
//           headCount,
//         };
//       });
//     } finally {
//       await session.endSession();
//     }
//   };

//   // Retry loop for concurrent upsert unique-index races (E11000)
//   for (let attempt = 0; ; attempt += 1) {
//     try {
//       await runTransaction();
//       break;
//     } catch (err) {
//       if (err?.code === 11000 && attempt < 2) {
//         continue;
//       }
//       logger.error(
//         `[payment] transaction failed for ${reference}: ${err.message}`,
//         { stack: err.stack },
//       );
//       throw err;
//     }
//   }

//   if (!outcome.success) {
//     return outcome;
//   }

//   // ---- Post-commit non-blocking side effects (cannot roll back registration) ----
//   if (outcome.reason === "REGISTRATION_SUCCESSFUL") {
//     try {
//       const [user, event] = await Promise.all([
//         UserModel.findById(userId).select("fullName email").lean(),
//         EventModel.findById(eventId)
//           .select("eventTitle eventDate eventTime eventLocation eventType")
//           .lean(),
//       ]);

//       if (user && event) {
//         await emailQueue.push({
//           to: user.email,
//           subject: `You're registered: ${event.eventTitle}`,
//           html: eventRegistrationEmail({
//             fullName: user.fullName,
//             eventTitle: event.eventTitle,
//             eventDate: event.eventDate
//               ? new Date(event.eventDate).toDateString()
//               : "",
//             eventTime: event.eventTime,
//             eventLocation: event.eventLocation,
//             dashboardUrl: `${config.client.domain}/dashboard/events`,
//           }),
//         });
//       }
//     } catch (e) {
//       logger.error(
//         `[payment] confirmation email failed for ${reference}: ${e?.message}`,
//       );
//     }
//   }

//   try {
//     outcome.family = await ensureFamilyForRegistration({
//       eventId,
//       userId,
//       source: "payment",
//       reference,
//     });
//   } catch (e) {
//     logger.error(
//       `[payment] ensureFamilyForRegistration failed for ${reference}: ${e?.message}`,
//     );
//   }

//   return outcome;
// };

// // Keep legacy export name alias if other files still import the old spelling

// // const ProccessSuccessfulCharge = async (payload) => {
// //   const { reference, metadata, channel, paid_at, amount } = payload;
// //   const {
// //     userId,
// //     eventId,
// //     amountOfPeople,
// //     email,
// //     fullName,
// //     eventTitle,
// //     eventDate,
// //     eventLocation,
// //     eventTime,
// //   } = metadata;
// //   const headCounts = parseInt(amountOfPeople, 10);
// //   let membersCodePayLoad;

// //   const session = await mongoose.startSession();

// //   try {
// //     // Wrap EVERYTHING in a managed transaction block
// //     const EventRegistrationLogic = await session.withTransaction(async () => {
// //       // Check If User has registered aleady
// //       const existingRegistration = await UserEventRegistrationModel.findOne({
// //         user: userId,
// //         events: { $elemMatch: { eventId: eventId } },
// //       })
// //         .session(session)
// //         .lean();

// //       if (existingRegistration) {
// //         logger.info(
// //           `User ${userId} has already registered for Event ${eventId}. Skipping registration.`,
// //         );
// //         return { success: true, reason: "ALREADY_REGISTERED" };
// //       }
// //       // 4. BUSINESS ARTIFACT GENERATION
// //       const eventRegistrationCode = EventCodeGenerator(headCounts);
// //       const payersRegistrationCode = eventRegistrationCode[0];

// //       const eventRecord = {
// //         eventId: eventId,
// //         registrationStatus: true,
// //         paymentOption: headCounts === 1 ? "single" : "multiple",
// //         registrationCode: payersRegistrationCode,
// //         amountOfPeople: String(amountOfPeople),
// //         reference: reference,
// //         modeOfPayment: channel,
// //         paymentTime: paid_at,
// //       };

// //       if (headCounts > 1) {
// //         const remainingCodes = eventRegistrationCode.slice(1);
// //         membersCodePayLoad = {
// //           payerId: userId,
// //           eventId: eventId,
// //           codes: remainingCodes.map((code) => ({
// //             code,
// //             status: "Not Used",
// //             user: null,
// //             usageTime: null,
// //           })),
// //         };
// //       }

// //       // 5. ATOMIC WRITES COORDINATION
// //       const writeOptions = [
// //         UserEventRegistrationModel.findOneAndUpdate(
// //           { user: userId },
// //           { $push: { events: eventRecord } },
// //           { session, upsert: true, returnDocument: "after" },
// //         ),
// //         EventAttendeeModel.findOneAndUpdate(
// //           { eventId: eventId },
// //           {
// //             $push: {
// //               attendees: { user: userId, code: payersRegistrationCode },
// //             },
// //           },
// //           { session, upsert: true, returnDocument: "after" },
// //         ),
// //         EventModel.findByIdAndUpdate(
// //           eventId,
// //           { $inc: { registeredCount: headCounts } },
// //           { session, returnDocument: "after" },
// //         ),
// //         EventReservationModel.deleteOne({
// //           eventId: eventId,
// //           userId: userId,
// //         }).session(session), // Clean up any existing reservation holds for this user and event
// //       ];

// //       if (membersCodePayLoad) {
// //         writeOptions.push(
// //           MembersCodeModel.findOneAndUpdate(
// //             { payerId: userId, eventId: eventId },
// //             { $setOnInsert: membersCodePayLoad },
// //             { session, upsert: true, returnDocument: "after" },
// //           ),
// //         );
// //       }

// //       await Promise.all(writeOptions);
// //       await emailQueue.push({
// //         to: email,
// //         subject: `You're registered: ${eventTitle}`,
// //         html: eventRegistrationEmail({
// //           fullName,
// //           eventTitle,
// //           eventDate,
// //           eventTime,
// //           eventLocation,
// //         }),
// //       });
// //       return { success: true, reason: "REGISTRATION_SUCCESSFUL" };
// //     });
// //   } catch (err) {
// //     logger.error(`Critical Registration Pipeline Failure: ${err.message}`);
// //     throw err;
// //   } finally {
// //     await session.endSession();
// //   }
// // };

// const ProcessFailedCharge = async (payStackResponse) => {
//   const { reference, metadata, amount, status, gateway_response } =
//     payStackResponse || {};
//   const { userId, eventId } = metadata;

//   // 1. Validate incoming Paystack status early (Guard Clause)
//   if (status === "success" || gateway_response === "Successful") {
//     return { success: true, reason: "PAYMENT_SUCCESSFUL" };
//   }

//   const session = await mongoose.startSession();

//   try {
//     let result;

//     // Use withTransaction for built-in, safe commit/abort handling
//     await session.withTransaction(async () => {
//       const amountPaid = amount || amount || 0;
//       const failureReason = gateway_response || "Unknown Reason";

//       // 2. Create the failed registration record first
//       const [failedRecord] = await FailedRegistrationModel.create(
//         [
//           {
//             userId,
//             eventId,
//             reference,
//             amountPaidInKobo: amountPaid,
//             reason: `Payment Failed: ${failureReason}`,
//             refundStatus: "Processing",
//           },
//         ],
//         { session },
//       );

//       // 3. Initiate the refund sequentially
//       const refundResponse = await InitiatePaystackRefund(
//         reference,
//         amountPaid,
//       );

//       // 4. Update the record with the refund outcome
//       await FailedRegistrationModel.findByIdAndUpdate(
//         failedRecord._id,
//         {
//           refundStatus: refundResponse?.success ? "Refunded" : "Failed",
//           paystackRefundId: refundResponse?.paystackRefundId || null,
//           refunded: refundResponse?.success ? new Date() : null,
//         },
//         { session, returnDocument: "after" },
//       );

//       result = { success: false, reason: "PAYMENT_FAILED" };
//     });

//     return result;
//   } catch (error) {
//     logger.error("Error Processing Failed Charge: ", error);
//     return {
//       success: false,
//       reason: "INTERNAL_SERVER_ERROR",
//       error: error.message,
//     };
//   } finally {
//     // Always clean up and close the session
//     await session.endSession();
//   }
// };

// module.exports = {
//   InitializeTransaction,
//   ProccessSuccessfulCharge,
//   ProcessFailedCharge,
//   InitiatePaystackRefund,
// };
