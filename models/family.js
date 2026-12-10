const mongoose = require("mongoose");
const { Schema } = mongoose;

/**
 * One document per (event, family). The 12 families are created per camp event
 * (see services/familyAllocator.js -> seedFamilies) so that a second event or next
 * year's camp starts from zero instead of inheriting old counters.
 *
 * Counters are only ever changed by the atomic, guarded updates in
 * services/familyAllocator.js. FamilyAssignment is the source of truth;
 * these counters are a cache that reconcile() can rebuild.
 *
 * Collection is 'camp_families' on purpose: the earlier global 'families' collection
 * (first allocator draft / commented-out leader schema) is left untouched.
 */
const familySchema = new Schema(
  {
    eventId: { type: Schema.Types.ObjectId, ref: "events", required: true },
    name: { type: String, required: true, trim: true },
    code: { type: Number, required: true, min: 1, max: 12 },
    color: { type: String, required: true },

    memberCount: { type: Number, default: 0, min: 0 },
    leader: { type: Schema.Types.ObjectId, ref: "user" },
    asstLeader: { type: Schema.Types.ObjectId, ref: "user" },
    archdeaconryCounts: { type: Map, of: Number, default: {} },

    ageBandCounts: {
      teens: { type: Number, default: 0 },
      university_age: { type: Number, default: 0 },
      young_professional: { type: Number, default: 0 },
      thirty_plus: { type: Number, default: 0 },
      unknown: { type: Number, default: 0 }, // age missing/non-numeric: placed, but not counted toward Rule 2
    },

    ruleRelaxations: [
      {
        userId: { type: Schema.Types.ObjectId, ref: "user" },
        archdeaconry: String,
        reason: String,
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true },
);

familySchema.index({ eventId: 1, code: 1 }, { unique: true });
familySchema.index({ eventId: 1, name: 1 }, { unique: true });

const FamilyModel = mongoose.model("camp_family", familySchema);
module.exports = { FamilyModel };
