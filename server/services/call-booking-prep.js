/**
 * The roach, flea or bed bug prep guide for a visit booked from a phone call, the Leads page or the
 * portal assistant, or on a quote staff accepted (owner 2027-01-01). The Schedule and the customer's
 * own accept run AppointmentTagger when they save a visit; these never did, so those customers got no
 * prep. Same guide, same once-only rules (appointment-tagger.js).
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

// Staff accepted a quote for the customer: prep for the visits already booked on it. A visit a call
// booked follows that call's own holds, and a slot still on hold is not a booking.
async function sendPrepForStaffAccept({ estimate, alreadyAccepted }) {
  if (alreadyAccepted || !estimate?.id) return;
  try {
    const visitIds = await db('scheduled_services')
      .where({ source_estimate_id: estimate.id })
      .whereNotNull('customer_id').whereNull('reservation_expires_at').whereNull('source_call_log_id')
      .orderBy('scheduled_date').pluck('id');
    for (const scheduledServiceId of visitIds) await sendCallBookingPrep({ scheduledServiceId });
  } catch (err) {
    logger.error(`[call-booking-prep] prep failed for accepted estimate ${estimate.id}: ${err.code || err.name || 'error'}`);
  }
}

module.exports = { sendPrepForStaffAccept, sendCallBookingPrep, sendPrepForCallPass, sendPrepForOfficeConfirm };
