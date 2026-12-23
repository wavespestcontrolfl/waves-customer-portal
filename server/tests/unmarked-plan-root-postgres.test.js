// Real migrated PostgreSQL, synthetic records only. A one-time visit that a prepaid plan adopted as its first visit
// carries no plan marks (2026-12-21: a customer's Confirm on such a plan answered 500). The public route and the mover
// accept the plan, the prepaid seeder marks a FINISHED first visit, and the 5:30 AM audit lists what is left.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');

// Every query runs in one transaction that is rolled back after each test: CI suites share the database.
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/twilio', () => ({ sendSMS: jest.fn(async () => ({ success: false, suppressed: true })) }));
jest.mock('../services/weather-forecast', () => ({ getDailyRainOutlookBounded: jest.fn().mockResolvedValue(null) }));
jest.mock('../services/new-recurring-welcome-sms', () => ({
  ...jest.requireActual('../services/new-recurring-welcome-sms'),
  sendNewRecurringWelcome: jest.fn(async () => ({ queued: true })),
}));
// The offered time is not under test; the commit is.
const mockAvailability = jest.fn();
jest.mock('../routes/booking', () => {
  const actual = jest.requireActual('../routes/booking');
  actual._internals.buildBookingAvailability = (...args) => mockAvailability(...args);
  actual._internals.resolveBookingCoords = async () => ({ lat: 27.4, lng: -82.4 });
  return actual;
});

const { etDateString, addETDays, etCalendarDayOf } = require('../utils/datetime-et');

jest.setTimeout(120000);

const day = (offset) => etDateString(addETDays(new Date(), offset));
const dateOnly = (v) => (v instanceof Date ? etCalendarDayOf(v) : String(v).slice(0, 10));

postgres('a plan whose first visit carries no plan marks', () => {
  const db = require('../models/db');
  const rebooker = require('../services/rebooker');
  const { getBlackoutLayers } = require('../services/scheduling/blackout-dates');
  const { clearOfBlackout } = require('../services/scheduling/blackout-nudge');
  const { membershipDuesCoverVisit } = require('../services/billing-lane');
  const { sendNewRecurringWelcome } = require('../services/new-recurring-welcome-sms');
  const { _private: { ensureCoverageRowsForTerm } } = require('../services/annual-prepay-renewals');
  const { _private: { checkUnmarkedPlanRoots } } = require('../services/morning-ops-audit-checks');
  const SERVICE = 'Quarterly Pest Control Service';
  const MARKS = { is_recurring: true, recurring_pattern: 'quarterly' };
  let server;
  let base;
  let database;
  let trx;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !/^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname)) {
      throw new Error("Use disposable CI or this worktree's private QA database");
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    db.connection = database;
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/r', require('../routes/reschedule-public'));
    app.use(require('../middleware/errors').errorHandler);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}/r`;
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    trx = await database.transaction();
    db.connection = trx;
  });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    await database?.destroy();
  });

  async function person() {
    const customerId = randomUUID();
    const techId = randomUUID();
    await db('technicians').insert({ id: techId, name: 'Synthetic root tech', employment_status: 'active', field_dispatchable: true });
    await db('customers').insert({
      id: customerId, first_name: 'Rootzq', last_name: 'Fixturezq', email: `${customerId}@example.invalid`,
      phone: `+1941555${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true, pipeline_stage: 'active_customer',
    });
    const insert = async (row) => (await db('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, technician_id: techId, service_type: SERVICE, window_start: '09:00', window_end: '10:00',
      estimated_duration_minutes: 60, ...row,
    }).returning('*'))[0];
    return { customerId, techId, insert };
  }
  // A finished one-time first visit and its 3 plan children, days 60 / 151 / 242 from today.
  async function plan(rootMarks = {}) {
    const p = await person();
    const root = await p.insert({ status: 'completed', scheduled_date: day(-30), ...rootMarks });
    const children = [];
    for (const offset of [60, 151, 242]) {
      children.push(await p.insert({
        status: 'pending', scheduled_date: day(offset), recurring_parent_id: root.id, ...MARKS, reschedule_token: randomUUID().replace(/-/g, '').repeat(2),
      }));
    }
    return { ...p, root, children };
  }
  const read = (id, conn = db) => conn('scheduled_services').where({ id }).first();
  const datesOf = async (rows) => Promise.all(rows.map(async (r) => dateOnly((await read(r.id)).scheduled_date)));

  test('the public Confirm moves the first child and shifts all 3 alike, first visit unmarked or marked', async () => {
    // The office is closed on weekends, so the first open day from day 10, whatever today is.
    const target = clearOfBlackout(day(10), await getBlackoutLayers(day(10), day(40), db));
    const landed = [];
    for (const marks of [{}, MARKS]) {
      const f = await plan(marks);
      const slot = { start_time: '11:00', end_time: '12:00', start_label: '11:00 AM', end_label: '12:00 PM', technician_id: f.techId };
      mockAvailability.mockResolvedValue({ days: [{ date: target, slots: [slot] }], slots: [slot], nearby: [] });
      const res = await fetch(`${base}/${f.children[0].reschedule_token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // What the page discloses with the collective-move gate off.
        body: JSON.stringify({ date: target, start_time: '11:00', disclosed_collective: false, disclosed_current_date: day(60) }),
      });
      expect({ status: res.status, body: await res.json() }).toMatchObject({ status: 200, body: { success: true, occurrencesRescheduled: 3 } });
      expect(dateOnly((await read(f.root.id)).scheduled_date)).toBe(day(-30));
      landed.push(await datesOf(f.children));
      // Free the hour: the next plan books the same one.
      await db('scheduled_services').where({ customer_id: f.customerId }).update({ status: 'cancelled' });
    }
    expect(landed[0][0]).toBe(target);
    expect(landed[0][1]).not.toBe(day(151));
    expect(landed[0][2]).not.toBe(day(242));
    expect(landed[0]).toEqual(landed[1]);
  });

  test('the staff preview reads the unmarked plan as it reads a marked one', async () => {
    const previews = [];
    for (const marks of [{}, MARKS]) {
      const f = await plan(marks);
      previews.push(await rebooker.previewSeriesMove(f.children[0].id, day(67), { start: '09:00', end: '10:00' }));
    }
    expect(previews[0]).toMatchObject({ movableCount: 3 });
    expect(previews[0].lastAffectedDate).toBe(previews[1].lastAffectedDate);
  });

  test('a visit with no marks of its own, and a first visit on another account, are still refused', async () => {
    const move = (id) => rebooker.rescheduleSeries(id, day(67), '09:00-10:00', 'admin', 'admin', { allowLive: true, notifyRequested: false });
    const f = await plan();
    await db('scheduled_services').where({ id: f.children[0].id }).update({ is_recurring: false, recurring_pattern: null });
    await expect(move(f.children[0].id)).rejects.toThrow('Service is not part of a recurring series');
    const other = await person();
    await db('scheduled_services').where({ id: f.root.id }).update({ customer_id: other.customerId });
    await expect(move(f.children[1].id)).rejects.toThrow('Series parent belongs to a different customer');
  });

  // ---- the prepaid seeder
  async function term(rootRow = {}) {
    const p = await person();
    const root = await p.insert({ status: 'completed', scheduled_date: day(-10), estimated_price: 100, ...rootRow });
    const [row] = await db('annual_prepay_terms').insert({
      customer_id: p.customerId, term_start: day(-10), term_end: day(355), status: 'active',
      coverage_service_type: SERVICE, coverage_visit_count: 4, coverage_cadence: 'quarterly',
    }).returning('*');
    const seed = (conn = db) => ensureCoverageRowsForTerm({ ...row }, conn);
    const children = () => db('scheduled_services').where({ recurring_parent_id: root.id });
    return { ...p, root, seed, children };
  }

  test('a finished first visit takes its children\'s marks and nothing else changes; the welcome queues once', async () => {
    const f = await term();
    await f.seed();
    expect((await f.children()).length).toBe(3);
    expect(await read(f.root.id)).toEqual({ ...f.root, is_recurring: true, recurring_pattern: 'quarterly', recurring_interval_days: null });
    expect(sendNewRecurringWelcome).toHaveBeenCalledTimes(1);
  });

  // Why an upcoming first visit is left alone: the mark alone decides whether membership dues cover a priced visit.
  test('an upcoming first visit is not marked, because the mark can change its bill', async () => {
    const duesCover = (isRecurring) => membershipDuesCoverVisit({
      visitIsPayerBilled: false, perApplicationBilling: false, annualPrepayBilling: false, customerAutopayActive: true,
      hasVisitPrice: true, isRecurring, waveguardTier: 'Gold', monthlyRate: 50, billingMode: null,
    });
    expect([duesCover(false), duesCover(true)]).toEqual([false, true]);
    const f = await term({ status: 'pending', scheduled_date: day(3) });
    await f.seed();
    expect((await f.children()).length).toBeGreaterThan(0);
    expect(await read(f.root.id)).toMatchObject({ is_recurring: false, recurring_pattern: null });
  });

  test('a first visit already marked keeps its own cadence', async () => {
    const f = await term({ is_recurring: true, recurring_pattern: 'custom', recurring_interval_days: 91 });
    await f.seed();
    expect(await read(f.root.id)).toEqual(f.root);
  });

  test('a callback and a booster of the plan are never marked', async () => {
    const f = await term();
    const callback = await f.insert({ status: 'completed', scheduled_date: day(-5), is_callback: true });
    const booster = await f.insert({ status: 'pending', scheduled_date: day(20), recurring_parent_id: f.root.id, is_recurring: false });
    await f.seed();
    expect(await read(callback.id)).toEqual(callback);
    expect(await read(booster.id)).toMatchObject({ is_recurring: false, recurring_pattern: null });
  });

  test('a failed mark keeps every created visit, and the next run repairs it', async () => {
    const f = await term();
    const name = `refuse_mark_${randomUUID().replace(/-/g, '')}`;
    await db.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`);
    await db.raw(`CREATE TRIGGER ${name} BEFORE UPDATE ON scheduled_services FOR EACH ROW WHEN (OLD.id = '${f.root.id}') EXECUTE FUNCTION ${name}()`);
    try {
      await db.transaction((trx) => f.seed(trx));
    } finally {
      await db.raw(`DROP FUNCTION ${name}() CASCADE`);
    }
    expect((await f.children()).length).toBe(3);
    expect((await read(f.root.id)).is_recurring).toBe(false);
    await f.seed();
    expect((await f.children()).length).toBe(3);
    expect(await read(f.root.id)).toMatchObject(MARKS);
  });

  test('a caller rollback leaves no mark', async () => {
    const f = await term();
    await expect(db.transaction(async (trx) => {
      await f.seed(trx);
      expect(await read(f.root.id, trx)).toMatchObject(MARKS);
      throw new Error('payment failed');
    })).rejects.toThrow('payment failed');
    expect(await read(f.root.id)).toEqual(f.root);
  });

  test('the audit lists a finished unmarked or half-marked first visit, 10 at most with the total, and nothing when clean', async () => {
    const roots = [await plan(), await plan({ is_recurring: true })];
    const marked = await plan(MARKS);
    const upcoming = await plan({ status: 'pending', scheduled_date: day(5) });
    const trx = await db.transaction();
    try {
      // Only this test's plans, inside a transaction that rolls back.
      const mine = [...roots, marked, upcoming].map((f) => f.customerId);
      await trx('scheduled_services').whereNotIn('customer_id', mine).where({ is_recurring: true }).update({ is_recurring: false });
      const { items } = await checkUnmarkedPlanRoots(trx, new Date());
      expect(items.map((i) => i.key).sort()).toEqual(roots.map((f) => `plan-root-unmarked:${f.root.id}`).sort());
      expect(items[0].title).toBe("Plan's first visit not marked: Rootzq F.");
      await trx('scheduled_services').whereIn('id', roots.map((f) => f.root.id)).update(MARKS);
      expect((await checkUnmarkedPlanRoots(trx, new Date())).items).toEqual([]);
      const rows = Array.from({ length: 11 }, () => ({ root: randomUUID(), child: randomUUID() }));
      const visit = { customer_id: marked.customerId, service_type: SERVICE };
      await trx('scheduled_services').insert(rows.map((r) => ({ ...visit, id: r.root, status: 'completed', scheduled_date: day(-9) })));
      await trx('scheduled_services').insert(rows.map((r) => ({ ...visit, id: r.child, status: 'pending', scheduled_date: day(9), recurring_parent_id: r.root, ...MARKS })));
      const many = (await checkUnmarkedPlanRoots(trx, new Date())).items;
      expect(many).toHaveLength(11);
      expect(many[10].title).toMatch(/^11 plans in all/);
    } finally {
      await trx.rollback();
    }
  });
});
