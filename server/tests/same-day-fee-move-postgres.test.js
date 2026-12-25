// The $75 same-day fee is for one day (owner 2026-12-24): whoever moves the visit to another day, the database takes the fee out
// of its price and tells the office. Against migrated PostgreSQL.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

postgres('same-day fee comes off a moved visit (migrated PostgreSQL)', () => {
  let database;
  let trx;
  let visitId;
  let customerId;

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
    customerId = randomUUID();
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
      notes: 'Side door The same-day fee ($75.00) came off because this visit moved from 8/4. Check the price, and any invoice already paid.' });
  });

  test('a save that sends the old price with the new day is the same move', async () => {
    expect(await visit({ scheduled_date: '2099-08-05', estimated_price: 669 })).toMatchObject({ price: 594, fee: null });
  });

  test('a new price saved with the move stands', async () => {
    expect(await visit({ scheduled_date: '2099-08-05', estimated_price: 550 })).toMatchObject({ price: 550, fee: null });
  });

  // $274 of removal; an add-on is added or removed in the same save as the move.
  test.each([
    ['its own line priced, a $50 add-on added', { primary_line_price: 274, estimated_price: 274 }, 0, { primary_line_price: 274, estimated_price: 324 }, 249, 199],
    ['its own line priced, a $50 add-on removed', { primary_line_price: 274, estimated_price: 324 }, 50, { primary_line_price: 274, estimated_price: 274 }, 199, 199],
    ['only a total, a $50 add-on added', { primary_line_price: null, estimated_price: 274 }, 0, { primary_line_price: 274, estimated_price: 324 }, 249, 199],
    ['only a total, a $50 add-on removed', { primary_line_price: null, estimated_price: 324 }, 50, { primary_line_price: 274, estimated_price: 274 }, 199, 199],
    ['its own line given a new price stands', { primary_line_price: 274, estimated_price: 274 }, 0, { primary_line_price: 250, estimated_price: 300 }, 300, 250],
  ])('a move that also changes add-ons: %s', async (_name, before, addon, after, total, line) => {
    await visit(before);
    if (addon) await trx('scheduled_service_addons').insert({ scheduled_service_id: visitId, service_name: 'Fixture add-on', estimated_price: addon });
    expect(await visit({ scheduled_date: '2099-08-05', ...after })).toMatchObject({ price: total, fee: null });
    const row = await trx('scheduled_services').where({ id: visitId }).first('primary_line_price');
    expect(Number(row.primary_line_price)).toBe(line);
  });

  test('moving back does not take it off twice or put it back', async () => {
    await visit({ scheduled_date: '2099-08-05' });
    expect(await visit({ scheduled_date: '2099-08-04' })).toMatchObject({ price: 594, fee: null });
  });

  const invoice = (status, change = {}) => trx('invoices').insert({ id: randomUUID(), invoice_number: `T-${randomUUID().slice(0, 8)}`, token: randomUUID(), customer_id: customerId,
    scheduled_service_id: visitId, status, total: 669, subtotal: 669, amount_paid: 0, line_items: JSON.stringify([{ description: 'Dead Rodent Removal', amount: 594 }, { description: 'Same-Day Service Fee', amount: 75 }]), ...change });

  test('an unpaid invoice that charges the fee stops the move', async () => {
    await invoice('sent');
    await expect(trx.transaction((inner) => inner('scheduled_services').where({ id: visitId }).update({ scheduled_date: '2099-08-05' }))).rejects.toMatchObject({ code: 'WVFEE' });
    expect(await visit()).toMatchObject({ price: 669, fee: 75 });
  });

  test('so does one made when the estimate was approved, before the visit existed', async () => {
    const estimateId = randomUUID();
    await trx('estimates').insert({ id: estimateId, customer_id: customerId, customer_name: 'Fixture Customer', status: 'accepted', token: randomUUID() });
    await visit({ source_estimate_id: estimateId });
    await invoice('draft', { scheduled_service_id: null, notes: `Auto-generated from accepted estimate #${estimateId} (invoice-mode one-time).` });
    await expect(trx.transaction((inner) => inner('scheduled_services').where({ id: visitId }).update({ scheduled_date: '2099-08-05' }))).rejects.toMatchObject({ code: 'WVFEE' });
  });

  const link = {
    visit_billing_dispositions: (invoiceId) => trx('visit_billing_dispositions').insert({ scheduled_service_id: visitId, disposition: 'billed_elsewhere', invoice_id: invoiceId }),
    visit_completion_packet_items: async (invoiceId) => {
      const [stop] = await trx('service_visits').insert({ customer_id: customerId, scheduled_date: '2099-08-04', stop_base_key: 'fixture', created_by: 'test' }).returning('id');
      const [packet] = await trx('visit_completion_packets').insert({ visit_id: stop.id, idempotency_key: randomUUID(), request_hash: 'h', payload: '{}' }).returning('id');
      await trx('visit_completion_packet_items').insert({ packet_id: packet.id, scheduled_service_id: visitId, derived_idempotency_key: randomUUID(), invoice_id: invoiceId });
    },
  };

  test.each([['visit_billing_dispositions'], ['visit_completion_packet_items']])('so does a combined invoice linked to another visit, found through %s', async (table) => {
    const [{ id: invoiceId }] = await invoice('sent', { scheduled_service_id: null }).returning('id');
    await link[table](invoiceId);
    await expect(trx.transaction((inner) => inner('scheduled_services').where({ id: visitId }).update({ scheduled_date: '2099-08-05' }))).rejects.toMatchObject({ code: 'WVFEE' });
  });

  test.each([['void'], ['paid']])('a %s invoice does not', async (status) => {
    await invoice(status);
    expect(await visit({ scheduled_date: '2099-08-05' })).toMatchObject({ price: 594, fee: null });
  });

  test('an unpaid invoice without the fee does not', async () => {
    await invoice('sent', { total: 120, line_items: JSON.stringify([{ description: 'Gutter Cleaning', amount: 120 }]) });
    expect(await visit({ scheduled_date: '2099-08-05' })).toMatchObject({ price: 594, fee: null });
  });

  test('a visit whose whole price is the fee needs a new price with the move', async () => {
    await visit({ estimated_price: 75 });
    await expect(trx.transaction((inner) => inner('scheduled_services').where({ id: visitId }).update({ scheduled_date: '2099-08-05' }))).rejects.toMatchObject({ code: 'WVFEE' });
    expect(await visit({ scheduled_date: '2099-08-05', estimated_price: 0 })).toMatchObject({ price: 0, fee: null });
  });

  test('another time on the same day keeps it', async () => {
    expect(await visit({ scheduled_date: '2099-08-04', window_start: '15:00', window_end: '16:00' })).toEqual({ price: 669, fee: 75, notes: 'Side door' });
  });
});
