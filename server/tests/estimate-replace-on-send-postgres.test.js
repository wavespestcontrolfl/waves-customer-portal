// A newly sent estimate replaces the customer's older open one for the same address, against
// real PostgreSQL (one rolled-back transaction per test). Sends, charges and texts nothing.
// All data is synthetic.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const crypto = require('crypto');
const { testPhone } = require('./helpers/test-phone');

const ADDRESS = '1 Sample Street, Bradenton, FL 34205';
const plan = (...services) => JSON.stringify({ result: { recurring: { services: services.map((service) => ({ service, mo: 40 })) } } });

postgres('a sent estimate replaces the older open one (live Postgres)', () => {
  let database;
  let trx;
  let Replace;
  let customerId;

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    Replace = require('../services/estimate-replace-on-send');
  });

  afterAll(async () => { await database?.destroy(); });

  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    customerId = crypto.randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Pat', last_name: 'Sample', phone: testPhone() });
  });

  afterEach(async () => { await trx?.rollback(); });

  let minutesAgo = 60;
  const estimate = async (fields = {}) => {
    minutesAgo -= 1;
    const row = {
      id: crypto.randomUUID(), customer_id: customerId, status: 'viewed', token: crypto.randomBytes(16).toString('hex'), address: ADDRESS,
      customer_name: 'Pat Sample', monthly_total: 40, sent_at: new Date(), created_at: new Date(Date.now() - minutesAgo * 60000),
      expires_at: new Date(Date.now() + 7 * 86400000), estimate_data: plan('Pest Control'), ...fields,
    };
    await trx('estimates').insert(row);
    return trx('estimates').where({ id: row.id }).first();
  };
  const read = (id) => trx('estimates').where({ id }).first();
  const send = (row, delivered = true) => Replace.replaceOlderOpenEstimates(row, { conn: trx, delivered });

  test('archives the older estimate, names its replacement and frees its held time', async () => {
    const older = await estimate();
    const newer = await estimate({ status: 'sent' });
    await trx('scheduled_services').insert({
      id: crypto.randomUUID(), scheduled_date: '2099-01-05', window_start: '09:00', window_end: '11:00', service_type: 'Pest Control',
      status: 'pending', source_estimate_id: older.id, reservation_expires_at: new Date(Date.now() + 600000),
    });

    expect(await send(newer)).toEqual([older.id]);

    const after = await read(older.id);
    expect(after.archived_at).not.toBeNull();
    expect(after.status).toBe('viewed');
    expect(after.estimate_data[Replace.MARKER].estimateId).toBe(newer.id);
    expect((await read(newer.id)).archived_at).toBeNull();
    expect(await trx('scheduled_services').where({ source_estimate_id: older.id })).toHaveLength(0);
    expect((await Replace.replacementFor(trx, after)).id).toBe(newer.id);
    expect(await trx('audit_log').where({ resource_id: older.id, action: 'estimate.replaced_by_sent_estimate' })).toHaveLength(1);
  });

  test.each([
    ['another address', { address: '2 Other Road, Venice, FL 34285' }],
    ['an accepted estimate', { status: 'accepted' }],
    ['a draft', { status: 'draft' }],
    ['a price-locked estimate', { price_locked_at: new Date() }],
    ['a service the new estimate does not price', { estimate_data: plan('Lawn Care') }],
    ['services nobody can read', { estimate_data: JSON.stringify({}) }],
    ['a commercial proposal', { estimate_data: JSON.stringify({ ...JSON.parse(plan('Pest Control')), proposal: { title: 'Sample' } }) }],
    ['an estimate that already ran out', { expires_at: new Date(Date.now() - 60000) }],
    ['another customer', { customer_id: null }],
  ])('leaves %s open', async (_name, fields) => {
    const older = await estimate(fields);
    const newer = await estimate({ status: 'sent' });
    expect(await send(newer)).toEqual([]);
    expect((await read(older.id)).archived_at).toBeNull();
  });

  test('a send that reached nobody replaces nothing', async () => {
    const older = await estimate();
    const newer = await estimate({ status: 'sent' });
    expect(await send(newer, false)).toEqual([]);
    expect((await read(older.id)).archived_at).toBeNull();
  });

  test('sending the older estimate again never replaces the newer one', async () => {
    const older = await estimate();
    const newer = await estimate({ status: 'sent' });
    expect(await send(older)).toEqual([]);
    expect((await read(newer.id)).archived_at).toBeNull();
  });

  test('a new estimate that adds a service still replaces the old one', async () => {
    const older = await estimate();
    const newer = await estimate({ status: 'sent', estimate_data: plan('Pest Control', 'Lawn Care') });
    expect(await send(newer)).toEqual([older.id]);
  });

  test('a third estimate carries the first link to the newest', async () => {
    const first = await estimate();
    const second = await estimate({ status: 'sent' });
    await send(second);
    const third = await estimate({ status: 'sent' });
    expect(await send(third)).toEqual([second.id]);
    expect((await Replace.replacementFor(trx, await read(first.id))).id).toBe(third.id);
  });

  test('the first link still reaches the newest after five replacements, and gives up after six', async () => {
    const first = await estimate();
    let newest = first;
    for (let sends = 1; sends <= 5; sends += 1) {
      newest = await estimate({ status: 'sent' });
      await send(newest);
    }
    expect((await Replace.replacementFor(trx, await read(first.id))).id).toBe(newest.id);
    await send(await estimate({ status: 'sent' }));
    expect(await Replace.replacementFor(trx, await read(first.id))).toBeNull();
  });

  test('an estimate nobody replaced has no replacement', async () => {
    const lone = await estimate({ archived_at: new Date() });
    expect(await Replace.replacementFor(trx, lone)).toBeNull();
  });

  test('a customer deposit keeps the older estimate open and the send still succeeds', async () => {
    const older = await estimate();
    const newer = await estimate({ status: 'sent' });
    await trx('estimate_deposits').insert({ id: crypto.randomUUID(), estimate_id: older.id, amount: 49, status: 'received', stripe_payment_intent_id: `pi_sample_${older.id}` });
    expect(await send(newer)).toEqual([]);
    expect((await read(older.id)).archived_at).toBeNull();
  });
  // The customer's old link, and the Restore button that undoes the replacement.
  const openLink = async (token, query = {}) => {
    const res = { set: jest.fn(), redirect: jest.fn() };
    const next = jest.fn();
    await require('../routes/estimate-public').openReplacementEstimate({ params: { token }, query }, res, next);
    return { res, next };
  };

  test('the old link opens the new estimate, and a staff preview still shows the old one', async () => {
    const older = await estimate();
    const newer = await estimate({ status: 'sent' });
    await send(newer);

    const customer = await openLink(older.token);
    expect(customer.res.redirect).toHaveBeenCalledWith(302, `/estimate/${newer.token}`);
    expect(customer.next).not.toHaveBeenCalled();

    const staff = await openLink(older.token, { adminPreview: '1' });
    expect(staff.res.redirect).not.toHaveBeenCalled();
    expect(staff.next).toHaveBeenCalled();
  });

  test('the old link stays closed when the new estimate can no longer be shown', async () => {
    const older = await estimate();
    const newer = await estimate({ status: 'sent' });
    await send(newer);
    await trx('estimates').where({ id: newer.id }).update({ archived_at: new Date() });
    const { res, next } = await openLink(older.token);
    expect(res.redirect).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  test('a link nobody replaced opens as before', async () => {
    const lone = await estimate();
    const { res, next } = await openLink(lone.token);
    expect(res.redirect).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  test('restoring the old estimate reopens its own link', async () => {
    const older = await estimate();
    const newer = await estimate({ status: 'sent' });
    await send(newer);
    const router = require('../routes/admin-estimates');
    const unarchive = router.stack.find((layer) => layer.route?.path === '/:id/unarchive').route.stack.at(-1).handle;
    const res = { json: jest.fn(), status: jest.fn(() => res) };
    await unarchive({ params: { id: older.id }, body: {}, technicianId: null }, res, (err) => { throw err; });

    const restored = await read(older.id);
    expect(restored.archived_at).toBeNull();
    expect(restored.estimate_data[Replace.MARKER]).toBeUndefined();
    expect(restored.estimate_data.result.recurring.services).toHaveLength(1);
    expect((await openLink(older.token)).res.redirect).not.toHaveBeenCalled();
  });
});
