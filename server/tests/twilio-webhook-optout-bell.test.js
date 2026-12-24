const { EventEmitter } = require('node:events');

const mockState = {
  inserts: [],
  tables: {},
  customers: [{ id: 'cust-1', first_name: 'Jane', last_name: 'Doe', phone: '+19415550101', deleted_at: null }],
};

function mockDb(table) {
  const query = { rows: mockState.tables?.[table] || (table === 'customers' ? mockState.customers : []) };
  for (const method of [
    'where', 'whereNull', 'whereNot', 'whereIn', 'whereNotIn',
    'whereNotNull', 'orWhere', 'orWhereNull', 'andWhere', 'orderBy',
    'limit', 'join', 'timeout',
  ]) {
    query[method] = () => query;
  }
  query.whereRaw = () => query;
  query.select = jest.fn(async () => (table === 'customers' ? mockState.customers : []));
  query.first = jest.fn(async () => query.rows[0] || null);
  query.insert = (row) => {
    mockState.inserts.push({ table, row });
    query.rows = [{ id: '00000000-0000-4000-8000-000000000002', created_at: new Date() }];
    query.onConflict = () => query;
    query.merge = async () => query.rows;
    return query;
  };
  query.update = jest.fn(async () => 1);
  query.returning = async () => query.rows;
  query.then = (resolve, reject) => Promise.resolve(query.rows).then(resolve, reject);
  query.catch = (reject) => Promise.resolve(query.rows).catch(reject);
  return query;
}
mockDb.raw = jest.fn((sql, bindings) => ({ rows: [], sql, bindings }));
mockDb.transaction = async (fn) => fn(mockDb);
mockDb.schema = { hasColumn: jest.fn(async () => true) };

jest.mock('../utils/recruiting-thread-scope', () => {
  const real = jest.requireActual('../utils/recruiting-thread-scope');
  return { ...real, isRecruitingPhone: jest.fn(async () => false) };
});
jest.mock('../services/recruiting-inbound', () => ({
  matchApplicantReply: jest.fn(async () => null),
  recordApplicantReply: jest.fn(async () => ({ persisted: true, duplicate: false })),
}));
jest.mock('../models/db', () => mockDb);
jest.mock('../config/feature-gates', () => ({
  isEnabled: jest.fn((gate) => gate === 'webhooks'),
  gateEnvValue: () => false,
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(async () => ({})), isKnownOwnerPhone: jest.fn(() => false) }));
jest.mock('../services/messaging/validators/suppression', () => ({
  recordSuppression: jest.fn(async () => ({})),
  clearSuppression: jest.fn(async () => ({})),
}));
jest.mock('../services/messaging/inbound-dedupe', () => ({
  tryClaimInboundWebhook: jest.fn(async () => ({ processable: true, owned: true })),
  releaseInboundWebhook: jest.fn(async () => ({})),
}));
jest.mock('../services/messaging/inbound-optout', () => ({
  applyInboundOptout: jest.fn(async () => ({ applied: true, appliedAt: new Date('2026-12-01T12:00:00Z') })),
}));
jest.mock('../services/conversations', () => ({
  recordTouchpoint: jest.fn(async () => ({ message: { id: 'saved-inbound-message' } })),
  updateByTwilioSid: jest.fn(async () => ({ id: 'saved-inbound-message' })),
}));
jest.mock('../services/sms-media', () => ({ uploadTwilioMedia: jest.fn(async () => []) }));
jest.mock('../services/twilio-failure-alerts', () => ({ alertTwilioFailure: jest.fn(async () => ({})), isFailureStatus: jest.fn() }));
jest.mock('../services/sms-intent', () => ({
  hasSchedulingIntent: jest.fn(() => false),
  isSmsReaction: jest.fn(() => false),
  isQuietSmsReaction: jest.fn(() => false),
  isCourtesyOnly: jest.fn(() => false),
  hasRescheduleOrAwayIntent: jest.fn(() => false),
}));
jest.mock('../middleware/spam-block', () => ({ checkInboundBlock: jest.fn(async () => ({ blocked: false })) }));
jest.mock('../services/contact-correction', () => ({ detectContactCorrectionIntent: jest.fn(() => false) }));
jest.mock('../services/contact-correction-queue', () => ({}));
jest.mock('../services/recipient-optin', () => ({ markRecipientOptin: jest.fn(async () => true) }));
jest.mock('../utils/known-caller-phone', () => ({
  knownCallerPhoneExists: jest.fn(async () => true),
  findKnownCallerCustomer: jest.fn(async () => mockState.customers[0]),
  findOnlyKnownCallerCustomer: jest.fn(async () => mockState.customers[0]),
  findOnlyVoiceKnownCallerCustomer: jest.fn(async () => mockState.customers[0]),
}));
jest.mock('../services/staff-sender-phones', () => ({
  isStaffTechSender: jest.fn(async () => false),
}));
jest.mock('../services/customer-intelligence/event-rescore', () => ({ rescoreOnInboundMessage: jest.fn(async () => ({})) }));
jest.mock('../services/sms-reply-alert-delivery', () => ({
  ringUnknownOfficeText: jest.fn(async () => false),
  ringSmsReplyBell: jest.fn(async () => ({ bellWritten: false, push: { sent: 1 } })),
}));
jest.mock('../services/estimate-clarify-asks', () => ({ handleClarifyReply: jest.fn(async () => ({ handled: false })) }));
jest.mock('../services/estimator-engine/sms-thread', () => ({ smsThreadDraftsEnabled: () => false }));
jest.mock('../services/estimate-conversion-agent', () => ({ processInboundSms: jest.fn(async () => ({})) }));
jest.mock('../services/tech-line', () => ({ notifyTechLineText: jest.fn(async () => ({})) }));
jest.mock('../services/sms-spam-tag', () => ({ verdictForNewText: jest.fn(async () => null) }));
jest.mock('../services/sms-solicitation-classifier', () => ({ classifierMode: jest.fn(() => 'off'), screenInboundSms: jest.fn(async () => null) }));
jest.mock('../services/admin-alert-names', () => ({
  ...jest.requireActual('../services/admin-alert-names'),
  nameOnFileForPhone: jest.fn(async () => 'Jane Doe'),
}));
jest.mock('../services/notification-service', () => ({
  notifyAdmin: jest.fn(async () => ({ id: 'notif-1' })),
}));

const logger = require('../services/logger');
const NotificationService = require('../services/notification-service');
const { applyInboundOptout } = require('../services/messaging/inbound-optout');
const { nameOnFileForPhone } = require('../services/admin-alert-names');
const { findOnlyKnownCallerCustomer, findOnlyVoiceKnownCallerCustomer } = require('../utils/known-caller-phone');
const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
const { rescoreOnInboundMessage } = require('../services/customer-intelligence/event-rescore');
const { ringSmsReplyBell } = require('../services/sms-reply-alert-delivery');
const numbers = require('../config/twilio-numbers');
const handler = require('../routes/twilio-webhook').stack.find((l) => l.route?.path === '/sms').route.stack[0].handle;

async function runSmsWebhook({ body = 'STOP', messageSid = 'SM1234567890abcdef1234567890abcdef' } = {}) {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.status = (code) => { res.statusCode = code; return res; };
  res.type = () => res;
  res.send = (payload) => { res.body = payload; return res; };
  await handler({
    body: {
      From: '+19415550101',
      To: numbers.locations.parrish.number,
      Body: body,
      MessageSid: messageSid,
      NumMedia: '0',
    },
  }, res);
  await new Promise(setImmediate);
  return { statusCode: res.statusCode, sentBody: res.body };
}

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockState, { inserts: [], tables: {} });
  findOnlyKnownCallerCustomer.mockResolvedValue(mockState.customers[0]);
  findOnlyVoiceKnownCallerCustomer.mockResolvedValue(mockState.customers[0]);
  isRecruitingPhone.mockResolvedValue(false);
  applyInboundOptout.mockResolvedValue({ applied: true, appliedAt: new Date('2026-12-01T12:00:00Z') });
  nameOnFileForPhone.mockResolvedValue('Jane Doe');
  NotificationService.notifyAdmin.mockResolvedValue({ id: 'notif-1' });
});

describe('twilio-webhook inbound opt-out admin bell', () => {
  test('rings an admin bell via raiseAdminAlert/notifyAdmin when an opt-out is newly applied', async () => {
    const out = await runSmsWebhook({ body: 'Stop texting me' });
    expect(logger.error).not.toHaveBeenCalled();
    expect(out.statusCode).toBe(200);
    expect(out.sentBody).toContain('unsubscribed from Waves SMS');
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, body, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(category).toBe('inbound_sms');
    expect(title).toContain('Jane Doe');
    expect(body).toContain('Stop texting me');
    expect(opts).toMatchObject({
      bell: true,
      dedupeKey: 'sms-opt-out:SM1234567890abcdef1234567890abcdef',
      metadata: expect.objectContaining({
        customerId: 'cust-1',
        optOutReason: 'opt_out_natural_language',
        detectionMethod: 'natural_language',
      }),
    });
  });

  test('does not ring again on duplicate webhook replay (optOut.applied === false)', async () => {
    applyInboundOptout.mockResolvedValue({ applied: false, appliedAt: new Date('2026-12-01T12:00:00Z') });
    const out = await runSmsWebhook({ body: 'STOP' });
    expect(logger.error).not.toHaveBeenCalled();
    expect(out.statusCode).toBe(200);
    expect(out.sentBody).toBe('<Response></Response>');
    expect(NotificationService.notifyAdmin).not.toHaveBeenCalled();
  });

  test('still returns 200 TwiML if ringing the admin bell fails', async () => {
    NotificationService.notifyAdmin.mockRejectedValue(new Error('notif db error'));
    const out = await runSmsWebhook({ body: 'STOP' });
    expect(logger.error).not.toHaveBeenCalled();
    expect(out.statusCode).toBe(200);
    expect(out.sentBody).toContain('unsubscribed from Waves SMS');
  });
});

describe('an unclear wrong-number text (owner 2026-12-24)', () => {
  const SLIPS = ['Sorry called wrong number.', 'Sorry wrong number ..ok my kids will be home '];
  const loggedText = () => mockState.inserts.find((i) => i.table === 'sms_log')?.row;
  const expectUnsubscribed = (out) => {
    expect(applyInboundOptout).toHaveBeenCalledTimes(1);
    expect(out.sentBody).toContain('unsubscribed from Waves SMS');
    expect(NotificationService.notifyAdmin.mock.calls.map((c) => c[3].dedupeKey)).toEqual([expect.stringMatching(/^sms-opt-out:/)]);
  };

  test.each(SLIPS)('a customer on file keeps their texts on and the office gets one alert: %s', async (body) => {
    const out = await runSmsWebhook({ body });
    expect(applyInboundOptout).not.toHaveBeenCalled();
    expect(out).toEqual({ statusCode: 200, sentBody: '<Response></Response>' });
    expect(mockState.inserts.filter((i) => ['messaging_suppression', 'notification_prefs'].includes(i.table))).toEqual([]);
    expect(loggedText().message_type).toBe('inbound');
    expect(JSON.parse(loggedText().metadata).wrong_number_unclear).toBe(true);
    expect(rescoreOnInboundMessage).not.toHaveBeenCalled();

    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, title, why, opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect([category, title]).toEqual(['inbound_sms', 'Comms — check if Jane Doe changed numbers']);
    expect(why).toContain('wrong number');
    expect(why).toContain('texts are still on');
    expect(opts).toMatchObject({
      bell: true, dedupeKey: 'sms-wrong-number:SM1234567890abcdef1234567890abcdef',
      metadata: { severity: 'needs-you', who: 'person', contact: true, doneWhen: 'wrong_number_checked', customerId: 'cust-1' },
    });
    // The "Answered by text" sweep closes only rows with this trigger.
    expect(opts.metadata.triggerKey).toBeUndefined();
    // The phones still ring, with no second row for the same text.
    expect(ringSmsReplyBell).toHaveBeenCalledTimes(1);
    expect(ringSmsReplyBell).toHaveBeenCalledWith(expect.objectContaining({ pushOnly: true }));
  });

  test('a second phone saved on one customer keeps its texts on too, and the alert opens that message', async () => {
    mockState.tables = { customers: [] };
    await runSmsWebhook({ body: SLIPS[1] });
    expect(applyInboundOptout).not.toHaveBeenCalled();
    expect(NotificationService.notifyAdmin).toHaveBeenCalledTimes(1);
    const [, title, , opts] = NotificationService.notifyAdmin.mock.calls[0];
    expect(title).toBe('Comms — check the second phone for Jane Doe');
    expect(opts).toMatchObject({ link: '/admin/communications?message=SM1234567890abcdef1234567890abcdef', metadata: { customerId: 'cust-1' } });
    expect(ringSmsReplyBell).toHaveBeenCalledWith(expect.objectContaining({ customer: expect.objectContaining({ id: 'cust-1' }), pushOnly: true }));
  });

  test('when the alert cannot be written, the ordinary text alert carries the message', async () => {
    NotificationService.notifyAdmin.mockResolvedValue(null);
    await runSmsWebhook({ body: SLIPS[1] });
    expect(applyInboundOptout).not.toHaveBeenCalled();
    expect(ringSmsReplyBell).toHaveBeenCalledWith(expect.objectContaining({ pushOnly: false }));
  });

  test.each([
    ['the lookup fails', () => findOnlyKnownCallerCustomer.mockRejectedValue(new Error('db down'))],
    ['more than one customer has the phone', () => findOnlyKnownCallerCustomer.mockResolvedValue(null)],
    ['the phone names another customer', () => findOnlyKnownCallerCustomer.mockResolvedValue({ id: 'cust-2' })],
    ['the phone is an applicant’s', () => isRecruitingPhone.mockResolvedValue(true)],
    ['the sender is not on file', () => { mockState.tables = { customers: [] }; findOnlyKnownCallerCustomer.mockResolvedValue(null); }],
    ['a text linked the phone by itself and no one confirmed it', () => { mockState.tables = { customers: [] }; findOnlyVoiceKnownCallerCustomer.mockResolvedValue(null); }],
    ['texts are already off (suppressed)', () => { mockState.tables = { messaging_suppression: [{ phone: '+19415550101' }] }; }],
    ['texts are already off (preference)', () => { mockState.tables = { notification_prefs: [{ sms_enabled: false }] }; }],
  ])('unsubscribes as before when %s', async (_label, arrange) => {
    arrange();
    expectUnsubscribed(await runSmsWebhook({ body: SLIPS[1] }));
  });

  test.each([
    'STOP', 'you have the wrong number', "you've got the wrong number", 'you texted the wrong number', 'you have the wrong person',
    'not my number', 'This is the wrong number', "wrong number, this isn't Casey", 'nobody by that name here',
    'wrong number, stop texting me',
  ])('a customer on file is still unsubscribed at once by: %s', async (body) => {
    expectUnsubscribed(await runSmsWebhook({ body }));
  });
});
