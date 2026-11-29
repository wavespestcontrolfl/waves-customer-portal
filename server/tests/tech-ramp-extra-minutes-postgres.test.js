/**
 * Month-1 technician per-stop buffer (`technicians.ramp_extra_minutes`, 0..60)
 * against REAL Postgres in a private schema:
 *   1. Migration idempotency + down/up + CHECK constraint (0..60).
 *   2. Capacity-mode scheduling parity: a Pest Control day that fits at
 *      ramp_extra_minutes = 0 becomes infeasible at ramp_extra_minutes = 20
 *      across BOTH findAvailableSlots (offer) AND verifyArrivalCapacity (commit).
 *   3.routeFingerprint invalidation when an admin edits ramp_extra_minutes between
 *      prepareArrivalCapacity and verifyArrivalCapacity.
 */
const { randomUUID } = require('node:crypto');
const { createCapacityDbFixture, describeDb } = require('./helpers/scheduling-capacity-db');
const { findAvailableSlots } = require('../services/scheduling/find-time');
const { prepareArrivalCapacity, verifyArrivalCapacity, capacityError } = require('../services/scheduling/arrival-route');

jest.setTimeout(30000);

describeDb('technician ramp_extra_minutes (PostgreSQL)', () => {
  const f = createCapacityDbFixture('tech_ramp_pg');
  const setRamp = (minutes) => f.db('technicians').where({ id: f.ids.technician }).update({ ramp_extra_minutes: minutes });

  afterEach(async () => {
    await setRamp(0);
  });

  test('column CHECK enforces 0..60 and migration up/down is idempotent (rolled back)', async () => {
    await expect(setRamp(25)).resolves.toBe(1);
    expect((await f.db('technicians').where({ id: f.ids.technician }).first('ramp_extra_minutes')).ramp_extra_minutes).toBe(25);

    for (const bad of [-1, 61]) {
      await expect(setRamp(bad)).rejects.toMatchObject({ code: '23514', constraint: 'technicians_ramp_extra_minutes_check' });
    }

    const migration = require('../models/migrations/20261129080000_technician_ramp_extra_minutes');
    await expect(migration.up(f.db)).resolves.toBeUndefined();
    const marker = new Error('rollback DDL check');
    await expect(f.db.transaction(async (trx) => {
      await migration.down(trx);
      expect(await trx.schema.hasColumn('technicians', 'ramp_extra_minutes')).toBe(false);
      await migration.up(trx);
      expect(await trx.schema.hasColumn('technicians', 'ramp_extra_minutes')).toBe(true);
      throw marker;
    })).rejects.toBe(marker);
  });

  test('capacity find-time offer and verifyArrivalCapacity commit tighten together when ramp_extra_minutes increases', async () => {
    // Three recurring Pest Control stops (35m each in planning-minutes.js) at 08:00 + one at 09:00 (promised arrival 09:00..11:00):
    //   ramp=0:  08:00 + 3*35 = 09:45 -> 09:00 stop ends 10:20 -> placing 09:00 stop arrives 10:20 <= 11:00 (FEASIBLE)
    //   ramp=25: 08:00 + 3*60 = 11:00 -> placing 09:00 stop pushes 11:00 arrival > 11:00 promise (INFEASIBLE)
    const stops = [
      f.baseStop({ id: randomUUID(), window_start: '08:00', window_end: '09:00', route_order: 1, estimated_duration_minutes: 60, is_recurring: true }),
      f.baseStop({ id: randomUUID(), window_start: '08:00', window_end: '09:00', route_order: 2, estimated_duration_minutes: 60, is_recurring: true }),
      f.baseStop({ id: randomUUID(), window_start: '08:00', window_end: '09:00', route_order: 3, estimated_duration_minutes: 60, is_recurring: true }),
      f.baseStop({ id: randomUUID(), window_start: '09:00', window_end: '10:00', route_order: 4, estimated_duration_minutes: 60, is_recurring: true }),
    ];
    await f.db('scheduled_services').insert(stops);

    await setRamp(0);
    const offerBase = await findAvailableSlots({
      lat: f.PIN.lat,
      lng: f.PIN.lng,
      durationMinutes: 60,
      dateFrom: f.date,
      dateTo: f.date,
      technicianId: f.ids.technician,
      serviceType: 'Pest Control',
      isRecurring: true,
      includeWeekends: true,
      providerTravel: false,
      topN: 20,
    });
    expect(offerBase.slots.some((s) => s.start_time === '09:00')).toBe(true);

    // Prepare + verify at ramp=0 succeeds
    const prepOk = await prepareArrivalCapacity({
      date: f.date,
      technicianId: f.ids.technician,
      prospective: { ...f.PIN, service_type: 'Pest Control', is_recurring: true, estimated_duration_minutes: 60 },
      windowStart: '09:00',
      windowEnd: '10:00',
      durationMinutes: 60,
    });
    await expect(f.db.transaction((trx) => verifyArrivalCapacity(prepOk, {
      conn: trx, windowStart: '09:00', windowEnd: '10:00', durationMinutes: 60,
    }))).resolves.toMatchObject({ feasible: true });

    // Edit ramp_extra_minutes after prepare -> commit throws SLOT_UNAVAILABLE (route_changed fingerprint mismatch)
    await setRamp(25);
    await expect(f.db.transaction((trx) => verifyArrivalCapacity(prepOk, {
      conn: trx, windowStart: '09:00', windowEnd: '10:00', durationMinutes: 60,
    }))).rejects.toMatchObject({ code: capacityError().code });

    const offerSlow = await findAvailableSlots({
      lat: f.PIN.lat,
      lng: f.PIN.lng,
      durationMinutes: 60,
      dateFrom: f.date,
      dateTo: f.date,
      technicianId: f.ids.technician,
      serviceType: 'Pest Control',
      isRecurring: true,
      includeWeekends: true,
      providerTravel: false,
      topN: 20,
    });
    expect(offerSlow.slots.some((s) => s.start_time === '09:00')).toBe(false);

    const prepSlow = await prepareArrivalCapacity({
      date: f.date,
      technicianId: f.ids.technician,
      prospective: { ...f.PIN, service_type: 'Pest Control', is_recurring: true, estimated_duration_minutes: 60 },
      windowStart: '09:00',
      windowEnd: '10:00',
      durationMinutes: 60,
    });
    await expect(f.db.transaction((trx) => verifyArrivalCapacity(prepSlow, {
      conn: trx, windowStart: '09:00', windowEnd: '10:00', durationMinutes: 60,
    }))).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
  });
});
