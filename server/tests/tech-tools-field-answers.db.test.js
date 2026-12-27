// Owner 2026-12-26: a name that fits two customers is asked about, and a stop's notes can be read before its day.
// Real PostgreSQL, in a transaction that is rolled back.
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');
const { etDateString, addETDays } = require('../utils/datetime-et');
const { executeTechTool } = require('../services/intelligence-bar/tech-tools');

const TECH = { techId: randomUUID(), techName: 'Pat', techRole: 'technician' };
const OTHER = randomUUID();
const day = (n) => etDateString(addETDays(new Date(), n));

(SKIP ? describe.skip : describe)('technician lookups on the real tables', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => {
    trx = await knex.transaction();
    db.connection = trx;
    for (const id of [TECH.techId, OTHER]) await trx('technicians').insert({ id, name: `Zz ${id.slice(0, 6)}`, email: `${id}@example.invalid`, role: 'technician', employment_status: 'active', active: true });
  });
  afterEach(async () => { await trx?.rollback(); });
  afterAll(async () => { await knex?.destroy(); });

  async function customer(first_name, last_name, address_line1, more = {}) {
    const [row] = await trx('customers').insert({ first_name, last_name, address_line1, city: 'Bradenton', state: 'FL', zip: '34202', phone: `+1941555${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`, ...more }).returning('*');
    return row;
  }
  async function visit(who, when, more = {}) {
    const [row] = await trx('scheduled_services').insert({ customer_id: who.id, technician_id: TECH.techId, scheduled_date: day(when), service_type: 'Pest Control', status: 'confirmed', ...more }).returning('*');
    return row;
  }
  const ask = (tool, input, context = TECH) => executeTechTool(tool, input, context);

  test.each(['get_stop_details', 'get_service_history', 'check_customer_status', 'get_lawn_stop_context', 'get_mix_sheet'])('%s: two customers with the name are asked about, with their addresses and nothing else', async (tool) => {
    const one = await customer('Zed', 'Quibble', '1 First St');
    const two = await customer('Amy', 'Quibble', '2 Second St');
    const hidden = await customer('Bob', 'Quibble', '3 Third St');
    await visit(one, 0); await visit(two, 1); await visit(hidden, 0, { technician_id: OTHER });
    const answer = await ask(tool, { customer_name: 'quibble' });
    expect(Object.keys(answer).sort()).toEqual(['choices', 'message']);
    expect(answer.choices.map(({ customer_id }) => customer_id).sort()).toEqual([one.id, two.id].sort());
    expect(answer.choices.map(({ address }) => address).join()).toMatch(/2 Second St.*1 First St/);
    expect(await ask(tool, { customer_id: one.id })).not.toHaveProperty('choices.0.customer_id');
  });

  test('the full name beats part of a name, a whole name beats part of one, and a removed customer is no match', async () => {
    const ann = await customer('Ann', 'Quibble', '1 First St');
    const hannah = await customer('Hannah', 'Quibbleton', '2 Second St');
    const gone = await customer('Ann', 'Quibble', '3 Third St', { deleted_at: new Date() });
    for (const who of [ann, hannah, gone]) await visit(who, 0);
    expect((await ask('get_stop_details', { customer_name: 'ann quibble' })).customer.name).toBe('Ann Quibble');
    expect((await ask('get_stop_details', { customer_name: 'Ann' })).customer.name).toBe('Ann Quibble');
    expect((await ask('get_stop_details', { customer_name: 'quibb' })).choices).toHaveLength(2);
    expect(await ask('get_stop_details', { customer_name: 'nobody here' })).toEqual({ error: 'Customer not found' });
  });

  test.each([
    ['get_stop_details', (r) => r.recent_history], ['get_service_history', (r) => r.services], ['get_lawn_stop_context', (r) => r.recent_lawn_visits],
  ])('%s: a technician reads past visit notes, without any code filed for the customer or a price', async (tool, rowsOf) => {
    const who = await customer('Zed', 'Quibble', '1 First St');
    await visit(who, 0);
    await trx('property_preferences').insert({ customer_id: who.id, garage_code: 'Bluebird77' });
    await trx('customer_access_codes').insert({ customer_id: who.id, kind: 'door', life: 'standing', status: 'active', source_type: 'staff', value_hash: randomUUID(), code: '90210' });
    await trx('service_records').insert({ customer_id: who.id, technician_id: OTHER, status: 'completed', service_date: day(-30), service_type: 'Lawn Care',
      technician_notes: 'Chinch bugs by the driveway. Used 90210 then bluebird77. Gate code 4821. Quoted $150 for sod.' });
    const [row] = rowsOf(await ask(tool, { customer_id: who.id }));
    expect(row.notes).toMatch(/Chinch bugs by the driveway/);
    expect(row.notes).not.toMatch(/90210|bluebird77|4821|150/i);
    const [owners] = rowsOf(await ask(tool, { customer_id: who.id }, { ...TECH, techRole: 'admin' }));
    expect(owners.notes).toMatch(/90210.*4821.*\$150/);
  });

  test('the next visits come with their own address and notes; codes stay out until the day before', async () => {
    const who = await customer('Zed', 'Quibble', '1 First St');
    await visit(who, 1, { notes: 'Gate code 4321. Treat the lanai.', window_start: '09:00', service_address_line1: '9 Rental Rd', service_address_city: 'Parrish', service_address_state: 'FL', service_address_zip: '34219' });
    const later = await visit(who, 5, { notes: 'Gate code 8765. Bring the ladder.' });
    await visit(who, 6, { technician_id: OTHER, notes: 'someone else' });
    await visit(who, 7, { status: 'cancelled', notes: 'cancelled one' });
    const { todays_service, property, upcoming_visits } = await ask('get_stop_details', { customer_name: 'Quibble' });
    expect([todays_service, property]).toEqual([null, null]);
    expect(upcoming_visits.map(({ date }) => date)).toEqual([day(1), day(5)]);
    expect(upcoming_visits[0].address).toMatch(/9 Rental Rd/);
    expect(upcoming_visits[0].notes).toBe('Gate code 4321. Treat the lanai.');
    expect(upcoming_visits[1].notes).toMatch(/Bring the ladder/);
    expect(upcoming_visits[1].notes).not.toMatch(/8765/);
    expect((await ask('get_stop_details', { service_id: later.id })).upcoming_visits.map(({ id }) => id)).toEqual([later.id]);
  });
});
