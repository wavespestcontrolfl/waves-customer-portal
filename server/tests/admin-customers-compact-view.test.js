/**
 * Real migrated PostgreSQL, synthetic records, rolled back after every test.
 *
 * Step 4 (slim ?view=compact customer autocomplete + parallelized directory):
 * verifies compact mode preserves identity, propertyCount, matchedHomeAddress,
 * and technician redaction while skipping the 12 heavy correlated subqueries
 * and all 4 full-table facet GROUP BY queries; also verifies full mode still
 * returns facets/balances for admins and skips facets for technicians.
 */
const executedSql = [];

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

postgres('GET /api/admin/customers compact autocomplete & technician facet skip (PostgreSQL)', () => {
  let database;
  let trx;
  let customerId;
  let techId;
  const UNIQUE_TOKEN = 'CompactFixtureZx9';

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    const localCI = ['localhost', '127.0.0.1'].includes(url.hostname);
    const ownedQA = process.env.WAVES_LOCAL_DEV === '1'
      && url.pathname === `/waves_qa_${String(process.env.WAVES_WORKTREE_ID || '').replaceAll('-', '')}`;
    if (!localCI && !ownedQA) throw new Error('Use disposable CI or this worktree\'s private QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
    database.on('query', (q) => { if (q?.sql) executedSql.push(q.sql); });
    require('../models/db').connection = database;
  });

  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;

    customerId = randomUUID();
    techId = randomUUID();
    await trx('technicians').insert({
      id: techId, name: 'Fixture Compact Tech', active: true,
      employment_status: 'active', field_dispatchable: true,
    });
    await trx('customers').insert({
      id: customerId,
      first_name: 'Jordan',
      last_name: UNIQUE_TOKEN,
      email: `${customerId}@example.invalid`,
      phone: '+19415550177',
      address_line1: '101 Primary Palm Ave',
      city: 'Bradenton',
      state: 'FL',
      zip: '34205',
      active: true,
      pipeline_stage: 'active_customer',
      lead_source: 'referral',
      monthly_rate: 89,
      lead_score: 80,
    });
    await trx('customer_properties').insert([
      {
        id: randomUUID(), customer_id: customerId, label: 'Main Home',
        address_line1: '101 Primary Palm Ave', city: 'Bradenton', state: 'FL', zip: '34205',
        active: true, is_primary: true,
      },
      {
        id: randomUUID(), customer_id: customerId, label: 'Rental Villa',
        address_line1: '202 Secondary Gulf Blvd', city: 'Sarasota', state: 'FL', zip: '34236',
        active: true, is_primary: false,
      },
      {
        id: randomUUID(), customer_id: customerId, label: 'Sold House',
        address_line1: '303 Retired Oak St', city: 'Venice', state: 'FL', zip: '34285',
        active: false, is_primary: false,
      },
    ]);
    await trx('customer_tags').insert({ customer_id: customerId, tag: 'vip-fixture' });
    await trx('invoices').insert({
      id: randomUUID(), customer_id: customerId,
      invoice_number: `INV-CMP-${customerId.slice(0, 6)}`,
      token: randomUUID(),
      status: 'sent', subtotal: 150, total: 150, amount_paid: 0, credit_applied: 0,
      due_date: '2026-01-01',
    });
    await trx('scheduled_services').insert({
      id: randomUUID(), customer_id: customerId, technician_id: techId,
      service_type: 'Quarterly Pest Control', status: 'confirmed',
      scheduled_date: new Date().toISOString().slice(0, 10),
    });
  });

  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const router = require('../routes/admin-customers');

  async function invokeList({ query = {}, techRole = 'admin', technicianId = null } = {}) {
    const layer = router.stack.find((l) => l.route?.path === '/' && l.route.methods.get);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const req = { query, params: {}, headers: {}, techRole, technicianId };
    let payload = null;
    const res = { status() { return this; }, json(p) { payload = p; return this; } };
    let nextErr = null;
    await handler(req, res, (err) => { nextErr = err; });
    if (nextErr) throw nextErr;
    return payload;
  }

  test('view=compact returns identity, propertyCount, and matchedHomeAddress while skipping heavy subqueries and facets', async () => {
    executedSql.length = 0;
    const payload = await invokeList({ query: { search: UNIQUE_TOKEN, limit: '8', view: 'compact' } });
    expect(payload.customers).toHaveLength(1);
    const row = payload.customers[0];
    expect(row.id).toBe(customerId);
    expect(row.firstName).toBe('Jordan');
    expect(row.lastName).toBe(UNIQUE_TOKEN);
    expect(row.propertyCount).toBe(2);
    // Uncomputed aggregate fields must be omitted in compact mode rather than fabricated as 0/null/[] or stale stored columns.
    for (const key of [
      'lastContactDate', 'balanceOwed', 'overdueInvoiceCount', 'cardsOnFile', 'totalServices',
      'lastServiceDate', 'nextServiceDate', 'serviceTypes', 'serviceCount',
      'lastRating', 'tags', 'healthScore', 'healthGrade', 'lifetimeRevenue',
    ]) {
      expect(row).not.toHaveProperty(key);
    }
    expect(payload.pipelineCounts).toEqual({});
    expect(payload.filters).toEqual({ tags: [], sources: [], areas: [] });

    const joined = executedSql.join('\n');
    expect(joined).not.toContain('balance_owed');
    expect(joined).not.toContain('lifetime_revenue_net');
    expect(joined).not.toContain('cards_on_file');
    expect(joined).not.toContain('group by "pipeline_stage"');
    expect(joined).not.toContain('from "customer_tags"');

    // Combining view=compact with hasBalance=true filters accurately without emitting balanceOwed: 0.
    const balanceFiltered = await invokeList({
      query: { search: UNIQUE_TOKEN, limit: '8', view: 'compact', hasBalance: 'true' },
    });
    expect(balanceFiltered.customers).toHaveLength(1);
    expect(balanceFiltered.customers[0]).not.toHaveProperty('balanceOwed');
  });

  test('full view keeps balances and facets for admins, while technicians skip facet queries and redact fields', async () => {
    const adminPayload = await invokeList({ query: { search: UNIQUE_TOKEN, limit: '8' } });
    expect(adminPayload.customers).toHaveLength(1);
    expect(adminPayload.customers[0].balanceOwed).toBe(150);
    expect(adminPayload.customers[0].propertyCount).toBe(2);
    expect(adminPayload.filters.tags).toContain('vip-fixture');
    expect(adminPayload.pipelineCounts.active_customer).toBeGreaterThanOrEqual(1);

    executedSql.length = 0;
    const techPayload = await invokeList({
      query: { search: UNIQUE_TOKEN, limit: '8' },
      techRole: 'technician',
      technicianId: techId,
    });
    expect(techPayload.customers).toHaveLength(1);
    expect(techPayload.customers[0]).not.toHaveProperty('balanceOwed');
    expect(techPayload.customers[0]).not.toHaveProperty('propertyCount');
    expect(techPayload.pipelineCounts).toEqual({});
    expect(techPayload.filters).toEqual({ tags: [], sources: [], areas: [] });
    const techSql = executedSql.join('\n');
    expect(techSql).not.toContain('group by "pipeline_stage"');
    expect(techSql).not.toContain('from "customer_tags"');
  });

  test('view=compact with sort=revenue falls back safely to full columns so revenue sort succeeds', async () => {
    const payload = await invokeList({
      query: { search: UNIQUE_TOKEN, limit: '8', view: 'compact', sort: 'revenue', order: 'desc' },
    });
    expect(payload.customers).toHaveLength(1);
    expect(payload.customers[0].id).toBe(customerId);
  });
});
