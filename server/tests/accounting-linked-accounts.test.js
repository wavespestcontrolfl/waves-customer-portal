/**
 * Once the Ledger's business checking and business card are linked to their live accounts, every bank row
 * must land on the one real account it came from, and money that crosses to the owner's own accounts must
 * show as owner money, never as a cost, a sale or a second payment.
 */
jest.mock('../models/db', () => jest.fn(() => { throw new Error('Unexpected DB call in pure unit test'); }));

const plaidReconcile = require('../services/accounting/plaid-reconcile');
const { resolveBankTxnGlAccount, loadPlaidGlAccountLookup, loadBankFlowLinks } = require('../services/accounting/linked-accounts');
const { validateJournalEntryInput } = require('../services/accounting/ledger');

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CARD = { accountId: uuid(2000), accountCode: '2000' };
const cardPayment = (id, day, amount) => ({ id, txn_date: day, amount, direction: 'credit', description: 'CAPITAL ONE MOBILE PYMT', account: CARD });
const returned = (id, day, amount) => ({ id, txn_date: day, amount, direction: 'debit', description: 'Returned Mobile ACH Payment - CONA', account: CARD });
const payoff = (id, day, amount, description = 'CAPITAL ONE') => ({ id, txn_date: day, amount, direction: 'debit', description });
const pair = (checkingRows, cardRows, today = '2026-03-31') => plaidReconcile.pairCardPayments({ checkingRows, cardRows, today });

describe('pairing card payments with the checking rows that paid them', () => {
  test('pairs one payment with one payoff of the same amount, even when checking clears days later', () => {
    const r = pair(
      [payoff('chk-1', '2026-03-05', '250.00'), payoff('chk-2', '2026-03-20', '250.00', 'Withdrawal from CAPITAL ONE MOBILE PMT')],
      [cardPayment('card-1', '2026-03-02', '250.00'), cardPayment('card-2', '2026-03-20', '250.00')],
    );
    expect(r.cardByPayoffId.get('chk-1')).toEqual({ id: 'card-1', day: '2026-03-02', account: CARD });
    expect(r.cardByPayoffId.get('chk-2')).toEqual({ id: 'card-2', day: '2026-03-20', account: CARD });
    expect(r.ownerPaidIds.size).toBe(0);
    expect(r.strayPayoffIds.size).toBe(0);
  });

  test('overlapping payments of the same amount all find a partner, so none is taken for owner money', () => {
    const r = pair(
      [payoff('chk-1', '2026-03-08', '100.00'), payoff('chk-2', '2026-03-15', '100.00')],
      [cardPayment('card-1', '2026-03-02', '100.00'), cardPayment('card-2', '2026-03-09', '100.00')],
    );
    expect([...r.cardByPayoffId].map(([out, card]) => [out, card.id])).toEqual([['chk-1', 'card-1'], ['chk-2', 'card-2']]);
    expect([r.ownerPaidIds.size, r.strayPayoffIds.size]).toEqual([0, 0]);
  });

  test('a returned payment cancels the payment it undoes, so neither is money from the owner', () => {
    const r = pair([], [cardPayment('card-1', '2026-03-02', '300.00'), returned('back-1', '2026-03-04', '300.00')]);
    expect(r.ownerPaidIds.size).toBe(0);
  });

  test('waits 7 days before it calls a one-sided row owner money', () => {
    const checking = [payoff('chk-1', '2026-03-10', '90.00')];
    const card = [cardPayment('card-1', '2026-03-10', '75.00')];
    const early = pair(checking, card, '2026-03-17');
    expect([early.ownerPaidIds.size, early.strayPayoffIds.size]).toEqual([0, 0]);
    const later = pair(checking, card, '2026-03-18');
    expect([...later.ownerPaidIds]).toEqual(['card-1']);
    expect([...later.strayPayoffIds]).toEqual(['chk-1']);
  });

  test('a payment to another issuer never takes the business card\'s payment of the same amount', () => {
    const r = pair([payoff('chk-1', '2026-03-02', '100.00', 'AMEX PAYMENT')], [cardPayment('card-1', '2026-03-02', '100.00')]);
    expect(r.cardByPayoffId.size).toBe(0);
    expect([[...r.strayPayoffIds], [...r.ownerPaidIds]]).toEqual([['chk-1'], ['card-1']]);
  });

  test('does not pair the same amount paid weeks apart', () => {
    const r = pair([payoff('chk-1', '2026-03-20', '100.00')], [cardPayment('card-1', '2026-03-02', '100.00')]);
    expect(r.cardByPayoffId.size).toBe(0);
    expect([...r.ownerPaidIds]).toEqual(['card-1']);
    expect([...r.strayPayoffIds]).toEqual(['chk-1']);
  });
});

describe('bank rows once the business accounts are linked', () => {
  const links = {
    ownerMasks: ['1234'],
    pairs: {
      cardByPayoffId: new Map([[uuid(1), { id: uuid(9), day: '2026-03-02', account: CARD }]]),
      strayPayoffIds: new Set([uuid(2)]),
      ownerPaidIds: new Set([uuid(3)]),
    },
  };
  const row = (over) => ({ id: uuid(5), status: 'ignored', direction: 'debit', account_type: 'bank', amount: '40.00', description: '', suggestion: {}, ...over });
  const classify = (over, linkSet = links) => plaidReconcile.classifyBankFlowRow(row(over), null, { links: linkSet });

  test.each([
    ['money sent to the owner personal account is a draw', { description: 'TRANSFER WITHDRAWAL To ....1234' }, 'owner_transfer', '3100', undefined],
    ['money from the owner personal account is a contribution', { description: 'TRANSFER DEPOSIT From ....1234', direction: 'credit' }, 'owner_transfer', undefined, '3000'],
    ['a payroll funding pull moves cash to the payroll account', { description: 'WAVES PEST CONTR' }, 'payroll_funding', '1020', undefined],
    ['money back from the payroll bank returns from the payroll account', { description: 'MERCURY ACH', direction: 'credit' }, 'payroll_funding', undefined, '1020'],
    ['a payoff no business card received paid a personal card', { id: uuid(2), description: 'CAPITAL ONE' }, 'personal_card_payoff', '3100', undefined],
    ['a card payment no business account made came from the owner', { id: uuid(3), account_type: 'card', direction: 'credit', description: 'CAPITAL ONE MOBILE PYMT' }, 'card_paid_by_owner', undefined, '3000'],
    ['card cash back lowers bank and card fees', { account_type: 'card', direction: 'credit', description: 'CREDIT-CASH BACK REWARD' }, 'card_reward', undefined, '5400'],
    ['the owner paying our own checkout is not an expense', { account_type: 'card', description: 'WAVES PEST CONTROL' }, 'own_test_charge', '3000', undefined],
  ])('%s', (_name, over, kind, debit, credit) => {
    const flow = classify(over);
    expect(flow).toMatchObject({ kind, amountCents: 4000 });
    expect([flow.debitAccountCode, flow.creditAccountCode]).toEqual([debit, credit]);
    expect(() => validateJournalEntryInput(plaidReconcile.buildBankFlowEntry({
      bt: row(over), classification: flow, entryDate: '2026-03-02', bankAccountCode: over.account_type === 'card' ? '2000' : '1010',
    }))).not.toThrow();
  });

  test('a paired payoff moves the money from checking to the card that received it', () => {
    const flow = classify({ id: uuid(1), description: 'CAPITAL ONE' });
    const entry = plaidReconcile.buildBankFlowEntry({ bt: row({ id: uuid(1), description: 'CAPITAL ONE' }), classification: flow, entryDate: '2026-03-02' });
    expect(entry.lines).toEqual([
      expect.objectContaining({ accountId: CARD.accountId, debitCents: 4000 }),
      expect.objectContaining({ accountCode: '1010', creditCents: 4000, bankTransactionId: uuid(1) }),
    ]);
  });

  test('leaves alone what it cannot place: a transfer to an unknown account, a payoff still waiting for its pair', () => {
    expect(classify({ description: 'TRANSFER WITHDRAWAL To ....9999' })).toBeNull();
    expect(classify({ description: 'TRANSFER WITHDRAWAL To 5512340' })).toBeNull();
    expect(classify({ id: uuid(4), description: 'CAPITAL ONE' })).toBeNull();
    expect(classify({ id: uuid(4), account_type: 'card', direction: 'credit', description: 'CAPITAL ONE MOBILE PYMT' })).toBeNull();
    expect(classify({ status: 'unmatched', description: 'TRANSFER WITHDRAWAL To ....1234' })).toBeNull();
  });

  test('nothing on the owner personal account posts to the business books', () => {
    const own = { ...links, onOwnerAccount: true };
    expect(classify({ description: 'Publix', suggestion: { decision: 'personal' } }, own)).toBeNull();
    expect(classify({ description: 'TRANSFER DEPOSIT From ....3333', direction: 'credit' }, own)).toBeNull();
  });
});

describe('which Ledger account a bank row belongs to', () => {
  const linked = {
    byPlaidExternalId: new Map([['ext-checking', { id: 'gl-1010', code: '1010' }], ['ext-card', { id: 'gl-2000', code: '2000' }]]),
    byAccountLabel: new Map([['bank-checking-1111', { id: 'gl-1010', code: '1010' }]]),
    linkedTypes: new Set(['bank', 'card']),
    ownerMasks: ['1234'],
  };

  test('uses the live account first and the label for imported statements', () => {
    expect(resolveBankTxnGlAccount({ plaid_account_id: 'ext-card', account_type: 'card' }, linked)).toEqual({ accountId: 'gl-2000', accountCode: '2000' });
    expect(resolveBankTxnGlAccount({ account_label: 'Bank-Checking-1111', account_type: 'bank' }, linked)).toEqual({ accountId: 'gl-1010', accountCode: '1010' });
  });

  test('an imported statement of any other card or bank is the owner paying', () => {
    expect(resolveBankTxnGlAccount({ account_label: 'other-card-2222', account_type: 'card' }, linked).accountCode).toBe('3000');
    expect(resolveBankTxnGlAccount({ account_label: 'other-bank-3333', account_type: 'bank' }, linked).accountCode).toBe('3000');
  });

  test('a new live account nobody linked keeps the default, so the bank check shows it', () => {
    expect(resolveBankTxnGlAccount({ plaid_account_id: 'ext-new', account_label: 'new-card-4444', account_type: 'card' }, linked).accountCode).toBe('2000');
  });

  test('before anything is linked every row stays on the grouped accounts', () => {
    const none = { byPlaidExternalId: new Map(), byAccountLabel: new Map(), linkedTypes: new Set(), ownerMasks: [] };
    expect(resolveBankTxnGlAccount({ account_label: 'other-card-2222', account_type: 'card' }, none).accountCode).toBe('2000');
    expect(resolveBankTxnGlAccount({ account_label: 'other-bank-3333', account_type: 'bank' }, none).accountCode).toBe('1010');
  });

  const lookupFrom = (rows) => {
    const chain = { join: () => chain, where: () => chain, whereNotNull: () => chain, orderBy: () => chain, select: async () => rows };
    return loadPlaidGlAccountLookup(Object.assign(() => chain, { schema: { hasTable: async () => true } }));
  };
  const checkingLink = { id: 'gl-1010', code: '1010', sub_type: 'checking', plaid_external_id: 'ext-a', account_label: 'bank-checking-1111', mask: '1111' };

  test('the personal account linked to Owner Contributions gives its last digits and is not a business account', async () => {
    const lookup = await lookupFrom([checkingLink, { id: 'gl-3000', code: '3000', sub_type: 'equity', plaid_external_id: 'ext-b', account_label: 'bank-checking-1234', mask: '1234' }]);
    expect(lookup.ownerMasks).toEqual(['1234']);
    expect([...lookup.linkedTypes]).toEqual(['bank']);
  });

  test('the linked-account rules start only when both the business checking and the business card are linked', async () => {
    const conn = () => { throw new Error('must not read bank rows'); };
    expect(await loadBankFlowLinks(conn, await lookupFrom([checkingLink]))).toBeNull();
  });
});
