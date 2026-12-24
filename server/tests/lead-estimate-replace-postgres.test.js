// A new estimate that replaces the lead's old one, against real PostgreSQL (one rolled-back
// transaction per test): the old row is archived, the new draft is linked, and a refused
// replacement changes nothing. Sends, charges and texts nothing. All data is synthetic.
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

postgres('replacing a lead\'s estimate (live Postgres)', () => {
  let database;
  let trx;
  let Persistence;
  let techId;
  let leadId;
  let oldId;

  beforeAll(() => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    Persistence = require('../services/admin-estimate-persistence');
  });

  afterAll(async () => { await database?.destroy(); });

  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
    [techId, leadId, oldId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await trx('technicians').insert({ id: techId, name: 'Sample Admin', role: 'admin', employment_type: '1099', active: true });
    await trx('estimates').insert({
      id: oldId, status: 'viewed', token: crypto.randomBytes(16).toString('hex'), address: '1 Sample Street, Bradenton, FL 34205',
      customer_name: 'Pat Sample', customer_phone: '+19415550188', monthly_total: 50, sent_at: new Date(), estimate_data: JSON.stringify({}),
    });
    await trx('leads').insert({ id: leadId, first_name: 'Pat', last_name: 'Sample', phone: '+19415550188', status: 'estimate_viewed', estimate_id: oldId });
  });

  afterEach(async () => { await trx?.rollback(); });

  const save = (replaceEstimateId, fields = {}) => Persistence.createOrReuseAdminEstimate({
    database: trx,
    technicianId: techId,
    technician: { id: techId, name: 'Sample Admin' },
    replaceEstimateId,
    body: {
      leadId, address: '1 Sample Street, Bradenton, FL 34205', customerName: 'Pat Sample', customerPhone: '+19415550188',
      estimateData: { inputs: {}, result: {} }, monthlyTotal: 60, annualTotal: 720, onetimeTotal: 0, waveguardTier: 'Bronze', ...fields,
    },
  });
  const old = () => trx('estimates').where({ id: oldId }).first();
  const linked = async () => (await trx('leads').where({ id: leadId }).first('estimate_id')).estimate_id;
  const expectUntouched = async () => {
    expect((await old()).archived_at).toBeNull();
    expect(await linked()).toBe(oldId);
    expect(await trx('estimates').where({ customer_phone: '+19415550188' })).toHaveLength(1);
  };

  test('archives the old estimate and links the new draft', async () => {
    const { estimate } = await save(oldId);
    expect(estimate).toMatchObject({ status: 'draft', sent_at: null });
    expect(estimate.id).not.toBe(oldId);
    expect(await linked()).toBe(estimate.id);
    const archived = await old();
    expect(archived).toMatchObject({ status: 'viewed', disposition: 'archived_unresolved', disposition_source: 'system' });
    expect(archived.archived_at).not.toBeNull();
  });

  test('changes nothing until staff name the estimate the lead has now', async () => {
    await expect(save(null)).rejects.toMatchObject({ code: 'LEAD_ESTIMATE_REPLACEABLE', metadata: { estimateId: oldId, status: 'viewed' } });
    await expectUntouched();
    await expect(save(crypto.randomUUID())).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Nothing was saved') });
    await expectUntouched();
  });

  test('a second yes for the same old estimate never overwrites the first person\'s new draft', async () => {
    const { estimate: first } = await save(oldId);
    const before = await trx('estimates').where({ id: first.id }).first();
    await expect(save(oldId, { monthlyTotal: 99, annualTotal: 1188 })).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Nothing was saved') });
    expect(await trx('estimates').where({ id: first.id }).first()).toEqual(before);
    expect(await linked()).toBe(first.id);
  });

  test('never archives an estimate that holds the customer\'s deposit', async () => {
    await trx('estimate_deposits').insert({ estimate_id: oldId, status: 'received', amount: 49, stripe_payment_intent_id: `pi_${crypto.randomUUID()}` });
    await expect(save(oldId)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('holds a customer deposit') });
    await expectUntouched();
  });
});
