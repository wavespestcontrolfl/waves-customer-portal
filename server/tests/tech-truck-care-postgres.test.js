/**
 * Truck care in the monthly score on real PostgreSQL (owner 2026-12-28): when it starts to count, which tasks count,
 * and what the owner can take out. It moves a commission rate, so every rule of the signed letter has a case.
 */
const { randomUUID } = require('crypto');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.setTimeout(60000);

const FEB = { from: '2027-02-01', to: '2027-02-28' }; // Mondays 1, 8, 15 and 22
const MARCH_2 = new Date('2027-03-02T15:00:00Z');
const noonET = (day) => new Date(`${day}T17:00:00Z`);

postgres('truck care in the monthly score', () => {
  let db; let care; let trx; let tech; let truck;

  beforeAll(() => { db = require('../models/db'); care = require('../services/tech-truck-care'); });
  afterAll(async () => { if (!SKIP) await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    [tech] = await trx('technicians').insert({ id: randomUUID(), name: 'Sample Technician', role: 'technician', employment_status: 'active' }).returning('*');
    [truck] = await trx('equipment').insert({ name: 'Sample truck', category: 'vehicle', status: 'active', assigned_to: tech.id }).returning('*');
    await trx('equipment').insert({ name: 'Sample tool', category: 'tool', status: 'active', assigned_vehicle_id: truck.id });
  });
  afterEach(() => trx.rollback());

  const sign = (signedOn, now = noonET(signedOn)) => care.saveTerms(tech.id, { letter: 'Offer letter v13', signedOn }, { now }, trx);
  const work = (...days) => trx('time_entry_daily_summary').insert(days.map((day) => ({ technician_id: tech.id, work_date: day, total_shift_minutes: 480 })));
  const check = (day, over = {}) => trx('equipment_checks').insert({ vehicle_id: truck.id, technician_id: tech.id, checked_at: noonET(day), results: '[]', ...over });
  const photos = (day, over = {}) => trx('truck_photo_sets').insert({ vehicle_id: truck.id, technician_id: tech.id, photos: '{}', client_key: randomUUID(), taken_at: noonET(day), ...over });
  const february = (now = MARCH_2) => care.readTruckCare(tech.id, FEB, { now }, trx);
  const states = ({ tasks }) => Object.fromEntries(tasks.map(({ key, state }) => [key, state]));
  const everyWeek = () => work('2027-02-02', '2027-02-09', '2027-02-16', '2027-02-23');

  test('counts from the first full month after the letter is signed, and never without one', async () => {
    await everyWeek();
    expect(await february()).toBeNull();
    expect((await sign('2027-02-02')).startsOn).toBe('2027-03-01');
    expect(await february()).toBeNull();
    expect((await sign('2027-02-01', noonET('2027-02-02'))).startsOn).toBe('2027-02-01');
    expect(await february()).toMatchObject({ status: 'scored', score: 0, done: 0, due: 6 });
  });

  test('is the share of the checks and photo sets done, whatever the checks found', async () => {
    await sign('2027-01-20'); await everyWeek(); await work('2027-02-19');
    await check('2027-02-02', { missing_count: 3, damaged_count: 2 }); await check('2027-02-10'); await check('2027-02-23');
    await photos('2027-02-15');
    const result = await february();
    expect(result).toMatchObject({ done: 4, due: 6, score: 66.67 });
    expect(result.tasks.map((task) => task.label)).toEqual(expect.arrayContaining(['Check, Feb 1 to Feb 7', 'Photos, Feb 16 to Feb 28']));
    expect(states(result)).toEqual({
      'check:2027-02-07': 'done', 'check:2027-02-14': 'done', 'check:2027-02-21': 'missed', 'check:2027-02-28': 'done',
      'photos:2027-02-1': 'done', 'photos:2027-02-2': 'missed',
    });
  });

  test('a week or half month without a shift is not counted', async () => {
    await sign('2027-01-20'); await work('2027-02-02'); await check('2027-02-02'); await photos('2027-02-02');
    expect(await february()).toMatchObject({ done: 2, due: 2, score: 100 });
  });

  test('a week is not missed when the check was not due on any day they worked', async () => {
    await sign('2027-01-20'); await check('2027-02-05'); await work('2027-02-05', '2027-02-11', '2027-02-12');
    expect(states(await february())['check:2027-02-14']).toBe('not_asked');
  });

  test('what is still open does not count against them yet', async () => {
    await sign('2027-01-20'); await work('2027-02-02', '2027-02-09');
    expect(await february(noonET('2027-02-10'))).toMatchObject({ due: 1, done: 0 }); // only the first week is over
  });

  test('a truck another technician already checked is not asked for again', async () => {
    const [other] = await trx('technicians').insert({ id: randomUUID(), name: 'Other Technician', role: 'technician', employment_status: 'active' }).returning('*');
    await sign('2027-01-20'); await work('2027-02-02'); await check('2027-02-01', { technician_id: other.id });
    expect(states(await february())['check:2027-02-07']).toBe('done');
  });

  test("another technician's checks and photos in the weeks they were off give them no credit", async () => {
    const [other] = await trx('technicians').insert({ id: randomUUID(), name: 'Other Technician', role: 'technician', employment_status: 'active' }).returning('*');
    await sign('2027-01-20'); await work('2027-02-02');
    for (const day of ['2027-02-09', '2027-02-16', '2027-02-23']) await check(day, { technician_id: other.id });
    await photos('2027-02-17', { technician_id: other.id });
    const result = await february();
    expect(result).toMatchObject({ done: 0, due: 2, score: 0 });
    expect(states(result)).toMatchObject({ 'check:2027-02-14': 'not_asked', 'photos:2027-02-2': 'not_asked' });
  });

  test('no truck, no tasks', async () => {
    await sign('2027-01-20'); await everyWeek();
    await trx('equipment').where({ id: truck.id }).update({ assigned_to: null });
    expect(await february()).toMatchObject({ status: 'low_volume', score: null, due: 0 });
  });

  test('the owner can excuse a missed task, and it leaves the score', async () => {
    await sign('2027-01-20'); await work('2027-02-02'); await photos('2027-02-02');
    expect((await february()).score).toBe(50);
    await care.excuseTask(tech.id, 'check:2027-02-07', {}, trx); await care.excuseTask(tech.id, 'check:2027-02-07', {}, trx);
    expect((await february()).score).toBe(100);
    expect(await trx('audit_log').where({ action: 'tech_scorecard.truck_task_excused', resource_id: tech.id })).toHaveLength(1);
    await expect(care.excuseTask(tech.id, 'anything', {}, trx)).rejects.toThrow('not found');
  });

  test('the signed day cannot be in the future, before the ruling, or moved once it counts', async () => {
    await expect(sign('2027-01-21', noonET('2027-01-20'))).rejects.toThrow('future');
    await expect(sign('2026-12-20')).rejects.toThrow('December 28, 2026');
    await sign('2027-01-20');
    await expect(sign('2027-02-03')).rejects.toMatchObject({ statusCode: 409 });
  });
});
