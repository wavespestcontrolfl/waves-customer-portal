/**
 * Waves Admin iPhone alert sounds: one sound per alert type.
 *
 * Maps a notification trigger key to the name of a sound file. The files ship
 * in the Waves Admin app bundle (ios/WavesPay/Resources/Sounds). The push
 * builders send the name as aps.sound; iOS plays its default sound when the
 * named file is missing from the app (an older app version), so the names are
 * safe to send before the app update reaches a phone.
 *
 * A trigger that is not listed sends no sound, and apns.js falls back to the
 * default sound. The admin's own Sound switch (notification_preferences
 * .sound_enabled) still wins: the builders ask for a sound only when it is on.
 */
const ALERT_SOUNDS = Object.freeze({
  sms_reply: 'waves-text.caf',
  portal_ask: 'waves-text.caf',
  appointment_reschedule_intent: 'waves-text.caf',
  customer_missed_call: 'waves-missed-call.caf',
  promise_chaser: 'waves-missed-call.caf',
  relay_hot_lead: 'waves-urgent.caf',
  relay_unbooked_call: 'waves-missed-call.caf',
  relay_reservice_filed: 'waves-lead.caf',
  sandy_transfer_no_context: 'waves-missed-call.caf',
  lead_call_reminder: 'waves-reminder.caf',
  live_call_upset: 'waves-urgent.caf',
  twilio_failure: 'waves-urgent.caf',
  live_call_next_step: 'waves-reminder.caf',
  reservice_self_booked: 'waves-lead.caf',
  job_interview_booked: 'waves-reminder.caf',
  customer_voicemail_callback: 'waves-voicemail.caf',
  new_lead: 'waves-lead.caf',
  new_lead_email: 'waves-lead.caf',
  new_lead_quote: 'waves-lead.caf',
  new_job_application: 'waves-lead.caf',
  bundle_quote_requested: 'waves-lead.caf',
  estimate_stuck: 'waves-reminder.caf',
  call_phone_yes: 'waves-win.caf',
  customer_email_received: 'waves-email.caf',
  estimate_email_accepted: 'waves-win.caf',
  estimate_accepted: 'waves-win.caf',
  one_tap_purchase_completed: 'waves-win.caf',
  job_applicant_reply: 'waves-email.caf',
  sms_operational_followup: 'waves-reminder.caf',
  call_commitment_overdue: 'waves-reminder.caf',
  estimate_call_today: 'waves-reminder.caf',
  open_visits_nudge: 'waves-reminder.caf',
  bids_undecided: 'waves-reminder.caf',
  broken_work: 'waves-reminder.caf',
  review_praise_card: 'waves-reminder.caf',
  lead_callback_reminder: 'waves-reminder.caf',
  payment_failed: 'waves-payment-problem.caf',
  dispute_opened: 'waves-payment-problem.caf',
  bill_payment_error: 'waves-payment-problem.caf',
  estimate_deposit_reconcile_needed: 'waves-payment-problem.caf',
  regulatory_email_alert: 'waves-reminder.caf',
  tech_alert_office: 'waves-route.caf',
});

// A field technician's own alerts (owner 2026-12-24). They are not registry triggers: each sender names its kind as the
// push's `techAlert`, and push-notifications.js adds the sound. The same event sounds the same in the office and in the
// field: a customer's text is always the Text sound.
const TECH_ALERT_SOUNDS = Object.freeze({
  tech_leave_now: 'waves-urgent.caf',
  tech_visit_assigned: 'waves-route.caf',
  tech_visit_unassigned: 'waves-route.caf',
  tech_visit_rescheduled: 'waves-route.caf',
  tech_visit_cancelled: 'waves-route.caf',
  tech_visit_later: 'waves-route.caf',
  tech_stop_added: 'waves-route.caf',
  tech_storm: 'waves-urgent.caf',
  tech_weather: 'waves-reminder.caf',
  tech_block: 'waves-reminder.caf',
  tech_line_call: 'waves-missed-call.caf',
  tech_line_voicemail: 'waves-voicemail.caf',
  tech_line_text: 'waves-text.caf',
  tech_customer_text: 'waves-text.caf',
  tech_photos: 'waves-text.caf',
  tech_treat_today: 'waves-win.caf',
  tech_watering: 'waves-reminder.caf',
  tech_office_message: 'waves-text.caf',
  tech_clock_in: 'waves-reminder.caf',
  tech_truck_clock: 'waves-reminder.caf',
  tech_last_stop: 'waves-reminder.caf',
  tech_evening: 'waves-reminder.caf',
  tech_wins: 'waves-win.caf',
  tech_recap: 'waves-win.caf',
});

function soundForTrigger(triggerKey) {
  return Object.prototype.hasOwnProperty.call(ALERT_SOUNDS, triggerKey) ? ALERT_SOUNDS[triggerKey] : null;
}

const soundForTechAlert = (kind) => (Object.prototype.hasOwnProperty.call(TECH_ALERT_SOUNDS, kind) ? TECH_ALERT_SOUNDS[kind] : null);

module.exports = { ALERT_SOUNDS, TECH_ALERT_SOUNDS, soundForTrigger, soundForTechAlert };
