const crypto = require('crypto');
const mongoose = require('mongoose');
const axios = require('axios');
const logger = require('../config/logger');
const config = require('../config/index');
const { VerifyPaystackSignature } = require('../utils/crypto');
const { HttpError } = require('../utils/httpError');
const { UserModel } = require('../models/users');
const { PaymentIntentModel } = require('../models/paymentIntent');
const {
  reserveAndRecordIntent, releaseReservationByReference, InitializeTransaction,
  ProccessSuccessfulCharge, ProcessFailedCharge,
} = require('../services/paymentService');

const REF_RE = /^[A-Za-z0-9_-]{8,64}$/;
const newReference = () => `DLWYC_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

const PaystackWebHookController = async (req, res) => {
  if (!Buffer.isBuffer(req.rawBody)) {
    logger.error('Webhook: raw body missing. Mount the webhook route BEFORE express.json(), or capture it with express.json({ verify }).');
    return res.status(500).json({ error: 'Server misconfigured' });
  }
  if (!VerifyPaystackSignature(req)) {
    logger.error('Security alert: Unauthorized Paystack webhook signature detected');
    return res.status(401).json({ error: 'Invalid Cryptographic Signature' });
  }
  const { event, data } = req.body || {};
  if (event !== 'charge.success') return res.status(200).json({ status: 'ignored' });
  try {
    const result = await ProccessSuccessfulCharge(data);
    return res.status(200).json({ status: 'ok', reason: result.reason });
  } catch (error) {
    logger.error(`Webhook processing failed for ${data?.reference}: ${error.message}`);
    return res.status(500).json({ error: 'Processing failed, please retry' });
  }
};

const InitializePaystackTransactionController = async (req, res) => {
  const uniqueId = req.user?.uniqueId;
  if (!uniqueId) return res.status(401).json({ error: 'Invalid User', type: 'Verify incoming user' });

  const { eventId, amountOfPeople, amount } = req.body || {};
  if (!eventId || !mongoose.isValidObjectId(eventId)) {
    return res.status(400).json({ error: 'Invalid Request Parameters', type: 'Initialize Transaction' });
  }
  // The browser may suggest a reference, but only in a safe format. Duplicates are rejected by the unique index.
  const reference = REF_RE.test(String(req.body.reference || '')) ? req.body.reference : newReference();
  const headCount = amountOfPeople === undefined ? 1 : Number(amountOfPeople);

  let reserved;
  try {
    // `amount` from the browser is NOT used to charge. It is only compared with the server's price to catch stale pages.
    reserved = await reserveAndRecordIntent({ uniqueId, eventId, headCount, reference, clientAmountNaira: amount });
  } catch (error) {
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.code, type: 'PAYMENT INITIALIZATION', ...error.extra });
    if (error && error.code === 11000) return res.status(409).json({ error: 'REFERENCE_ALREADY_USED', type: 'PAYMENT INITIALIZATION' });
    logger.error(`Initialize failed: ${error.message}`);
    return res.status(500).json({ error: 'INTERNAL_SERVER_ERROR', type: 'SYSTEM CRASH BOUNDARY' });
  }

  try {
    const { user, event, expectedAmountKobo } = reserved;
    const init = await InitializeTransaction({
      email: user.email, amountKobo: expectedAmountKobo, reference, userId: user._id,
      eventId, amountOfPeople: headCount, fullName: user.fullName, eventTitle: event.eventTitle,
    });
    return res.status(200).json({ data: init });
  } catch (error) {
    await releaseReservationByReference(reference); // do not leave the person locked out of retrying
    return res.status(502).json({ error: 'PAYMENT_PROVIDER_UNAVAILABLE', type: 'PAYMENT INITIALIZATION' });
  }
};

const VerifyPaymentTransaction = async (req, res) => {
  const { reference } = req.params;
  if (!reference || !REF_RE.test(reference)) return res.status(400).json({ error: 'Invalid Request Parameters', type: 'Verify Transaction' });
  try {
    // Only the person who started the payment may trigger its processing.
    const intent = await PaymentIntentModel.findOne({ reference }).lean();
    const me = await UserModel.findOne({ uniqueID: req.user?.uniqueId }).select('_id').lean();
    if (!intent) return res.status(404).json({ success: false, error: 'UNKNOWN_REFERENCE' });
    if (!me || String(me._id) !== String(intent.userId)) return res.status(403).json({ success: false, error: 'NOT_YOUR_PAYMENT' });

    const verify = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${config.paystack.secret_key}` }, timeout: 15000,
    });
    const body = verify.data;
    if (!body.status) throw new Error(body.message || 'Paystack Communication Failed');
    const data = body.data;
    if (data.status === 'success') {
      const r = await ProccessSuccessfulCharge(data);
      return res.status(200).json({ success: r.success, status: data.status, reason: r.reason, family: r.family });
    }
    if (['failed', 'abandoned', 'reversed'].includes(data.status)) {
      const r = await ProcessFailedCharge(data);
      return res.status(400).json({ success: false, status: data.status, reason: r.reason });
    }
    // pending / ongoing / processing / queued: the money may still arrive. Do NOT treat as failed.
    return res.status(202).json({ success: false, status: data.status, pending: true });
  } catch (error) {
    logger.error(`Verify failed for ${reference}: ${error.response?.data?.message || error.message}`);
    return res.status(502).json({ success: false, error: 'VERIFICATION_UNAVAILABLE' });
  }
};

module.exports = { PaystackWebHookController, InitializePaystackTransactionController, VerifyPaymentTransaction };



