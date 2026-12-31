// Real migrated PostgreSQL, synthetic records, rolled back after every test. What a technician may do to their own visit that was
// the office's (owner 2026-12-30): release a hold, text the card link, resend the agreement, and put right the time on site and
// the re-entry times of a finished one. A colleague's visit is refused on every route.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  // `beforeWrite`: something that happens between the route's check and its write.
  db.transaction = async (...args) => { const first = db.beforeWrite; db.beforeWrite = null; await first?.(); return db.connection.transaction(...args); };
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) => (req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })),
}));
const mockRequestCard = jest.fn(async () => ({ requested: true, action: 'sent', reason: 'sent' }));
jest.mock('../services/appointment-card-request', () => ({ ...jest.requireActual('../services/appointment-card-request'), isSecureCardLaneReady: async () => true, requestCardForAppointment: (...args) => mockRequestCard(...args) }));

const { randomUUID } = require('node:crypto');
const express = require('express');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { testPhone } = require('./helpers/test-phone');
const agreements = require('../services/pending-visit-agreement');

jest.setTimeout(120000);

postgres("a technician's own visit against migrated PostgreSQL", () => {
  let database;
  let trx;
  let server;
  let base;
  let resend;
  const gates = { GATE_VISIT_HOLD: 'true', GATE_TECH_QUICK_LINK_TEXTS: 'true' };
  const before = Object.fromEntries(Object.keys(gates).map((name) => [name, process.env[name]]));

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
    const app = express();
    app.use(express.json());
    app.use('/s', require('../routes/admin-schedule'));
    app.use('/d', require('../routes/admin-dispatch'));
    app.use((err, _req, res, _next) => res.status(err.isOperational ? err.statusCode : 500).json({ error: err.message })); // as middleware/errors.js
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  beforeEach(async () => {
    Object.assign(process.env, gates);
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockRequestCard.mockClear();
    resend = jest.spyOn(agreements, 'resendVisitAgreementEmail').mockResolvedValue({ ok: true, status: 200, sentTo: 'r***@example.invalid' });
    mockStaff = await technician();
  });
  afterEach(async () => {
    require('../models/db').beforeWrite = null;
    resend.mockRestore();
    if (trx) await trx.rollback();
    for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    await database?.destroy();
  });

  async function technician() {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician', active: true, field_dispatchable: true }).returning('*'))[0];
  }
  async function visit(tech, fields = {}) {
    const customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Route', last_name: 'Sample', phone: testPhone(), email: 'route@example.invalid', address_line1: '12 Sample Way', city: 'Bradenton', state: 'FL', zip: '34205' });
    return (await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, technician_id: tech.id, scheduled_date: etDateString(addETDays(new Date(), 1)), service_type: 'Quarterly Pest Control', status: 'confirmed', ...fields,
    }).returning('*'))[0];
  }
  // A visit finished today: 95 minutes on the job, on the report and on the technician's own timer.
  async function finished(tech, products = []) {
    const clockIn = new Date(Date.now() - 3 * 3600000);
    const done = await visit(tech, { scheduled_date: etDateString(clockIn), status: 'completed', actual_start_time: clockIn, service_time_minutes: 95, actual_duration_minutes: 95, completed_at: new Date(clockIn.getTime() + 95 * 60000) });
    const [record] = await trx('service_records').insert({
      customer_id: done.customer_id, technician_id: tech.id, scheduled_service_id: done.id, service_date: done.scheduled_date, service_type: done.service_type, status: 'completed',
      report_template_version: 'service_report_v1', advisory: JSON.stringify({ exterior_reentry_min: 60, interior_reentry_min: 60 }),
    }).returning('*');
    for (const hours of products) {
      const [product] = await trx('products_catalog').insert({ name: `Synthetic ${randomUUID()}`, category: 'insecticide', rei_hours: hours }).returning('id');
      await trx('service_products').insert({ service_record_id: record.id, product_id: product.id, product_name: 'Synthetic' });
    }
    const [timer] = await trx('time_entries').insert({ technician_id: tech.id, entry_type: 'job', status: 'completed', job_id: done.id, clock_in: clockIn, clock_out: new Date(clockIn.getTime() + 95 * 60000), duration_minutes: 95 }).returning('*');
    return { done, record, timer };
  }
  const agreement = async (customerId, fields = {}) => (await trx('customer_contracts').insert({
    customer_id: customerId, title: 'Bora-Care Wood Treatment Agreement', contract_type: 'document_template', status: 'sent', recipient_email: 'route@example.invalid', requires_signature_snapshot: true, ...fields,
  }).returning('*'))[0];
  async function call(path, method = 'GET', body = undefined) {
    const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }
  const row = (table, id) => trx(table).where({ id }).first();
  const giveAwayFirst = async (id) => {
    const other = await technician();
    require('../models/db').beforeWrite = () => trx('scheduled_services').where({ id }).update({ technician_id: other.id });
  };

  test("a colleague's visit is refused on every route, and nothing goes out or changes", async () => {
    const other = await technician();
    const held = await visit(other, { held_at: new Date() });
    const open = await visit(other, { service_type: 'Bora-Care Wood Treatment' });
    const contract = await agreement(open.customer_id);
    const { done, record } = await finished(other);
    const refused = [
      await call(`/s/${held.id}/hold/release`, 'POST'), await call(`/s/${open.id}/card-request`, 'POST'),
      await call(`/d/${open.id}/agreement-resend`, 'POST', { contractId: contract.id }), await call(`/d/${done.id}/reentry`),
      await call(`/d/${done.id}/time-on-site`, 'PATCH', { minutes: 40 }), await call(`/d/${done.id}/reentry`, 'PATCH', { exteriorMinutes: 90 }),
    ];
    expect(refused.map(({ status }) => status)).toEqual([404, 404, 403, 403, 403, 403]);
    expect([mockRequestCard.mock.calls.length, resend.mock.calls.length]).toEqual([0, 0]);
    expect((await row('scheduled_services', held.id)).held_at).not.toBeNull();
    expect(await row('scheduled_services', done.id)).toMatchObject({ service_time_minutes: 95 });
    expect((await row('service_records', record.id)).advisory).toEqual({ exterior_reentry_min: 60, interior_reentry_min: 60 });
  });

  test('a hold on their own visit is released, unless the visit is given away first', async () => {
    const mine = await visit(mockStaff, { held_at: new Date() });
    await giveAwayFirst(mine.id);
    expect((await call(`/s/${mine.id}/hold/release`, 'POST')).status).toBe(404);
    expect((await row('scheduled_services', mine.id)).held_at).not.toBeNull();
    await trx('scheduled_services').where({ id: mine.id }).update({ technician_id: mockStaff.id });
    expect((await call(`/s/${mine.id}/hold/release`, 'POST')).body).toEqual({ success: true, changed: true });
    expect((await row('scheduled_services', mine.id)).held_at).toBeNull();
  });

  test('the card link is asked for their own open visit, never turns on Auto Pay, and is asked again as it goes', async () => {
    const mine = await visit(mockStaff);
    expect((await call(`/s/${mine.id}/card-request`, 'POST')).body).toEqual({ requested: true, action: 'sent', reason: 'sent' });
    const offered = async () => (await call(`/s/${mine.id}/card-request`)).body.enabled;
    expect(await offered()).toBe(true);
    const [asked] = mockRequestCard.mock.calls[0];
    expect(asked).toMatchObject({ scheduledServiceId: mine.id, trigger: 'admin', skipAutoSecure: true });
    expect(await asked.stillTheirs()).toBe(true);
    process.env.GATE_TECH_QUICK_LINK_TEXTS = 'false';
    expect(await offered()).toBe(false);
    process.env.GATE_TECH_QUICK_LINK_TEXTS = 'true';
    await trx('scheduled_services').where({ id: mine.id }).update({ technician_id: (await technician()).id });
    expect(await asked.stillTheirs()).toBe(false);
    const { done } = await finished(mockStaff);
    expect((await call(`/s/${done.id}/card-request`, 'POST')).status).toBe(404);
    process.env.GATE_TECH_QUICK_LINK_TEXTS = 'false';
    expect((await call(`/s/${(await visit(mockStaff)).id}/card-request`, 'POST')).status).toBe(403);
    expect(mockRequestCard).toHaveBeenCalledTimes(1);
    mockStaff = { ...mockStaff, role: 'admin' };
    await call(`/s/${mine.id}/card-request`, 'POST');
    expect(mockRequestCard.mock.calls[1][0]).toEqual({ scheduledServiceId: mine.id, trigger: 'admin' });
  });

  test('the agreement their visit shows is sent again; another of the customer\'s, or one being sent, is not', async () => {
    const mine = await visit(mockStaff, { service_type: 'Bora-Care Wood Treatment' });
    const shown = await agreement(mine.customer_id);
    const other = await agreement(mine.customer_id, { title: 'Lawn Care Agreement' });
    const again = (contract) => call(`/d/${mine.id}/agreement-resend`, 'POST', { contractId: contract.id });
    expect((await call(`/d/${mine.id}/agreement-status`)).body.contracts.map(({ id }) => id)).toEqual([shown.id]);
    expect((await again(other)).status).toBe(404);
    // The other tap is sending it at this moment.
    const elsewhere = await database.transaction();
    await elsewhere.raw("SELECT pg_advisory_xact_lock(hashtext('agreement_resend'), hashtext(?))", [shown.id]);
    expect((await again(shown)).status).toBe(409);
    await elsewhere.rollback();
    await giveAwayFirst(mine.id);
    expect((await again(shown)).status).toBe(403);
    expect(resend).not.toHaveBeenCalled();
    await trx('scheduled_services').where({ id: mine.id }).update({ technician_id: mockStaff.id });
    // The visit is locked before the email goes, so nobody can give it away in between.
    const locks = [];
    const listen = ({ sql, bindings }) => { if (/scheduled_services.*for no key update nowait/is.test(sql)) locks.push([bindings[0], resend.mock.calls.length]); };
    database.on('query', listen);
    expect((await again(shown)).body).toEqual({ ok: true, sentTo: 'r***@example.invalid' });
    expect(resend).toHaveBeenCalledTimes(1);
    database.removeListener('query', listen);
    expect(locks).toEqual([[mine.id, 0]]);
  });

  test('the time on site changes the visit and its report, and never the timesheet', async () => {
    const { done, record, timer } = await finished(mockStaff);
    const save = (minutes) => call(`/d/${done.id}/time-on-site`, 'PATCH', { minutes });
    await giveAwayFirst(done.id);
    expect((await save(40)).status).toBe(403);
    expect(await row('scheduled_services', done.id)).toMatchObject({ service_time_minutes: 95 });
    await trx('scheduled_services').where({ id: done.id }).update({ technician_id: mockStaff.id });
    expect((await save(40)).status).toBe(200);
    expect(await row('scheduled_services', done.id)).toMatchObject({ service_time_minutes: 40, time_on_site_adjusted_minutes: 40 });
    expect((await row('service_records', record.id)).structured_notes).toMatchObject({ timeOnSite: 40 });
    expect(await row('time_entries', timer.id)).toEqual(timer);
    expect(await trx('activity_log').where({ customer_id: done.customer_id, action: 'time_on_site_adjusted' }).first()).toMatchObject({ admin_user_id: mockStaff.id });
    expect((await save(721)).status).toBe(400);
  });

  test('neither re-entry time goes under what a product label asks, and one is saved only while the visit is theirs', async () => {
    const { done, record } = await finished(mockStaff, [4]);
    const save = (body) => call(`/d/${done.id}/reentry`, 'PATCH', body);
    expect((await call(`/d/${done.id}/reentry`)).body).toMatchObject({ hasRecord: true, exteriorMinutes: 60, interiorMinutes: 60 });
    expect(await save({ exteriorMinutes: 239 })).toMatchObject({ status: 400, body: { error: expect.stringContaining("Exterior re-entry can't be below 240") } });
    expect(await save({ interiorMinutes: 239 })).toMatchObject({ status: 400, body: { error: expect.stringContaining("Interior re-entry can't be below 240") } });
    await giveAwayFirst(done.id);
    expect((await save({ exteriorMinutes: 300 })).status).toBe(403);
    expect((await row('service_records', record.id)).advisory).toEqual({ exterior_reentry_min: 60, interior_reentry_min: 60 });
    await trx('scheduled_services').where({ id: done.id }).update({ technician_id: mockStaff.id });
    expect((await save({ exteriorMinutes: 300, interiorMinutes: 240 })).status).toBe(200);
    expect((await row('service_records', record.id)).advisory).toMatchObject({ exterior_reentry_min: 300, interior_reentry_min: 240 });
  });
});
