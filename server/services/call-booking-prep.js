/**
 * The roach, flea or bed bug prep guide for a visit booked from a phone call (owner 2027-01-01).
 * The Schedule and quote routes run AppointmentTagger when they save a visit; the phone rails
 * never did, so those customers got no prep. Same guide, same once-only rules (appointment-tagger.js).
 */
const db = require('../models/db');
const logger = require('./logger');
const AppointmentTagger = require('./appointment-tagger');

const BEFORE_THE_VISIT = ['pending', 'confirmed'];

// An email heard on the call waits for the office to confirm its spelling (the first-touch hold in
// call-recording-processor.js). Unknown counts as waiting: the steps then go by text.
async function emailAwaitsReview(callLogId) {
  if (!callLogId) return false;
  const card = await db('triage_items')
    .where({ call_log_id: callLogId })
    .whereIn('status', ['open', 'in_progress'])
    .whereIn('reason_code', ['email_unverified', 'email_invalid'])
    .first('id')
    .catch(() => true);
  return Boolean(card);
}

// textTo: the number this booking may text. undefined = the customer's own; null = no text at all.
// The tagger drops the prep text, never the email, when that is not the customer's own number.
// emailHeld: the call pass holds the email itself, even when its review card could not be saved.
async function sendCallBookingPrep({ scheduledServiceId, textTo, emailHeld }) {
  try {
    // A call can be processed again once the technician is on the way: no prep then.
    const open = await db('scheduled_services')
      .where({ id: scheduledServiceId }).whereIn('status', BEFORE_THE_VISIT).whereNotNull('customer_id').first('source_call_log_id');
    if (!open) return;
    const holdEmail = emailHeld || await emailAwaitsReview(open.source_call_log_id);
    await AppointmentTagger.onServiceScheduled(scheduledServiceId, { prepOnly: true, textTo, holdEmail });
  } catch (err) {
    logger.error(`[call-booking-prep] prep failed for visit ${scheduledServiceId}: ${err.code || err.name || 'error'}`);
  }
}

// The call pass's own holds, the ones its confirmation obeys: nothing for a visit waiting on the
// office or an address, a Marin call, or a caller who asked for no contact; the email alone when
// texts are blocked.
async function sendPrepForCallPass({ scheduledServiceId, holds, textHolds, emailHeld, smsRecipient, stillOwnsClaim }) {
  if (!scheduledServiceId || holds.some(Boolean)) return;
  if (!(await stillOwnsClaim())) return;
  await sendCallBookingPrep({ scheduledServiceId, textTo: textHolds.some(Boolean) ? null : smsRecipient, emailHeld });
}

// The office confirmed a booking the call left pending. A technician's confirm at the door sends
// none; a visit opened up without an office confirm follows the call's own text clearance.
async function sendPrepForOfficeConfirm(scheduledServiceId, { skipCardRequest, suppressCardAskWithoutClearance } = {}) {
  if (skipCardRequest) return;
  let textTo;
  if (suppressCardAskWithoutClearance) {
    const row = await db('scheduled_services').where({ id: scheduledServiceId })
      .first('call_sms_cleared_at', 'call_sms_cleared_recipient').catch(() => null);
    if (!row?.call_sms_cleared_at) return;
    textTo = row.call_sms_cleared_recipient || undefined;
  }
  await sendCallBookingPrep({ scheduledServiceId, textTo });
}

module.exports = { sendCallBookingPrep, sendPrepForCallPass, sendPrepForOfficeConfirm };
