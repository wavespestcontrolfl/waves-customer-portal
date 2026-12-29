const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;
/**
 * A stop moved later after its customer was told an hour (GATE_BOOKING_ROUTE_OFFERS), on real PostgreSQL: every screen and
 * assistant names the window the customer was TOLD, and every route model keeps the technician inside it. Synthetic rows in
 * one rolled-back transaction.
 */
let mockConn;
let mockCustomerId;
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_t, _this, args) => mockConn(...args),
  get: (_t, prop) => {
    const value = mockConn[prop];
    return typeof value === 'function' ? value.bind(mockConn) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/auth', () => ({
  ...jest.requireActual('../middleware/auth'),
  authenticate: (req, _res, next) => { req.customerId = mockCustomerId; req.customer = { id: mockCustomerId, active: true }; next(); },
}));

const { randomBytes, randomUUID } = require('node:crypto');
const express = require('express');
const { addETDays, etDateString, parseETDateTime } = require('../utils/datetime-et');

jest.setTimeout(120000);

const DAY = etDateString(addETDays(new Date(), 1));
const ON = { GATE_ADMIN_ARRIVAL_WINDOWS: 'true', GATE_SCHEDULING_CAPACITY: 'plan', GATE_BOOKING_ROUTE_OFFERS: 'true', GATE_APPOINTMENT_PAGE: 'true' };

maybeDescribe('the window a customer was told, after its stop moved later', () => {
  let database;
  let server;
  let visit;
  const saved = {};
  const token = randomBytes(32).toString('hex');

  beforeAll(async () => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    for (const key of Object.keys(ON)) saved[key] = process.env[key];
    const app = express();
    app.use(express.json());
    app.use('/schedule', require('../routes/schedule'));
    app.use('/appointment', require('../routes/appointment-public'));
    app.use('/track', require('../routes/track-public'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    if (database) await database.destroy();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });

  // Told noon to 2 PM by a delivered 24-hour text; a booking then moved the stop to 1 PM.
  beforeEach(async () => {
    Object.assign(process.env, ON);
    mockConn = await database.transaction();
    mockCustomerId = randomUUID();
    const techId = randomUUID();
    visit = randomUUID();
    await mockConn('technicians').insert({ id: techId, name: 'Synthetic Told', employment_status: 'active', field_dispatchable: true });
    await mockConn('customers').insert({
      id: mockCustomerId, first_name: 'Toldzq', last_name: 'Fixturezq', email: `${mockCustomerId}@example.invalid`, phone: '+19415553777', address_line1: '1 Told Test Lane',
      city: 'Test City', state: 'FL', zip: '00000', latitude: 27.4, longitude: -82.4, active: true, pipeline_stage: 'active_customer',
    });
    await mockConn('scheduled_services').insert({
      id: visit, customer_id: mockCustomerId, technician_id: techId, scheduled_date: DAY, service_type: 'Quarterly Pest Control Service', status: 'pending',
      window_start: '13:00', window_end: '14:00', estimated_duration_minutes: 60, lat: 27.4, lng: -82.4, reschedule_token: token, track_view_token: token,
    });
    await mockConn('reschedule_log').insert({
      scheduled_service_id: visit, customer_id: mockCustomerId, original_date: DAY, new_date: DAY, original_window: '12:00-13:00', new_window: '13:00-14:00',
      reason_code: 'other', initiated_by: 'booking_make_room',
    });
    await mockConn('messaging_audit_log').insert({
      to_hash: 'zq', body_hash: 'zq', to_last4: '0000', customer_id: mockCustomerId, appointment_id: visit, purpose: 'appointment_reminder_24h', channel: 'sms', audience: 'customer',
      provider_message_id: `SM${randomUUID().replace(/-/g, '')}`, sent_at: new Date(Date.now() - 3600000),
      metadata: JSON.stringify({ rendered_slot_ms: parseETDateTime(`${DAY}T12:00`).getTime(), scheduled_service_id: visit }),
    });
  });
  afterEach(() => mockConn.rollback());

  const row = () => mockConn('scheduled_services').where({ id: visit }).first();
  const get = async (path) => (await fetch(`http://127.0.0.1:${server.address().port}${path}`));
  const told = () => require('../services/scheduling/told-window');

  test('the told start is found for a stop a booking moved; a staff move and the gate off read nothing', async () => {
    expect(await told().toldStarts(mockConn, [await row()])).toEqual(new Map([[visit, '12:00']]));
    delete process.env.GATE_BOOKING_ROUTE_OFFERS;
    expect((await told().toldStarts(mockConn, [await row()])).size).toBe(0);
    process.env.GATE_BOOKING_ROUTE_OFFERS = 'true';
    await mockConn('reschedule_log').where({ scheduled_service_id: visit }).update({ initiated_by: 'admin' });
    expect((await told().toldStarts(mockConn, [await row()])).size).toBe(0);
  });

  test('after a later staff move the staff time stands, with or without a move record', async () => {
    const promise = async () => (await require('../services/auto-dispatch/told-visits').loadPromiseFacts(mockConn, [visit])).get(visit);
    const shown = async () => (await (await get('/schedule')).json()).upcoming[0].windowStart;
    expect(await shown()).toMatch(/^12:00/);
    // The office's edit window saves a new hour without a move record; the promise record still holds noon.
    await mockConn('scheduled_services').where({ id: visit }).update({ window_start: '14:00', window_end: '15:00' });
    expect((await promise()).start).toEqual(parseETDateTime(`${DAY}T12:00`));
    expect((await told().toldStarts(mockConn, [await row()])).size).toBe(0);
    expect(await shown()).toMatch(/^14:00/);
    // Recorded staff moves to 2 PM and back to 1 PM: the newest move decides, not the hour alone.
    const staffMove = (from, to, minutes) => mockConn('reschedule_log').insert({
      scheduled_service_id: visit, customer_id: mockCustomerId, original_date: DAY, new_date: DAY, original_window: from, new_window: to,
      reason_code: 'other', initiated_by: 'admin', created_at: new Date(Date.now() + minutes * 60000),
    });
    await staffMove('13:00-14:00', '14:00-15:00', 1);
    await staffMove('14:00-15:00', '13:00-14:00', 2);
    await mockConn('scheduled_services').where({ id: visit }).update({ window_start: '13:00', window_end: '14:00' });
    expect(await shown()).toMatch(/^13:00/);
  });

  test('a longer visit saved by staff at the same start keeps the told window', async () => {
    await mockConn('reschedule_log').insert({
      scheduled_service_id: visit, customer_id: mockCustomerId, original_date: DAY, new_date: DAY, original_window: '13:00-14:00', new_window: '13:00-14:30',
      reason_code: 'other', initiated_by: 'admin', created_at: new Date(Date.now() + 60000),
    });
    expect(await told().toldStarts(mockConn, [await row()])).toEqual(new Map([[visit, '12:00']]));
  });

  test('a failed read leaves the booked window and the transaction usable', async () => {
    const rows = [{ id: 'not-a-uuid', scheduled_date: DAY, window_start: '13:00' }];
    expect(await told().atToldStart(mockConn, rows)).toBe(rows);
    expect(await row()).toMatchObject({ id: visit });
  });

  test('the customer portal shows the told window, and a confirm with the hour it showed is accepted', async () => {
    const next = await (await get('/schedule/next')).json();
    expect((next.next || next.service || next).windowStart).toMatch(/^12:00/);
    const { upcoming } = await (await get('/schedule')).json();
    expect(upcoming[0].windowStart).toMatch(/^12:00/);
    const { shownSlotFor } = require('../services/time-display');
    expect(await shownSlotFor(mockConn, await row(), { date: DAY, windowStart: '12:00' })).toEqual({ date: DAY, windowStart: '13:00' });
    expect(await shownSlotFor(mockConn, await row(), { date: DAY, windowStart: '10:00' })).toEqual({ date: DAY, windowStart: '10:00' });
  });

  test('the appointment page, its calendar file and the tracker show the told window', async () => {
    const page = await (await get(`/appointment/${token}`)).json();
    expect(page.appointment).toMatchObject({ windowStart: '13:00', arrivalWindow: expect.stringMatching(/^12/) });
    const ics = await (await get(`/appointment/${token}/calendar.ics`)).text();
    expect(ics).toMatch(/DTSTART[^\r\n]*T(120000|1[67]0000Z)/);
    const track = await (await get(`/track/${token}`)).json();
    expect(track.window.start).toContain(`${DAY}T12:00`);
  });

  test('the assistants quote the told window', async () => {
    const { executeToolCall } = require('../services/ai-assistant/tools');
    const answer = await executeToolCall('get_upcoming_services', { customer_id: mockCustomerId }, mockCustomerId);
    expect(JSON.stringify(answer)).toContain('12:00');
    const facts = await require('../services/email/email-draft-facts').buildEmailDraftFacts({ customer: await mockConn('customers').where({ id: mockCustomerId }).first(), receivedAt: new Date(), conn: mockConn });
    expect(facts).toContain('between 12:00 PM and 2:00 PM');
    const route = await require('../services/intelligence-bar/tech-tools').executeTechTool('get_my_route', { date: DAY }, { techId: (await row()).technician_id });
    expect(route.stops[0]).toMatchObject({ time_window: '13:00:00', customer_told_window: '12:00-14:00' });
  });

  test('the technician feed carries the told window and no office field; with the gate off it carries nothing', async () => {
    const { attachOfficeToldFields } = require('../routes/admin-schedule');
    const feed = async () => { const rows = [{ id: visit, scheduledDate: DAY, status: 'pending' }]; await attachOfficeToldFields({ techRole: 'technician' }, rows); return rows[0]; };
    expect(await feed()).toEqual({ id: visit, scheduledDate: DAY, status: 'pending', told: { level: 'hour', dayOnly: false, date: DAY, window: '12:00 PM - 2:00 PM' } });
    delete process.env.GATE_BOOKING_ROUTE_OFFERS;
    expect(await feed()).toEqual({ id: visit, scheduledDate: DAY, status: 'pending' });
  });

  test('staff insert checks and the night order hold the technician to the end of the told window', async () => {
    const saved13 = await row();
    const context = await require('../services/scheduling/arrival-route').loadArrivalRouteContext({
      conn: mockConn, date: DAY, technicianId: saved13.technician_id, prospective: { lat: 27.4, lng: -82.4, estimated_duration_minutes: 60 },
    });
    expect(context.rows.find((stop) => stop.id === visit).arrivalRange).toEqual({ startMin: 780, endMin: 840 });
    const { violatesWindowFeasibility } = require('../services/route-reorder')._internals;
    const RouteOptimizer = require('../services/route-optimizer');
    // Two hours of work from 1 PM on: the stop is reached after 2 PM, inside 1 to 3 PM but outside the told window.
    const first = { id: 'first', window_start: '13:00', window_end: '14:30', estimated_duration_minutes: 90, lat: 27.4, lng: -82.41 };
    const late = async (stop) => violatesWindowFeasibility(RouteOptimizer, [first, stop], [first, stop], null, 780, { lat: 27.4, lng: -82.41 });
    expect(await late(saved13)).toBe(false);
    expect(await late((await told().withToldRanges(mockConn, [saved13]))[0])).toBe(true);
  });
});
