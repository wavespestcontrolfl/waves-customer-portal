/**
 * Catalog contract (docs/admin-notifications.md, owner 2026-10-29 "ok go", step D1): every
 * TRIGGER_REGISTRY type declares how it closes. A `rule` is either
 *   { area, severity, who, doneWhen, closedBy }  code exists that marks the type's rows done, or
 *   { area, severity, who, expiryDays }          only the retention sweep closes it.
 * Deterministic, filesystem only, no DB. Watch mode refuses nothing; this test is the gate.
 */
const fs = require('fs');
const path = require('path');

const { TRIGGER_REGISTRY } = require('../services/notification-triggers');
const { AREAS, SEVERITIES, WHO, DONE_WHEN } = require('../services/admin-alert-compose');

const REPO_ROOT = path.join(__dirname, '..', '..');
const entries = Object.entries(TRIGGER_REGISTRY);

// The 7 types that were `informational: true` before the rule existed (a fact, not work), plus waiting_summary
// (owner 2026-11-03): the 8 AM count banner, push only, no bell row, so it is a note, not work,
// plus open_visits_nudge (owner 2026-11-04): the owner's open-visit nudge banner, same reason,
// plus estimate_call_today (owner 2026-11-19): the 9 AM Call today count banner, push only, same reason.
const FYI_KEYS = [
  'job_application_withdrawn', 'job_interview_booked', 'job_complete', 'newsletter_proof_approved',
  'one_tap_purchase_completed', 'payment_refunded', 'payment_succeeded', 'waiting_summary', 'open_visits_nudge',
  'estimate_call_today', 'card_spend_daily_digest', 'tech_alert_office',
];

describe('trigger registry catalog contract', () => {
  test.each(entries)('%s declares a valid rule', (key, trigger) => {
    const { rule } = trigger;
    expect(rule).toEqual(expect.any(Object));
    expect(AREAS).toContain(rule.area);
    expect(SEVERITIES).toContain(rule.severity);
    expect(WHO).toContain(rule.who);

    const closes = rule.doneWhen !== undefined || rule.closedBy !== undefined;
    const expires = rule.expiryDays !== undefined;
    expect(closes).not.toBe(expires); // exactly one of {doneWhen + closedBy} or {expiryDays}
    if (closes) {
      expect(rule.doneWhen).toMatch(DONE_WHEN);
      expect(fs.existsSync(path.join(REPO_ROOT, rule.closedBy))).toBe(true);
    } else {
      expect(rule.expiryDays).toBe(rule.severity === 'fyi' ? 7 : 30);
    }
    expect(Object.keys(rule).filter((k) => !['area', 'severity', 'who', 'doneWhen', 'closedBy', 'expiryDays', 'contact', 'promise'].includes(k))).toEqual([]);
    // Customer declaration (owner 2026-10-29 "small" E1): only `true`, never both, and only
    // on a needs-you type for a person: a customer alert is never an FYI, a fault or Claude's.
    for (const flag of ['contact', 'promise']) if (rule[flag] !== undefined) expect(rule[flag]).toBe(true);
    expect(rule.contact === true && rule.promise === true).toBe(false);
    if (rule.contact || rule.promise) expect([rule.severity, rule.who]).toEqual(['needs-you', 'person']);
    expect(trigger.informational).toBeUndefined(); // superseded by severity 'fyi'
  });

  test('an fyi rule closes by expiry only', () => {
    for (const [, trigger] of entries) {
      if (trigger.rule.severity === 'fyi') expect(trigger.rule.doneWhen).toBeUndefined();
    }
  });

  test('the customer declarations are exactly these (a change here changes what rings)', () => {
    const declared = (flag) => entries.filter(([, t]) => t.rule[flag] === true).map(([key]) => key).sort();
    expect(declared('contact')).toEqual([
      'appointment_reschedule_intent', 'bundle_quote_requested', 'customer_email_received', 'customer_missed_call',
      'customer_voicemail_callback', 'estimate_email_accepted', 'new_lead', 'portal_ask', 'relay_hot_lead', 'relay_reservice_filed', 'relay_unbooked_call',
      'reservice_self_booked', 'sandy_transfer_no_context', 'sms_reply',
    ]);
    expect(declared('promise')).toEqual(['call_commitment_overdue', 'promise_chaser', 'sms_operational_followup']);
  });

  test('the fyi set is the 7 former informational types and the two push-only banners', () => {
    const fyi = entries.filter(([, t]) => t.rule.severity === 'fyi').map(([key]) => key).sort();
    expect(fyi).toEqual([...FYI_KEYS].sort());
  });
});
