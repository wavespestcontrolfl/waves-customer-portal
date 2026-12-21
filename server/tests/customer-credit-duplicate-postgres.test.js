/**
 * The office credit form's repeat guard against REAL Postgres
 * (postCreditMovement with refuseRecentDuplicate): one credit saved twice,
 * from two devices at once or as a retry after a slow network, books once.
 * A different amount, note or direction, a repeat after 2 minutes and every
 * other credit writer (the guard is opt-in) still book as before.
 *
 * Runs in the DB-gated CI step (DATABASE_URL on the migrated waves_test
 * database) or a local scratch Postgres migrated with `knex migrate:latest`;
 * it skips without one. Fixtures are fictitious. Every row it makes is removed
 * in afterAll.
 */
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('node:crypto');

jest.setTimeout(60000);

postgres('office credit form books one credit per save (real Postgres)', () => {
  let db;
  let CustomerCredit;
  const customerIds = [];

  async function makeCustomer() {
    const id = randomUUID();
    await db('customers').insert({
      id, first_name: 'Synthetic', last_name: 'Fixture', phone: `fixture-${id.slice(0, 8)}`,
      address_line1: '100 Test Lane', city: 'Test City', zip: '00000',
    });
    customerIds.push(id);
    return id;
  }

  // What POST /admin/customers/:id/credits sends for a $25 goodwill credit.
  const formSave = (customerId, overrides = {}) => db.transaction((trx) => CustomerCredit.postCreditMovement({
    customerId,
    delta: 25,
    source: 'manual',
    note: 'goodwill · Missed visit',
    createdBy: 'Office Fixture',
    refuseRecentDuplicate: true,
    ...overrides,
  }, trx));

  const ledgerRows = (customerId) => db('customer_credit_ledger').where({ customer_id: customerId });
  async function balance(customerId) {
    const row = await db('customers').where({ id: customerId }).first('account_credits');
    return Number(row.account_credits);
  }

  beforeAll(() => {
    db = require('../models/db');
    CustomerCredit = require('../services/customer-credit');
  });

  afterAll(async () => {
    if (customerIds.length) {
      await db('customer_credit_ledger').whereIn('customer_id', customerIds).del();
      await db('customers').whereIn('id', customerIds).del();
    }
    await db.destroy();
  });

  test('a second save of the same credit books nothing and says why', async () => {
    const id = await makeCustomer();
    await formSave(id);
    await expect(formSave(id)).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_CREDIT' });
    expect(await ledgerRows(id)).toHaveLength(1);
    expect(await balance(id)).toBe(25);
  });

  test('two devices saving the same credit at the same moment book it once', async () => {
    const id = await makeCustomer();
    const results = await Promise.allSettled([formSave(id), formSave(id)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected').reason).toMatchObject({ code: 'DUPLICATE_CREDIT' });
    expect(await ledgerRows(id)).toHaveLength(1);
    expect(await balance(id)).toBe(25);
  });

  test('a different amount, note or direction is a new credit', async () => {
    const id = await makeCustomer();
    await formSave(id);
    await formSave(id, { delta: 30 });
    await formSave(id, { note: 'goodwill · Second missed visit' });
    await formSave(id, { delta: -25, source: 'adjustment', note: 'adjustment' });
    expect(await ledgerRows(id)).toHaveLength(4);
    expect(await balance(id)).toBe(55);
  });

  test('the same credit books again once 2 minutes have passed', async () => {
    const id = await makeCustomer();
    await formSave(id);
    await db('customer_credit_ledger').where({ customer_id: id })
      .update({ created_at: db.raw("now() - interval '3 minutes'") });
    await formSave(id);
    expect(await ledgerRows(id)).toHaveLength(2);
    expect(await balance(id)).toBe(50);
  });

  test('a guarded credit is stamped when it is written, not when its transaction began', async () => {
    const id = await makeCustomer();
    const { entry, began } = await db.transaction(async (trx) => {
      const { rows: [{ now: txStart }] } = await trx.raw('select now() as now');
      await trx.raw('select pg_sleep(1.2)');
      const result = await CustomerCredit.postCreditMovement({
        customerId: id, delta: 25, source: 'manual', note: 'goodwill · Missed visit', createdBy: 'Office Fixture', refuseRecentDuplicate: true,
      }, trx);
      return { entry: result.entry, began: txStart };
    });
    // A save that waited long for the customer lock still lands inside the next save's window.
    expect(new Date(entry.created_at) - new Date(began)).toBeGreaterThanOrEqual(1000);
  });

  test('other credit writers keep booking repeats: the guard is opt-in', async () => {
    const id = await makeCustomer();
    await formSave(id, { refuseRecentDuplicate: false });
    await formSave(id, { refuseRecentDuplicate: false });
    expect(await ledgerRows(id)).toHaveLength(2);
    expect(await balance(id)).toBe(50);
  });
});
