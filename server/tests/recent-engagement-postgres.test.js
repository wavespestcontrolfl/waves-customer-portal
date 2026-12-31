// Real PostgreSQL: the send window's tie-in (owner 2026-12-26). A customer who was just in touch gets the notice of a
// change at any hour; a text nobody asked for still waits. The real records and the real sender run; only the text
// provider, the clock and the switch are faked. All names and numbers are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/messaging/send-window', () => ({
  ...jest.requireActual('../services/messaging/send-window'), isWithinSendWindowET: jest.fn(() => false),
}));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn() }));

const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');
process.env.JWT_SECRET ||= 'test-only-secret';
const db = require('../models/db');
const gates = require('../config/feature-gates').gates;
const TwilioService = require('../services/twilio');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { customerJustEngaged } = require('../services/messaging/recent-engagement');
const { contactSenderOf } = require('../services/service-contact-events');

jest.setTimeout(60000);
// A number per run: the lookup is by number, and other suites share this database.
const PHONE = testPhone();
const SPOUSE = `+1941${Number(PHONE.slice(5)) + 1}`;
const EMAIL = 'sample.customer@example.com';
const hoursAgo = (h) => new Date(Date.now() - h * 60 * 60 * 1000);

postgres('a customer who was just in touch', () => {
  let customerId; let made; let gateBefore;
  const add = async (table, row) => { const [{ id }] = await db(table).insert(row).returning('id'); made.push([table, id]); return id; };
  const contact = {
    'a text': (at) => add('sms_log', { customer_id: customerId, direction: 'inbound', from_phone: PHONE, to_phone: '+19415550100', message_body: 'Can we move it?', status: 'received', created_at: at }),
    'a call': (at) => add('call_log', { customer_id: customerId, direction: 'inbound', from_phone: PHONE, to_phone: '+19415550100', status: 'completed', created_at: at }),
    'an email': (at) => add('emails', { gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: EMAIL, customer_id: customerId, label_ids: JSON.stringify(['INBOX']), received_at: at }),
    'a portal message': async (at) => {
      const open = await db('conversations').where({ customer_id: customerId, channel: 'portal' }).first('id');
      const cv = open?.id || await add('conversations', { customer_id: customerId, channel: 'portal', our_endpoint_id: 'portal' });
      return add('messages', { conversation_id: cv, channel: 'portal', direction: 'inbound', author_type: 'customer', body: 'Please cancel my plan', created_at: at });
    },
    'the portal reschedule button': (at) => add('service_requests', { customer_id: customerId, category: 'schedule_change', source: 'customer_portal_reschedule', subject: 'Reschedule request', created_at: at }),
    'a portal request': (at) => add('service_requests', { customer_id: customerId, category: 'other', subject: 'Move my visit', metadata: JSON.stringify({ writer: 'portal_form' }), created_at: at }),
  };
  const engaged = (phone = PHONE) => customerJustEngaged({ customerId, phone });
  const text = (type, over = {}) => sendCustomerMessage({
    to: PHONE, body: 'Waves: your visit moved to Tuesday.', channel: 'sms', audience: 'customer', purpose: 'appointment_confirmation',
    customerId, identityTrustLevel: 'phone_matches_customer', metadata: { original_message_type: type }, ...over,
  });

  beforeEach(async () => {
    made = [];
    gateBefore = gates.smsSendWindow;
    gates.smsSendWindow = true;
    TwilioService.sendSMS.mockReset().mockResolvedValue({ success: true, sid: `SM${randomUUID().replace(/-/g, '')}` });
    customerId = await add('customers', { first_name: 'Sample', last_name: 'Customer', phone: PHONE, email: EMAIL });
  });
  afterEach(async () => {
    gates.smsSendWindow = gateBefore;
    await db('messaging_audit_log').where({ customer_id: customerId }).del().catch(() => {});
    for (const [table, id] of made.reverse()) await db(table).where({ id }).del();
  });
  afterAll(() => db.destroy());

  test.each(Object.keys(contact))('%s counts for 12 hours, then no longer', async (kind) => {
    expect(await engaged()).toBe(false);
    await contact[kind](hoursAgo(13));
    expect(await engaged()).toBe(false);
    await contact[kind](hoursAgo(2));
    expect(await engaged()).toBe(true);
  });

  test('our own texts, a spam email and a request the office typed are not the customer reaching out', async () => {
    await add('sms_log', { customer_id: customerId, direction: 'outbound', from_phone: '+19415550100', to_phone: PHONE, message_body: 'Hi', status: 'sent', created_at: hoursAgo(1) });
    await add('emails', { gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: EMAIL, customer_id: customerId, label_ids: JSON.stringify(['SPAM']), received_at: hoursAgo(1) });
    await add('service_requests', { customer_id: customerId, category: 'other', subject: 'Office note', created_at: hoursAgo(1) });
    expect(await engaged()).toBe(false);
  });

  test('a foreign number with the same last ten digits is somebody else; the same number in another format is not', async () => {
    const from = (phone) => add('sms_log', { direction: 'inbound', from_phone: phone, to_phone: '+19415550100', message_body: 'Hi', status: 'received', created_at: hoursAgo(1) });
    await from(`+44${PHONE.slice(2)}`);
    expect(await engaged()).toBe(false);
    await from(`(${PHONE.slice(2, 5)}) ${PHONE.slice(5, 8)}-${PHONE.slice(8)}`);
    expect(await engaged()).toBe(true);
  });

  test('another person on the account who was not in touch is not texted at night', async () => {
    await contact['a text'](hoursAgo(1));
    expect(await engaged(SPOUSE)).toBe(false);
  });

  test.each(['messages', 'service_requests'])('%s: what an added contact wrote in the portal counts for that contact, not the account holder', async (table) => {
    const metadata = JSON.stringify({ writer: 'portal_form', contactSender: contactSenderOf({ slot: 1, name: 'Sample Spouse', phoneKey: SPOUSE.slice(2) }) });
    const id = await contact[table === 'messages' ? 'a portal message' : 'a portal request'](hoursAgo(1));
    await db(table).where({ id }).update({ metadata });
    expect(await engaged()).toBe(false);
    expect(await engaged(SPOUSE)).toBe(true);
  });

  test.each(['appointment_rescheduled', 'appointment_cancelled', 'confirmation'])('at night the %s notice goes after contact, and waits without it', async (type) => {
    expect(await text(type)).toMatchObject({ sent: false, code: 'QUIET_HOURS_HOLD' });
    expect(TwilioService.sendSMS).not.toHaveBeenCalled();
    await contact['a call'](hoursAgo(1));
    expect(await text(type)).toMatchObject({ sent: true });
    expect(TwilioService.sendSMS).toHaveBeenCalledTimes(1);
  });

  test('a reminder waits for morning even after contact', async () => {
    await contact['a text'](hoursAgo(1));
    expect(await text('reminder_24h', { purpose: 'appointment_reminder_24h' })).toMatchObject({ sent: false, code: 'QUIET_HOURS_HOLD' });
  });

  test('an unreadable record waits for morning', async () => {
    const broken = () => { throw new Error('down'); };
    expect(await customerJustEngaged({ customerId, phone: PHONE }, broken)).toBe(false);
  });
});
