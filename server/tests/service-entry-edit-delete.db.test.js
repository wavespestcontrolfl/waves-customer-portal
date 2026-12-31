// Fixing or removing a service entry on real PostgreSQL: the task's next due point, the hours out of use and the
// audit trail follow it. Rows are made here and removed after.
const SKIP = !process.env.DATABASE_URL;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { etDateString, addETDays, etCalendarDayOf } = require('../utils/datetime-et');
const { addMonthsSameDay } = require('../utils/date-only');

(SKIP ? describe.skip : describe)('editing and deleting a service entry (real PG)', () => {
  let db;
  let service;
  const ids = [];
  const daysAgo = (days) => etDateString(addETDays(new Date(), -days));

  beforeAll(() => {
    db = require('../models/db');
    service = require('../services/equipment-maintenance');
  });
  afterEach(async () => {
    const mine = ids.splice(0);
    for (const table of ['equipment_downtime_log', 'maintenance_alerts', 'maintenance_records', 'maintenance_schedules']) await db(table).whereIn('equipment_id', mine).del();
    await db('equipment').whereIn('id', mine).del();
  });
  afterAll(() => db.destroy());

  async function setup(task = {}) {
    const [truck] = await db('equipment').insert({ name: 'Synthetic entry truck', category: 'vehicle', status: 'active', current_miles: 33000 }).returning('*');
    ids.push(truck.id);
    const [schedule] = await db('maintenance_schedules')
      .insert({ equipment_id: truck.id, task_name: 'Oil change', interval_miles: 7500, interval_months: 6, priority: 'high', is_active: true, ...task }).returning('*');
    return { truck, schedule };
  }
  const log = ({ truck, schedule }, work) => service.recordMaintenance({ equipmentId: truck.id, scheduleId: schedule.id, taskName: 'Oil change', ...work });
  const edit = ({ truck }, entry, body) => service.updateMaintenance({ equipmentId: truck.id, entryId: entry.id, body });
  const remove = ({ truck }, entry) => service.deleteMaintenance({ equipmentId: truck.id, entryId: entry.id });
  const due = async ({ schedule }) => {
    const task = await db('maintenance_schedules').where({ id: schedule.id }).first();
    return [task.next_due_miles, task.next_due_at && etCalendarDayOf(task.next_due_at), task.last_performed_at && etDateString(task.last_performed_at), task.is_overdue];
  };
  const audits = (entry) => db('audit_log').where({ resource_type: 'maintenance_records', resource_id: entry.id }).whereNot({ action: 'service_entry_readings' });
  const readings = async ({ truck }) => { const row = await db('equipment').where({ id: truck.id }).first(); return [row.current_miles, Number(row.current_hours)]; };

  test('an edit saves what it was sent, adds up the cost again and leaves the rest', async () => {
    const one = await setup();
    const entry = await log(one, { partsCost: 40, laborCost: 10, vendorName: 'Synthetic Lube', conditionAfter: 9 });
    const saved = await edit(one, entry, { partsCost: 55.5, description: 'Fixed' });
    expect([Number(saved.total_cost), saved.vendor_name, saved.description, saved.condition_after]).toEqual([65.5, 'Synthetic Lube', 'Fixed', 9]);
    expect(saved.performed_at).toEqual(entry.performed_at);
    expect((await audits(entry))[0]).toMatchObject({ action: 'service_entry_edited' });
  });

  test('new miles and a new day move the next due point; a new cost does not', async () => {
    const one = await setup();
    const entry = await log(one, { performedAt: daysAgo(10) , milesAtService: 32000 });
    await edit(one, entry, { partsCost: 20 });
    expect(await due(one)).toEqual([39500, addMonthsSameDay(daysAgo(10), 6), daysAgo(10), false]);
    await edit(one, entry, { performedAt: daysAgo(12), milesAtService: 31900 });
    expect(await due(one)).toEqual([39400, addMonthsSameDay(daysAgo(12), 6), daysAgo(12), false]);
  });

  test('an entry logged without its task can be tied to it, which clears the open alert', async () => {
    const one = await setup({ is_overdue: true });
    await db('maintenance_alerts').insert({ equipment_id: one.truck.id, schedule_id: one.schedule.id, alert_type: 'maintenance_overdue', severity: 'high', title: 'Synthetic', status: 'new' });
    const entry = await log({ ...one, schedule: { id: null } }, { milesAtService: 33000 });
    await edit(one, entry, { scheduleId: one.schedule.id });
    expect(await due(one)).toEqual([40500, addMonthsSameDay(daysAgo(0), 6), daysAgo(0), false]);
    expect((await db('maintenance_alerts').where({ schedule_id: one.schedule.id }).first('status')).status).toBe('resolved');
  });

  test('work logged under a schedule\'s own name moves its due point though nobody picked it', async () => {
    const one = await setup({ is_overdue: true });
    const entry = await service.recordMaintenance({ equipmentId: one.truck.id, taskName: ' oil change ', milesAtService: 33560 });
    expect(entry.schedule_id).toBe(one.schedule.id);
    expect(await due(one)).toEqual([41060, addMonthsSameDay(daysAgo(0), 6), daysAgo(0), false]);
  });

  test('None picked by a person, another name, or two schedules of one name leave the due point alone', async () => {
    const one = await setup();
    const before = await due(one);
    await service.recordMaintenance({ equipmentId: one.truck.id, scheduleId: null, taskName: 'Oil change', milesAtService: 33560 });
    await service.recordMaintenance({ equipmentId: one.truck.id, taskName: 'Oil leak fixed', milesAtService: 33560 });
    await db('maintenance_schedules').insert({ equipment_id: one.truck.id, task_name: 'Oil Change', is_active: true });
    await service.recordMaintenance({ equipmentId: one.truck.id, taskName: 'Oil change', milesAtService: 33560 });
    expect(await due(one)).toEqual(before);
  });

  test('deleting the newest entry goes back to the one before it', async () => {
    const one = await setup();
    await log(one, { performedAt: daysAgo(30), milesAtService: 31000 });
    const wrong = await log(one, { milesAtService: 33000 });
    await remove(one, wrong);
    expect(await due(one)).toEqual([38500, addMonthsSameDay(daysAgo(30), 6), daysAgo(30), false]);
    expect((await audits(wrong))[0]).toMatchObject({ action: 'service_entry_deleted', metadata: { before: { task_name: 'Oil change' } } });
  });

  test('deleting a duplicate keeps the count of the entry that stays', async () => {
    const one = await setup();
    const wrong = await log(one, { performedAt: daysAgo(1) });
    await log(one, {});
    await remove(one, wrong);
    expect(await due(one)).toEqual([40500, addMonthsSameDay(daysAgo(0), 6), daysAgo(0), false]);
  });

  test('deleting the only entry makes the task due', async () => {
    const one = await setup();
    await remove(one, await log(one, { milesAtService: 33000 }));
    expect(await due(one)).toEqual([null, daysAgo(0), null, true]);
  });

  test('hours out of use follow the entry; downtime entered by hand stays', async () => {
    const one = await setup();
    const entry = await log(one, { downtimeHours: 2 });
    await db('equipment_downtime_log').insert({ equipment_id: one.truck.id, maintenance_record_id: entry.id, reason: 'By hand', started_at: new Date(Date.now() - 3600000), ended_at: new Date(), duration_hours: 1 });
    const hours = async () => (await db('equipment_downtime_log').where({ equipment_id: one.truck.id }).orderBy('reason')).map((row) => [row.reason, Number(row.duration_hours)]);
    await edit(one, entry, { downtimeHours: 5 });
    expect(await hours()).toEqual([['By hand', 1], ['Oil change', 5]]);
    await remove(one, entry);
    expect(await hours()).toEqual([['By hand', 1]]);
  });

  test('a past entry moved to today saves, and its hours out of use move with it', async () => {
    const one = await setup();
    const entry = await log(one, { performedAt: daysAgo(40), milesAtService: 32000, downtimeHours: 2 });
    const saved = await edit(one, entry, { performedAt: daysAgo(0) });
    const [row] = await db('equipment_downtime_log').where({ maintenance_record_id: entry.id });
    expect([etDateString(saved.performed_at), etDateString(row.started_at), row.started_at]).toEqual([daysAgo(0), daysAgo(0), row.ended_at]);
    expect((await audits(entry))[0].metadata.after.performed_at).toBe(saved.performed_at.toISOString());
  });

  test('a reading the office clears stops counting; one never typed keeps the count from its day', async () => {
    const one = await setup();
    const typed = await log(one, { performedAt: daysAgo(10), milesAtService: 32000 });
    await edit(one, typed, { milesAtService: null });
    expect((await due(one))[0]).toBeNull();
    const two = await setup();
    const untyped = await log(two, {});
    await edit(two, untyped, { milesAtService: null, hoursAtService: 5 });
    expect((await due(two))[0]).toBe(40500);
  });

  test('corrected miles move the truck: up always, down only when this entry had set them', async () => {
    const one = await setup();
    const miles = async () => (await db('equipment').where({ id: one.truck.id }).first('current_miles')).current_miles;
    const entry = await log(one, { milesAtService: 32000 });
    const seen = [await miles()];
    for (const milesAtService of [33900, 339000, 33560]) { await edit(one, entry, { milesAtService }); seen.push(await miles()); }
    expect(seen).toEqual([33000, 33900, 339000, 33560]);
    const old = await log(one, { performedAt: daysAgo(90), milesAtService: 30000 });
    await edit(one, old, { milesAtService: 29000 });
    expect(await miles()).toBe(33560);
  });

  test('the follow-up alert closes with the entry that raised it, not while another entry still asks', async () => {
    const one = await setup();
    const work = { followUpNeeded: true, followUpDate: daysAgo(1) };
    const [first, second, third] = [await log(one, work), await log(one, work), await log(one, work)];
    const alert = { equipment_id: one.truck.id, alert_type: 'follow_up_due', severity: 'medium', status: 'new' };
    await db('maintenance_alerts').insert([{ ...alert, title: 'Follow-up Due: Oil change — Synthetic entry truck' }, { ...alert, title: 'Follow-up Due: Oil change, rear — Synthetic entry truck' }]);
    const open = async () => (await db('maintenance_alerts').where({ equipment_id: one.truck.id, status: 'new' }).orderBy('title').pluck('title')).length;
    const seen = [];
    await remove(one, first); seen.push(await open());
    await edit(one, second, { followUpDate: etDateString(addETDays(new Date(), 5)) }); seen.push(await open());
    await edit(one, third, { followUpNeeded: false }); seen.push(await open());
    expect(seen).toEqual([2, 2, 1]);
  });

  test('deleting a mistyped entry puts the readings back; a later entry or tracker reading stands', async () => {
    const one = await setup();
    await db('equipment').where({ id: one.truck.id }).update({ current_hours: 100 });
    await remove(one, await log(one, { milesAtService: 339000, hoursAtService: 5 }));
    expect(await readings(one)).toEqual([33000, 100]);
    const typo = await log(one, { milesAtService: 339000 });
    await log(one, { milesAtService: 33100 });
    await remove(one, typo);
    expect((await readings(one))[0]).toBe(33100);
    const right = await log(one, { milesAtService: 33200 });
    await db('equipment').where({ id: one.truck.id }).update({ current_miles: 33250 });
    await remove(one, right);
    expect((await readings(one))[0]).toBe(33250);
  });

  test('clearing a mistyped reading puts the old one back; an entry with no kept reading leaves the item alone', async () => {
    const one = await setup();
    await edit(one, await log(one, { milesAtService: 339000 }), { milesAtService: null });
    expect((await readings(one))[0]).toBe(33000);
    const old = await log(one, { milesAtService: 34000 });
    await db('audit_log').where({ resource_id: old.id }).del();
    await remove(one, old);
    expect((await readings(one))[0]).toBe(34000);
  });

  test('a typo already deleted or corrected never comes back from a later entry', async () => {
    const one = await setup();
    const typo = await log(one, { milesAtService: 339000 });
    const next = await log(one, { milesAtService: 33100 });
    await remove(one, typo);
    await remove(one, next);
    expect((await readings(one))[0]).toBe(33000);
    const wrong = await log(one, { milesAtService: 339000 });
    const later = await log(one, { milesAtService: 339001 });
    await edit(one, wrong, { milesAtService: 33900 });
    await remove(one, later);
    expect((await readings(one))[0]).toBe(33900);
  });

  test('undoing entries never takes the miles below what stood before them all', async () => {
    const one = await setup();
    const typo = await log(one, { milesAtService: 339000 });
    const next = await log(one, { milesAtService: 33100 });
    await edit(one, typo, { milesAtService: 32000 });
    expect((await readings(one))[0]).toBe(33100);
    await remove(one, next);
    expect((await readings(one))[0]).toBe(33000);
  });

  test('a corrected old hour reading leaves a new engine\'s hours alone', async () => {
    const one = await setup();
    const old = await log(one, { hoursAtService: 100 });
    await log(one, { hoursAtService: 5 });
    await edit(one, old, { hoursAtService: 101 });
    expect((await readings(one))[1]).toBe(5);
  });

  test('an entry logged without miles gets its own count back when a newer one goes', async () => {
    const one = await setup();
    const first = await log(one, {});
    // Moved back ten days as if it had been logged then.
    await db('maintenance_records').where({ id: first.id }).update({ performed_at: addETDays(new Date(), -10), created_at: addETDays(new Date(), -10) });
    const newer = await log(one, { milesAtService: 39000 });
    await remove(one, newer);
    expect(await due(one)).toEqual([40500, addMonthsSameDay(daysAgo(10), 6), daysAgo(10), false]);
  });

  test('corrected follow-up notes reach the open alert', async () => {
    const one = await setup();
    const entry = await log(one, { followUpNeeded: true, followUpDate: daysAgo(1), followUpNotes: 'Check the left side' });
    await db('maintenance_alerts').insert({ equipment_id: one.truck.id, alert_type: 'follow_up_due', severity: 'medium', status: 'new', title: 'Follow-up Due: Oil change — Synthetic entry truck', description: 'Check the left side' });
    const text = async () => (await db('maintenance_alerts').where({ equipment_id: one.truck.id }).first()).description;
    await edit(one, entry, { followUpNotes: 'Check the right side' });
    expect(await text()).toBe('Check the right side');
    await edit(one, entry, { followUpNotes: null });
    expect(await text()).toBe('Follow-up inspection due for Oil change');
  });

  test('refuses an empty task, a future day, another item\'s task and an entry of another item, changing nothing', async () => {
    const one = await setup();
    const other = await setup();
    const entry = await log(one, {});
    await expect(edit(one, entry, { taskName: ' ' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(edit(one, entry, { performedAt: etDateString(addETDays(new Date(), 1)) })).rejects.toMatchObject({ statusCode: 400 });
    await expect(edit(one, entry, { scheduleId: other.schedule.id })).rejects.toMatchObject({ statusCode: 400 });
    await expect(edit(other, entry, { taskName: 'X' })).rejects.toMatchObject({ statusCode: 404 });
    await expect(remove(other, entry)).rejects.toMatchObject({ statusCode: 404 });
    expect((await db('maintenance_records').where({ id: entry.id }).first()).updated_at).toEqual(entry.updated_at);
    expect(await audits(entry)).toEqual([]);
  });
});
