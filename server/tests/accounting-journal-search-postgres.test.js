'use strict';

// Real PostgreSQL transaction (rolled back): the journal list search must find an entry by what its row
// prints on the General Ledger screen: entry number, account, vendor and exact amount, not only memo and
// reference. Entries are posted in an isolated future year so existing rows cannot change the counts.
// A bare number can also be some other entry's number, so exact-list checks use "$", "#" or text terms.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { ensureSystemAccounts } = require('../services/accounting/coa-seed');
const { postJournalEntry, listJournalEntries } = require('../services/accounting/ledger');
const { createVendor } = require('../services/accounting/vendors');

jest.setTimeout(60000);
const YEAR = { from: '2033-01-01', to: '2033-12-31' };

postgres('journal list search (real PostgreSQL)', () => {
  let database;
  let trx;
  let software;
  let contractor;

  const post = (entryDate, memo, lines, reference = null) => postJournalEntry(
    { entryDate, entryType: 'operational', memo, reference, lines },
    { conn: trx },
  ).then((result) => result.entry);
  const found = async (search, filters = YEAR) => {
    const result = await listJournalEntries({ ...filters, search, conn: trx });
    expect(result.total).toBe(result.entries.length);
    return result.entries.map((entry) => entry.id);
  };

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test'
      && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => {
    trx = await database.transaction();
    await ensureSystemAccounts(trx);
    const vendor = await createVendor({ displayName: 'Quokka Fumigation Synthetic' }, { conn: trx });
    // 6350 Software, Cloud & Technology against 2000 Business Credit Cards: both lines carry the amount.
    software = await post('2033-03-04', 'Synthetic subscription renewal', [
      { accountCode: '6350', debitCents: 765432, creditCents: 0 },
      { accountCode: '2000', debitCents: 0, creditCents: 765432 },
    ], 'REF-ZEBRA-9');
    // 5500 Contract Labor (1099) against 1010 operating checking, with the vendor on the expense line.
    contractor = await post('2033-03-05', 'Synthetic tent job, 100% deposit', [
      { accountCode: '5500', debitCents: 120000, creditCents: 0, vendorId: vendor.id },
      { accountCode: '1010', debitCents: 0, creditCents: 120000 },
    ]);
  });

  afterEach(async () => {
    if (trx) await trx.rollback();
  });

  afterAll(async () => {
    if (database) await database.destroy();
  });

  test('still finds an entry by memo and by reference', async () => {
    expect(await found('subscription renewal')).toEqual([software.id]);
    expect(await found('ref-zebra')).toEqual([software.id]);
  });

  test('finds an entry by its number, with or without the # the screen prints', async () => {
    const number = String(contractor.entry_number);
    expect(await found(`#${number}`)).toEqual([contractor.id]);
    expect(await found(number)).toContain(contractor.id);
  });

  test('finds an entry by the code or name of an account on one of its lines', async () => {
    expect(await found('6350')).toContain(software.id);
    expect(await found('software, cloud')).toEqual([software.id]);
    expect(await found('Contract Labor')).toEqual([contractor.id]);
  });

  test('finds an entry by the vendor on one of its lines', async () => {
    expect(await found('quokka')).toEqual([contractor.id]);
  });

  test('finds an entry once by an exact line amount, however the dollars are typed', async () => {
    expect(await found('7654.32')).toEqual([software.id]);
    expect(await found('$7,654.32')).toEqual([software.id]);
    expect(await found('$1,200')).toEqual([contractor.id]);
    expect(await found('7654.3')).toEqual([]);
  });

  test('a zero amount matches nothing, though every line has a zero side', async () => {
    expect(await found('0.00')).toEqual([]);
    expect(await found('$0')).toEqual([]);
  });

  test('treats % and _ as the characters typed, not as wildcards', async () => {
    expect(await found('100%')).toEqual([contractor.id]);
    expect(await found('_')).toEqual([]);
  });

  test('keeps the date filter when a search term is present', async () => {
    expect(await found('Synthetic')).toEqual([contractor.id, software.id]);
    expect(await found('Synthetic', { from: '2033-03-05', to: '2033-12-31' })).toEqual([contractor.id]);
  });

  test('pages a search and reports the full match count', async () => {
    const first = await listJournalEntries({ ...YEAR, search: 'Synthetic', limit: 1, conn: trx });
    const second = await listJournalEntries({ ...YEAR, search: 'Synthetic', limit: 1, offset: 1, conn: trx });

    expect(first).toMatchObject({ total: 2, entries: [{ id: contractor.id }] });
    expect(second).toMatchObject({ total: 2, entries: [{ id: software.id }] });
  });

  test('a term that matches nothing returns an empty page with a zero total', async () => {
    const result = await listJournalEntries({ ...YEAR, search: 'no-such-term-zzz', conn: trx });
    expect(result).toMatchObject({ entries: [], total: 0 });
  });
});
