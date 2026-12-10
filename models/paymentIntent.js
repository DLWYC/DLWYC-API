const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * Written by the server when a payment is initialised. It records what the server decided the
 * payment should be (people, expected amount), so that confirmation never has to trust
 * client-supplied numbers, and gives each Paystack reference exactly one state machine.
 * Unlike EventReservation it has no TTL, so a late payment can still be matched and honoured.
 */
const paymentIntentSchema = new Schema(
  {
    reference: { type: String, required: true, unique: true },
    userId: { type: Schema.Types.ObjectId, ref: 'user', required: true },
    eventId: { type: Schema.Types.ObjectId, ref: 'events', required: true },
    amountOfPeople: { type: Number, required: true, min: 1 },
    expectedAmountKobo: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'NGN' },
    status: {
      type: String,
      enum: ['initialized', 'paid', 'failed', 'amount_mismatch', 'oversold'],
      default: 'initialized',
    },
    paidAt: { type: Date, default: null },
  },
  { timestamps: true }
);
paymentIntentSchema.index({ userId: 1, eventId: 1 });

const PaymentIntentModel = mongoose.model('payment_intent', paymentIntentSchema);
module.exports = { PaymentIntentModel };
