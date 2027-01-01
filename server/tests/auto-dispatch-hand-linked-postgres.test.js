// The night run never takes a job off the day of one the office linked it with (owner 2026-12-30), also at two homes. The real
// move guard against migrated PostgreSQL. Synthetic records, rolled back after every test.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { addETDays, etDateString } = require('../utils/datetime-et');

jest.setTimeout(60000);

postgres('the night run and jobs the office linked by hand', () => {
  const day = etDateString(addETDays(new Date(), 10));
  const next = etDateString(addETDays(new Date(), 11));
  const GATES = { GATE_LINKED_VISITS_TOGETHER: 'true', GATE_LINKED_JOBS_ONE_INVOICE: 'true', GATE_VISIT_HOLD: 'true' };
  const prior = Object.fromEntries(Object.keys(GATES).map((name) => [name, process.env[name]]));
  let database; let trx; let tech; let here; let there; let customerId;

  beforeAll(() => {
    if (!['localhost', '127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    Object.assign(process.env, GATES);
    trx = await database.transaction();
    require('../models/db').connection = trx;
    tech = randomUUID();
    await trx('technicians').insert({ id: tech, name: 'Synthetic Staff', email: `${tech}@example.invalid`, role: 'technician', active: true, employment_status: 'active', field_dispatchable: true });
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Dana', last_name: 'Synthetic', email: `${customerId}@example.invalid`, phone: '+19415550124', city: 'Bradenton', zip: '34205' });
    here = await visit('12 Test Palm Ave', '08:00');
    there = await visit('90 Example Ln', '13:00');
    await link(here, there);
  });
  afterEach(async () => {
    await trx.rollback();
    for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  afterAll(() => database.destroy());

  async function visit(address, start) {
    const [{ id: property }] = await trx('customer_properties').insert({ customer_id: customerId, address_line1: address, city: 'Bradenton', state: 'FL', zip: '34208', active: true }).returning('id');
    const end = `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`;
    return (await trx('scheduled_services').insert({ customer_id: customerId, property_id: property, technician_id: tech, scheduled_date: day, window_start: start, window_end: end, service_type: 'Pest Control', status: 'pending' }).returning('*'))[0];
  }
  const link = (...jobs) => {
    const group = randomUUID();
    return trx('linked_day_choices').insert(jobs.map(({ id }) => ({ scheduled_service_id: id, service_date: day, linked: false, visit_group: group })));
  };
  const nightMove = (service, date) => {
    const best = { date, technician_id: tech, start_time: '10:00', end_time: '11:00' };
    return require('../services/auto-dispatch/apply').makeMoveGuard({ service, best })({ trx, technicianId: tech, service, destination: { scheduledDate: date, windowStart: '10:00', windowEnd: '11:00' } });
  };
  const LINKED = /is linked by the office with another job that day/;

  test('neither leaves the other on its day', async () => {
    await expect(nightMove(here, next)).rejects.toThrow(LINKED);
    await expect(nightMove(there, next)).rejects.toThrow(LINKED);
  });

  test.each([
    ['another hour of the same day', async () => {}, () => day],
    ['after Unlink', async () => trx('linked_day_choices').where({ scheduled_service_id: there.id }).update({ unlinked: true }), () => next],
    ['when the other was cancelled', async () => trx('scheduled_services').where({ id: there.id }).update({ status: 'cancelled' }), () => next],
    ['when the other waits for a new date', async () => trx('scheduled_services').where({ id: there.id }).update({ status: 'rescheduled' }), () => next],
    ['when the other is on hold', async () => trx('scheduled_services').where({ id: there.id }).update({ held_at: new Date() }), () => next],
    ...[['the other', () => there], ['it', () => here]].map(([who, job]) => [`when ${who} has no time yet`, async () => trx('scheduled_services').where({ id: job().id }).update({ window_start: null, window_end: null, recurring_dispatch_due_date: day }), () => next]),
    ['when the other is on another day already', async () => trx('scheduled_services').where({ id: there.id }).update({ scheduled_date: next }), () => next],
    ['with the switch off', async () => { process.env.GATE_LINKED_VISITS_TOGETHER = 'false'; }, () => next],
  ])('it may still move: %s', async (_name, change, date) => {
    await change();
    await expect(nightMove(here, date())).resolves.toBeUndefined();
  });
});
