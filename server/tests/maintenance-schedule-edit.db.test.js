// Adding, fixing and removing a maintenance schedule on real PostgreSQL. Rows are made here and removed after.
const SKIP = !process.env.DATABASE_URL;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { etDateString, addETDays, etCalendarDayOf } = require('../utils/datetime-et');
const { addMonthsSameDay } = require('../utils/date-only');

(SKIP ? describe.skip : describe)('maintenance schedules (real PG)', () => {
  let db;
  let service;
  const ids = [];
  const today = etDateString();
  const daysAgo = (days) => etDateString(addETDays(new Date(), -days));

  beforeAll(() => {
    db = require('../models/db');
    service = require('../services/equipment-maintenance');
  });
  afterEach(async () => {
    const mine = ids.splice(0);
    for (const table of ['maintenance_alerts', 'maintenance_records', 'maintenance_schedules']) await db(table).whereIn('equipment_id', mine).del();
    await db('equipment').whereIn('id', mine).del();
  });
  afterAll(() => db.destroy());

  async function truck() {
    const [row] = await db('equipment').insert({ name: 'Synthetic schedule truck', category: 'vehicle', status: 'active', current_miles: 33000 }).returning('*');
    ids.push(row.id);
    return row;
  }
  const add = (item, body) => service.saveSchedule({ equipmentId: item.id, body });
  const edit = (schedule, body) => service.saveSchedule({ scheduleId: schedule.id, body });
  const due = (row) => [row.next_due_miles, row.next_due_at && etCalendarDayOf(row.next_due_at), row.is_overdue];
  const audits = (row) => db('audit_log').where({ resource_type: 'maintenance_schedules', resource_id: row.id }).orderBy('created_at').pluck('action');

  test('a new schedule counts from today and the miles on file; a typed due point stands', async () => {
    const item = await truck();
    const counted = await add(item, { task_name: 'Tire rotation', interval_miles: '7500', interval_months: '6', interval_days: '', next_due_at: '', next_due_miles: '' });
    expect(due(counted)).toEqual([40500, addMonthsSameDay(today, 6), false]);
    const typed = await add(item, { task_name: 'Tire rotation', interval_miles: '7500', next_due_miles: '32900' });
    expect(due(typed)).toEqual([32900, null, true]);
    expect([typed.priority, await audits(typed)]).toEqual(['normal', ['maintenance_schedule_added']]);
  });

  test('a new interval counts again from the last time it was done; anything else leaves the due point', async () => {
    const item = await truck();
    const schedule = await add(item, { task_name: 'Oil change', interval_miles: 7500, interval_months: 6 });
    await service.recordMaintenance({ equipmentId: item.id, scheduleId: schedule.id, taskName: 'Oil change', performedAt: daysAgo(10), milesAtService: 32000 });
    const form = await db('maintenance_schedules').where({ id: schedule.id }).first('interval_miles', 'interval_months', 'next_due_miles');
    const at = addMonthsSameDay(daysAgo(10), 6);
    expect(due(await edit(schedule, { ...form, next_due_at: at, estimated_cost: '80' }))).toEqual([39500, at, false]);
    expect(due(await edit(schedule, { ...form, next_due_at: at, interval_miles: 5000 }))).toEqual([37000, at, false]);
    expect(due(await edit(schedule, { interval_months: '' }))).toEqual([37000, null, false]);
  });

  test('a new item at zero counts its first interval from zero', async () => {
    const item = await truck();
    await db('equipment').where({ id: item.id }).update({ current_miles: 0, current_hours: 0 });
    const schedule = await add(item, { task_name: 'Engine oil', interval_hours: 50, interval_miles: 5000 });
    expect([Number(schedule.next_due_hours), ...due(schedule)]).toEqual([50, 5000, null, false]);
  });

  test('past work with no reading never gets a due point from today, and can still be edited', async () => {
    const item = await truck();
    const schedule = await add(item, { task_name: 'Oil change', interval_miles: 5000 });
    await service.recordMaintenance({ equipmentId: item.id, scheduleId: schedule.id, taskName: 'Oil change', performedAt: daysAgo(30) });
    expect(due(await edit(schedule, { estimated_cost: 80 }))).toEqual([null, null, false]);
    expect(due(await edit(schedule, { interval_miles: 6000, next_due_miles: '' }))).toEqual([null, null, false]);
    expect(due(await edit(schedule, { next_due_miles: 36000 }))).toEqual([36000, null, false]);
  });

  test('a due point moved ahead closes its alert; a new cost does not', async () => {
    const item = await truck();
    const schedule = await add(item, { task_name: 'Oil change', interval_miles: 7500, next_due_miles: 33200 });
    await service.generateMaintenanceAlert({ ...schedule, equipment_name: item.name }, false);
    const open = () => db('maintenance_alerts').where({ schedule_id: schedule.id, status: 'new' }).pluck('id');
    await edit(schedule, { estimated_cost: 90 });
    expect(await open()).toHaveLength(1);
    await edit(schedule, { next_due_miles: 40000 });
    expect(await open()).toHaveLength(0);
  });

  test('deleting one keeps the past work and closes its alert', async () => {
    const item = await truck();
    const schedule = await add(item, { task_name: 'Oil change', interval_miles: 7500 });
    const entry = await service.recordMaintenance({ equipmentId: item.id, scheduleId: schedule.id, taskName: 'Oil change' });
    await service.generateMaintenanceAlert({ ...schedule, equipment_name: item.name }, true);
    await service.deleteSchedule({ scheduleId: schedule.id });
    expect(await db('maintenance_records').where({ id: entry.id }).first('task_name', 'schedule_id')).toEqual({ task_name: 'Oil change', schedule_id: null });
    expect(await db('maintenance_alerts').where({ equipment_id: item.id }).pluck('status')).toEqual(['resolved']);
    const log = await db('audit_log').where({ resource_id: schedule.id, action: 'maintenance_schedule_deleted' }).first();
    expect([log.metadata.before.task_name, log.metadata.entries]).toEqual(['Oil change', [entry.id]]);
    await expect(service.deleteSchedule({ scheduleId: schedule.id })).rejects.toMatchObject({ statusCode: 404 });
  });

  test.each([
    [{ task_name: ' ', interval_miles: 5 }, 'Task is required'],
    [{ task_name: 'Oil change' }, 'Enter how often, or when it is next due'],
    [{ task_name: 'Oil change', interval_miles: 1.5 }, 'Miles must be a whole number'],
    [{ task_name: 'Oil change', next_due_at: '2027-02-31' }, 'The next due date is not a real date'],
  ])('refuses %j', async (body, message) => {
    await expect(add(await truck(), body)).rejects.toMatchObject({ statusCode: 400, message });
  });
});
