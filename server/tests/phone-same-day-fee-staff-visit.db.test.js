// A call matched to a dead rodent visit staff typed in themselves (owner 2026-12-26 "fix gaps"): the office gets a note that the
// $75 same-day fee may be missing, and the visit keeps its price. Against migrated PostgreSQL; every write is rolled back.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');
const { noteFeeOnStaffVisit } = require('../services/phone-same-day-fee');

const NOTE = (saved) => `This same-day dead rodent job was already on the schedule when its call was read: the $75 same-day fee may be missing. ${saved}, and the app added nothing. `
  + 'Check the call. Add the fee only if the customer agreed to it before booking and the price does not already include it, and never on a free recheck.';
// 9:30 PM Eastern on August 4, already the 5th in UTC.
const CALL_AT = '2099-08-05T01:30:00Z';
const CALL = { id: randomUUID() };

postgres('the office note on a visit staff entered (migrated PostgreSQL)', () => {
  let database;
  let trx;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use a disposable local database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  // The visit staff typed in, as the attach step's own update hands it on.
  const matched = async (over = {}) => {
    const customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Fee', email: `${customerId}@example.invalid`,
      phone: `fixture-${customerId.slice(0, 8)}`, address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true, pipeline_stage: 'active_customer' });
    const [row] = await trx('scheduled_services').insert({ id: randomUUID(), customer_id: customerId, service_type: 'Dead Rodent Removal & Sanitation',
      status: 'confirmed', scheduled_date: '2099-08-04', window_start: '21:45', window_end: '22:45', estimated_price: 594, internal_notes: 'Side door',
      created_at: '2099-08-05T01:20:00Z', ...over }).returning('*');
    return row;
  };
  const saved = (row) => trx('scheduled_services').where({ id: row.id }).first('internal_notes', 'estimated_price', 'primary_line_price', 'same_day_fee', 'notes');

  test('the note goes after what is there, with the visit\'s own price, and nothing else changes', async () => {
    const row = await matched();
    const before = await saved(row);
    const updated = await noteFeeOnStaffVisit(trx, row, { call: CALL, startedAt: CALL_AT });
    expect(await saved(row)).toEqual({ ...before, internal_notes: `Side door ${NOTE('This visit is saved at $594.00')}` });
    expect(updated.internal_notes).toContain('may be missing');
  });

  test('a dead rodent job the office renamed gets it too', async () => {
    // The office's booking keeps the catalog key; a new caller's visit only the catalog id.
    const { id } = await trx('services').where({ service_key: 'rodent_dead_animal_removal' }).first('id');
    for (const known of [{ service_key_snapshot: 'rodent_dead_animal_removal' }, { service_id: id, service_key_snapshot: null }]) {
      const row = await matched({ service_type: 'Carcass Removal', ...known });
      await noteFeeOnStaffVisit(trx, row, { call: CALL, startedAt: CALL_AT });
      expect((await saved(row)).internal_notes).toContain('may be missing');
    }
  });

  test('no notes and no price yet', async () => {
    const row = await matched({ internal_notes: null, estimated_price: null });
    await noteFeeOnStaffVisit(trx, row, { call: CALL, startedAt: CALL_AT });
    expect((await saved(row)).internal_notes).toBe(NOTE('This visit has no price yet'));
  });

  test('a price or a fee saved after the row was read is the one that counts', async () => {
    const row = await matched();
    await trx('scheduled_services').where({ id: row.id }).update({ estimated_price: 640.5 });
    await noteFeeOnStaffVisit(trx, row, { call: CALL, startedAt: CALL_AT });
    expect((await saved(row)).internal_notes).toBe(`Side door ${NOTE('This visit is saved at $640.50')}`);
    const other = await matched();
    await trx('scheduled_services').where({ id: other.id }).update({ estimated_price: 669, same_day_fee: 75 });
    await noteFeeOnStaffVisit(trx, other, { call: CALL, startedAt: CALL_AT });
    expect((await saved(other)).internal_notes).toBe('Side door');
  });

  test('once only, even after the price changes, and an edit saved meanwhile is kept', async () => {
    const row = await matched();
    await trx('scheduled_services').where({ id: row.id }).update({ internal_notes: 'Side door. Dog in yard.' });
    const first = await noteFeeOnStaffVisit(trx, row, { call: CALL, startedAt: CALL_AT });
    await noteFeeOnStaffVisit(trx, { ...first, estimated_price: 669 }, { call: CALL, startedAt: CALL_AT });
    expect((await saved(row)).internal_notes).toBe(`Side door. Dog in yard. ${NOTE('This visit is saved at $594.00')}`);
  });

  test.each([
    ['the fee is already on it', { same_day_fee: 75, estimated_price: 669 }],
    ['another service', { service_type: 'Rodent Trapping' }],
    ['another day than the call', { scheduled_date: '2099-08-05' }],
    ['typed in before the day of the call', { created_at: '2099-08-03T15:00:00Z' }],
    ['the call booked it', { booking_source: 'phone_call' }],
    ['completed', { status: 'completed' }],
    ['cancelled', { status: 'cancelled' }],
  ])('no note: %s', async (_, over) => {
    const row = await matched(over);
    await noteFeeOnStaffVisit(trx, row, { call: CALL, startedAt: CALL_AT });
    expect((await saved(row)).internal_notes).toBe('Side door');
  });

  test('only for the call the visit names', async () => {
    const row = await matched();
    await noteFeeOnStaffVisit(trx, { ...row, source_call_log_id: randomUUID() }, { call: CALL, startedAt: CALL_AT });
    expect((await saved(row)).internal_notes).toBe('Side door');
    await noteFeeOnStaffVisit(trx, { ...row, source_call_log_id: CALL.id }, { call: CALL, startedAt: CALL_AT });
    expect((await saved(row)).internal_notes).toContain('may be missing');
  });

  test('no note when the call has no time', async () => {
    const row = await matched();
    await noteFeeOnStaffVisit(trx, row, { call: CALL, startedAt: null });
    expect((await saved(row)).internal_notes).toBe('Side door');
  });
});
