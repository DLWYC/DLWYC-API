const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * The idempotency ledger AND the source of truth for "who is in which family".
 * The unique index on (eventId, userId) is what makes allocation safe to repeat:
 * webhook retries, verify-payment racing the webhook, and double clicks all collapse
 * into exactly one row, and every caller gets the same family back.
 */
const familyAssignmentSchema = new Schema(
  {
    eventId: { type: Schema.Types.ObjectId, ref: 'events', required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'user', required: true },
    familyId: { type: Schema.Types.ObjectId, ref: 'camp_family', required: true },
    familyName: { type: String, required: true },
    familyCode: { type: Number, required: true },
    archdeaconry: { type: String, default: '' },
    archKey: { type: String, required: true },
    ageBand: { type: String, default: 'unknown' },
    source: { type: String, enum: ['payment', 'code', 'free', 'backfill', 'lazy', 'admin', 'leader'], default: 'payment' },
    reference: { type: String, default: null }, // payment reference or member code, for audit
    relaxed: { type: Boolean, default: false }, // true when Rule 1 had to be relaxed for this person
    countsTowardCapacity: { type: Boolean, default: true }, // false for family leaders/asstLeaders so they do not take up a camper seat
    // Unique per allocation attempt. Lets crash-recovery tell "my insert landed" from "another caller's row in the same family".
    claimToken: { type: String, default: null },
  },
  { timestamps: true }
);

familyAssignmentSchema.index({ eventId: 1, userId: 1 }, { unique: true });
familyAssignmentSchema.index({ familyId: 1 });

const FamilyAssignmentModel = mongoose.model('family_assignment', familyAssignmentSchema);
module.exports = { FamilyAssignmentModel };
