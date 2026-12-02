const { EventEmitter } = require('node:events');

const mockState = {
  customers: [{ id: 'cust-1', first_name: 'Jane', last_name: 'Doe', phone: '+19415550101', deleted_at: null }],
};

function mockDb(table) {
  const query = { rows: table === 'customers' ? mockState.customers : [] };
  for (const method of [
    'where', 'whereNull', 'whereNot', 'whereIn', 'whereNotIn',
    'whereNotNull', 'orWhere', 'orWhereNull', 'andWhere', 'orderBy',
    'limit', 'join', 'timeout',
  ]) {
    query[method] = () => query;
  }
  query.whereRaw = () => query;
  query.select = jest.fn(async () => (table === 'customers' ? mockState.customers : []));
  query.first = jest.fn(async () => (table === 'customers' ? mockState.customers[0] : null));
  query.insert = () => {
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
}));
jest.mock('../services/staff-sender-phones', () => ({
  isStaffTechSender: jest.fn(async () => false),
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
