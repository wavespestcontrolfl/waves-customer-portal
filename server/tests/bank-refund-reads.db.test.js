/**
 * The bank import's two reads of a refund's effect on an expense, against live Postgres: whether a bank line still fits the
 * expense it is linked to, and which refunded expenses a line could be the full price of. A refund counts while it is applied
 * and after it is released, and neither read goes through the refunds again for every link or expense. Rolled back.
 */
const SKIP = !process.env.DATABASE_URL;
const { randomBytes } = require('crypto');

let mockTrx;
jest.mock('../models/db', () => new Proxy((...args) => mockTrx(...args), {
  get(_target, key) {
    const value = mockTrx?.[key];
    return typeof value === 'function' ? value.bind(mockTrx) : value;
  },
}));

(SKIP ? describe.skip : describe)('refunds in the bank match (live Postgres)', () => {
  let database;
  const DAY = '2026-11-03';

  const expense = async (amount, fields = {}) => {
    const [row] = await mockTrx('expenses').insert({ amount, description: 'Made Up supplies', vendor_name: 'Made Up Supply', expense_date: DAY, ...fields }).returning('id');
    return row.id;
  };
  const line = async (amount, fields = {}) => {
    const [row] = await mockTrx('bank_transactions').insert({
      account_label: 'made-up-checking', account_type: 'bank', txn_date: DAY, description: 'MADE UP SUPPLY', amount, direction: 'debit', row_hash: randomBytes(32).toString('hex'), ...fields,
    }).returning('*');
    return row;
  };
  const applied = (to, amount) => line(amount, { direction: 'credit', status: 'refund_applied', suggestion: JSON.stringify({ refundAppliedTo: to, refundAmount: amount }) });
  const released = (to, amount) => line(amount, { direction: 'credit', status: 'ignored', suggestion: JSON.stringify({ releasedRefundOf: to }) });
  const linked = (to, amount) => line(amount, { status: 'matched_expense', matched_expense_id: to, match_method: 'manual' });
  const bank = () => require('../services/bank-import');
  // Rows of bank_transactions the query `match` names goes through, every pass over the table counted.
  const bankRowsRead = async (match, run) => {
    let seen;
    const note = (q) => { if (match.test(q.sql)) seen = q; };
    mockTrx.on('query', note);
    await run();
    mockTrx.removeListener('query', note);
    const { rows } = await mockTrx.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${seen.sql.replace(/\$\d+/g, '?')}`, seen.bindings);
    const count = (node) => (node['Relation Name'] === 'bank_transactions' ? node['Actual Loops'] * (node['Actual Rows'] + (node['Rows Removed by Filter'] || 0)) : 0)
      + (node['Join Filter'] ? node['Rows Removed by Join Filter'] || 0 : 0)
      + (node.Plans || []).reduce((sum, child) => sum + count(child), 0);
    return count(rows[0]['QUERY PLAN'][0].Plan);
  };
  // 400 credits put aside, none of them a refund of these expenses, and 100 expenses the same week.
  const fill = async () => {
    await mockTrx.raw(`INSERT INTO bank_transactions (account_label, account_type, txn_date, description, amount, direction, row_hash, status)
      SELECT 'made-up-checking', 'bank', ?, 'MADE UP', 5, 'credit', md5('a' || i) || md5('b' || i), 'ignored' FROM generate_series(1, 400) i`, [DAY]);
    await mockTrx.raw("INSERT INTO expenses (amount, description, vendor_name, expense_date) SELECT 900 + i, 'Made Up', 'Made Up', ? FROM generate_series(1, 100) i", [DAY]);
    await mockTrx.raw('ANALYZE bank_transactions');
    await mockTrx.raw('ANALYZE expenses');
  };

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  beforeEach(async () => { mockTrx = await database.transaction(); });
  afterEach(async () => { await mockTrx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  test('a link stays while the amount fits with its refunds added back, and is let go when it does not', async () => {
    const plain = await linked(await expense(50), 50);
    const one = await expense(60);
    const withOne = await linked(one, 100);
    await applied(one, 40);
    const both = await expense(70);
    const withBoth = await linked(both, 100);
    await applied(both, 10);
    await released(both, 20);
    const edited = await linked(await expense(80), 100);
    const wrong = await expense(80);
    const withWrong = await linked(wrong, 100);
    await applied(wrong, 5);
    const loose = await expense(80);
    const withLoose = await linked(loose, 100);
    // Names the expense, but is neither applied nor put aside.
    await line(20, { direction: 'credit', status: 'unmatched', suggestion: JSON.stringify({ refundAppliedTo: loose, refundAmount: 20, releasedRefundOf: loose }) });
    expect(await bank().healEditedExpenseLinks()).toBe(3);
    const status = async (row) => (await mockTrx('bank_transactions').where({ id: row.id }).first()).status;
    expect(await Promise.all([plain, withOne, withBoth, edited, withWrong, withLoose].map(status)))
      .toEqual(['matched_expense', 'matched_expense', 'matched_expense', 'unmatched', 'unmatched', 'unmatched']);
  });

  test('a full price line finds the refunded expense, never by the amount left after the refund', async () => {
    const none = { expenseIds: [], payoutIds: [] };
    const plain = await expense(100);
    const viaApplied = await expense(60);
    await applied(viaApplied, 40);
    const viaReleased = await expense(75);
    await released(viaReleased, 25);
    const claimed = await expense(90);
    await applied(claimed, 10);
    await linked(claimed, 100);
    const found = async (amount) => (await bank().surveyExpenseCandidatesForRow(await line(amount), none, mockTrx))
      .map((row) => [row.id, row.gross_amount ?? null]).sort();
    expect(await found(100)).toEqual([[plain, null], [viaApplied, 100], [viaReleased, 100]].sort());
    expect(await found(60)).toEqual([]);
    expect(await found(75)).toEqual([]);
  });

  test('neither read goes through the refunds once for every link or expense', async () => {
    await fill();
    for (let i = 0; i < 40; i += 1) await linked(await expense(50), 50);
    await mockTrx.raw('ANALYZE bank_transactions');
    // 40 links by about 440 bank lines was 17,600; 100 expenses by 400 lines put aside was 40,000.
    expect(await bankRowsRead(/rsum/, () => bank().healEditedExpenseLinks())).toBeLessThan(5000);
    const row = await line(100);
    expect(await bankRowsRead(/gross_amount/, () => bank().surveyExpenseCandidatesForRow(row, { expenseIds: [], payoutIds: [] }, mockTrx))).toBeLessThan(5000);
  });
});
