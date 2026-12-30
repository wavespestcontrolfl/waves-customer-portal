const { randomUUID } = require('node:crypto');
const { testPhone } = require('./helpers/test-phone');

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const mockAgreementCompletedAt = new Map();
jest.mock('../services/staff-onboarding', () => ({
  VEHICLE_AGREEMENT_KEY: 'staff.vehicle-use-commuting-agreement',
  hasCompletedIssuedRecord: jest.fn(async (_conn, technicianId, _key, _now, opts = {}) => {
    const completedAt = mockAgreementCompletedAt.get(technicianId);
    if (!completedAt) return false;
    return !opts.completedBy || completedAt.getTime() <= new Date(opts.completedBy).getTime();
  }),
}));

postgres('automatic truck GPS clock-out on PostgreSQL (GATE_TRUCK_CLOCK_OUT)', () => {
  jest.setTimeout(30000);

  let db;
  let apply;
  let RouteOptimizer;
  let parseETDateTime;
  let activeWriteGen = 0;
  const savedEnv = {};
  const DAY = '2026-12-14';
  const et = (hhmm) => parseETDateTime(`${DAY}T${hhmm}`);

  const techIds = [];
  const custIds = [];
  const imeis = [];

  let bells = [];
  let failBell = false;
  const raise = async (_cat, _body, opts) => {
    if (failBell) throw new Error('simulated bell failure');
    bells.push(opts);
    const exists = await db('notifications')
      .where({ recipient_type: 'admin' })
      .whereRaw("metadata->>'dedupeKey' = ?", [opts.dedupeKey])
      .first('id');
    if (exists) return { id: exists.id };
    const id = randomUUID();
    await db('notifications').insert({
      id,
      recipient_type: 'admin',
      category: 'payroll',
      title: 'QA bell',
      body: 'QA',
      metadata: JSON.stringify({ dedupeKey: opts.dedupeKey }),
    });
    return { id };
  };

  beforeAll(async () => {
    for (const k of ['GATE_TRUCK_CLOCK_OUT', 'GATE_SHIFT_CLOSE_REVIEW', 'BOUNCIE_WEBHOOK_VERIFICATION', 'BOUNCIE_WEBHOOK_SECRET']) {
      savedEnv[k] = process.env[k];
    }
    db = require('../models/db');
    const name = (await db.raw('SELECT current_database() AS name')).rows[0].name;
    const disposable = (process.env.CI === 'true' && name === 'waves_test') || /_qa(_|$)/.test(name) || /^waves_qa_[a-f0-9]{32}$/.test(name);
    if (!disposable) throw new Error(`Refusing to run against non-disposable DB "${name}"`);

    apply = require('../services/truck-end-apply');
    RouteOptimizer = require('../services/route-optimizer');
    ({ parseETDateTime } = require('../utils/datetime-et'));
    ({ ACTIVE_WRITE_GENERATION: activeWriteGen } = require('../constants/staff-time'));
  });

  async function cleanup() {
    if (!db) return;
    mockAgreementCompletedAt.clear();
    if (techIds.length) {
      await db('notifications')
        .where({ recipient_type: 'admin' })
        .whereRaw("COALESCE(metadata->>'dedupeKey', '') LIKE 'truck-end-%'")
        .del();
      await db('tech_notifications').whereIn('technician_id', techIds).del();
    await db('notifications').whereRaw("metadata->>'technicianId' = ANY(?::text[])", [techIds]).del();
      await db('audit_log').whereIn('action', [apply.SHADOW_AUDIT_ACTION, apply.SKIP_AUDIT_ACTION, apply.LIVE_AUDIT_ACTION]).del();
      await db('scheduled_services').whereIn('technician_id', techIds).del();
      await db('time_weekly_summary').whereIn('technician_id', techIds).del();
      await db('time_entry_daily_summary').whereIn('technician_id', techIds).del();
      await db('time_entries').whereIn('technician_id', techIds).del();
      await db('technicians').whereIn('id', techIds).del();
      techIds.length = 0;
    }
    if (custIds.length) {
      await db('customers').whereIn('id', custIds).del();
      custIds.length = 0;
    }
    if (imeis.length) {
      await db('bouncie_webhook_log').whereIn('vehicle_imei', imeis).del();
      imeis.length = 0;
    }
  }

  beforeEach(() => {
    bells = [];
    failBell = false;
    process.env.GATE_TRUCK_CLOCK_OUT = 'live';
    process.env.GATE_SHIFT_CLOSE_REVIEW = 'true';
    process.env.BOUNCIE_WEBHOOK_VERIFICATION = 'enforce';
    process.env.BOUNCIE_WEBHOOK_SECRET = 'qa-bouncie-secret';
  });

  afterEach(async () => { await cleanup(); });

  afterAll(async () => {
    await cleanup();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    if (db) await db.destroy();
  });

  async function seedTechAndShift({ clockIn = et('08:00') } = {}) {
    const id = randomUUID();
    const imei = `${testPhone().slice(1)}000`;
    techIds.push(id);
    imeis.push(imei);
    mockAgreementCompletedAt.set(id, new Date('2026-12-01T12:05:00Z'));
    await db('technicians').insert({
      id, name: 'QA Field Tech', email: `qa-${id.slice(0, 8)}@waves.test`, role: 'technician', active: true, bouncie_imei: imei,
    });
    const [shift] = await db('time_entries').insert({
      technician_id: id, entry_type: 'shift', status: 'active', clock_in: clockIn,
      source: 'truck_gps', staff_write_generation: activeWriteGen,
    }).returning('*');
    return { techId: id, imei, shift };
  }

  async function seedVisit(techId, { status = 'completed', arrivedAt = et('16:30'), completedAt = et('17:00'), lat = 27.6062, lng = -82.5176 } = {}) {
    const custId = randomUUID();
    custIds.push(custId);
    await db('customers').insert({
      id: custId, first_name: 'QA', last_name: custId.slice(0, 6),
      phone: `+1941555${String(1000 + custIds.length).slice(-4)}`, latitude: lat, longitude: lng,
    });
    const [svc] = await db('scheduled_services').insert({
      customer_id: custId, technician_id: techId, scheduled_date: DAY, service_type: 'Quarterly Pest Control',
      status, arrived_at: arrivedAt, completed_at: status === 'completed' ? completedAt : null,
    }).returning('*');
    return svc;
  }

  async function seedTrip(imei, {
    tripId = 'tr-1', startAt = et('17:05'), endAt = et('17:20'),
    startLat = 27.6062, startLng = -82.5176, endLat = 27.39, endLng = -82.45,
    withEnd = true, verified = true,
  } = {}) {
    await db('bouncie_webhook_log').insert({
      vehicle_imei: imei, event_type: 'trip-data', received_at: endAt, webhook_verified: verified,
      payload: JSON.stringify({
        transactionId: tripId,
        data: [
          { timestamp: startAt.toISOString(), gps: { lat: startLat, lon: startLng }, speed: 5 },
          { timestamp: endAt.toISOString(), gps: { lat: endLat, lon: endLng }, speed: 0 },
        ],
      }),
    });
    if (withEnd) {
      await db('bouncie_webhook_log').insert({
        vehicle_imei: imei, event_type: 'trip-end', received_at: new Date(endAt.getTime() + 5000), webhook_verified: verified,
        payload: JSON.stringify({ transactionId: tripId, end: { timestamp: endAt.toISOString(), lat: endLat, lon: endLng } }),
      });
    }
  }

  test('shadow mode records one audit_log row per shift and never modifies time_entries', async () => {
    process.env.GATE_TRUCK_CLOCK_OUT = 'shadow';
    const { techId, imei, shift } = await seedTechAndShift();
    await seedVisit(techId, { completedAt: et('17:00') });
    await seedTrip(imei, { startAt: et('17:05'), endAt: et('17:20') });

    const r1 = await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [techId], raise });
    const r2 = await apply.applyTruckClockOuts({ now: et('17:32'), technicianIds: [techId], raise });
    expect(r1).toMatchObject({ applied: 0, shadow: 1, bells: 0 });
    expect(r2).toMatchObject({ applied: 0, shadow: 0, bells: 0 });

    const updated = await db('time_entries').where({ id: shift.id }).first();
    expect(updated.status).toBe('active');
    expect(updated.clock_out).toBeNull();
    const audits = await db('audit_log').where({ action: apply.SHADOW_AUDIT_ACTION, resource_id: shift.id });
    expect(audits).toHaveLength(1);
  });

  test('live Case B closes shift cleanly, persists Today card atomically, and recomputes summary', async () => {
    const { techId, imei, shift } = await seedTechAndShift();
    await seedVisit(techId, { completedAt: et('17:09') });
    await seedTrip(imei, { startAt: et('17:05'), endAt: et('17:20') });

    const res = await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [techId], raise });
    expect(res).toMatchObject({ applied: 1, bells: 0 });

    const closed = await db('time_entries').where({ id: shift.id }).first();
    expect(closed.status).toBe('completed');
    expect(new Date(closed.clock_out).toISOString()).toBe(et('17:09').toISOString());
    expect(closed.auto_closed_at).toBeNull();

    const daily = await db('time_entry_daily_summary').where({ technician_id: techId, work_date: DAY }).first();
    expect(daily).toBeTruthy();
    const cards = await db('tech_notifications').where({ technician_id: techId, type: apply.AUTO_CLOSE_CARD_TYPE });
    expect(cards).toHaveLength(1);
    // Technician alerts are off (tech-alerts.js): the office is told, once.
    const told = await db('notifications').whereRaw("metadata->>'technicianId' = ?", [techId]);
    expect(told.map((row) => row.title)).toEqual([expect.stringMatching(/^Schedule — the truck clocked \S+ out$/)]);
    expect(told[0].body).toBe('Clocked out at 5:09 PM, after the last stop');
    // One that could not be saved with the clock-out is written by the next tick, once.
    await db('notifications').where({ id: told[0].id }).del();
    for (const [at, rung] of [['17:32', 1], ['17:34', 0]]) {
      expect((await apply.applyTruckClockOuts({ now: et(at), technicianIds: [techId], raise })).bells).toBe(rung);
    }
    const again = await db('notifications').whereRaw("metadata->>'technicianId' = ?", [techId]);
    expect(again.map((row) => [row.title, row.body])).toEqual([[told[0].title, told[0].body]]);
  });

  test('live Case C trims to departure, sets payroll review hold, and retries failed review bell on next tick', async () => {
    const { techId, imei, shift } = await seedTechAndShift();
    await seedVisit(techId, { completedAt: et('18:10') });
    await seedTrip(imei, { startAt: et('17:05'), endAt: et('17:20') });

    failBell = true;
    const r1 = await apply.applyTruckClockOuts({ now: et('18:15'), technicianIds: [techId], raise });
    expect(r1).toMatchObject({ applied: 1, bells: 0 });
    expect(bells).toHaveLength(0);

    const closed = await db('time_entries').where({ id: shift.id }).first();
    expect(closed.status).toBe('completed');
    expect(new Date(closed.clock_out).toISOString()).toBe(et('17:05').toISOString());
    expect(closed.auto_closed_at).toBeTruthy();
    expect(closed.auto_close_reason).toBe('truck_gps_late_complete');

    failBell = false;
    const r2 = await apply.applyTruckClockOuts({ now: et('18:17'), technicianIds: [techId], raise });
    const r3 = await apply.applyTruckClockOuts({ now: et('18:19'), technicianIds: [techId], raise });
    expect(r2.bells).toBe(1);
    expect(r3.bells).toBe(0);
    expect(bells).toHaveLength(1);
  });

  test('unverified webhook rows (webhook_verified=false) and active child work timers block auto clock-out', async () => {
    const unv = await seedTechAndShift();
    await seedVisit(unv.techId, { completedAt: et('17:00') });
    await seedTrip(unv.imei, { startAt: et('17:05'), endAt: et('17:20'), verified: false });
    const unvRes = await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [unv.techId], raise });
    expect(unvRes.applied).toBe(0);
    expect((await db('time_entries').where({ id: unv.shift.id }).first()).status).toBe('active');

    const activeChild = await seedTechAndShift();
    await seedVisit(activeChild.techId, { completedAt: et('17:00') });
    await seedTrip(activeChild.imei, { startAt: et('17:05'), endAt: et('17:20'), verified: true });
    await db('time_entries').insert({
      technician_id: activeChild.techId, entry_type: 'admin_time', status: 'active',
      clock_in: et('17:10'), source: 'manual', staff_write_generation: activeWriteGen,
    });
    const childRes = await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [activeChild.techId], raise });
    expect(childRes.applied).toBe(0);
    expect(childRes.bells).toBe(1);
    expect((await db('time_entries').where({ id: activeChild.shift.id }).first()).status).toBe('active');

    // Shadow mode stays completely silent on active-timer conflicts (0 bells).
    process.env.GATE_TRUCK_CLOCK_OUT = 'shadow';
    bells = [];
    const shadowChildRes = await apply.applyTruckClockOuts({ now: et('17:32'), technicianIds: [activeChild.techId], raise });
    expect(shadowChildRes).toMatchObject({ applied: 0, bells: 0 });
    expect(bells).toHaveLength(0);
    process.env.GATE_TRUCK_CLOCK_OUT = 'live';
  });

  test('reassigned tracker today (bouncie_imei_changed_at) and newer verified trip-start block auto clock-out', async () => {
    const remapped = await seedTechAndShift();
    await db('technicians').where({ id: remapped.techId }).update({ bouncie_imei_changed_at: et('12:00') });
    await seedVisit(remapped.techId, { completedAt: et('17:00') });
    await seedTrip(remapped.imei, { startAt: et('17:05'), endAt: et('17:20') });
    const remapRes = await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [remapped.techId], raise });
    expect(remapRes.applied).toBe(0);
    expect((await db('time_entries').where({ id: remapped.shift.id }).first()).status).toBe('active');

    const moving = await seedTechAndShift();
    await seedVisit(moving.techId, { completedAt: et('17:00') });
    await seedTrip(moving.imei, { tripId: 'tr-1', startAt: et('17:05'), endAt: et('17:20') });
    await db('bouncie_webhook_log').insert({
      vehicle_imei: moving.imei, event_type: 'trip-start', received_at: et('17:25'), webhook_verified: true,
      payload: JSON.stringify({ transactionId: 'tr-2', start: { timestamp: et('17:25').toISOString() } }),
    });
    const movingRes = await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [moving.techId], raise });
    expect(movingRes.applied).toBe(0);
    expect((await db('time_entries').where({ id: moving.shift.id }).first()).status).toBe('active');
  });

  test('open rescheduled visit blocks auto clock-out, and HQ park skips auto clock-out', async () => {
    const { techId, imei, shift } = await seedTechAndShift();
    await seedVisit(techId, { status: 'completed', completedAt: et('17:00') });
    await seedVisit(techId, { status: 'rescheduled' });
    await seedTrip(imei, { startAt: et('17:05'), endAt: et('17:20') });

    const res = await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [techId], raise });
    expect(res.applied).toBe(0);
    expect((await db('time_entries').where({ id: shift.id }).first()).status).toBe('active');

    const hqTech = await seedTechAndShift();
    await seedVisit(hqTech.techId, { completedAt: et('17:00') });
    await seedTrip(hqTech.imei, { tripId: 'tr-hq', startAt: et('17:05'), endAt: et('17:20'), endLat: RouteOptimizer.HQ.lat, endLng: RouteOptimizer.HQ.lng });
    const hqRes = await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [hqTech.techId], raise });
    expect(hqRes.applied).toBe(0);
    expect(hqRes.skipped).toBe(1);
    expect((await db('time_entries').where({ id: hqTech.shift.id }).first()).status).toBe('active');
  });

  test('post-close newly added open visit alerts tech and office', async () => {
    const { techId, imei } = await seedTechAndShift();
    await seedVisit(techId, { completedAt: et('17:00') });
    await seedTrip(imei, { startAt: et('17:05'), endAt: et('17:20') });

    await apply.applyTruckClockOuts({ now: et('17:30'), technicianIds: [techId], raise });
    expect(bells).toHaveLength(0);

    await seedVisit(techId, { status: 'confirmed' });
    const res2 = await apply.applyTruckClockOuts({ now: et('17:40'), technicianIds: [techId], raise });
    expect(res2.bells).toBe(1);
    expect(bells).toHaveLength(1);
  });
});
