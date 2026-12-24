'use strict';
// A bill marked "paid by check" waits for its bank deposit by itself (owner 2026-12-24 "fix checks"). The real payment writer, Undo and
// hourly matcher run against real PostgreSQL in a private schema; every name and amount is made up.
const SKIP = !process.env.DATABASE_URL;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  ['schema', 'fn', 'client'].forEach((key) => Object.defineProperty(db, key, { get: () => db.connection[key] }));
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { randomUUID } = require('crypto');
const { createIsolatedSchema } = require('./helpers/check-deposit-schema');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.setTimeout(60000);

(SKIP ? describe.skip : describe)('a bill marked paid by check waits for its bank deposit', () => {
  const ACCOUNT = 'cap-test-checking';
  const day = (offset) => etDateString(addETDays(new Date(), offset));
  let env; let knex; let recordManualPayment; let undoManualPayment; let reconcileCheckDeposits; let matchOrphanDeposit; let dismissOrphanDeposit; let raised;

  beforeAll(async () => {
    env = await createIsolatedSchema({ shared: true });
    knex = env.knex;
    require('../models/db').connection = knex;
    ({ recordManualPayment } = require('../services/invoice-manual-payment'));
    ({ undoManualPayment } = require('../services/invoice-manual-payment-undo'));
    ({ reconcileCheckDeposits } = require('../services/check-deposit-reconciler'));
    ({ matchOrphanDeposit, dismissOrphanDeposit } = require('../services/check-deposits'));
  });
  afterAll(async () => { if (env) await env.dispose(); });

  beforeEach(async () => {
    process.env.GATE_UNDO_MANUAL_PAYMENT = 'true';
    raised = [];
    const itemId = randomUUID();
    await knex('plaid_items').insert({ id: itemId, item_id: `item-${itemId}`, institution_name: 'Capital One', access_token_enc: 'enc-test', status: 'active', last_synced_at: new Date() });
    await knex('plaid_accounts').insert({ plaid_item_id: itemId, account_id: ACCOUNT, account_label: 'Capital One Checking 3965', account_type: 'bank', plaid_subtype: 'checking', sync_from: day(-60), enabled: true });
  });
  afterEach(async () => {
    delete process.env.GATE_UNDO_MANUAL_PAYMENT;
    for (const table of ['check_deposit_orphans', 'check_deposit_invoices', 'check_deposits', 'gl_journal_lines', 'gl_journal_entries', 'receipt_delivery_jobs', 'bank_transactions', 'plaid_accounts', 'plaid_items', 'payments', 'invoices', 'customers', 'notifications', 'audit_log']) await knex(table).del();
  });

  async function makeBill(total, { first = 'Avery', last = 'Example', customerId = null, ...over } = {}) {
    const id = customerId || randomUUID();
    if (!customerId) await knex('customers').insert({ id, first_name: first, last_name: last, phone: `+1555555${String(Math.floor(Math.random() * 1e4)).padStart(4, '0')}` });
    const [invoice] = await knex('invoices').insert({ id: randomUUID(), token: randomUUID(), invoice_number: `WPC-TEST-${randomUUID().slice(0, 6)}`, customer_id: id, status: 'sent', subtotal: total, total, sent_at: new Date(), ...over }).returning('*');
    return invoice;
  }
  const pay = (invoice, over = {}) => recordManualPayment(invoice.id, { method: 'check', reference: 'Check #1042', recordedBy: 'Synthetic Office', sendReceipt: false, ...over });
  async function deposit(amount, offset = 0) {
    const plaidId = `plaid-${randomUUID()}`;
    const [row] = await knex('bank_transactions').insert({ id: randomUUID(), plaid_transaction_id: plaidId, plaid_account_id: ACCOUNT, row_hash: randomUUID().replaceAll('-', ''), status: 'unmatched', account_type: 'bank', direction: 'credit', source: 'plaid', amount, txn_date: day(offset), description: 'Mobile Deposit', account_label: 'Capital One Checking 3965' }).returning('*');
    return row;
  }
  const reconcile = (over = {}) => reconcileCheckDeposits({
    watchFrom: day(-60), database: knex, receiptMode: 'true', scheduleDrainFn: () => {}, resolvePayerFn: async () => ({ payerId: null }),
    raiseAlertFn: async (_category, spec, opts) => { require('../services/admin-alert-compose').composeAdminAlert(spec); raised.push({ key: opts.dedupeKey, why: spec.why, action: spec.action }); return { id: 'alert' }; },
    ...over,
  });
  const checks = () => knex('check_deposits').orderBy('created_at');
  const dismiss = async () => {
    const [card] = await orphans();
    return dismissOrphanDeposit(card.id, { database: knex, shownCheckIds: card.candidates.flatMap((c) => c.check_deposit_ids) });
  };
  const orphans = () => knex('check_deposit_orphans');
  const undo = async (invoice) => {
    const marker = await knex('audit_log').where({ resource_id: invoice.id, action: 'invoice.manual_payment_recorded' }).orderBy('created_at', 'desc').first('metadata');
    return undoManualPayment(invoice.id, { reason: 'typed the wrong invoice', undoneBy: 'Synthetic Office', paymentId: marker.metadata.paymentId });
  };
  async function postedTransfers() {
    const { ensureSystemAccounts } = require('../services/accounting/coa-seed');
    const { syncSubledgersToGl } = require('../services/accounting/sync-bridge');
    await ensureSystemAccounts(knex);
    const out = await syncSubledgersToGl({ fromDate: day(-1), toDate: day(1), dryRun: false, conn: knex });
    expect(out.check_deposits.errors).toHaveLength(0);
    return knex('gl_journal_lines as l').join('gl_journal_entries as e', 'e.id', 'l.entry_id').join('gl_accounts as a', 'a.id', 'l.account_id')
      .where({ 'a.code': require('../services/accounting/coa-seed').SYSTEM_CODES.UNDEPOSITED_FUNDS, 'e.status': 'posted' }).orderBy('l.debit_cents').select('e.source_type', 'l.debit_cents', 'l.credit_cents')
      .then((rows) => rows.map((r) => `${r.source_type} ${r.debit_cents}/${r.credit_cents}`));
  }

  test('the payment writes its own check, the deposit matches it, the books move once, and no receipt goes out with the gate on', async () => {
    const bill = await makeBill(145);
    await pay(bill);
    const [check] = await checks();
    expect(check).toMatchObject({ status: 'received', source: 'invoice_payment', amount_cents: 14500, check_number: '1042', customer_id: bill.customer_id });
    expect(await knex('check_deposit_invoices')).toEqual([expect.objectContaining({ check_deposit_id: check.id, invoice_id: bill.id, amount_cents: 14500 })]);
    expect((await knex('payments').first()).metadata.check_deposit_id).toBe(check.id);

    const bank = await deposit(145);
    expect((await knex('invoices').where({ id: bill.id }).first()).receipt_sent_at).toBeNull();
    expect(await reconcile()).toMatchObject({ matched: 1, receiptsQueued: 0, orphansCreated: 0, ambiguousAlerts: 0 });
    expect((await checks())[0]).toMatchObject({ status: 'deposited', bank_transaction_id: bank.id, receipt_gate_state: 'marked_paid_on_bill' });
    expect(await knex('receipt_delivery_jobs')).toHaveLength(0);
    expect(raised).toEqual([]);
    const transfers = await postedTransfers();
    expect(transfers.filter((t) => t.startsWith('check_deposit'))).toEqual(['check_deposit 0/14500']);
    expect(transfers).toHaveLength(2);
  });

  test('a bill marked paid 10 days after its deposit still matches it', async () => {
    await deposit(145, -10);
    await pay(await makeBill(145));
    expect((await reconcile()).matched).toBe(1);
  });

  test('one check for two bills of one customer, marked one by one, becomes one deposited check', async () => {
    const first = await makeBill(60);
    const second = await makeBill(40, { customerId: first.customer_id });
    await pay(first);
    await pay(second);
    await deposit(100);
    expect((await reconcile()).matched).toBe(1);
    const rows = await checks();
    const kept = rows.find((r) => r.status === 'deposited');
    expect(kept.amount_cents).toBe(10000);
    expect(rows.filter((r) => r.status === 'voided')).toHaveLength(1);
    expect((await knex('check_deposit_invoices')).map((l) => l.check_deposit_id)).toEqual([kept.id, kept.id]);
    expect((await knex('payments')).map((p) => p.metadata.check_deposit_id)).toEqual([kept.id, kept.id]);
    expect((await postedTransfers()).filter((t) => t.startsWith('check_deposit'))).toEqual(['check_deposit 0/10000']);
    await expect(undo(second)).rejects.toMatchObject({ code: 'check_deposit_linked' });
  });

  test('two checks with different numbers never add up to one deposit; a repeated or missing number still can', async () => {
    const first = await makeBill(60);
    await pay(first, { reference: '13' });
    await pay(await makeBill(40, { customerId: first.customer_id }), { reference: '14' });
    await deposit(100);
    expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 0 });
    await pay(await makeBill(40, { customerId: first.customer_id }), { reference: null });
    expect((await reconcile()).matched).toBe(1);
    expect((await knex('check_deposits').where({ status: 'deposited' })).map((c) => c.check_number)).toEqual(['13']);
  });

  test('an open deposit card cannot settle another bill once waiting checks add up to that deposit', async () => {
    const { recordCheckDeposit } = require('../services/check-deposits');
    const open = await makeBill(100, { first: 'Casey', last: 'Openbill' });
    await deposit(100);
    await reconcile({ selfPayFn: async () => true });
    const [card] = await orphans();
    const first = await makeBill(60);
    await pay(first);
    await pay(await makeBill(40, { customerId: first.customer_id }));
    await expect(recordCheckDeposit({ invoiceIds: [open.id], amountCents: 10000, orphanId: card.id, receivedDate: day(0), database: knex })).rejects.toThrow(/already awaiting Capital One match/);
    expect((await knex('invoices').where({ id: open.id }).first()).status).toBe('sent');
  });

  test('picking a Record check row never sends a receipt, and a card dismissed meanwhile matches nothing', async () => {
    const { matchDepositByPerson } = require('../services/check-deposit-reconciler');
    await pay(await makeBill(117));
    await pay(await makeBill(117, { first: 'Jordan', last: 'Sample' }));
    await knex('check_deposits').update({ source: 'record_check' });
    const bank = await deposit(117);
    await reconcile();
    const [card] = await orphans();
    const pick = { deposit: bank, checkIds: card.candidates[0].check_deposit_ids, database: knex, watchFrom: day(-60), env: { ...process.env, GATE_CHECK_DEPOSIT_RECEIPTS: 'true' } };
    const dismissing = await knex.transaction();
    await dismissing('check_deposit_orphans').update({ status: 'dismissed' });
    const match = matchDepositByPerson(pick);
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    await dismissing.commit();
    expect(await match).toBe(false);
    expect((await checks()).map((c) => c.status)).toEqual(['received', 'received']);
    await knex('check_deposit_orphans').update({ status: 'open' });
    expect(await matchDepositByPerson(pick)).toBe(true);
    expect(await knex('receipt_delivery_jobs')).toHaveLength(0);
  });

  test('two checks of one amount and one deposit: a question by name, the pick matches it, the second deposit matches by itself', async () => {
    const avery = await makeBill(117);
    const jordan = await makeBill(117, { first: 'Jordan', last: 'Sample' });
    await pay(avery);
    await pay(jordan);
    await deposit(117);
    expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 1, orphansCreated: 0 });
    const [question] = await orphans();
    expect(question.candidates.map((c) => c.customer_name).sort()).toEqual(['Avery Example', 'Jordan Sample']);
    expect(raised[0].why).toMatch(/Avery Example and Jordan Sample|Jordan Sample and Avery Example/);
    expect(raised[0].action).toBe('pick the check for a $117.00 deposit');

    const picked = question.candidates.find((c) => c.customer_name === 'Jordan Sample');
    await expect(matchOrphanDeposit(question.id, { checkDepositIds: [randomUUID()], database: knex })).rejects.toMatchObject({ statusCode: 400 });
    await matchOrphanDeposit(question.id, { checkDepositIds: picked.check_deposit_ids, database: knex, watchFrom: day(-60) });
    expect((await knex('check_deposits').where({ customer_id: jordan.customer_id }).first()).status).toBe('deposited');
    expect((await knex('check_deposits').where({ customer_id: avery.customer_id }).first()).status).toBe('received');
    expect((await orphans())[0].status).toBe('resolved');

    await deposit(117);
    expect(await reconcile()).toMatchObject({ matched: 1, ambiguousAlerts: 0 });
    expect((await checks()).every((c) => c.status === 'deposited')).toBe(true);
  });

  test('both deposits in: both checks match and the open question closes itself', async () => {
    await pay(await makeBill(117));
    await pay(await makeBill(117, { first: 'Jordan', last: 'Sample' }));
    await deposit(117);
    await reconcile();
    await deposit(117);
    expect(await reconcile()).toMatchObject({ matched: 2, ambiguousAlerts: 0 });
    expect((await orphans()).map((o) => o.status)).toEqual(['resolved']);
  });

  test('a dismissed question is not asked again, and its checks still alert after 5 business days', async () => {
    await pay(await makeBill(117));
    await pay(await makeBill(117, { first: 'Jordan', last: 'Sample' }));
    await deposit(117);
    await reconcile();
    await dismiss();
    raised = [];
    await knex('check_deposits').update({ received_date: day(-9) });
    expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 0, notDepositedAlerts: 2 });
    expect(raised.map((r) => r.why)).toContain("Avery Example's $117.00 check has not shown up in Capital One after five business days.");
    // Two newer checks fit it: asked about those two only, and dismissing again keeps all four out.
    await pay(await makeBill(117, { first: 'Casey', last: 'Newer' }));
    await pay(await makeBill(117, { first: 'Riley', last: 'Newer' }));
    expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 1 });
    expect((await orphans())[0].candidates.map((c) => c.customer_name).sort()).toEqual(['Casey Newer', 'Riley Newer']);
    // The page showed only one of the two: the other is still asked about after a Dismiss, here as the one certain answer.
    const [seen] = (await orphans())[0].candidates[0].check_deposit_ids;
    await dismissOrphanDeposit((await orphans())[0].id, { database: knex, shownCheckIds: [seen, 'not-on-the-card'] });
    expect((await orphans())[0].not_these_check_ids).toHaveLength(3);
    expect((await reconcile()).matched).toBe(1);
  });

  test('a self-pay bill and a bill someone else pays are never one check', async () => {
    const first = await makeBill(60);
    await pay(first);
    const second = await makeBill(40, { customerId: first.customer_id });
    await pay(second);
    await knex('invoices').where({ id: second.id }).update({ payer_id: 7 });
    await deposit(100);
    expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 0 });
    await knex('invoices').where({ id: first.id }).update({ payer_id: 7 });
    expect((await reconcile()).matched).toBe(1);
  });

  test('small checks that cannot reach a deposit explain nothing', async () => {
    const first = await makeBill(10);
    await pay(first, { reference: null });
    for (let i = 0; i < 10; i += 1) await pay(await makeBill(10, { customerId: first.customer_id }), { reference: null });
    await makeBill(300, { first: 'Casey', last: 'Openbill' });
    await makeBill(105, { first: 'Casey', last: 'Openbill' });
    await deposit(300);
    await deposit(105);
    expect((await reconcile({ selfPayFn: async () => true })).orphansCreated).toBe(2);
  });

  test('an open question whose checks changed rewrites its alert without a second one', async () => {
    const { raiseAdminAlert } = require('../services/admin-alert-compose');
    const gone = await makeBill(117, { first: 'Avery', last: 'Example' });
    await pay(gone);
    await pay(await makeBill(117, { first: 'Jordan', last: 'Sample' }));
    await deposit(117);
    await reconcile({ raiseAlertFn: raiseAdminAlert });
    const alerts = () => knex('notifications').whereRaw("metadata->>'dedupeKey' LIKE 'check-deposit-ambiguous:%'");
    expect((await alerts()).map((n) => n.body)).toEqual([expect.stringContaining('Avery Example')]);
    await undo(gone);
    await pay(await makeBill(117, { first: 'Riley', last: 'Newer' }));
    await reconcile({ raiseAlertFn: raiseAdminAlert });
    const [alert, ...more] = await alerts();
    expect(more).toEqual([]);
    expect(alert.body).toContain('Riley Newer');
    expect(alert.body).not.toContain('Avery Example');
  });

  test('a customer with too many small checks to add up makes nothing certain for anyone', async () => {
    const first = await makeBill(40);
    await pay(first, { reference: null });
    for (let i = 0; i < 10; i += 1) await pay(await makeBill(60 + i, { customerId: first.customer_id }), { reference: null });
    await pay(await makeBill(100, { first: 'Jordan', last: 'Sample' }));
    await deposit(100);
    expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 1 });
    expect((await orphans())[0].candidates.map((c) => c.customer_name)).toEqual(['Jordan Sample']);
  });

  test('every check on one bill can be told apart, and dismissing all of them asks nothing more', async () => {
    const bill = await makeBill(100);
    await pay(bill);
    await knex('check_deposits').update({ amount_cents: 5000 });
    const [one] = await checks();
    const twin = randomUUID();
    await knex('check_deposits').insert({ ...one, id: twin, check_number: '1043' });
    await knex('check_deposit_invoices').insert({ check_deposit_id: twin, invoice_id: bill.id, amount_cents: 5000 });
    await deposit(50);
    expect((await reconcile()).ambiguousAlerts).toBe(1);
    expect((await orphans())[0].candidates.map((c) => [c.check_number, c.received_date]).sort()).toEqual([['1042', day(0)], ['1043', day(0)]]);
    await dismiss();
    expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 0 });
  });

  test('a question dismissed while the hourly pass runs is not opened again', async () => {
    await pay(await makeBill(117));
    await pay(await makeBill(117, { first: 'Jordan', last: 'Sample' }));
    await deposit(117);
    await reconcile();
    await pay(await makeBill(50, { first: 'Riley', last: 'Newer' }));
    await deposit(50);
    // The pass has read its plan and is matching the $50 check when a person dismisses the $117 question.
    const passDb = Object.assign((...args) => knex(...args), {
      raw: knex.raw.bind(knex), fn: knex.fn,
      transaction: async (fn) => { await dismiss(); return knex.transaction(fn); },
    });
    expect(await reconcile({ database: passDb })).toMatchObject({ matched: 1, ambiguousAlerts: 0 });
    expect((await orphans()).map((o) => o.status)).toEqual(['dismissed']);
  });

  test('a deposit something else may own makes nothing certain: the clean one is asked', async () => {
    await pay(await makeBill(117));
    await pay(await makeBill(117, { first: 'Jordan', last: 'Sample' }));
    const clean = await deposit(117);
    const contested = await deposit(117);
    await knex('bank_transactions').where({ id: contested.id }).update({ suggestion: JSON.stringify({ payoutCandidates: [randomUUID()] }) });
    expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 1 });
    expect((await orphans()).map((o) => o.plaid_transaction_id)).toEqual([clean.plaid_transaction_id]);
  });

  test('a question whose checks were both undone goes back to open bills and its own alert closes', async () => {
    const bills = [await makeBill(117), await makeBill(117, { first: 'Jordan', last: 'Sample' })];
    for (const bill of bills) await pay(bill);
    const bank = await deposit(117);
    await reconcile();
    await knex('notifications').insert({ recipient_type: 'admin', category: 'payment', title: 'Synthetic question', metadata: JSON.stringify({ dedupeKey: `check-deposit-ambiguous:${bank.plaid_transaction_id}` }) });
    for (const bill of bills) await undo(bill);
    await reconcile({ selfPayFn: async () => true });
    const [card] = await orphans();
    expect(card.status).toBe('open');
    expect(card.candidates.map((c) => c.invoice_id).sort()).toEqual(bills.map((b) => b.id).sort());
    expect((await knex('notifications').where({ title: 'Synthetic question' }).first()).metadata.autoCleared).toBe(true);
  });

  test('Undo before the deposit voids the check, and the corrected payment gets a new one', async () => {
    const bill = await makeBill(145);
    await pay(bill);
    await undo(bill);
    expect((await checks()).map((c) => c.status)).toEqual(['voided']);
    await deposit(145);
    expect((await reconcile({ openInvoicesFn: async () => [] })).matched).toBe(0);
    await pay(bill);
    expect((await reconcile()).matched).toBe(1);
    expect((await checks()).map((c) => c.status).sort()).toEqual(['deposited', 'voided']);
  });

  test('Undo after the deposit is refused and writes nothing', async () => {
    const bill = await makeBill(145);
    await pay(bill);
    await deposit(145);
    await reconcile();
    await expect(undo(bill)).rejects.toMatchObject({ statusCode: 409, code: 'check_deposit_linked' });
    expect((await knex('invoices').where({ id: bill.id }).first()).status).toBe('paid');
    expect((await checks())[0].status).toBe('deposited');
  });

  test('a payment that fails leaves no check behind', async () => {
    const bill = await makeBill(666);
    await knex.raw('ALTER TABLE payments ADD CONSTRAINT refuse_test_amount CHECK (amount <> 666)');
    try { await expect(pay(bill)).rejects.toThrow(/refuse_test_amount/); } finally { await knex.raw('ALTER TABLE payments DROP CONSTRAINT refuse_test_amount'); }
    expect(await checks()).toHaveLength(0);
    expect((await knex('invoices').where({ id: bill.id }).first()).status).toBe('sent');
  });

  test('a part payment by check waits for a deposit of the part', async () => {
    process.env.GATE_PARTIAL_PAYMENTS = 'true';
    try { await pay(await makeBill(100), { amountCents: 4000, owedCentsSeen: 10000 }); } finally { delete process.env.GATE_PARTIAL_PAYMENTS; }
    expect(await checks()).toEqual([expect.objectContaining({ amount_cents: 4000, status: 'received' })]);
    await deposit(40);
    expect(await reconcile()).toMatchObject({ matched: 1, receiptsQueued: 0 });
  });

  test('only checks from real customers wait: another tender or the owner test customer writes none, and other words are no check number', async () => {
    await pay(await makeBill(50), { method: 'zelle' });
    await pay(await makeBill(50, { first: 'Adam', last: 'Martinez' }));
    expect(await checks()).toHaveLength(0);
    await pay(await makeBill(50), { reference: 'left at the front desk 12' });
    await pay(await makeBill(50), { reference: '1042' });
    await pay(await makeBill(50), { reference: '1042' });
    expect((await checks()).map((c) => c.check_number)).toEqual([null, '1042', '1042']);
  });

  describe('a check payment from before this shipped (no check record)', () => {
    async function payOldWay(total, over = {}) {
      const bill = await makeBill(total, over);
      await pay(bill);
      await knex('check_deposit_invoices').where({ invoice_id: bill.id }).del();
      await knex('check_deposits').where({ customer_id: bill.customer_id }).del();
      await knex('payments').where({ customer_id: bill.customer_id }).update({ metadata: knex.raw("metadata - 'check_deposit_id'") });
      return bill;
    }

    test('no open bill is suggested for its deposit, and a suggestion already on the page closes itself', async () => {
      await makeBill(117, { first: 'Casey', last: 'Openbill' });
      await deposit(117);
      expect((await reconcile({ selfPayFn: async () => true })).orphansCreated).toBe(1);
      await payOldWay(117);
      expect((await reconcile({ selfPayFn: async () => true })).orphansCreated).toBe(0);
      expect((await orphans()).map((o) => o.status)).toEqual(['resolved']);
      // A second deposit of that amount is not explained by one payment.
      await deposit(117);
      expect((await reconcile({ selfPayFn: async () => true })).orphansCreated).toBe(1);
    });

    test('statements of different payers are not added up, and a test customer payment explains nothing', async () => {
      const statement = (amount) => ({ id: randomUUID(), customer_id: null, status: 'paid', amount, payment_date: day(0), description: 'Payer statement S-1 settlement (check)', metadata: JSON.stringify({ payment_method: 'check' }) });
      await knex.raw('ALTER TABLE payments ALTER COLUMN customer_id DROP NOT NULL');
      await knex('payments').insert([statement(60), statement(40)]);
      await makeBill(100, { first: 'Casey', last: 'Openbill' });
      await deposit(100);
      await pay(await makeBill(55, { first: 'Adam', last: 'Martinez' }));
      await makeBill(55, { first: 'Riley', last: 'Openbill' });
      await deposit(55);
      expect((await reconcile({ selfPayFn: async () => true })).orphansCreated).toBe(2);
    });

    test('it adds up with a waiting check of the same customer: held, never offered to or settled on another bill', async () => {
      const { recordCheckDeposit } = require('../services/check-deposits');
      const open = await makeBill(100, { first: 'Casey', last: 'Openbill' });
      await deposit(100);
      await reconcile({ selfPayFn: async () => true });
      const [card] = await orphans();
      const old = await payOldWay(60);
      await pay(await makeBill(40, { customerId: old.customer_id }));
      await expect(recordCheckDeposit({ invoiceIds: [open.id], amountCents: 10000, orphanId: card.id, receivedDate: day(0), database: knex })).rejects.toThrow(/already recorded directly/);
      expect(await reconcile({ selfPayFn: async () => true })).toMatchObject({ matched: 0, orphansCreated: 0, ambiguousAlerts: 0 });
      expect((await orphans()).map((o) => o.status)).toEqual(['resolved']);
      expect((await checks()).map((c) => [c.status, c.amount_cents])).toEqual([['received', 4000]]);
      // Its money came in that deposit, so it never rings as missing.
      await knex('check_deposits').update({ received_date: day(-9) });
      expect((await reconcile({ selfPayFn: async () => true })).notDepositedAlerts).toBe(0);
    });

    test('an annual prepay or prepaid visit paid by check covers its deposit', async () => {
      const bill = await makeBill(300, { status: 'paid' });
      await knex('payments').insert({ id: randomUUID(), customer_id: bill.customer_id, status: 'paid', amount: 300, payment_date: day(0), description: 'Invoice WPC-TEST-9 - annual prepay (check)', metadata: JSON.stringify({ invoice_id: bill.id, source: 'customer360_annual_prepay', method: 'check' }) });
      await makeBill(300, { first: 'Casey', last: 'Openbill' });
      await deposit(300);
      expect((await reconcile({ selfPayFn: async () => true })).orphansCreated).toBe(0);
    });

    test('one payment and two deposits, one of them maybe a payout: the clean one is not offered to an open bill', async () => {
      await payOldWay(117);
      const contested = await deposit(117, -1);
      await knex('bank_transactions').where({ id: contested.id }).update({ suggestion: JSON.stringify({ payoutCandidates: [randomUUID()] }) });
      await deposit(117);
      await makeBill(117, { first: 'Casey', last: 'Openbill' });
      expect((await reconcile({ selfPayFn: async () => true })).orphansCreated).toBe(0);
    });

    test('a payment that covered an old deposit is never free for a new one, however long ago that was', async () => {
      const old = await payOldWay(117);
      await knex('payments').where({ customer_id: old.customer_id }).update({ payment_date: day(-17) });
      await deposit(117, -31);
      await deposit(117, -4);
      await pay(await makeBill(117, { first: 'Jordan', last: 'Sample' }));
      await deposit(117);
      expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 2 });
    });

    test('sums that overlap are held: neither deposit is offered to an open bill', async () => {
      const a = await payOldWay(100);
      await knex('payments').where({ customer_id: a.customer_id }).update({ payment_date: day(-3) });
      await pay(await makeBill(50, { customerId: a.customer_id }));
      const b = await payOldWay(60);
      await pay(await makeBill(40, { customerId: b.customer_id }));
      for (const amount of [100, 150]) { await makeBill(amount, { first: 'Casey', last: 'Openbill' }); await deposit(amount, amount === 100 ? -1 : 0); }
      expect(await reconcile({ selfPayFn: async () => true })).toMatchObject({ matched: 0, orphansCreated: 0 });
    });

    test('two payments explain two deposits whenever a full pairing exists', async () => {
      for (const paidOn of [-17, -6]) {
        const bill = await payOldWay(117);
        await knex('payments').where({ customer_id: bill.customer_id }).update({ payment_date: day(paidOn) });
      }
      await deposit(117, -5);
      await deposit(117, 0);
      await makeBill(117, { first: 'Casey', last: 'Openbill' });
      expect((await reconcile({ selfPayFn: async () => true })).orphansCreated).toBe(0);
    });

    test('it competes with a waiting check: asked, never matched on a guess', async () => {
      await payOldWay(117);
      await pay(await makeBill(117, { first: 'Jordan', last: 'Sample' }));
      await deposit(117);
      expect(await reconcile()).toMatchObject({ matched: 0, ambiguousAlerts: 1 });
      expect((await orphans())[0].candidates.map((c) => c.customer_name)).toEqual(['Jordan Sample']);
    });
  });
});
