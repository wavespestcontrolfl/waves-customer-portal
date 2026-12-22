/**
 * The assessment report text (services/assessment-report-text.js): Send report
 * in /admin/lawn-assessments texting the report link.
 *
 * The send goes through the REAL sendCustomerMessage policy chain. Only the
 * data layer (models/db) and the provider boundary (services/twilio.sendSMS)
 * are faked: the template render, the suppression / consent loaders and
 * validators, the send window and the provider adapter all run for real, so
 * this pins that an opted-out or unverifiable recipient never reaches the
 * provider, that a refusal is recorded, and that a clean one is texted once.
 */

// The 8 AM to 8 PM send window is ON for this whole file (read when
// feature-gates first loads), so the night test below means something.
process.env.GATE_SMS_SEND_WINDOW = 'true';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn() }));
// The audit row is a DB write of its own; record the attempt instead.
jest.mock('../services/messaging/audit', () => ({
  persistAudit: jest.fn(async () => ({ id: 'audit-1' })),
  markAuditDelivery: jest.fn(async () => {}),
}));
// Twilio Lookup is dark and network-bound; not what this suite exercises.
jest.mock('../services/messaging/validators/line-type', () => ({
  ...jest.requireActual('../services/messaging/validators/line-type'),
  checkLineType: jest.fn(async () => ({ ok: true })),
}));

const PHONE = '+19415550142';
const CUSTOMER_ID = 'cccccccc-dddd-4eee-8fff-000000000000';
const ASSESSMENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const REPORT_URL = `https://portal.wavespestcontrol.com/lawn-report/${'a'.repeat(32)}`;
const SID = `SM${'a1'.repeat(16)}`;
const { _copy: { SMS_TEMPLATE } } = require('../models/migrations/20261220100000_assessment_report_link_sms_template');

// Fixtures the fake db serves to the REAL loaders.
const mockFixtures = {};
function resetFixtures() {
  mockFixtures.template = { template_key: SMS_TEMPLATE.template_key, body: SMS_TEMPLATE.body, is_active: true };
  mockFixtures.prefs = { customer_id: CUSTOMER_ID, sms_enabled: true };
  mockFixtures.customer = { id: CUSTOMER_ID, first_name: 'Dana', phone: PHONE, email: 'dana@example.test' };
  mockFixtures.suppression = null;
  // The one-minute send claim (sms_send_claims): held by another send, the
  // keys this run asked for and the token each was taken under, and the
  // keys (and tokens) it gave back.
  mockFixtures.claimHeld = false;
  mockFixtures.claimKeys = [];
  mockFixtures.claimTokens = [];
  mockFixtures.released = [];
  mockFixtures.releasedTokens = [];
  // The customers who hold the number in any stored format, and the digit
  // forms each such lookup asked for.
  mockFixtures.holders = [];
  mockFixtures.holderLookups = [];
}

function mockChain(resolveFirst, resolveList = () => []) {
  const b = {};
  for (const m of ['where', 'whereIn', 'whereNot', 'whereNull', 'whereNotNull', 'whereRaw', 'orWhere', 'orWhereRaw',
    'andWhere', 'select', 'orderBy', 'limit', 'join', 'leftJoin', 'forUpdate']) b[m] = jest.fn(() => b);
  b.first = jest.fn(async () => resolveFirst());
  b.then = (resolve, reject) => Promise.resolve(resolveList()).then(resolve, reject);
  return b;
}
// customers: the shared sender reads one row (.first); the holder lookup lists
// the ids that hold the number's digits.
function mockCustomers() {
  const b = mockChain(() => mockRead(mockFixtures.customer), () => mockFixtures.holders);
  b.whereIn = jest.fn((_column, digits) => { mockFixtures.holderLookups.push(digits); return b; });
  return b;
}
// notification_prefs: the shared sender reads the row; the holder lookup asks
// only for a row with texts off.
function mockPrefs() {
  const b = mockChain(() => mockRead(mockFixtures.prefs));
  b.where = jest.fn((cond) => {
    if (cond && cond.sms_enabled === false) {
      b.first = jest.fn(async () => { const prefs = mockRead(mockFixtures.prefs); return prefs && prefs.sms_enabled === false ? prefs : undefined; });
    }
    return b;
  });
  return b;
}
const mockRead = (value) => (typeof value === 'function' ? value() : value);

jest.mock('../models/db', () => {
  const db = jest.fn((table) => {
    if (table === 'sms_templates') return mockChain(() => mockRead(mockFixtures.template));
    if (table === 'notification_prefs') return mockPrefs();
    if (table === 'customers') return mockCustomers();
    if (table === 'messaging_suppression') return mockChain(() => mockRead(mockFixtures.suppression));
    if (table === 'sms_send_claims') {
      return { where: (cond) => ({ del: async () => { mockFixtures.released.push(cond.claim_key); mockFixtures.releasedTokens.push(cond.outcome); return 1; } }) };
    }
    return mockChain(() => undefined);
  });
  db.schema = { hasTable: jest.fn(async () => true), hasColumn: jest.fn(async () => true) };
  db.raw = jest.fn(async (sql, bindings) => {
    if (!/INSERT INTO sms_send_claims/.test(String(sql))) return { rows: [] };
    mockFixtures.claimKeys.push(bindings[0]);
    mockFixtures.claimTokens.push(bindings[1]);
    return { rows: mockFixtures.claimHeld ? [] : [{ id: 1 }] };
  });
  db.fn = { now: () => new Date('2026-12-20T17:00:00.000Z') };
  db.transaction = jest.fn(async (fn) => fn(db));
  return db;
});

const TwilioService = require('../services/twilio');
const { persistAudit } = require('../services/messaging/audit');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { sendAssessmentReportText, ENTRY_POINT } = require('../services/assessment-report-text');

const ACCEPTED = { success: true, sid: SID, deliveryOutcome: 'accepted' };
const toCustomer = (overrides = {}) => sendAssessmentReportText({
  type: 'lawn', assessmentId: ASSESSMENT_ID, to: PHONE, firstName: 'Dana', reportUrl: REPORT_URL,
  recipientType: 'customer', recipientId: CUSTOMER_ID, capturedAt: '2026-12-01T15:00:00.000Z', ...overrides,
});
// A prospect: no customer row, no notification_prefs row.
const toProspect = (overrides = {}) => {
  mockFixtures.prefs = null;
  mockFixtures.customer = null;
  return toCustomer({ recipientType: 'lead', recipientId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', ...overrides });
};
const blockedCode = () => persistAudit.mock.calls.map(([row]) => row.blockedBy?.code).filter(Boolean);

beforeEach(() => {
  jest.clearAllMocks();
  TwilioService.sendSMS.mockReset();
  TwilioService.sendSMS.mockResolvedValue(ACCEPTED);
  resetFixtures();
});
afterEach(() => { jest.useRealTimers(); });

describe('a clean recipient is texted once, through the shared sender', () => {
  test('a customer gets the seeded wording with the link, under the template\'s own message type', async () => {
    expect(await toCustomer()).toEqual({ ok: true });
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
    const [to, body, options] = TwilioService.sendSMS.mock.calls[0];
    expect(to).toBe(PHONE);
    // https:// is stripped from SMS links by the shared sender; the link is intact.
    expect(body).toBe(`Hi Dana, it's Waves. Your lawn assessment is ready: portal.wavespestcontrol.com/lawn-report/${'a'.repeat(32)}\n\nReply STOP to opt out.`);
    // The provider's per-template kill switch reads the message type.
    expect(options.messageType).toBe('assessment_report_link');
    expect(options.customerId).toBe(CUSTOMER_ID);
  });

  test('a pest report names itself, and a missing first name reads "there"', async () => {
    await toCustomer({ type: 'pest', firstName: null, reportUrl: `https://portal.wavespestcontrol.com/pest-report/${'b'.repeat(32)}` });
    expect(TwilioService.sendSMS.mock.calls[0][1]).toBe(
      `Hi there, it's Waves. Your pest identification report is ready: portal.wavespestcontrol.com/pest-report/${'b'.repeat(32)}\n\nReply STOP to opt out.`,
    );
  });

  test('a prospect with no preferences row is texted on the transactional basis, as an estimate is', async () => {
    expect(await toProspect()).toEqual({ ok: true });
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
    expect(persistAudit).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({
        audience: 'lead',
        purpose: 'estimate_followup',
        entryPoint: ENTRY_POINT,
        consentBasis: { status: 'transactional_allowed', source: ENTRY_POINT, capturedAt: '2026-12-01T15:00:00.000Z' },
      }),
    }));
  });
});

describe('what reaches the recipient, and on whose word', () => {
  test.each([
    ['Dana (gate 4412) http://x.test', 'Hi Dana,'],
    ["O'Neil-Smith", "Hi O'Neil-Smith,"],
    ['4412', 'Hi there,'],
  ])('only a plain first name is greeted: %s', async (firstName, greeting) => {
    await toCustomer({ firstName });
    const body = TwilioService.sendSMS.mock.calls[0][1];
    expect(body.startsWith(`${greeting} it's Waves.`)).toBe(true);
    expect(body).not.toMatch(/4412|x\.test/);
  });

  test('a number staff typed at the send is texted on that entry, stamped at the send, not on the assessment\'s date', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'setTimeout', 'nextTick', 'queueMicrotask'], now: new Date('2026-12-20T17:00:00.000Z') });
    expect(await toProspect({ recipientType: null, recipientId: null, enteredAtSend: true })).toEqual({ ok: true });
    expect(persistAudit).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({
        audience: 'lead',
        consentBasis: { status: 'transactional_allowed', source: `${ENTRY_POINT}_staff_entered`, capturedAt: '2026-12-20T17:00:00.000Z' },
      }),
    }));
  });
});

describe('one assessment is texted to one number at most once a minute', () => {
  const CLAIM_KEY = `assessment_report_text:lawn:${ASSESSMENT_ID}:${PHONE}`;

  // The holder of the claim may have sent, be sending, or be unsure: the answer is never worded as sent or as failed.
  test('a send while another send holds the minute stops before the provider, tells staff to check, and leaves that claim alone', async () => {
    mockFixtures.claimHeld = true;
    expect(await toCustomer()).toEqual({ ok: false, uncertain: true, code: 'JUST_SENT', error: 'A text of this report to this number was started in the last minute. Check the conversation before sending it again.' });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(mockFixtures.claimKeys).toEqual([CLAIM_KEY]);
    expect(mockFixtures.released).toEqual([]);
  });

  test('a sent text keeps its claim, and so does one the provider may have taken', async () => {
    expect(await toCustomer()).toEqual({ ok: true });
    TwilioService.sendSMS.mockRejectedValue(new Error('socket hang up'));
    expect(await toCustomer()).toMatchObject({ ok: false, uncertain: true });
    expect(mockFixtures.claimKeys).toEqual([CLAIM_KEY, CLAIM_KEY]);
    expect(mockFixtures.released).toEqual([]);
  });

  test('a text that did not go gives the claim back, so staff can fix the cause and send again at once', async () => {
    mockFixtures.prefs = { customer_id: CUSTOMER_ID, sms_enabled: false };
    expect(await toCustomer()).toMatchObject({ ok: false, code: 'SMS_OPTED_OUT' });
    expect(mockFixtures.released).toEqual([CLAIM_KEY]);
  });

  // A send that failed slowly must not free the claim a later send took: the
  // claim is given back by its own token, and each send takes a new one.
  test('a claim is given back only under the token it was taken with', async () => {
    mockFixtures.prefs = { customer_id: CUSTOMER_ID, sms_enabled: false };
    await toCustomer();
    await toCustomer();
    const [first, second] = mockFixtures.claimTokens;
    expect(first).toMatch(/^[a-f0-9]{16}$/);
    expect(second).toMatch(/^[a-f0-9]{16}$/);
    expect(second).not.toBe(first);
    expect(mockFixtures.releasedTokens).toEqual([first, second]);
  });

  test('the claim is per assessment and per number, and a paused template takes none', async () => {
    await toCustomer({ type: 'pest', to: '+19415550199' });
    expect(mockFixtures.claimKeys).toEqual([`assessment_report_text:pest:${ASSESSMENT_ID}:+19415550199`]);
    mockFixtures.claimKeys = [];
    mockFixtures.template = { ...mockFixtures.template, is_active: false };
    await toCustomer();
    expect(mockFixtures.claimKeys).toEqual([]);
  });
});

describe('a recipient who must not be texted never reaches the provider, and the refusal is recorded', () => {
  test.each([
    ['texted STOP', 'opt_out_keyword', 'This number has opted out of texts.'],
    ['wrong number', 'wrong_number', expect.any(String)],
    ['manual do-not-contact', 'manual_dnc', expect.any(String)],
  ])('a number on the stop list (%s)', async (_label, reason, error) => {
    mockFixtures.suppression = { phone: PHONE, reason, active: true, created_at: '2026-01-01T00:00:00Z' };
    const result = await toCustomer();
    expect(result).toMatchObject({ ok: false, blocked: true, error });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(blockedCode()).toEqual([expect.stringMatching(/^SUPPRESSED_/)]);
  });

  test('a customer who turned texts off (sms_enabled=false)', async () => {
    mockFixtures.prefs = { customer_id: CUSTOMER_ID, sms_enabled: false };
    expect(await toCustomer()).toEqual({ ok: false, blocked: true, code: 'SMS_OPTED_OUT', error: 'This number has opted out of texts.' });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(blockedCode()).toEqual(['SMS_OPTED_OUT']);
  });

  test('a typed number that belongs to an opted-out customer is still caught by the phone match', async () => {
    mockFixtures.prefs = { customer_id: CUSTOMER_ID, sms_enabled: false };
    const result = await toCustomer({ recipientType: null, recipientId: null });
    expect(result).toMatchObject({ ok: false, code: 'SMS_OPTED_OUT' });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  // The shared sender matches a customer by the exact stored phone. A customer
  // row that holds the number in an older format ("(941) 555-0142") is missed
  // there, so a send with no customer link looks the number up in every format.
  test.each([
    ['a lead\'s number', { recipientType: 'lead', recipientId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' }],
    ['a number with no link', { recipientType: null, recipientId: null }],
  ])('%s that a customer with texts off holds in another format is refused before the claim and the provider', async (_label, recipient) => {
    mockFixtures.holders = [{ id: CUSTOMER_ID }];
    mockFixtures.prefs = { customer_id: CUSTOMER_ID, sms_enabled: false };
    mockFixtures.customer = null; // the shared sender's exact match does not find the row
    expect(await toCustomer(recipient)).toEqual({ ok: false, blocked: true, code: 'SMS_OPTED_OUT', error: 'This number has opted out of texts.' });
    expect(mockFixtures.holderLookups).toEqual([['19415550142', '9415550142']]);
    expect(mockFixtures.claimKeys).toEqual([]);
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('a holder with texts on does not stop the text', async () => {
    mockFixtures.holders = [{ id: CUSTOMER_ID }];
    mockFixtures.customer = null;
    expect(await toCustomer({ recipientType: null, recipientId: null })).toEqual({ ok: true });
  });

  test('a customer-linked text answers through that customer alone: no other holder is looked up', async () => {
    mockFixtures.holders = [{ id: 'dddddddd-eeee-4fff-8000-111111111111' }];
    expect(await toCustomer()).toEqual({ ok: true });
    expect(mockFixtures.holderLookups).toEqual([]);
  });

  test('a prospect on the stop list', async () => {
    mockFixtures.suppression = { phone: PHONE, reason: 'opt_out_keyword', active: true, created_at: '2026-01-01T00:00:00Z' };
    expect(await toProspect()).toMatchObject({ ok: false, blocked: true });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('consent that cannot be read: an unreadable preferences row refuses rather than sends', async () => {
    mockFixtures.prefs = () => { throw new Error('connection terminated'); };
    expect(await toCustomer()).toMatchObject({ ok: false, blocked: true, code: 'CONSENT_LOOKUP_FAILED' });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(blockedCode()).toEqual(['CONSENT_LOOKUP_FAILED']);
  });

  test('a prospect whose stop-list state cannot be read is refused: with no preferences row it is the only opt-out check', async () => {
    mockFixtures.suppression = () => { throw new Error('connection terminated'); };
    expect(await toProspect()).toMatchObject({ ok: false, blocked: true });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    expect(blockedCode()).toHaveLength(1);
  });
});

describe('the template row is the kill switch', () => {
  test.each([
    ['paused', () => ({ ...mockFixtures.template, is_active: false })],
    ['missing', () => undefined],
    ['edited to drop the link', () => ({ ...mockFixtures.template, body: 'Hi {first_name}, your {assessment_label} is ready.' })],
  ])('a %s template sends nothing', async (_label, template) => {
    mockFixtures.template = template();
    expect(await toCustomer()).toEqual({
      ok: false, blocked: true, code: 'TEMPLATE_OFF', error: 'The assessment report text is turned off or its template is missing.',
    });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  // A keep-list text (docs/sms-stop-line-policy.md): the recipient is often a prospect.
  test('a template edited to drop "Reply STOP to opt out." sends nothing and takes no claim', async () => {
    mockFixtures.template = { ...mockFixtures.template, body: "Hi {first_name}, it's Waves. Your {assessment_label} is ready: {report_url}" };
    expect(await toCustomer()).toEqual({
      ok: false, blocked: true, code: 'TEMPLATE_OFF', error: 'The assessment report text must keep "Reply STOP to opt out." Add the line back to its template.',
    });
    expect(mockFixtures.claimKeys).toEqual([]);
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('a send the provider layer suppressed (sentinel id, nothing left) is not reported as sent', async () => {
    TwilioService.sendSMS.mockResolvedValue({ success: true, sid: 'template-disabled', templateDisabled: true });
    expect((await toCustomer()).ok).toBe(false);
  });
});

describe('provider outcomes', () => {
  test('a provider rejection reads as not sent', async () => {
    TwilioService.sendSMS.mockResolvedValue({ success: false, sid: null, error: 'twilio rejected', deliveryOutcome: 'not_sent' });
    expect(await toCustomer()).toMatchObject({ ok: false, error: 'twilio rejected' });
  });

  test('an unknown outcome is never reported as a clean failure: staff are told to check before resending', async () => {
    TwilioService.sendSMS.mockRejectedValue(new Error('socket hang up'));
    expect(await toCustomer()).toEqual({
      ok: false, uncertain: true, code: 'UNCERTAIN', error: 'The text may have gone out. Check the conversation before sending it again.',
    });
  });
});

describe('sending hours follow the estimate rule: an office click sends at any hour', () => {
  const at1amET = () => jest.useFakeTimers({ doNotFake: ['setImmediate', 'setTimeout', 'nextTick', 'queueMicrotask'], now: new Date('2026-12-20T06:00:00Z') });

  test('control: the window is on, and an automated text to the same customer is held at 1 AM', async () => {
    at1amET();
    const held = await sendCustomerMessage({
      to: PHONE, body: 'x', channel: 'sms', audience: 'customer', purpose: 'estimate_followup',
      customerId: CUSTOMER_ID, identityTrustLevel: 'phone_matches_customer', entryPoint: 'some_scheduled_job',
    });
    expect(held).toMatchObject({ sent: false, blocked: true, code: 'QUIET_HOURS_HOLD' });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
  });

  test('the Send report click is an operator send and goes out at 1 AM', async () => {
    at1amET();
    expect(await toCustomer()).toEqual({ ok: true });
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
  });
});
