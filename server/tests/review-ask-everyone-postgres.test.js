// Real PostgreSQL transactions (rolled back): automatic review asks under GATE_REVIEW_ASK_EVERYONE_SINCE (owner
// 2026-12-28). A complaint makes the ask wait until it is resolved, a failed payment does not hold it, and a cadence
// started before the switch keeps the old holds. The real cadence runner and complaint check; only the text provider
// is faked. All names and numbers are synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET ||= 'test-only-secret';
process.env.GATE_REVIEW_SEQUENCES = 'true'; // read once, when the module loads
const mockHandle = { trx: null };
jest.mock('../models/db', () => {
  const call = (...args) => mockHandle.trx(...args);
  return new Proxy(call, { get: (_t, key) => { const v = mockHandle.trx?.[key]; return typeof v === 'function' ? v.bind(mockHandle.trx) : v; } });
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../utils/cron-lock', () => ({ ...jest.requireActual('../utils/cron-lock'), runExclusive: jest.fn(async (_name, work) => work()) }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const Review = require('../services/review-request');
const { reviewAskEveryoneApplies } = require('../config/feature-gates');

jest.setTimeout(60000);
const HOUR = 3600000;
const ago = (hours) => new Date(Date.now() - hours * HOUR);

test('the switch is a time: only a cadence started at or after it, once it has passed', () => {
  const now = new Date('2027-01-05T15:00:00Z');
  const on = (value, startedAt) => reviewAskEveryoneApplies(startedAt, { GATE_REVIEW_ASK_EVERYONE_SINCE: value }, now);
  expect(on('2027-01-05T10:00:00-05:00', '2027-01-05T15:00:00Z')).toBe(true);
  expect(on('2027-01-05T10:00:00-05:00', '2027-01-05T14:59:59Z')).toBe(false);
  expect(on('2027-01-05T11:00:00-05:00', '2027-01-05T16:30:00Z')).toBe(false); // still ahead
  for (const value of [undefined, '', 'true', '2027-01-05', '2027-01-05T10:00:00']) expect(on(value, '2027-01-05T15:00:00Z')).toBe(false);
});

postgres('automatic review asks', () => {
  let database; let trx; let who;
  const add = async (table, row) => (await trx(table).insert(row).returning('id'))[0].id;
  const cadence = async (startedAt = new Date()) => {
    const visit = await add('scheduled_services', { customer_id: who, scheduled_date: etDateString(new Date()), status: 'completed', service_type: 'Pest Control' });
    return add('review_sequences', {
      customer_id: who, scheduled_service_id: visit, status: 'active', current_step: 0, touches_sent: 0,
      plan: JSON.stringify([{ channel: 'sms', templateKey: 'day0_ask', dayOffset: 0 }]),
      started_by: 'post_service', decision: JSON.stringify({ reason: 'after_report' }), started_at: startedAt, next_run_at: ago(0.01),
    });
  };
  const tick = async (id) => {
    await trx('review_sequences').where({ id, status: 'active' }).update({ next_run_at: ago(0.01) });
    return Review._runSequenceStep(id);
  };
  const row = (id) => trx('review_sequences').where({ id }).first();
  const texts = () => sendCustomerMessage.mock.calls.length;
  const complaint = (patch = {}) => add('service_requests', { customer_id: who, category: 'complaint', subject: 'Not happy', description: 'The spray was terrible', status: 'new', created_at: ago(2), ...patch });
  const said = (body, at) => trx('sms_log').insert({
    customer_id: who, direction: 'inbound', from_phone: '+19415550142', to_phone: '+15555559100', message_body: body, message_type: 'inbound', status: 'received',
    twilio_sid: `SM${randomUUID().replace(/-/g, '')}`, created_at: at,
  });

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use an isolated local/CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    // Noon today: from 5 PM the evening stop answers before the complaint does. Only the clock is fixed; timers stay real for the database.
    jest.useFakeTimers({ now: parseETDateTime(`${etDateString(new Date())}T12:00`), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'] });
    process.env.GATE_REVIEW_ASK_EVERYONE_SINCE = ago(1).toISOString();
    trx = await database.transaction();
    mockHandle.trx = trx;
    sendCustomerMessage.mockReset().mockImplementation(async () => ({ sent: true, deliveryOutcome: 'accepted', providerMessageId: `SM${randomUUID().replace(/-/g, '')}` }));
    who = await add('customers', { first_name: 'Sample', last_name: 'Customer', phone: '+19415550142', address_line1: '12 Heron Way', city: 'Parrish', zip: '34219' });
  });
  afterEach(async () => { jest.useRealTimers(); delete process.env.GATE_REVIEW_ASK_EVERYONE_SINCE; await trx.rollback(); });
  afterAll(() => database?.destroy());

  test('an open complaint makes the ask wait, day by day; once the office resolves it, the ask goes', async () => {
    const id = await cadence();
    const request = await complaint();
    await said('This was terrible service', ago(2));
    for (let day = 0; day < 3; day += 1) {
      expect(await tick(id)).toMatchObject({ deferred: true, reason: 'complaint_open' });
      const held = await row(id);
      expect(held).toMatchObject({ status: 'active', current_step: 0, touches_sent: 0 });
      expect(new Date(held.next_run_at).getTime() - Date.now()).toBeGreaterThan(23 * HOUR);
    }
    expect(texts()).toBe(0);
    await trx('service_requests').where({ id: request }).update({ status: 'resolved', resolved_at: new Date() });
    await tick(id);
    expect(texts()).toBe(1);
    expect(await row(id)).toMatchObject({ touches_sent: 1 });
  });

  test('a complaint handed off by the chat waits the same way, however old', async () => {
    const id = await cadence();
    const escalation = await add('ai_escalations', { customer_id: who, reason: 'complaint', status: 'pending', created_at: ago(24 * 20) });
    expect(await tick(id)).toMatchObject({ reason: 'complaint_open' });
    await trx('ai_escalations').where({ id: escalation }).update({ status: 'resolved', updated_at: new Date() });
    await tick(id);
    expect(texts()).toBe(1);
  });

  test('new complaint words after the old complaint was resolved still stop the ask', async () => {
    const id = await cadence();
    await complaint({ status: 'resolved', resolved_at: ago(5), created_at: ago(30) });
    await said('Still not happy, this is awful', ago(1));
    expect(await tick(id)).toMatchObject({ stepSkipped: true, reason: 'ask_held_friction' });
    expect(texts()).toBe(0);
  });

  const failedPayment = async () => {
    const invoice = await add('invoices', { customer_id: who, invoice_number: `T-${randomUUID().slice(0, 8)}`, token: randomUUID(), status: 'sent', total: 100, subtotal: 100, title: 'Service', created_at: ago(3) });
    await trx('autopay_log').insert({ customer_id: who, event_type: 'charge_failed', details: JSON.stringify({ invoice_id: invoice }), created_at: ago(2) });
  };

  test('a failed payment does not hold the ask', async () => {
    const id = await cadence();
    await failedPayment();
    await tick(id);
    expect(texts()).toBe(1);
  });

  test('an overdue bill does not hold the ask either; a cadence started before the switch still waits for it', async () => {
    const gates = require('../config/feature-gates');
    const real = gates.isEnabled;
    // The overdue-bill hold runs with the tech-voice asks, as in production.
    const spy = jest.spyOn(gates, 'isEnabled').mockImplementation((gate) => gate === 'reviewAskTechVoice' || real(gate));
    try {
      await add('invoices', { customer_id: who, invoice_number: `T-${randomUUID().slice(0, 8)}`, token: randomUUID(), status: 'overdue', total: 100, subtotal: 100, title: 'Service', due_date: etDateString(ago(24 * 10)), sent_at: ago(24 * 20), created_at: ago(24 * 20) });
      const before = await cadence(ago(2));
      expect(await tick(before)).toMatchObject({ deferred: true });
      expect((await row(before)).payment_hold_since).not.toBeNull();
      expect(texts()).toBe(0);
      await trx('review_sequences').where({ id: before }).del();
      await tick(await cadence());
      expect(texts()).toBe(1);
    } finally { spy.mockRestore(); }
  });

  test('a cadence started before the switch keeps the old holds: nothing held is let go when it is turned on', async () => {
    const paying = await cadence(ago(2));
    await failedPayment();
    expect(await tick(paying)).toMatchObject({ deferred: true });
    await trx('review_sequences').where({ id: paying }).del();
    await trx('autopay_log').where({ customer_id: who }).del();
    const complaining = await cadence(ago(2));
    await complaint();
    expect(await tick(complaining)).toMatchObject({ stepSkipped: true, reason: 'ask_held_friction' });
    expect(texts()).toBe(0);
  });

  test('a customer who already left a review is still not asked', async () => {
    const id = await cadence();
    await trx('customers').where({ id: who }).update({ has_left_google_review: true });
    await tick(id);
    expect(texts()).toBe(0);
  });
});
