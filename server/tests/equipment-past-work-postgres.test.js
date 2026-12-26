// Logging maintenance on real PostgreSQL: the next due point counts from the day and the miles
// the work was done, and old work never lowers a truck's miles. Rows are made here and removed after.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { etDateString, addETDays, etCalendarDayOf } = require('../utils/datetime-et');
const { addMonthsSameDay } = require('../utils/date-only');

postgres('logging maintenance on PostgreSQL', () => {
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

  async function setup({ miles = 33000, ...task } = {}) {
    const [truck] = await db('equipment').insert({ name: 'Synthetic service truck', category: 'vehicle', status: 'active', current_miles: miles }).returning('*');
    ids.push(truck.id);
    const [schedule] = await db('maintenance_schedules')
      .insert({ equipment_id: truck.id, task_name: 'Oil change', interval_miles: 7500, interval_months: 6, priority: 'high', is_active: true, ...task }).returning('*');
    return { truck, schedule };
  }
  const log = ({ truck, schedule }, work) => service.recordMaintenance({ equipmentId: truck.id, scheduleId: schedule.id, taskName: 'Oil change', ...work });
  const taskOf = ({ schedule }) => db('maintenance_schedules').where({ id: schedule.id }).first();
  const milesOf = async ({ truck }) => (await db('equipment').where({ id: truck.id }).first('current_miles')).current_miles;
  const day = (value) => (value ? etCalendarDayOf(value) : null);

  test('past work counts from its own day and miles, and the truck keeps its miles', async () => {
    const one = await setup();
    const done = daysAgo(60);
    const record = await log(one, { performedAt: done, milesAtService: 20000 });
    const task = await taskOf(one);
    expect(etDateString(record.performed_at)).toBe(done);
    expect(etDateString(task.last_performed_at)).toBe(done);
    expect(day(task.next_due_at)).toBe(addMonthsSameDay(done, 6));
    expect(task.next_due_miles).toBe(27500);
    expect(await milesOf(one)).toBe(33000);
  });

  test('work done today with no miles typed uses the truck reading, so it is not overdue again tomorrow', async () => {
    const one = await setup({ next_due_miles: 27500, is_overdue: true });
    await log(one, {});
    const task = await taskOf(one);
    expect([task.next_due_miles, day(task.next_due_at), task.is_overdue]).toEqual([40500, addMonthsSameDay(today, 6), false]);
  });

  test('past work with no miles keeps only its date', async () => {
    const one = await setup({ next_due_miles: 27500 });
    await log(one, { performedAt: daysAgo(30) });
    const task = await taskOf(one);
    expect([task.next_due_miles, day(task.next_due_at)]).toEqual([null, addMonthsSameDay(daysAgo(30), 6)]);
  });

  test('an older job logged after a newer one is kept as history only', async () => {
    const one = await setup();
    await log(one, { performedAt: daysAgo(10), milesAtService: 32000 });
    await log(one, { performedAt: daysAgo(375), milesAtService: 20000 });
    const task = await taskOf(one);
    expect([task.next_due_miles, etDateString(task.last_performed_at)]).toEqual([39500, daysAgo(10)]);
    expect(await db('maintenance_records').where({ equipment_id: one.truck.id })).toHaveLength(2);
  });

  test('the same task logged twice in one day has one due point', async () => {
    const one = await setup();
    await log(one, { milesAtService: 33010 });
    await log(one, { milesAtService: 33010 });
    expect((await taskOf(one)).next_due_miles).toBe(40510);
  });

  test('a truck with no reading gets a date and no mile point', async () => {
    const one = await setup({ miles: null });
    await log(one, {});
    const task = await taskOf(one);
    expect([task.next_due_miles, day(task.next_due_at)]).toEqual([null, addMonthsSameDay(today, 6)]);
  });

  test.each([['a future day', () => etDateString(addETDays(new Date(), 1))], ['no real day', () => '2026-02-31'], ['words', () => 'last spring']])(
    'refuses %s and saves nothing', async (_label, when) => {
      const one = await setup();
      await expect(log(one, { performedAt: when() })).rejects.toMatchObject({ statusCode: 400 });
      expect(await db('maintenance_records').where({ equipment_id: one.truck.id })).toHaveLength(0);
    },
  );
});
