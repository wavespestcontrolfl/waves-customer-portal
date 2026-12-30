/**
 * Several services booked at one time, against a real migrated schema: the confirmation text names them all, the page
 * lists them and offers no slot picker, one confirm covers them, and no link moves only one. Synthetic customers only,
 * and nothing is sent (the message senders are stubbed). Runs when DATABASE_URL is set (CI's "DB-gated suites" step, or
 * a private local clone named waves_qa_<32 hex>). It inserts its own rows and deletes exactly those.
 */
jest.mock('../models/db', () => new Proxy((...args) => mockPg(...args), {
  get: (_, key) => {
    if (key === 'transaction' && mockBeforeTransaction) return async (...args) => { const before = mockBeforeTransaction; mockBeforeTransaction = null; await before(); return mockPg.transaction(...args); };
    return typeof mockPg[key] === 'function' ? mockPg[key].bind(mockPg) : mockPg[key];
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn(async () => ({ sent: true, providerMessageId: 'SMfixture', deliveryOutcome: 'accepted' })) }));
jest.mock('../services/appointment-email', () => ({ sendAppointmentConfirmationEmail: jest.fn(async () => ({ ok: true })), sendAppointmentReminderEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/short-url', () => ({ shortenOrPassthrough: jest.fn(async (url) => url), existingShortUrlFor: jest.fn(async () => null) }));
jest.mock('../services/weather-forecast', () => ({ getDailyRainOutlookBounded: jest.fn(async () => null) }));

const knex = require('knex');
const { testPhone } = require('./helpers/test-phone');
const express = require('express');
const { randomUUID } = require('node:crypto');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');

const SKIP = !process.env.DATABASE_URL;
const connection = process.env.DATABASE_URL;
if (connection) {
  const url = new URL(connection);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  const own = /^\/waves_qa_[0-9a-f]{32}$/.test(url.pathname) || (process.env.CI === 'true' && url.pathname === '/waves_test');
  if (!local || !own) throw new Error('Same-slot Postgres tests require a private waves_qa_ clone or CI\'s waves_test.');
}
const postgres = SKIP ? describe.skip : describe;
let mockPg;
let mockBeforeTransaction = null; // runs once, just before the code under test opens its next transaction
jest.setTimeout(60000);

const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const ENV = { GATE_APPOINTMENT_PAGE: 'true', GATE_DAY_ONLY_PROMISE: 'false', JWT_SECRET: 'same-slot-test-secret-0123456789abcdef' };
const DAY = etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), 10));
const THREE = ['Quarterly Pest Control Service', 'Monthly Lawn Care Service', 'Quarterly Tree & Shrub Care Service'];
const NAMES = ['Quarterly Pest Control', 'Monthly Lawn Care', 'Quarterly Tree & Shrub Care'];

postgres('several services booked at one time', () => {
  const made = { customers: [], techs: [] };
  const savedEnv = {};
  let Reminders; let link; let sendBookingConfirmations; let server; let base; let tech; let otherTech;

  beforeAll(async () => {
    Object.keys(ENV).forEach((k) => { savedEnv[k] = process.env[k]; process.env[k] = ENV[k]; });
    mockPg = knex({ client: 'pg', connection, pool: { min: 0, max: 6 } });
    Reminders = require('../services/appointment-reminders');
    link = require('../services/reschedule-link');
    ({ sendBookingConfirmations } = require('../services/multi-service-booking-split'));
    [tech, otherTech] = [randomUUID(), randomUUID()];
    made.techs.push(tech, otherTech);
    await mockPg('technicians').insert(made.techs.map((id, i) => ({ id, name: `Fixture Technician ${i}`, role: 'technician', active: true })));
    const app = express();
    app.use(express.json());
    app.use('/a', require('../routes/appointment-public'));
    await new Promise((ready) => { server = app.listen(0, '127.0.0.1', ready); });
    base = `http://127.0.0.1:${server.address().port}/a`;
  });
  beforeEach(() => sendCustomerMessage.mockClear());
  afterAll(async () => {
    Object.keys(savedEnv).forEach((k) => { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; });
    if (server) await new Promise((done) => { server.close(done); });
    if (!mockPg) return;
    const visits = mockPg('scheduled_services').whereIn('customer_id', made.customers).select('id');
    await mockPg('job_status_history').whereIn('job_id', visits).del();
    await mockPg('scheduled_service_addons').whereIn('scheduled_service_id', visits).del();
    for (const t of ['messaging_audit_log', 'appointment_reminders', 'scheduled_services', 'customer_properties', 'notification_prefs']) await mockPg(t).whereIn('customer_id', made.customers).del();
    await mockPg('customers').whereIn('id', made.customers).del();
    await mockPg('technicians').whereIn('id', made.techs).del();
    await mockPg.destroy();
  });

  async function stop(services, more = () => ({})) {
    const id = randomUUID();
    made.customers.push(id);
    await mockPg('customers').insert({
      id, first_name: 'Jordan', last_name: 'Synthetic', email: `${id}@example.invalid`, active: true, property_type: 'residential',
      phone: testPhone(), address_line1: '1 Example Court', city: 'Parrish', state: 'FL', zip: '34219',
      pipeline_stage: 'active_customer', autopay_enabled: false, line_type: 'mobile',
    });
    const [home] = await mockPg('customer_properties').insert({ customer_id: id, is_primary: true, active: true, address_line1: '1 Example Court', city: 'Parrish', state: 'FL', zip: '34219', source: 'manual' }).returning('id');
    const visits = [];
    for (const [i, service] of services.entries()) {
      const [row] = await mockPg('scheduled_services').insert({
        customer_id: id, property_id: home.id, technician_id: tech, service_type: service, scheduled_date: DAY, window_start: '09:00', window_end: '10:00',
        status: 'pending', track_state: 'scheduled', estimated_duration_minutes: 60, reschedule_token: randomUUID().replace(/-/g, '').repeat(2),
        created_at: new Date(Date.now() - 60000 + i * 1000), ...more(i),
      }).returning('*');
      visits.push(row);
      await mockPg('appointment_reminders').insert({
        scheduled_service_id: row.id, customer_id: id, appointment_time: parseETDateTime(`${DAY}T${row.window_start.slice(0, 5)}`), service_type: service,
        source: 'admin_manual', confirmation_sent: i > 0, created_at: row.created_at,
      });
    }
    return { id, visits };
  }
  const page = async (visit) => (await fetch(`${base}/${visit.reschedule_token}`)).json();
  const confirm = async (visit, shown) => {
    const res = await fetch(`${base}/${visit.reschedule_token}/confirm`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: DAY, windowStart: '09:00', membershipKey: shown?.service?.visit?.membershipKey || null }),
    });
    return { status: res.status, body: await res.json() };
  };
  const statuses = async ({ visits }) => (await mockPg('scheduled_services').whereIn('id', visits.map((v) => v.id)).orderBy('created_at').select('status')).map((v) => v.status);
  const bodies = () => sendCustomerMessage.mock.calls.map(([m]) => m.body);

  test('one confirmation text, sent by the last save, names every service', async () => {
    const s = await stop(THREE);
    const [first, second, third] = s.visits;
    const send = (visit, more) => sendBookingConfirmations(Reminders, mockPg, [{ id: visit.id, confirmation: more.first }], { customerId: s.id, ...more });
    await send(first, { first: true, moreServicesComing: true });
    await send(second, {});
    expect(bodies()).toEqual([]);
    await send(third, { confirmVisitId: first.id });
    expect(bodies()).toHaveLength(1);
    expect(bodies()[0]).toContain('your Waves Quarterly Pest Control, Monthly Lawn Care and Quarterly Tree & Shrub Care services are booked for ');
    expect(bodies()[0]).toContain(first.reschedule_token);
    expect(bodies()[0]).not.toMatch(/reschedule\//i);
  });

  test('a visit of another customer is never confirmed by a save', async () => {
    const [mine, theirs] = [await stop([THREE[0]]), await stop([THREE[1]])];
    await sendBookingConfirmations(Reminders, mockPg, [], { customerId: mine.id, confirmVisitId: theirs.visits[0].id });
    expect(bodies()).toEqual([]);
  });

  test('one service reads as it always has', async () => {
    const { visits: [only] } = await stop([THREE[0]]);
    await Reminders.sendConfirmation(only.id);
    expect(bodies()[0]).toContain('your Waves Quarterly Pest Control Service is booked for ');
    const shown = await page(only);
    expect(shown.service).not.toHaveProperty('names');
    expect(shown.service.visit).toBeUndefined();
    expect(shown.rescheduleToken).toBe(only.reschedule_token);
  });

  test('add-ons on one visit are services too: named and listed, and the visit still moves online', async () => {
    const { visits: [only] } = await stop([THREE[0]]);
    await mockPg('scheduled_service_addons').insert({ scheduled_service_id: only.id, service_name: THREE[1] });
    await Reminders.sendConfirmation(only.id);
    expect(bodies()[0]).toContain('your Waves Quarterly Pest Control and Monthly Lawn Care services are booked for ');
    const shown = await page(only);
    expect(shown.service.names).toEqual(NAMES.slice(0, 2));
    expect(shown.rescheduleToken).toBe(only.reschedule_token);
  });

  test('the page lists every service from any of their links, with no slot picker, and no link moves one alone', async () => {
    const { visits } = await stop(THREE);
    for (const visit of visits) {
      const shown = await page(visit);
      expect(shown.state).toBe('upcoming');
      expect(shown.service.names).toEqual(NAMES);
      expect(shown.rescheduleToken).toBeNull();
      expect((await link.buildRescheduleLink(visit.id, visit.customer_id)).url || null).toBeNull();
    }
  });

  test('one confirm covers every service, from any of their links', async () => {
    for (const tapped of [0, 2]) {
      const s = await stop(THREE);
      expect(await confirm(s.visits[tapped], await page(s.visits[tapped]))).toEqual({ status: 200, body: { success: true, confirmed: true } });
      expect(await statuses(s)).toEqual(['confirmed', 'confirmed', 'confirmed']);
      expect(await mockPg('job_status_history').whereIn('job_id', s.visits.map((v) => v.id))).toHaveLength(3);
      expect((await page(s.visits[1])).confirmed).toBe(true);
    }
  });

  test('a service added or cancelled after the page loaded reloads it, and confirms nothing', async () => {
    const s = await stop(THREE);
    const shown = await page(s.visits[0]);
    await mockPg('scheduled_services').where({ id: s.visits[2].id }).update({ status: 'cancelled' });
    expect(await confirm(s.visits[0], shown)).toMatchObject({ status: 409, body: { code: 'CHANGED' } });
    expect(await confirm(s.visits[0], null)).toMatchObject({ status: 409, body: { code: 'CHANGED' } });
    expect(await statuses(s)).toEqual(['pending', 'pending', 'cancelled']);
    expect((await confirm(s.visits[0], await page(s.visits[0]))).status).toBe(200);
    expect(await statuses(s)).toEqual(['confirmed', 'confirmed', 'cancelled']);
  });

  test.each([['pending'], ['confirmed']])('a service booked after the confirm\'s first read is found under its lock and reloads the page (this one %s)', async (status) => {
    const s = await stop(THREE.slice(0, 2), (i) => (i ? { status: 'cancelled' } : { status, customer_confirmed: status === 'confirmed' }));
    const shown = await page(s.visits[0]);
    mockBeforeTransaction = () => mockPg('scheduled_services').where({ id: s.visits[1].id }).update({ status: 'pending' });
    expect(await confirm(s.visits[0], shown)).toMatchObject({ status: 409, body: { code: 'CHANGED' } });
    expect(mockBeforeTransaction).toBeNull();
    expect(await statuses(s)).toEqual([status, 'pending']);
  });

  test.each([
    ['another technician', () => ({ technician_id: otherTech })],
    ['another time', () => ({ window_start: '13:00', window_end: '14:00' })],
    ['a cancelled visit', () => ({ status: 'cancelled' })],
  ])('%s is not part of the stop', async (_, over) => {
    const s = await stop(THREE.slice(0, 2), (i) => (i ? over() : {}));
    const shown = await page(s.visits[0]);
    expect(shown.service).not.toHaveProperty('names');
    expect(shown.rescheduleToken).toBe(s.visits[0].reschedule_token);
    await confirm(s.visits[0], shown);
    expect((await statuses(s))[1]).toBe(s.visits[1].status);
  });
});
