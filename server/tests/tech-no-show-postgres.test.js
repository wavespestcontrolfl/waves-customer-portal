// Real migrated PostgreSQL, synthetic records, rolled back after every test. "No-show, tell the office" (owner 2026-12-26):
// a technician's report rings the office and leaves the visit, the money and the customer alone.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { addETDays, etDateString } = require('../utils/datetime-et');

postgres('a technician tells the office about a no-show against migrated PostgreSQL', () => {
  let database;
  let trx;
  let staff;
  let customerId;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    staff = await technician();
    customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Away', email: `${customerId}@example.invalid`, phone: `fixture-${customerId.slice(0, 8)}` });
  });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function technician() {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician' }).returning('*'))[0];
  }
  const visit = async (fields = {}) => (await trx('scheduled_services').insert({
    id: randomUUID(), customer_id: customerId, technician_id: staff.id, scheduled_date: etDateString(),
    service_type: 'Quarterly Pest Control', status: 'on_site', estimated_price: 135, ...fields,
  }).returning('*'))[0];
  const report = (id) => require('../services/tech-no-show').reportNoShow({
    params: { id }, technicianId: staff.id, techRole: 'technician', technician: staff,
  });
  const bells = (id) => trx('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->'subject'->>'id' = ?", [id]);

  test('rings the office once, and the visit, the bills and the customer are untouched', async () => {
    const before = await visit();
    expect(await report(before.id)).toEqual({ success: true });
    await report(before.id);

    const [bell, ...more] = await bells(before.id);
    expect(more).toEqual([]);
    expect(bell).toMatchObject({ title: "Schedule — decide Synthetic Away's no-show", body: 'Synthetic Tech went today and nobody was home.' });
    expect(bell.link).toBe(`/admin/schedule?date=${etDateString()}&appointment=${before.id}`);
    expect(await trx('scheduled_services').where({ id: before.id }).first()).toEqual(before);
    expect(await trx('invoices').where({ customer_id: customerId })).toEqual([]);
    expect(await trx('payments').where({ customer_id: customerId })).toEqual([]);
    expect(await trx('sms_log').where({ customer_id: customerId })).toEqual([]);
    expect(await trx('notifications').where({ recipient_type: 'customer', recipient_id: customerId })).toEqual([]);
    expect(await trx('audit_log').where({ action: 'visit.no_show_reported', resource_id: before.id }).first()).toMatchObject({ actor_id: staff.id });
  });

  test.each([
    ["another technician's visit", async () => ({ technician_id: (await technician()).id }), 404],
    ['a cancelled visit', () => ({ status: 'cancelled' }), 404],
    ['a finished visit', () => ({ status: 'completed' }), 409],
    ["tomorrow's visit", () => ({ scheduled_date: etDateString(addETDays(new Date(), 1)) }), 409],
  ])('refuses %s and rings nothing', async (_name, fields, statusCode) => {
    const row = await visit(await fields());
    await expect(report(row.id)).rejects.toMatchObject({ statusCode });
    expect(await bells(row.id)).toEqual([]);
  });
});
