const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('crypto');
const knex = require('knex');

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { computeOpsScoreboard } = require('../services/ops-scoreboard');

// Runs on the real tables inside a transaction that is always rolled back.
(SKIP ? describe.skip : describe)('online estimate accepts in the Dashboard booking count, on PostgreSQL', () => {
  let db;
  let trx;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !ownedQA) {
      throw new Error('Use the disposable CI database or this managed worktree\'s private QA database');
    }
    db = knex({ client: 'pg', connection: process.env.DATABASE_URL });
  });
  beforeEach(async () => { trx = await db.transaction(); });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await db?.destroy(); });

  const createdAt = new Date('2019-03-05T17:00:00Z');
  const WIN = { from: '2019-03-05', to: '2019-03-05' };

  async function estimate(priceLockedBy) {
    const [row] = await trx('estimates').insert({ status: 'accepted', price_locked_by: priceLockedBy }).returning('id');
    return row.id;
  }

  async function visit(customerId, estimateId, notes = null) {
    const [row] = await trx('scheduled_services').insert({
      customer_id: customerId, source_estimate_id: estimateId, notes,
      scheduled_date: '2019-03-08', service_type: 'General Pest Control', status: 'pending', created_at: createdAt,
    }).returning(['id', 'source']);
    // The accept flow names no source; the column default is what hid these bookings.
    expect(row.source).toBe('admin');
    return row.id;
  }

  const hold = (estimateId, visitId, actorType = 'customer') => trx('audit_log').insert({
    actor_type: actorType, action: 'estimate_hold_started', resource_type: 'estimate',
    resource_id: estimateId, metadata: { scheduled_service_id: visitId }, created_at: createdAt,
  });

  test('counts the picked visit and the ones the accept added as self-serve, and staff-linked visits as staff', async () => {
    const [customer] = await trx('customers').insert({
      first_name: 'Online', last_name: 'Accept', phone: '+15555550123', email: `${randomUUID()}@example.test`,
    }).returning('id');
    const online = await estimate('customer_accept');
    const manual = await estimate('manual_accept');

    await hold(online, await visit(customer.id, online, 'Accepted service mix: Pest.'));
    await visit(customer.id, online, `Auto-scheduled from estimate #${online}. Frequency: quarterly.`);

    // Staff: added later to the same estimate; a manual accept's own visits; another estimate's hold; no customer event.
    await visit(customer.id, online, 'Customer asked for an extra visit');
    await visit(customer.id, manual, `Auto-scheduled from estimate #${manual}. Frequency: quarterly.`);
    await hold(online, await visit(customer.id, manual));
    await hold(manual, await visit(customer.id, manual), 'staff');
    await visit(customer.id, null);

    const { bookingsWithoutStaff } = await computeOpsScoreboard(WIN, trx);
    expect(bookingsWithoutStaff).toMatchObject({ customerSelfServe: 2, staff: 5, ai: 0, numerator: 2, denominator: 7 });
  });
});
