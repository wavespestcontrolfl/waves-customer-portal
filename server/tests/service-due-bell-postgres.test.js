// The nightly maintenance check on real PostgreSQL: many newly due services ring one admin bell. Synthetic rows, removed after.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');

const TUESDAY = new Date('2027-01-05T08:00:00Z'); // no weekly repeat on this day

postgres('service due bell on PostgreSQL', () => {
  const tag = randomUUID().slice(0, 8);
  let db;
  let compose;
  let maintenance;
  let truckId;
  let others;

  beforeAll(async () => {
    db = require('../models/db');
    compose = require('../services/admin-alert-compose');
    maintenance = require('../services/equipment-maintenance');
    // Only this suite's schedules count while it runs.
    others = await db('maintenance_schedules').where({ is_active: true }).pluck('id');
    await db('maintenance_schedules').whereIn('id', others).update({ is_active: false });
  });
  beforeEach(async () => {
    [{ id: truckId }] = await db('equipment').insert({ name: `Synthetic Van ${tag}`, category: 'vehicle', status: 'active', current_miles: 30000 }).returning('id');
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await db('notifications').whereRaw("metadata->'subject'->>'id' = ?", [truckId]).del();
    await db('maintenance_alerts').where({ equipment_id: truckId }).del();
    await db('maintenance_schedules').where({ equipment_id: truckId }).del();
    await db('equipment').where({ id: truckId }).del();
  });
  afterAll(async () => {
    await db('maintenance_schedules').whereIn('id', others).update({ is_active: true });
    await db.destroy();
  });

  const due = (name, miles) => db('maintenance_schedules')
    .insert({ equipment_id: truckId, task_name: name, next_due_miles: miles, is_active: true, is_overdue: false });
  const bells = () => db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->'subject'->>'id' = ?", [truckId]).orderBy('created_at');
  const alerts = () => db('maintenance_alerts').where({ equipment_id: truckId });

  test('many new alerts ring one bell that names them; the next check is silent', async () => {
    await due('Oil Change', 27500);
    await due('Air Filter', 30000);
    await due('Fuel Filter', 30400);
    await due('Coolant Flush', 200000);
    await maintenance.checkMaintenanceDue(TUESDAY);
    const [bell, ...more] = await bells();
    expect(more).toHaveLength(0);
    expect(bell).toMatchObject({ title: 'Inventory — 3 equipment services are due', link: '/admin/equipment?tab=maintenance', read_at: null, done_at: null });
    for (const line of ['Overdue: Oil Change', 'Overdue: Air Filter', 'Due soon: Fuel Filter']) expect(bell.detail).toContain(line);
    expect(bell.detail).not.toContain('Coolant');
    await maintenance.checkMaintenanceDue(TUESDAY);
    expect(await bells()).toHaveLength(1);
  });

  test('nothing due rings nothing', async () => {
    await due('Coolant Flush', 200000);
    await maintenance.checkMaintenanceDue(TUESDAY);
    expect(await bells()).toHaveLength(0);
  });

  test('one more service names itself; the bell closes only once everything it names is resolved', async () => {
    await due('Oil Change', 27500);
    await due('Air Filter', 30000);
    await maintenance.checkMaintenanceDue(TUESDAY);
    await db('maintenance_schedules').where({ equipment_id: truckId, task_name: 'Oil Change' }).update({ next_due_miles: 90000 });
    await alerts().where('title', 'like', '%Oil Change%').update({ status: 'resolved' });
    await due('Brake Fluid', 29000);
    await maintenance.checkMaintenanceDue(TUESDAY);
    let all = await bells();
    expect(all.map((row) => row.title)).toEqual(['Inventory — 2 equipment services are due', 'Inventory — service due: Brake Fluid']);
    expect(all.map((row) => row.done_at)).toEqual([null, null]);
    await db('maintenance_schedules').where({ equipment_id: truckId, task_name: 'Air Filter' }).update({ next_due_miles: 90000 });
    await alerts().where('title', 'like', '%Air Filter%').update({ status: 'resolved' });
    await maintenance.checkMaintenanceDue(TUESDAY);
    all = await bells();
    expect(all).toHaveLength(2);
    expect(all.map((row) => Boolean(row.done_at))).toEqual([true, false]);
  });

  describe('overdue oil changes and pump services ring again every Monday', () => {
    const SUNDAY = new Date('2027-01-03T08:00:00Z'); // 3 AM Eastern
    const MONDAY = new Date('2027-01-04T08:00:00Z');
    const NEXT_MONDAY = new Date('2027-01-11T08:00:00Z');
    const weekly = async () => (await bells()).filter((row) => row.metadata.dedupeKey === 'service-due:weekly');

    test('one row on Mondays, quiet after Done until the next one, closed once all are done, and back for the next round', async () => {
      await due('Engine Oil Change (Honda GX160)', 27500);
      await due('Air Filter', 27500);
      await maintenance.checkMaintenanceDue(SUNDAY);
      await maintenance.checkMaintenanceDue(SUNDAY);
      expect(await weekly()).toHaveLength(0);
      await maintenance.checkMaintenanceDue(MONDAY);
      expect(await weekly()).toMatchObject([{ title: expect.stringContaining('Engine Oil Change'), read_at: null, done_at: null }]);
      await db('notifications').where({ id: (await weekly())[0].id }).update({ read_at: new Date(), done_at: new Date() });
      await maintenance.checkMaintenanceDue(MONDAY);
      expect((await weekly())[0].done_at).toBeTruthy();
      await maintenance.checkMaintenanceDue(NEXT_MONDAY);
      expect(await weekly()).toMatchObject([{ read_at: null, done_at: null }]);

      await db('maintenance_schedules').where({ equipment_id: truckId }).update({ next_due_miles: 90000 });
      await alerts().update({ status: 'resolved' });
      await maintenance.checkMaintenanceDue(NEXT_MONDAY);
      expect((await weekly())[0].done_at).toBeTruthy();

      await db('maintenance_schedules').where({ equipment_id: truckId, task_name: 'Engine Oil Change (Honda GX160)' }).update({ next_due_miles: 29000 });
      await maintenance.checkMaintenanceDue(new Date('2027-07-10T07:00:00Z'));
      await maintenance.checkMaintenanceDue(new Date('2027-07-12T07:00:00Z'));
      expect(await weekly()).toMatchObject([{ read_at: null, done_at: null }]);
      await alerts().update({ status: 'resolved' });
      await db('maintenance_schedules').where({ equipment_id: truckId }).update({ next_due_miles: 90000 });
      await maintenance.checkMaintenanceDue(new Date('2027-07-13T07:00:00Z'));
      expect((await weekly())[0].done_at).toBeTruthy();
    });

    test('logging one service on a Monday does not bring back a row marked Done that day', async () => {
      await due('Engine Oil Change', 27500);
      await due('Pump Oil Change', 27500);
      await maintenance.checkMaintenanceDue(SUNDAY);
      await maintenance.checkMaintenanceDue(MONDAY);
      await db('notifications').where({ id: (await weekly())[0].id }).update({ read_at: new Date(), done_at: new Date() });
      await db('maintenance_schedules').where({ equipment_id: truckId, task_name: 'Pump Oil Change' }).update({ next_due_miles: 90000 });
      await alerts().where('title', 'like', '%Pump Oil Change%').update({ status: 'resolved' });
      await maintenance.checkMaintenanceDue(MONDAY);
      const [row] = await weekly();
      expect(row.detail).not.toContain('Pump Oil Change');
      expect(row.read_at && row.done_at).toBeTruthy();
      await maintenance.checkMaintenanceDue(NEXT_MONDAY);
      expect(await weekly()).toMatchObject([{ read_at: null, done_at: null }]);
    });

    test('every overdue service on a pump repeats; one only due soon does not', async () => {
      await db('equipment').where({ id: truckId }).update({ category: 'pump' });
      await due('Air Filter Clean/Replace', 27500);
      await due('Pump Oil Change (Udor)', 27500);
      await due('Spark Plug Replacement', 30400);
      await maintenance.checkMaintenanceDue(SUNDAY);
      await maintenance.checkMaintenanceDue(MONDAY);
      const [row, ...more] = await weekly();
      expect(more).toHaveLength(0);
      expect(row.title).toBe('Inventory — 2 equipment services are due');
      expect(row.detail).toContain('Air Filter Clean/Replace');
      expect(row.detail).not.toContain('Spark Plug');
    });
  });

  test('a bell that fails leaves the check finished and its alerts saved', async () => {
    await due('Oil Change', 27500);
    jest.spyOn(compose, 'raiseAdminAlert').mockRejectedValue(new Error('synthetic'));
    await expect(maintenance.checkMaintenanceDue(TUESDAY)).resolves.toMatchObject({ overdueCount: 1 });
    expect(await alerts()).toHaveLength(1);
    expect(await bells()).toHaveLength(0);
  });

  test('the technician reads what is due on their truck, overdue first, by miles or by date', async () => {
    await due('Oil Change', 30400);
    await due('Air Filter', 29900);
    await due('Coolant Flush', 200000);
    expect(await maintenance.servicesDueOn(truckId)).toEqual([
      { task: 'Air Filter', unit: 'miles', left: -100 }, { task: 'Oil Change', unit: 'miles', left: 400 }]);
    await db('maintenance_schedules').where({ equipment_id: truckId }).update({ is_active: false });
    expect(await maintenance.servicesDueOn(truckId)).toEqual([]);
  });

  test('a warranty that ends by miles rings once at 1,000 left, closes when resolved, and never rings again', async () => {
    const at = (miles) => db('equipment').where({ id: truckId }).update({ warranty_miles: 36000, current_miles: miles });
    for (const miles of [34999, 36000, 41000]) {
      await at(miles);
      await maintenance.checkWarrantyExpirations();
    }
    expect(await alerts()).toEqual([]);
    await at(35000);
    await maintenance.checkWarrantyExpirations();
    await maintenance.checkWarrantyExpirations();
    const [bell, ...more] = await bells();
    expect(more).toEqual([]);
    expect(bell).toMatchObject({ title: expect.stringContaining('use the warranty on'), body: expect.stringContaining('1,000 miles') });
    expect(await alerts()).toHaveLength(1);
    await alerts().update({ status: 'resolved' });
    await maintenance.checkWarrantyExpirations();
    await maintenance.checkMaintenanceDue(TUESDAY);
    expect(await alerts()).toHaveLength(1);
    expect((await bells())[0].done_at).toBeTruthy();
  });
});
