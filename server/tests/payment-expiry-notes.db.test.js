// The daily card-expiry job on the migrated database, two days in a row: one history note per delivered notice, never a second one
// for the same notice. Only the providers are faked (the text/App sender and the email library); the email notice runs through the
// real payment-lifecycle-email, which writes its own note. Made-up customers, removed afterwards; self-skips without DATABASE_URL.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/sms-template-renderer', () => ({ renderSmsTemplate: jest.fn() }));
jest.mock('../services/email-template-library', () => ({
  ...jest.requireActual('../services/email-template-library'), sendTemplate: jest.fn(),
}));

const { randomUUID } = require('crypto');

const SKIP = !process.env.DATABASE_URL;
const suite = SKIP ? describe.skip : describe;

suite('payment expiry history notes on the real schema', () => {
  const customers = [];
  let db;
  let logger;
  let paymentExpiry;
  let sendCustomerMessage;
  let renderSmsTemplate;
  let sendTemplate;
  let etDateString;

  beforeAll(() => {
    db = require('../models/db');
    logger = require('../services/logger');
    paymentExpiry = require('../services/workflows/payment-expiry');
    ({ sendCustomerMessage } = require('../services/messaging/send-customer-message'));
    ({ renderSmsTemplate } = require('../services/sms-template-renderer'));
    ({ sendTemplate } = require('../services/email-template-library'));
    ({ etDateString } = require('../utils/datetime-et'));
  });
  beforeEach(() => {
    jest.clearAllMocks();
    sendTemplate.mockReset();
    sendCustomerMessage.mockReset();
    renderSmsTemplate.mockReset();
  });
  afterEach(async () => {
    const ids = customers.splice(0);
    for (const table of ['customer_interactions', 'sms_log', 'payments', 'payment_methods', 'property_preferences', 'notification_prefs', 'customer_properties']) {
      await db(table).whereIn('customer_id', ids).del();
    }
    await db('customers').whereIn('id', ids).del();
  });
  afterAll(async () => { await db.destroy(); });

  // An Auto Pay card that expires at the end of the current ET month: inside the job's window on any day the suite runs.
  async function customerWithExpiringCard({ email = true } = {}) {
    const id = randomUUID();
    customers.push(id);
    const [year, month] = etDateString(new Date()).split('-');
    await db('customers').insert({
      id, first_name: 'Card', last_name: 'Fixture', active: true, pipeline_stage: 'active_customer',
      phone: `+1555${String(parseInt(id.slice(0, 6), 16) % 10000000).padStart(7, '0')}`,
      email: email ? `card-${id}@example.test` : null,
    });
    await db('payment_methods').insert({
      customer_id: id, processor: 'stripe', method_type: 'card', card_brand: 'Visa', last_four: '4242',
      stripe_payment_method_id: `pm_${id.slice(0, 8)}`, is_default: true, autopay_enabled: true,
      exp_month: String(Number(month)), exp_year: year,
    });
    return id;
  }
  const notes = (customerId) => db('customer_interactions').where({ customer_id: customerId }).orderBy('created_at').select('interaction_type', 'channel', 'subject', 'body');
  const inventoryAlerts = () => db('inventory_alerts').count('* as n').first().then((row) => Number(row.n));

  test('email only (the text template is off, as in production): the email\'s own note, and no second one', async () => {
    const id = await customerWithExpiringCard();
    const alertsBefore = await inventoryAlerts();
    renderSmsTemplate.mockResolvedValue(undefined);
    sendTemplate
      .mockResolvedValueOnce({ sent: true, message: { provider_message_id: 'sg-1' } })
      .mockResolvedValueOnce({ sent: true, deduped: true, message: { provider_message_id: 'sg-1' } });

    expect(await paymentExpiry.checkExpiringCards()).toMatchObject({ notified: 1 });
    expect(await paymentExpiry.checkExpiringCards()).toMatchObject({ notified: 0 });

    const written = await notes(id);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ interaction_type: 'email_outbound', subject: 'payment.method_expiring email sent' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(await inventoryAlerts()).toBe(alertsBefore);
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('text: one note, and the second day sends and notes nothing', async () => {
    const id = await customerWithExpiringCard({ email: false });
    renderSmsTemplate.mockResolvedValue('Your card is expiring.');
    // The real sender logs the accepted text; the job's cooldown reads that row the next day.
    sendCustomerMessage.mockImplementation(async (input) => {
      await db('sms_log').insert({
        customer_id: input.customerId, direction: 'outbound', to_phone: input.to, from_phone: '+15550000000', message_body: input.body,
        message_type: 'payment_expiry', status: 'sent', metadata: JSON.stringify(input.metadata),
      });
      return { sent: true, channel: 'sms', deliveryOutcome: 'accepted' };
    });

    expect(await paymentExpiry.checkExpiringCards()).toMatchObject({ notified: 1 });
    expect(await paymentExpiry.checkExpiringCards()).toMatchObject({ notified: 0 });

    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    const expiry = (await notes(id)).filter((note) => note.subject === 'Payment method expiry notice');
    expect(expiry).toHaveLength(1);
    expect(expiry[0]).toMatchObject({ interaction_type: 'sms_outbound', channel: 'sms', body: expect.stringContaining('****4242') });
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('App: one note, and the already-visible bell is not noted again the next day', async () => {
    const id = await customerWithExpiringCard({ email: false });
    renderSmsTemplate.mockResolvedValue('Your card is expiring.');
    sendCustomerMessage
      .mockResolvedValueOnce({ sent: true, channel: 'push', deliveryOutcome: 'accepted', bellPersisted: true, deliveredNow: [] })
      .mockResolvedValueOnce({
        sent: true, deduped: true, channel: 'push', deliveryOutcome: 'accepted',
        channelResults: { push: { sent: false, deduped: true, deliveryOutcome: 'not_sent', reason: 'app_event_already_visible', eventVisibleAt: new Date() } },
      });

    expect(await paymentExpiry.checkExpiringCards()).toMatchObject({ notified: 1 });
    expect(await paymentExpiry.checkExpiringCards()).toMatchObject({ notified: 0 });

    const expiry = (await notes(id)).filter((note) => note.subject === 'Payment method expiry notice');
    expect(expiry).toHaveLength(1);
    expect(expiry[0]).toMatchObject({ interaction_type: 'push_outbound', channel: 'push' });
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('a failed delivery leaves no note', async () => {
    const id = await customerWithExpiringCard({ email: false });
    renderSmsTemplate.mockResolvedValue('Your card is expiring.');
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, deliveryOutcome: 'not_sent', code: 'CONSENT' });
    expect(await paymentExpiry.checkExpiringCards()).toMatchObject({ notified: 0 });
    expect((await notes(id)).filter((note) => note.subject === 'Payment method expiry notice')).toHaveLength(0);
  });
});
