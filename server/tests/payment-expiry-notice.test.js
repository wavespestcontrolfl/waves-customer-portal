// PaymentExpiry.checkExpiringCards: what counts as a delivered notice, and which deliveries get a history note here (an email sent
// by payment-lifecycle-email writes its own).
jest.mock('../models/db', () => {
  const db = jest.fn();
  db.schema = { hasColumn: jest.fn(async () => true) };
  db.fn = { now: jest.fn(() => 'NOW()') };
  db.raw = jest.fn((x) => x);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/sms-template-renderer', () => ({ renderSmsTemplate: jest.fn() }));
jest.mock('../services/payment-lifecycle-email', () => ({ sendPaymentMethodExpiring: jest.fn() }));
jest.mock('../services/annual-prepay-renewals', () => ({
  getCardExpiryExemptions: jest.fn(async () => ({ customerIds: new Set(), chargeMethodIdsByCustomer: new Map() })),
}));
jest.mock('../services/card-expiry-exemptions', () => ({
  emptyCardExpiryExemptions: jest.fn(() => ({ customerIds: new Set(), chargeMethodIdsByCustomer: new Map() })),
  isCardExpiryExemptMethod: jest.fn(() => false),
}));

const db = require('../models/db');
const logger = require('../services/logger');
const paymentExpiry = require('../services/workflows/payment-expiry');

beforeEach(() => jest.clearAllMocks());

describe('PaymentExpiry.checkExpiringCards routing outcome', () => {
  function query(rows = [], { first = null, insert } = {}) {
    const q = {};
    for (const method of ['join', 'from', 'where', 'andWhere', 'whereNull', 'whereIn', 'whereNotIn', 'whereRaw', 'orWhere', 'orWhereExists', 'orWhereNotIn']) {
      q[method] = jest.fn((arg) => {
        if (typeof arg === 'function') arg.call(q);
        return q;
      });
    }
    q.select = jest.fn(() => q);
    q.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
    q.first = jest.fn(async () => first);
    q.insert = insert || jest.fn(async () => [1]);
    return q;
  }

  beforeAll(() => {
    jest.useFakeTimers({ doNotFake: ['setTimeout', 'setInterval', 'setImmediate'] });
    jest.setSystemTime(new Date('2026-09-24T15:00:00Z'));
  });
  afterAll(() => {
    jest.useRealTimers();
  });

  test.each(['email', 'push'])('7-day %s delivery records its actual channel and uses the stage cooldown', async (channel) => {
    const interactionInsert = jest.fn(async () => [1]);
    const cooldownQuery = query([], { first: null });
    require('../services/messaging/send-customer-message').sendCustomerMessage
      .mockResolvedValueOnce({ sent: true, channel, deliveryOutcome: 'accepted' });
    require('../services/sms-template-renderer').renderSmsTemplate.mockResolvedValueOnce('expiry body');
    require('../services/payment-lifecycle-email').sendPaymentMethodExpiring.mockResolvedValueOnce({ ok: true });
    db.mockImplementation((table) => {
      if (table === 'payment_methods as pm') return query([{
        id: 'pm-1', customer_id: 'cust-1', last_four: '4242', exp_month: '9', exp_year: '2026', card_brand: 'Visa',
      }]);
      if (table === 'customers') return query([], { first: {
        id: 'cust-1', first_name: 'Pat', last_name: 'Customer', phone: '+19415550100', billing_mode: null,
      } });
      if (table === 'sms_log') return cooldownQuery;
      if (table === 'customer_interactions') return query([], { insert: interactionInsert });
      throw new Error(`Unexpected table ${table}`);
    });

    await expect(paymentExpiry.checkExpiringCards()).resolves.toMatchObject({ notified: 1 });
    expect(require('../services/messaging/send-customer-message').sendCustomerMessage)
      .toHaveBeenCalledWith(expect.objectContaining({
        entryPoint: 'payment_expiry_workflow',
        metadata: expect.objectContaining({
          payment_method_id: 'pm-1', expiry_month: '9', expiry_year: '2026', expiry_stage: '7_day',
        }),
      }));
    expect(db.raw).toHaveBeenCalledWith("NOW() - (? * INTERVAL '1 day')", [7]);
    expect(cooldownQuery.whereIn).toHaveBeenCalledWith('status', ['sent', 'delivered']);
    expect(cooldownQuery.whereRaw).toHaveBeenCalledWith("metadata->>'notificationEventKey' = ?", ['payment-expiry:pm-1:9:2026:7_day']);
    expect(interactionInsert).toHaveBeenCalledWith(expect.objectContaining({
      interaction_type: `${channel}_outbound`, channel,
    }));
  });

  test('a dispute-hold suppression of the expiry text is a WAIT: no interaction, no error - the email leg still runs its own gate (Codex r8 P1)', async () => {
    const interactionInsert = jest.fn(async () => [1]);
    const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
    sendCustomerMessage.mockResolvedValueOnce({ sent: false, blocked: true, deliveryOutcome: 'not_sent', code: 'COLLECTION_HOLD_DEFER' });
    require('../services/sms-template-renderer').renderSmsTemplate.mockResolvedValueOnce('expiry body');
    require('../services/payment-lifecycle-email').sendPaymentMethodExpiring.mockResolvedValueOnce({ ok: false, skipped: true, code: 'COLLECTION_HOLD_DEFER' });
    db.mockImplementation((table) => {
      if (table === 'payment_methods as pm') return query([{
        id: 'pm-1', customer_id: 'cust-1', last_four: '4242', exp_month: '9', exp_year: '2026', card_brand: 'Visa',
      }]);
      if (table === 'customers') return query([], { first: {
        id: 'cust-1', first_name: 'Pat', last_name: 'Customer', phone: '+19415550100', billing_mode: null,
      } });
      if (table === 'sms_log') return query([], { first: null });
      if (table === 'customer_interactions') return query([], { insert: interactionInsert });
      throw new Error(`Unexpected table ${table}`);
    });
    await expect(paymentExpiry.checkExpiringCards()).resolves.toMatchObject({ notified: 0 });
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'autopay', entryPoint: 'payment_expiry_workflow' }));
    expect(interactionInsert).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  test.each([
    ['old Email', { ok: true, deduped: true }, 0, 0, false],
    ['failed Email', { ok: false, deliveryOutcome: 'not_sent' }, 0, 0, false],
    ['fresh Email', { ok: true, deliveryOutcome: 'accepted' }, 1, 0, false],
    ['a fresh App bell with failed native transport', { ok: true, deduped: true }, 1, 1, true],
  ])('%s: counted and noted once at most', async (_label, emailOutcome, freshCount, noteCount, freshApp) => {
    const interactionInsert = jest.fn(async () => [1]);
    require('../services/messaging/send-customer-message').sendCustomerMessage.mockResolvedValueOnce(freshApp
      ? { sent: true, channel: 'push', deliveryOutcome: 'accepted', bellPersisted: true,
        pushAcceptedAt: null, deliveredNow: [] }
      : { sent: true, deduped: true, channel: 'push', deliveryOutcome: 'accepted',
        channelResults: { push: { sent: false, deduped: true, deliveryOutcome: 'not_sent',
          reason: 'app_event_already_visible', eventVisibleAt: new Date('2026-09-23T15:00:00Z') } } });
    require('../services/sms-template-renderer').renderSmsTemplate.mockResolvedValueOnce('expiry body');
    require('../services/payment-lifecycle-email').sendPaymentMethodExpiring.mockResolvedValueOnce(emailOutcome);
    db.mockImplementation((table) => {
      if (table === 'payment_methods as pm') return query([{
        id: 'pm-1', customer_id: 'cust-1', last_four: '4242', exp_month: '9', exp_year: '2026', card_brand: 'Visa',
      }]);
      if (table === 'customers') return query([], { first: {
        id: 'cust-1', first_name: 'Pat', last_name: 'Customer', phone: '+19415550100', billing_mode: null,
      } });
      if (table === 'sms_log') return query([], { first: null });
      if (table === 'customer_interactions') return query([], { insert: interactionInsert });
      throw new Error(`Unexpected table ${table}`);
    });

    await expect(paymentExpiry.checkExpiringCards()).resolves.toMatchObject({ notified: freshCount });
    expect(require('../services/messaging/send-customer-message').sendCustomerMessage)
      .toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({
        notificationEventKey: 'payment-expiry:pm-1:9:2026:7_day',
      }) }));
    expect(interactionInsert).toHaveBeenCalledTimes(noteCount);
    if (noteCount) expect(interactionInsert).toHaveBeenCalledWith(expect.objectContaining({
      interaction_type: 'push_outbound', channel: 'push',
    }));
  });
});
