const config = require('../config/index');
const logger = require('../config/logger');
const axios = require('axios');
const mongoose = require('mongoose');
const { UserEventRegistrationModel } = require('../models/userRegisteredEvents');
const { EventCodeGenerator } = require('../utils/codeGenerator');
const { EventAttendeeModel } = require('../models/eventsAttendees');
const { EventModel } = require('../models/events');
const { UserModel } = require('../models/users');
const { FailedRegistrationModel } = require('../models/failedRegistration');
const { MembersCodeModel } = require('../models/membersCode');
const { EventReservationModel } = require('../models/eventReservation');
const { PaymentIntentModel } = require('../models/paymentIntent');
const emailQueue = require('./emailingService');
const eventRegistrationEmail = require('../utils/eventRegistrationMailTemplate');
const { HttpError } = require('../utils/httpError');
const { ensureFamilyForRegistration } = require('./familyAllocator');
const { ensureHostelForRegistration } = require('./hostelAllocator');

const PAYSTACK = 'https://api.paystack.co';
const paystackHeaders = () => ({ Authorization: `Bearer ${config.paystack.secret_key}`, 'Content-Type': 'application/json' });
const MAX_PEOPLE_PER_PAYMENT = Number(process.env.MAX_PEOPLE_PER_PAYMENT || 20);
// Off by default: an automatic refund is money leaving the account. Turn on only after testing against Paystack.
const AUTO_REFUND = process.env.AUTO_REFUND_ON_FAILURE === 'true';

/**
 * THE PRICING RULE. The server, not the browser, decides what a payment must be.
 * ASSUMPTION: price = eventPrice (naira, stored as a String on the event) x number of people.
 * If you have group discounts or fees, change it HERE and nowhere else: initialisation stores this number
 * and confirmation compares Paystack's amount to it.
 */
function computeExpectedAmountKobo(event, headCount) {
  const price = Number(String(event.eventPrice ?? '').replace(/[,\s₦]/g, ''));
  if (!Number.isFinite(price) || price <= 0) return null;
  return Math.round(price * 100) * headCount;
}

/**
 * Step 1 of paying. One transaction that: validates, takes a REAL lock, checks seats, holds them and records the intent.
 * Returns what the controller needs to call Paystack. Throws HttpError for every business refusal.
 */
async function reserveAndRecordIntent({ uniqueId, eventId, headCount, reference, clientAmountNaira }) {
  if (!Number.isInteger(headCount) || headCount < 1 || headCount > MAX_PEOPLE_PER_PAYMENT) {
    throw new HttpError(400, 'INVALID_HEADCOUNT', { max: MAX_PEOPLE_PER_PAYMENT });
  }
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const user = await UserModel.findOne({ uniqueID: uniqueId }).select('_id fullName email').session(session).lean();
      if (!user) throw new HttpError(404, 'USER_NOT_FOUND');

      const already = await UserEventRegistrationModel.findOne({ user: user._id, events: { $elemMatch: { eventId } } }).session(session).lean();
      if (already) throw new HttpError(409, 'USER_ALREADY_REGISTERED');

      // REAL serialisation point. $inc on a field that exists in the schema is an actual write, so two concurrent
      // initialisations for the same event conflict here and one is retried by withTransaction.
      // (The previous `$set: { updatedAt }` was silently dropped by Mongoose strict mode, so no lock was ever taken.)
      const event = await EventModel.findOneAndUpdate({ _id: eventId }, { $inc: { reservationLock: 1 } }, { session, returnDocument: 'after' })
        .select('eventCapacity registeredCount eventType eventPrice eventTitle eventDate eventTime eventLocation').lean();
      if (!event) throw new HttpError(404, 'EVENT_NOT_FOUND');
      if (event.eventType !== 'Paid') throw new HttpError(400, 'EVENT_IS_FREE');

      const expectedAmountKobo = computeExpectedAmountKobo(event, headCount);
      if (expectedAmountKobo === null) throw new HttpError(500, 'EVENT_PRICE_INVALID');
      if (clientAmountNaira !== undefined && clientAmountNaira !== null && Math.round(Number(clientAmountNaira) * 100) !== expectedAmountKobo) {
        throw new HttpError(400, 'PRICE_MISMATCH', { expectedAmount: expectedAmountKobo / 100 });
      }

      // A retry replaces the user's previous hold instead of locking them out until it expires.
      // The old intent is only marked 'failed' as a guess: a late success on it is still honoured (see ProccessSuccessfulCharge).
      const old = await EventReservationModel.find({ eventId, userId: user._id }).session(session).lean();
      if (old.length) {
        await EventReservationModel.deleteMany({ eventId, userId: user._id }).session(session);
        await PaymentIntentModel.updateMany({ reference: { $in: old.map((o) => o.reference) }, status: 'initialized' }, { $set: { status: 'failed' } }, { session });
      }

      const agg = await EventReservationModel.aggregate([
        { $match: { eventId: new mongoose.Types.ObjectId(eventId) } },
        { $group: { _id: '$eventId', totalReserved: { $sum: '$amountOfPeople' } } },
      ]).session(session);
      const totalReserved = agg.length ? agg[0].totalReserved : 0;
      const available = event.eventCapacity - (event.registeredCount + totalReserved);
      if (headCount > available) throw new HttpError(400, 'NOT_ENOUGH_SEATS_AVAILABLE', { available: Math.max(0, available) });

      await EventReservationModel.create([{ eventId, userId: user._id, reference, amountOfPeople: headCount }], { session });
      await PaymentIntentModel.create([{ reference, userId: user._id, eventId, amountOfPeople: headCount, expectedAmountKobo }], { session });

      result = { user, event, expectedAmountKobo };
    });
  } finally {
    await session.endSession();
  }
  return result;
}

/** Undo step 1 if Paystack could not be reached, so the person is not locked out of retrying. Best effort. */
async function releaseReservationByReference(reference) {
  await EventReservationModel.deleteOne({ reference }).catch((e) => logger.error(`[payment] release reservation ${reference}: ${e.message}`));
  await PaymentIntentModel.updateOne({ reference, status: 'initialized' }, { $set: { status: 'failed' } }).catch(() => {});
}

/** Step 2: Paystack. Amount is the SERVER's amount in kobo; the email is the account's own email, not whatever the browser sent. */
const InitializeTransaction = async ({ email, amountKobo, reference, userId, eventId, amountOfPeople, fullName, eventTitle }) => {
  try {
    const payload = {
      email,
      amount: amountKobo,
      reference,
      metadata: { userId: String(userId), eventId: String(eventId), amountOfPeople, fullName, eventTitle },
      callback_url: config.paystack.callbackUrl || `${config.client.domain}/dashboard/events/${eventId}`,
    };
    const response = await axios.post(`${PAYSTACK}/transaction/initialize`, payload, { headers: paystackHeaders(), timeout: 15000 });
    logger.info('Paystack Initialized Successfully');
    return response.data;
  } catch (err) {
    logger.error(`Paystack Initialization Failed ${err.response?.data?.message || err.message}`);
    throw err;
  }
};

const InitiatePaystackRefund = async (reference, amountInKobo) => {
  try {
    const response = await axios.post(`${PAYSTACK}/refund`, { transaction: reference, amount: amountInKobo }, { headers: paystackHeaders(), timeout: 15000 });
    const body = response.data;
    if (!body.status) throw new Error(body.message || 'Paystack Communication Failed');
    logger.info('Paystack Refund Request Initiated Successfully');
    return { success: true, paystackRefundId: body.data.id, refundStatus: body.data.status };
  } catch (error) {
    const errMessage = error.response?.data?.message || error.message;
    logger.error(`Paystack Refund Service Error for reference ${reference}: ${errMessage}`);
    return { success: false, error: errMessage };
  }
};

/** Records money we took but could not honour, and (only if AUTO_REFUND is on) asks Paystack to return it. Runs OUTSIDE any DB transaction. */
async function recordFailedRegistration({ intent, amountKobo, reason }) {
  logger.error(`[REFUND REQUIRED] reference=${intent.reference} user=${intent.userId} event=${intent.eventId} amount=${amountKobo} reason=${reason}`);
  await FailedRegistrationModel.updateOne(
    { reference: intent.reference },
    { $setOnInsert: { userId: intent.userId, eventId: intent.eventId, reference: intent.reference, amountPaidInKobo: amountKobo, reason, refundStatus: 'Pending Refund' } },
    { upsert: true }
  );
  if (!AUTO_REFUND) return;
  const refund = await InitiatePaystackRefund(intent.reference, amountKobo);
  await FailedRegistrationModel.updateOne(
    { reference: intent.reference },
    { $set: { refundStatus: refund.success ? 'Processing' : 'Failed', paystackRefundId: refund.paystackRefundId || null } }
  );
}

/**
 * Called by BOTH the Paystack webhook and the frontend's verify-payment call, often within milliseconds of each other.
 * Safe to call any number of times, concurrently, for the same reference:
 *   - amount and headcount come from the server-side PaymentIntent, never from Paystack metadata or the browser
 *   - the intent flip (initialized -> paid) is the first write of the transaction, so duplicates conflict and are retried
 *   - all writes in the transaction are SEQUENTIAL (parallel operations on one session are not supported by MongoDB)
 *   - nothing slow or external (email, refunds, family allocation) happens inside the transaction
 * Returns { success, reason, ... }. Throws only for infrastructure failure, so the webhook can answer 5xx and Paystack retries.
 */
const ProccessSuccessfulCharge = async (payload) => {
  const { reference, channel, paid_at, amount, currency, status } = payload || {};
  if (!reference) return { success: false, reason: 'NO_REFERENCE' };
  if (status && status !== 'success') return { success: false, reason: 'NOT_SUCCESSFUL' };

  const intent = await PaymentIntentModel.findOne({ reference }).lean();
  if (!intent) {
    logger.error(`[payment] charge.success for UNKNOWN reference ${reference} (not created by this app). Ignored.`);
    return { success: false, reason: 'UNKNOWN_REFERENCE' };
  }

  if (Number(amount) !== intent.expectedAmountKobo || (currency || 'NGN') !== (intent.currency || 'NGN')) {
    await PaymentIntentModel.updateOne({ reference, status: { $in: ['initialized', 'failed'] } }, { $set: { status: 'amount_mismatch' } });
    await recordFailedRegistration({ intent, amountKobo: Number(amount) || 0, reason: `Amount mismatch: paid ${amount} ${currency}, expected ${intent.expectedAmountKobo} ${intent.currency}` });
    return { success: false, reason: 'AMOUNT_MISMATCH' };
  }

  const { userId, eventId, amountOfPeople: headCount } = intent;
  let outcome = null;

  const runTransaction = async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        outcome = null; // withTransaction can run this callback again after a transient error
        const claimed = await PaymentIntentModel.findOneAndUpdate(
          { reference, status: { $in: ['initialized', 'failed'] } }, // 'failed' was only our guess when the user retried; real money wins
          { $set: { status: 'paid', paidAt: new Date() } },
          { session, returnDocument: 'after' }
        ).lean();
        if (!claimed) {
          const cur = await PaymentIntentModel.findOne({ reference }).session(session).lean();
          outcome = cur && cur.status === 'paid' ? { success: true, reason: 'ALREADY_PROCESSED' } : { success: false, reason: `INTENT_${cur ? cur.status : 'MISSING'}` };
          return;
        }

        const already = await UserEventRegistrationModel.findOne({ user: userId, events: { $elemMatch: { eventId } } }).session(session).lean();
        if (already) { outcome = { success: true, reason: 'ALREADY_REGISTERED', refundRequired: true }; return; } // paid twice

        // Capacity guard. The increment only happens if there is still room, atomically on the event document.
        const cap = await EventModel.findById(eventId).select('eventCapacity').session(session).lean();
        const room = cap && await EventModel.findOneAndUpdate(
          { _id: eventId, registeredCount: { $lte: cap.eventCapacity - headCount } },
          { $inc: { registeredCount: headCount } },
          { session, returnDocument: 'after' }
        ).select('_id').lean();
        if (!room) {
          const exists = !!cap;
          await PaymentIntentModel.updateOne({ reference }, { $set: { status: 'oversold' } }, { session });
          outcome = { success: false, reason: exists ? 'EVENT_SOLD_OUT' : 'EVENT_NOT_FOUND', refundRequired: true };
          return;
        }

        const codes = EventCodeGenerator(headCount);
        const payersCode = codes[0];
        await UserEventRegistrationModel.updateOne(
          { user: userId },
          { $push: { events: { eventId, registrationStatus: true, paymentOption: headCount === 1 ? 'single' : 'multiple', registrationCode: payersCode, amountOfPeople: String(headCount), reference, modeOfPayment: channel, paymentTime: paid_at } } },
          { session, upsert: true }
        );
        await EventAttendeeModel.updateOne({ eventId }, { $push: { attendees: { user: userId, code: payersCode } } }, { session, upsert: true });
        await EventReservationModel.deleteMany({ eventId, userId }).session(session);
        if (headCount > 1) {
          await MembersCodeModel.updateOne(
            { payerId: userId, eventId },
            { $setOnInsert: { codes: codes.slice(1).map((code) => ({ code, status: 'Not Used', user: null, usageTime: null })) } },
            { session, upsert: true }
          );
        }
        outcome = { success: true, reason: 'REGISTRATION_SUCCESSFUL', headCount };
      });
    } finally {
      await session.endSession();
    }
  };

  // First-ever registrations upsert the shared per-user / per-event documents. Two of them racing hit the new unique
  // indexes; the loser simply runs again and finds the document there.
  for (let attempt = 0; ; attempt += 1) {
    try { await runTransaction(); break; }
    catch (err) { if (err && err.code === 11000 && attempt < 2) continue; logger.error(`[payment] transaction failed for ${reference}: ${err.message}`); throw err; }
  }

  if (outcome.refundRequired) {
    await recordFailedRegistration({ intent, amountKobo: Number(amount), reason: outcome.reason === 'ALREADY_REGISTERED' ? 'Paid but already registered (duplicate payment)' : outcome.reason });
    return outcome;
  }
  if (!outcome.success) return outcome;

  // ---- after commit: nothing below can undo the registration ------------------------------------------------------
  if (outcome.reason === 'REGISTRATION_SUCCESSFUL') {
    try {
      const [user, event] = await Promise.all([UserModel.findById(userId).select('fullName email').lean(), EventModel.findById(eventId).select('eventTitle eventDate eventTime eventLocation eventType').lean()]);
      if (user && event) {
        emailQueue.push({
          to: user.email,
          subject: `You're registered: ${event.eventTitle}`,
          html: eventRegistrationEmail({
            fullName: user.fullName, eventTitle: event.eventTitle,
            eventDate: event.eventDate ? new Date(event.eventDate).toDateString() : '', eventTime: event.eventTime, eventLocation: event.eventLocation,
            dashboardUrl: `${config.client.domain}/dashboard/events`,
          }),
        }).catch((e) => logger.error(`[payment] confirmation email failed for ${reference}: ${e?.message}`));
      }
    } catch (e) { logger.error(`[payment] could not queue confirmation email for ${reference}: ${e.message}`); }
  }
  // Idempotent and non-throwing. Also runs for ALREADY_* so a missed allocation heals on the next webhook/verify call.
  // outcome.family = await ensureFamilyForRegistration({ eventId, userId, source: 'payment', reference });
  outcome.hostel = await ensureHostelForRegistration({ eventId, userId, source: 'payment', reference });
  return outcome;
};

/**
 * Paystack reported failed / abandoned / reversed. Nothing was charged, so there is nothing to refund (the old code called
 * the refund API for these, which can only fail, and did so inside a DB transaction). We release the seat hold and mark the intent.
 */
const ProcessFailedCharge = async (paystackData) => {
  const { reference, status } = paystackData || {};
  if (!reference) return { success: false, reason: 'NO_REFERENCE' };
  await EventReservationModel.deleteOne({ reference });
  await PaymentIntentModel.updateOne({ reference, status: 'initialized' }, { $set: { status: 'failed' } });
  return { success: false, reason: 'PAYMENT_FAILED', status };
};

module.exports = {
  computeExpectedAmountKobo, reserveAndRecordIntent, releaseReservationByReference,
  InitializeTransaction, ProccessSuccessfulCharge, ProcessFailedCharge, InitiatePaystackRefund,
};



