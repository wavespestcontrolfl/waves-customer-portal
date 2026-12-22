/**
 * Costs that never pass through the bank feed: Stripe's own charges, the owner testing our checkout, and the
 * part of a loan payment that is not interest.
 */
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Unexpected DB call in pure unit test'); }));

const { SYSTEM_CODES } = require('../services/accounting/coa-seed');
const { buildExpenseSplits } = require('../services/accounting/sync-bridge');
const { validateJournalEntryInput } = require('../services/accounting/ledger');
const rules = require('../services/accounting/posting-rules');

describe('costs that never go through the bank', () => {
  test('Stripe own charges post to the account they are for', () => {
    const fee = rules.buildStripeFeeEntry({ txnId: 'txn_fee', feeDate: '2026-03-02', feeCents: 150 });
    const climate = rules.buildStripeFeeEntry({ txnId: 'txn_climate', feeDate: '2026-03-02', feeCents: 25, expenseCode: SYSTEM_CODES.OPEX_ADVERTISING });
    expect(fee.lines[0]).toMatchObject({ accountCode: '5400', debitCents: 150 });
    expect(climate.lines[0]).toMatchObject({ accountCode: '6010', debitCents: 25 });
  });

  test.each([[455, 43], [-455, 0], [455, 0]])('an owner test payment of %i cents with a %i cent fee is owner money, never a sale', (amountCents, feeCents) => {
    const entry = rules.buildOwnerTestChargeEntry({ txnId: 'txn_own', day: '2026-03-02', amountCents, feeCents });
    const net = Object.fromEntries(entry.lines.map((l) => [l.accountCode, l.debitCents - l.creditCents]));
    expect(() => validateJournalEntryInput(entry)).not.toThrow();
    expect(net['1050']).toBe(amountCents - feeCents);
    expect(net['3000']).toBe(-amountCents);
    expect(net['5400'] || 0).toBe(feeCents);
  });

  test('the part of a loan payment that is not interest pays down the loan', () => {
    const interest = { id: 'gl-6610', code: '6610' };
    const bill = (notes, account = interest) => buildExpenseSplits({ amount: '300.00', tax_deductible_amount: '120.00', notes }, account, null, 30000);
    expect(bill('[Shared bill: Van loan interest 40%]')[1]).toMatchObject({ accountCode: '2500', amountCents: 18000 });
    expect(bill('[Shared bill: Card interest 40%]')[1]).toMatchObject({ accountCode: '3100', amountCents: 18000 });
    expect(bill('[Shared bill: Van loan insurance 40%]', { id: 'gl-6200', code: '6200' })[1]).toMatchObject({ accountCode: '3100', amountCents: 18000 });
  });
});
