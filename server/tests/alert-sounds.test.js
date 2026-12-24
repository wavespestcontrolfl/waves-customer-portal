const fs = require('fs');
const path = require('path');
const { ALERT_SOUNDS, TECH_ALERT_SOUNDS, soundForTrigger, soundForTechAlert } = require('../services/alert-sounds');
const { TRIGGER_REGISTRY } = require('../services/notification-triggers');

describe('alert sounds map', () => {
  test('every value is a Waves .caf file name', () => {
    for (const file of Object.values(ALERT_SOUNDS)) expect(file).toMatch(/^waves-[a-z-]+\.caf$/);
  });

  test('every key is a real trigger', () => {
    for (const key of Object.keys(ALERT_SOUNDS)) expect(TRIGGER_REGISTRY[key]).toBeDefined();
  });

  test('soundForTrigger returns the file, or null for an unmapped or inherited key', () => {
    expect(soundForTrigger('new_lead')).toBe('waves-lead.caf');
    expect(soundForTrigger('service_report_delivery_failed')).toBeNull();
    expect(soundForTrigger('toString')).toBeNull();
    expect(soundForTrigger(undefined)).toBeNull();
  });

  test('the 8 AM count banner plays the soft reminder sound', () => {
    expect(soundForTrigger('waiting_summary')).toBe('waves-reminder.caf');
  });

  test('the owner open-visit nudge banner plays the soft reminder sound', () => {
    expect(soundForTrigger('open_visits_nudge')).toBe('waves-reminder.caf');
  });

  test('a new-lead email banner plays the New lead sound', () => {
    expect(soundForTrigger('new_lead_email')).toBe(soundForTrigger('new_lead'));
    expect(soundForTrigger('new_lead_email')).toBe('waves-lead.caf');
  });

  test('a website quote banner plays the New lead sound', () => {
    expect(soundForTrigger('new_lead_quote')).toBe(soundForTrigger('new_lead'));
    expect(soundForTrigger('new_lead_quote')).toBe('waves-lead.caf');
  });

  test('high-value customer call, reservice, reschedule, and applicant triggers carry custom sounds', () => {
    expect(soundForTrigger('relay_unbooked_call')).toBe('waves-missed-call.caf');
    expect(soundForTrigger('relay_reservice_filed')).toBe('waves-lead.caf');
    expect(soundForTrigger('sandy_transfer_no_context')).toBe('waves-missed-call.caf');
    expect(soundForTrigger('appointment_reschedule_intent')).toBe('waves-text.caf');
    expect(soundForTrigger('reservice_self_booked')).toBe('waves-lead.caf');
    expect(soundForTrigger('new_job_application')).toBe('waves-lead.caf');
    expect(soundForTrigger('job_applicant_reply')).toBe('waves-email.caf');
    expect(soundForTrigger('job_interview_booked')).toBe('waves-reminder.caf');
    expect(soundForTrigger('lead_callback_reminder')).toBe('waves-reminder.caf');
  });

  test('urgent, win and money alerts each have their own sound (owner 2026-12-24)', () => {
    for (const key of ['live_call_upset', 'relay_hot_lead', 'twilio_failure']) expect(soundForTrigger(key)).toBe('waves-urgent.caf');
    for (const key of ['estimate_email_accepted', 'one_tap_purchase_completed', 'call_phone_yes']) expect(soundForTrigger(key)).toBe('waves-win.caf');
    expect(soundForTrigger('estimate_deposit_reconcile_needed')).toBe('waves-payment-problem.caf');
  });

  test('a technician hears the same Text sound as the office, and visit changes the Route sound', () => {
    expect(soundForTechAlert('tech_line_text')).toBe(soundForTrigger('sms_reply'));
    for (const kind of ['assigned', 'unassigned', 'rescheduled', 'cancelled']) {
      expect(soundForTechAlert(`tech_visit_${kind}`)).toBe('waves-route.caf');
    }
    expect(soundForTechAlert('toString')).toBeNull();
  });

  // Every staff push that skips the trigger registry names its kind, so none falls back to the plain iPhone sound.
  test('every technician push names a kind with a sound', () => {
    const root = path.join(__dirname, '..', 'services');
    const senders = ['truck-end-apply', 'time-tracking-crons', 'tech-line', 'tech-line-call-alerts', 'visit-tech-relay', 'tech-open-visit-nudge', 'visit-prep-tech-alert',
      'truck-left-stop', 'schedule-block-reminders', 'tech-win-alerts', 'tech-visit-notifications', 'staff-chat', 'tech-scoreboard-v3-notifications',
      'onsite-assessment-treat-today', 'storm-watch', 'service-report/lawn-watering-tech-note'];
    const named = new Set();
    for (const name of senders) {
      const kinds = [...fs.readFileSync(path.join(root, `${name}.js`), 'utf8').matchAll(/'(tech_[a-z_]+)'(?=[,\s;})])/g)].map((m) => m[1]).filter((k) => TECH_ALERT_SOUNDS[k]);
      expect({ name, kinds: kinds.length > 0 }).toEqual({ name, kinds: true });
      kinds.forEach((k) => named.add(k));
    }
    const visitKinds = ['assigned', 'unassigned', 'rescheduled', 'cancelled'].map((k) => `tech_visit_${k}`);
    expect(Object.keys(TECH_ALERT_SOUNDS).filter((k) => !named.has(k) && !visitKinds.includes(k))).toEqual([]);
  });

  test('the map is frozen', () => {
    expect(Object.isFrozen(ALERT_SOUNDS)).toBe(true);
  });
});
