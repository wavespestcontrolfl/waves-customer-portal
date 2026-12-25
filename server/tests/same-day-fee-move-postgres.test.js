// The $75 same-day fee is for one day (owner 2026-12-24): whoever moves the visit to another day, the database takes the fee out
// of its price and tells the office. Against migrated PostgreSQL.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

postgres('same-day fee comes off a moved visit (migrated PostgreSQL)', () => {
  let database;
  let trx;
  let visitId;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => {
    trx = await database.transaction();
    const customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Synthetic', last_name: 'Fee',
      email: `${customerId}@example.invalid`, phone: `fixture-${customerId.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true, pipeline_stage: 'active_customer' });
    visitId = randomUUID();
    await trx('scheduled_services').insert({ id: visitId, customer_id: customerId, service_type: 'Dead Rodent Removal & Sanitation',
      status: 'confirmed', scheduled_date: '2099-08-04', window_start: '13:00', window_end: '14:00',
      estimated_price: 669, same_day_fee: 75, internal_notes: 'Side door' });
  });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const visit = async (change) => {
    if (change) await trx('scheduled_services').where({ id: visitId }).update(change);
    const row = await trx('scheduled_services').where({ id: visitId }).first('estimated_price', 'same_day_fee', 'internal_notes');
    return { price: Number(row.estimated_price), fee: row.same_day_fee === null ? null : Number(row.same_day_fee), notes: row.internal_notes };
  };

  test('another day: the fee comes off the price and the office is told', async () => {
    expect(await visit({ scheduled_date: '2099-08-05' })).toEqual({ price: 594, fee: null,
      notes: 'Side door The same-day fee ($75.00) came off because this visit moved from 8/4. Check the price, and any invoice already sent.' });
  });

  test('a save that sends the old price with the new day is the same move', async () => {
    expect(await visit({ scheduled_date: '2099-08-05', estimated_price: 669 })).toMatchObject({ price: 594, fee: null });
  });

  test('a new price saved with the move stands', async () => {
    expect(await visit({ scheduled_date: '2099-08-05', estimated_price: 550 })).toMatchObject({ price: 550, fee: null });
  });

  test('moving back does not take it off twice or put it back', async () => {
    await visit({ scheduled_date: '2099-08-05' });
    expect(await visit({ scheduled_date: '2099-08-04' })).toMatchObject({ price: 594, fee: null });
  });

  test('another time on the same day keeps it', async () => {
    expect(await visit({ scheduled_date: '2099-08-04', window_start: '15:00', window_end: '16:00' })).toEqual({ price: 669, fee: 75, notes: 'Side door' });
  });
});
