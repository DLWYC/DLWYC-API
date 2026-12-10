const mongoose = require('mongoose');
const { Schema } = mongoose;

/** Failed/any member-code attempts per user+event, auto-expiring. Used to stop brute-forcing 5-digit codes. */
const codeAttemptSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, required: true },
  eventId: { type: Schema.Types.ObjectId, required: true },
  count: { type: Number, default: 0 },
  firstAt: { type: Date, default: Date.now },
});
codeAttemptSchema.index({ userId: 1, eventId: 1 }, { unique: true });
codeAttemptSchema.index({ firstAt: 1 }, { expireAfterSeconds: 900 });

const CodeAttemptModel = mongoose.model('code_attempt', codeAttemptSchema);
module.exports = { CodeAttemptModel };
