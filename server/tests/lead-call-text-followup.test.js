/**
 * services/lead-call-text-followup.js: the owner's approved texts (2026-10-24), the time reader, and the day a night
 * ask is for. The claim and slot rules run against PostgreSQL in
 * lead-call-text-followup-postgres.test.js.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const db = require('../models/db');
const {
  handleLeadReply, parseCallTime, TEXT_REPLY_BODY, NIGHT_CALL_BODY, FORM_SERVICE_PHRASES, ENTRY_POINT, _test,
} = require('../services/lead-call-text-followup');

const at = (h, m = 0) => ({ minutes: h * 60 + m });

test('the texts are the owner-approved words, and none says closed', () => {
  expect(TEXT_REPLY_BODY).toBe('Great, we can handle it by text! What service(s) are you interested in?');
  expect(NIGHT_CALL_BODY).toBe('Got it! What time tomorrow works best for us to call you?');
  expect(`${TEXT_REPLY_BODY} ${NIGHT_CALL_BODY}`).not.toMatch(/closed/i);
});

test('the night texts go out at any hour: the entry point is a customer action', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'messaging', 'validators', 'send-window.js'), 'utf8');
  expect(src).toContain(`'${ENTRY_POINT}'`);
});

test.each([
  ['10am', at(10)],
  ['10 AM', at(10)],
  ['10:30am', at(10, 30)],
  ['10:30', at(10, 30)],
  ['10', at(10)],
  ['2', at(14)],
  ['2pm', at(14)],
  ['2 p.m.', at(14)],
  ['7:45 pm', at(19, 45)],
  ['noon', at(12)],
  ['12', at(12)],
  ['10am works', at(10)],
  ['Around 2 please', at(14)],
  ['tomorrow at 9', at(9)],
  ['9 in the morning', at(9)],
  ['3 in the afternoon', at(15)],
  ['10 o\'clock', at(10)],
  ['6am', at(6)],
  ['9pm', at(21)],
])('"%s" reads as one time', (text, expected) => {
  expect(parseCallTime(text)).toEqual(expected);
});

test.each([
  'whenever',
  'anytime',
  'after 10',
  '7 tonight',
  'by 10am',
  'call by 10',
  'before noon',
  'between 10 and 12',
  '10-11',
  '10 or 11',
  'after work',
  'ants in my kitchen',
  'morning',
  '13',
  '10:75',
  '',
])('"%s" is not one plain time', (text) => {
  expect(parseCallTime(text)).toBeNull();
});

test('a night ask after 8 PM is for the next day; one after midnight is for that morning', () => {
  // 9 PM EDT on Oct 20 → Oct 21; 1 AM EDT on Oct 21 → Oct 21.
  expect(_test.targetDateFor(new Date('2026-10-21T01:00:00Z'))).toBe('2026-10-21');
  expect(_test.targetDateFor(new Date('2026-10-21T05:00:00Z'))).toBe('2026-10-21');
  expect(_test.targetDateFor(new Date('2026-10-20T23:30:00Z'))).toBe('2026-10-20');
});

test('a DATE read back as midnight UTC keeps its calendar day', () => {
  // pg parses a DATE column as local midnight; Railway runs UTC, so this is
  // what a target_date of Oct 25 looks like there.
  expect(_test.dateText(new Date('2026-10-25T00:00:00Z'))).toBe('2026-10-25');
  expect(_test.dateText('2026-10-25')).toBe('2026-10-25');
});

test('a slot is the ET wall time on the target day', () => {
  expect(_test.slotInstant('2026-10-21', 10 * 60).toISOString()).toBe('2026-10-21T14:00:00.000Z');
  expect(_test.slotInstant('2026-12-01', 10 * 60).toISOString()).toBe('2026-12-01T15:00:00.000Z');
});

test('a foreign number is never handled', async () => {
  await expect(handleLeadReply({ customer: { id: 'c1' }, body: 'text', fromPhone: '+449415550100' }))
    .resolves.toEqual({ action: 'none', reason: 'bad_phone' });
  expect(db).not.toHaveBeenCalled();
});

describe('form-aware TEXT reply allowlist and SMS segment guards', () => {
  const NOW = new Date('2026-12-04T15:00:00Z');
  const FRESH = new Date('2026-12-04T14:59:00Z');
  const LEAD_CUSTOMER = { pipeline_stage: 'new_lead', address_line1: '101 Sample Way' };

  test.each(Object.entries(FORM_SERVICE_PHRASES))(
    'allowlisted label "%s" maps to <=160 ASCII GSM-7 chars with approved wording',
    (label, phrase) => {
      const body = _test.formAwareTextBody({
        customer: LEAD_CUSTOMER,
        lead: { lead_type: 'form_submission', service_interest: label, created_at: FRESH },
        now: NOW,
      });
      expect(body).toBe(`Great, we can handle it by text! We have your request for ${phrase}. Anything specific you're seeing or want us to know?`);
      expect(body.length).toBeLessThanOrEqual(160);
      // Plain printable ASCII only (no curly apostrophes or unicode that force UCS-2 multi-segment billing).
      expect(/^[\x20-\x7E]+$/.test(body)).toBe(true);
      expect(body).not.toMatch(/closed/i);
    },
  );

  test.each([
    ['unknown/edited label', LEAD_CUSTOMER, { lead_type: 'form_submission', service_interest: 'General Inquiry', created_at: FRESH }],
    ['internal tag', LEAD_CUSTOMER, { lead_type: 'form_submission', service_interest: 'custom_internal_tag', created_at: FRESH }],
    ['blank label', LEAD_CUSTOMER, { lead_type: 'form_submission', service_interest: '   ', created_at: FRESH }],
    ['null label', LEAD_CUSTOMER, { lead_type: 'form_submission', service_interest: null, created_at: FRESH }],
    ['prototype key', LEAD_CUSTOMER, { lead_type: 'form_submission', service_interest: 'toString', created_at: FRESH }],
    ['stale lead (>14 days)', LEAD_CUSTOMER, { lead_type: 'form_submission', service_interest: 'Recurring Pest Control', created_at: new Date('2026-11-19T14:59:59Z') }],
    ['non-form lead', LEAD_CUSTOMER, { lead_type: 'inbound_call', service_interest: 'Recurring Pest Control', created_at: FRESH }],
    ['null lead_type', LEAD_CUSTOMER, { lead_type: null, service_interest: 'Recurring Pest Control', created_at: FRESH }],
    ['missing street address', { pipeline_stage: 'new_lead', address_line1: '   ' }, { lead_type: 'form_submission', service_interest: 'Recurring Pest Control', created_at: FRESH }],
    ['city-only address_line1', { pipeline_stage: 'new_lead', address_line1: 'Parrish' }, { lead_type: 'form_submission', service_interest: 'Recurring Pest Control', created_at: FRESH }],
    ['open awaiting_address intake', { pipeline_stage: 'new_lead', address_line1: '101 Sample Way', lead_intake_status: 'awaiting_address' }, { lead_type: 'form_submission', service_interest: 'Recurring Pest Control', created_at: FRESH }],
    ['existing customer', { pipeline_stage: 'active_customer', address_line1: '101 Sample Way' }, { lead_type: 'form_submission', service_interest: 'Recurring Pest Control', created_at: FRESH }],
    ['missing created_at', LEAD_CUSTOMER, { lead_type: 'form_submission', service_interest: 'Recurring Pest Control', created_at: null }],
    ['null lead', LEAD_CUSTOMER, null],
  ])('fails closed to null (fallback to TEXT_REPLY_BODY) for %s', (_desc, customer, lead) => {
    expect(_test.formAwareTextBody({ customer, lead, now: NOW })).toBeNull();
  });

  test('recognizes a voicemail lead that attached a website form submission even after wizard stages overwrite extracted_data.stage (owner 2026-12-06)', () => {
    const VM_CREATED = new Date('2026-12-04T14:40:00Z');
    const FORM_SUBMITTED = '2026-12-04T14:52:00Z';
    const lead = {
      lead_type: 'voicemail',
      service_interest: 'One-Time Pest Control',
      created_at: VM_CREATED,
      extracted_data: {
        stage: 'quote_calculated',
        form_service_interest: 'One-Time Pest Control',
        form_submitted_at: FORM_SUBMITTED,
      },
    };
    const body = _test.formAwareTextBody({ customer: LEAD_CUSTOMER, lead, now: NOW });
    expect(body).toBe("Great, we can handle it by text! We have your request for one-time pest control. Anything specific you're seeing or want us to know?");
    expect(body.length).toBeLessThanOrEqual(160);
    expect(_test.formAwareSubmissionContext(lead)).toEqual({
      serviceLabel: 'One-Time Pest Control',
      submittedAt: FORM_SUBMITTED,
    });
  });

  test.each([
    ['bare voicemail without form attachment', { lead_type: 'voicemail', service_interest: 'One-Time Pest Control', created_at: FRESH, extracted_data: { voicemail: true } }],
    ['voicemail with existing_customer_attach', { lead_type: 'voicemail', service_interest: 'One-Time Pest Control', created_at: FRESH, extracted_data: { stage: 'lead_webhook_received', form_service_interest: 'One-Time Pest Control', form_submitted_at: FRESH.toISOString(), existing_customer_attach: true } }],
    ['voicemail form missing allowlisted extracted service_interest', { lead_type: 'voicemail', service_interest: 'One-Time Pest Control', created_at: FRESH, extracted_data: { stage: 'lead_webhook_received', form_service_interest: null, service_interest: null } }],
    ['voicemail with stale form_submitted_at (>14 days)', { lead_type: 'voicemail', service_interest: 'One-Time Pest Control', created_at: FRESH, extracted_data: { stage: 'lead_webhook_received', form_service_interest: 'One-Time Pest Control', form_submitted_at: '2026-11-19T14:59:59Z' } }],
  ])('voicemail form-aware TEXT reply fails closed for %s', (_desc, lead) => {
    expect(_test.formAwareTextBody({ customer: LEAD_CUSTOMER, lead, now: NOW })).toBeNull();
  });
});
