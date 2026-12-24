'use strict';
// Real PostgreSQL verification for check_deposits atomic multi-invoice
// settlement, schema constraints, private notes, and orphan dismissal.
const SKIP = !process.env.DATABASE_URL;
const { randomUUID } = require('crypto');
const { createIsolatedSchema } = require('./helpers/check-deposit-schema');

jest.setTimeout(60000);

(SKIP ? describe.skip : describe)('check-deposits Postgres schema & atomic persistence', () => {
  let env;
  let recordCheckDeposit;
  let listCheckDeposits;
  let dismissOrphanDeposit;
  let manualPaymentUndoRefusal;
  let MANUAL_PAYMENT_EFFECTS_DONE_ACTION;
  let etDateString;
  let dateOnlyString;
  let reconcileCheckDeposits;
  let plaidRowHash;

  beforeAll(() => {
    ({ recordCheckDeposit, listCheckDeposits, dismissOrphanDeposit } = require('../services/check-deposits'));
    ({ reconcileCheckDeposits } = require('../services/check-deposit-reconciler'));
    ({ plaidRowHash } = require('../services/plaid-sync'));
    ({ manualPaymentUndoRefusal } = require('../services/invoice-manual-payment-undo'));
    ({ MANUAL_PAYMENT_EFFECTS_DONE_ACTION } = require('../services/invoice-manual-payment'));
    ({ etDateString, dateOnlyString } = require('../utils/datetime-et'));
  });

  beforeEach(async () => { env = await createIsolatedSchema(); });
  afterEach(async () => { if (env) await env.dispose(); });

  test('atomically records multi-invoice check, enforces constraints, keeps notes private, and dismisses orphan', async () => {
    const { knex } = env;
    const custId = randomUUID();
    const inv1 = randomUUID();
    const inv2 = randomUUID();

    const todayEt = etDateString();
    await knex('customers').insert({ id: custId, first_name: 'Pat', last_name: 'Tester', phone: '+19415550199' });
    await knex('invoices').insert([
      { id: inv1, token: randomUUID(), customer_id: custId, invoice_number: 'WPC-TEST-9911', status: 'sent', total: 120.00, subtotal: 120.00 },
      { id: inv2, token: randomUUID(), customer_id: custId, invoice_number: 'WPC-TEST-9912', status: 'viewed', total: 80.00, subtotal: 80.00 },
    ]);

    const recorded = await recordCheckDeposit({
      invoiceIds: [inv1, inv2],
      checkNumber: '1042',
      amountCents: 20000,
      receivedDate: todayEt,
      note: 'Internal note only',
      recordedBy: 'OfficeAdmin',
      database: knex,
      retirePiFn: async () => null,
      payCombined: { lockCombinedCustomers: async () => {}, releaseCombinedSessionBeforeCollection: async () => {} },
      stripeSvc: { assertNoInvoiceChargeReconciliationPending: async () => {} },
      recordCloseoutPinFn: async () => {},
      runEffectsFn: async (settledItems) => {
        for (const item of settledItems) {
          await knex('audit_log').insert({
            actor_type: 'system',
            action: MANUAL_PAYMENT_EFFECTS_DONE_ACTION,
            resource_type: 'invoices',
            resource_id: item.invoice.id,
            metadata: JSON.stringify({ paymentId: item.paymentId, checkDepositId: item.checkDepositId }),
          });
        }
      },
    });

    expect(recorded.amount_cents).toBe(20000);
    expect(recorded.invoices).toHaveLength(2);
    expect(recorded.has_photo).toBe(false);

    const paidInvs = await knex('invoices').whereIn('id', [inv1, inv2]).orderBy('invoice_number');
    expect(paidInvs.every((i) => i.status === 'paid' && i.payment_method === 'check' && i.notes === null)).toBe(true);

    // Single-invoice manual Undo must refuse check-deposit-linked invoices via AFTER_PAYMENT_PROBES.
    const { refusal } = await manualPaymentUndoRefusal(knex, paidInvs[0]);
    expect(refusal).toEqual(expect.objectContaining({ code: 'check_deposit_linked' }));

    const pays = await knex('payments').where({ customer_id: custId });
    expect(pays).toHaveLength(2);
    expect(pays.every((p) => dateOnlyString(p.payment_date) === todayEt)).toBe(true);

    // Enforce unique plaid_transaction_id partial index on check_deposits.
    const plaidId = `plaid-${randomUUID().slice(0, 8)}`;
    await knex('check_deposits').where({ id: recorded.id }).update({ status: 'deposited', plaid_transaction_id: plaidId });
    await expect(knex('check_deposits').insert({
      id: randomUUID(), customer_id: custId, amount_cents: 20000, received_date: todayEt, status: 'deposited', plaid_transaction_id: plaidId,
    })).rejects.toThrow();

    // Enforce positive amount CHECK constraint.
    await expect(knex('check_deposits').insert({
      id: randomUUID(), customer_id: custId, amount_cents: 0, received_date: todayEt, status: 'received',
    })).rejects.toThrow();

    // Insert and dismiss an orphan deposit row cleanly.
    const [orphan] = await knex('check_deposit_orphans').insert({
      plaid_transaction_id: `orphan-${randomUUID().slice(0, 8)}`,
      txn_date: todayEt,
      amount_cents: 31000,
      description: 'Mobile Deposit',
      status: 'open',
      candidates: JSON.stringify([{ invoice_id: inv1 }]),
    }).returning('*');

    const listed = await listCheckDeposits({ database: knex });
    expect(listed.checks).toHaveLength(1);
    expect(listed.orphans).toHaveLength(1);

    await dismissOrphanDeposit(orphan.id, { database: knex });
    const afterDismiss = await listCheckDeposits({ database: knex });
    expect(afterDismiss.orphans).toHaveLength(0);
  });

  test('reconcileCheckDeposits matches posted Plaid Mobile Deposit against real Postgres tables and syncSubledgersToGl previews + posts DR 1010 / CR 1060', async () => {
    const { knex } = env;
    const { ensureSystemAccounts, SYSTEM_CODES } = require('../services/accounting/coa-seed');
    const { syncSubledgersToGl } = require('../services/accounting/sync-bridge');
    await ensureSystemAccounts(knex);
    const todayEt = etDateString();
    const custId = randomUUID();
    const invId = randomUUID();
    const payId = randomUUID();
    const chkId = randomUUID();
    const btId = randomUUID();
    const plaidId = `plaid-dep-${randomUUID().slice(0, 8)}`;

    const itemId = randomUUID();
    const plaidAcctId = `cap-chk-${randomUUID().slice(0, 8)}`;
    await knex('plaid_items').insert({ id: itemId, item_id: `item-${randomUUID().slice(0, 8)}`, institution_name: 'Capital One', access_token_enc: 'enc-test', status: 'active', last_synced_at: new Date() });
    await knex('plaid_accounts').insert({ plaid_item_id: itemId, account_id: plaidAcctId, account_label: 'Capital One Checking 3965', account_type: 'bank', plaid_subtype: 'checking', sync_from: todayEt, enabled: true });
    await knex('customers').insert({ id: custId, first_name: 'Jordan', last_name: 'Morgan', phone: '+19412979988', email: 'jordan.morgan@example.com' });
    await knex('invoices').insert({ id: invId, token: randomUUID(), customer_id: custId, invoice_number: 'WPC-REAL-9920', status: 'paid', total: 145.00, subtotal: 145.00, payment_method: 'check', paid_at: new Date() });
    await knex('payments').insert({ id: payId, customer_id: custId, amount: 145.00, status: 'paid', payment_date: todayEt, description: 'Invoice WPC-REAL-9920 — check (#2005)', metadata: JSON.stringify({ invoice_id: invId, check_deposit_id: chkId }) });
    await knex('check_deposits').insert({ id: chkId, customer_id: custId, check_number: '2005', amount_cents: 14500, received_date: todayEt, status: 'received' });
    await knex('check_deposit_invoices').insert({ check_deposit_id: chkId, invoice_id: invId, amount_cents: 14500 });
    await knex('bank_transactions').insert({
      id: btId,
      plaid_transaction_id: plaidId,
      plaid_account_id: plaidAcctId,
      row_hash: plaidRowHash(plaidId),
      status: 'unmatched',
      account_type: 'bank',
      direction: 'credit',
      source: 'plaid',
      amount: 145.00,
      txn_date: todayEt,
      description: 'Mobile Deposit',
      account_label: 'Capital One Checking 3965',
    });

    const out = await reconcileCheckDeposits({
      watchFrom: todayEt,
      database: knex,
      receiptMode: 'true',
      scheduleDrainFn: () => {},
      resolvePayerFn: async () => ({ payerId: null }),
      raiseAlertFn: async () => ({ id: 'noop' }),
      openInvoicesFn: async () => [],
    });

    expect(out.matched).toBe(1);
    expect(out.receiptsQueued).toBe(1);
    const updated = await knex('check_deposits').where({ id: chkId }).first();
    expect(updated.status).toBe('deposited');
    expect(updated.plaid_transaction_id).toBe(plaidId);
    expect(updated.receipt_gate_state).toBe('queued');
    const claimedBank = await knex('bank_transactions').where({ id: btId }).first();
    expect(claimedBank.status).toBe('ignored');
    expect(claimedBank.match_method).toBe('check_deposit');
    expect(claimedBank.suggestion?.checkDepositId).toBe(chkId);
    const job = await knex('receipt_delivery_jobs').where({ invoice_id: invId }).first();
    expect(job).toBeTruthy();
    expect(job.source).toBe('check_deposit_matched');

    // Dry-run GL preview and live GL sync MUST agree and post DR 1010 / CR 1060 cleanly!
    const preview = await syncSubledgersToGl({ fromDate: todayEt, toDate: todayEt, dryRun: true, conn: knex });
    expect(preview.check_deposits.would_post).toBe(1);
    expect(preview.check_deposits.skipped).toBe(0);

    const live = await syncSubledgersToGl({ fromDate: todayEt, toDate: todayEt, dryRun: false, conn: knex });
    expect(live.check_deposits.posted).toBe(1);
    expect(live.check_deposits.errors).toHaveLength(0);
    const glLines = await knex('gl_journal_lines as l')
      .join('gl_journal_entries as e', 'e.id', 'l.entry_id')
      .join('gl_accounts as a', 'a.id', 'l.account_id')
      .where({ 'e.source_type': 'check_deposit', 'e.source_id': chkId, 'e.status': 'posted' })
      .orderBy('a.code', 'asc')
      .select('a.code', 'l.debit_cents', 'l.credit_cents');
    expect(glLines.map((r) => ({ code: r.code, debit_cents: Number(r.debit_cents), credit_cents: Number(r.credit_cents) }))).toEqual([
      { code: SYSTEM_CODES.CHECKING_PRIMARY, debit_cents: 14500, credit_cents: 0 },
      { code: SYSTEM_CODES.UNDEPOSITED_FUNDS, debit_cents: 0, credit_cents: 14500 },
    ]);
  });
});
