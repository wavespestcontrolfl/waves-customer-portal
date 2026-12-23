'use strict';

// Real PostgreSQL transaction (rolled back): the 1099 list in Taxes reads expenses, so it asks the Ledger
// only for contractor payments no expense carries. Dates sit in 2021 so nothing else falls inside the year.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('crypto');
const { ensureSystemAccounts } = require('../services/accounting/coa-seed');
const { postJournalEntry, reverseJournalEntry } = require('../services/accounting/ledger');
const { getLedgerOnly1099Payments } = require('../services/accounting/statements');

jest.setTimeout(60000);

postgres('contractor payments only the Ledger holds (real PostgreSQL)', () => {
  let database;
  let trx;

  const pay = async (dollars, over = {}, vendorId = null) => (await postJournalEntry({
    entryDate: '2021-04-10', entryType: 'operational', memo: 'Crew help by check', ...over,
    lines: [
      { accountCode: '5500', debitCents: dollars * 100, creditCents: 0, vendorId },
      { accountCode: '1010', debitCents: 0, creditCents: dollars * 100 },
    ],
  }, { conn: trx })).entry;
  const ledgerOnly = () => getLedgerOnly1099Payments({ year: 2021, conn: trx });

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); await ensureSystemAccounts(trx); });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  test('counts typed-in entries with and without a vendor, and leaves out what an expense posted, even when undone', async () => {
    const [vendor] = await trx('gl_vendors').insert({ display_name: `Synthetic Crew ${randomUUID()}`, is_1099_eligible: true }).returning('*');
    await pay(700);
    await pay(1500, {}, vendor.id);
    const typo = await pay(400);
    await reverseJournalEntry(typo.id, { reversalDate: '2021-04-11', reason: 'Synthetic typo', conn: trx });
    const fromExpense = { sourceType: 'expense', sourceId: randomUUID(), idempotencyKey: `expense:${randomUUID()}` };
    await pay(5000, fromExpense, vendor.id);
    const undone = await pay(900, { ...fromExpense, sourceId: randomUUID(), idempotencyKey: `expense:${randomUUID()}` });
    await reverseJournalEntry(undone.id, { reversalDate: '2021-04-11', reason: 'Synthetic undo', conn: trx });

    expect(await ledgerOnly()).toEqual({ total_cents: 220000 });
  });
});
