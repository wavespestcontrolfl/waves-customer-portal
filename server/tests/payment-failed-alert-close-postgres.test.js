/**
 * Postgres twin of payment-failed-alert-close.test.js: real rows, real SQL.
 * Skips without DATABASE_URL (the CI `server` job runs it migrated).
 */
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => ({ bellWritten: true })) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

postgres('payment_failed bells close when their invoice is paid', () => {
  let db; let PaymentPlans; let Dispatch; let triggerNotification; let customerId; let invoiceA; let invoiceB; const notificationIds = []; const logPis = [];

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local/CI database');
    db = require('../models/db');
    PaymentPlans = require('../services/payment-plans');
    Dispatch = require('../services/payment-failure-notifications');
    ({ triggerNotification } = require('../services/notification-triggers'));
  });
  afterAll(async () => { await db.destroy(); });

  async function insertInvoice(status) {
    const id = randomUUID();
    await db('invoices').insert({
      id, customer_id: customerId, invoice_number: `TST-${id.slice(0, 8)}`, token: randomUUID().replace(/-/g, ''),
      status, total: 120.39, subtotal: 120.39, paid_at: status === 'paid' ? new Date() : null,
      line_items: JSON.stringify([{ description: 'Pest Control', amount: 120.39, quantity: 1, unit_price: 120.39 }]),
    });
    return id;
  }
  async function insertAlert({ paymentIntentId, invoiceId = null, triggerKey = 'payment_failed', category = 'payment', allocationInvoiceIds }) {
    const [row] = await db('notifications').insert({
      recipient_type: 'admin', category, title: 'Billing', body: 'payment failed',
      metadata: JSON.stringify({ triggerKey, dedupeKey: `payment-failed:${paymentIntentId}:ch_x`, payload: { invoiceId, paymentIntentId, ...(allocationInvoiceIds ? { allocationInvoiceIds } : {}) } }),
    }).returning('id');
    const id = row.id ?? row;
    notificationIds.push(id);
    return id;
  }
  const state = (id) => db('notifications').where({ id }).first('done_at', 'done_by', 'resolution');

  beforeEach(async () => {
    customerId = randomUUID();
    await db('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Fixture', email: `${customerId}@example.invalid`,
      phone: '+19415550143', address_line1: '100 Test Lane', city: 'Test City', zip: '00000', active: true, pipeline_stage: 'active_customer',
    });
    invoiceA = await insertInvoice('overdue');
    invoiceB = await insertInvoice('overdue');
  });
  afterEach(async () => {
    await db('notifications').whereIn('id', notificationIds.splice(0)).del();
    await db('stripe_payment_notification_log').whereIn('payment_intent_id', logPis.splice(0)).del();
    triggerNotification.mockClear();
    await db('payments').where({ customer_id: customerId }).del();
    await db('invoices').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
  });

  async function failedLedgerRow(invoiceId, piId) {
    await db('payments').insert({
      customer_id: customerId, processor: 'stripe', stripe_payment_intent_id: piId, amount: 120.39, status: 'failed',
      payment_date: '2026-10-05', metadata: JSON.stringify({ invoice_id: invoiceId }),
    });
  }
  async function pay(invoiceId) {
    await db('invoices').where({ id: invoiceId }).update({ status: 'paid', paid_at: new Date() });
    return PaymentPlans.completeActivePlansForInvoice(invoiceId);
  }

  test('matches by the failed attempt ledger row (old alert, no invoiceId stamp)', async () => {
    const piId = `pi_${randomUUID()}`;
    await failedLedgerRow(invoiceA, piId);
    const alert = await insertAlert({ paymentIntentId: piId });
    await pay(invoiceA);
    expect(await state(alert)).toMatchObject({ done_by: 'payments', resolution: 'The invoice was paid' });
    expect((await state(alert)).done_at).not.toBeNull();
  });

  test('matches by the invoiceId stamped on a new alert', async () => {
    const alert = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceA });
    await pay(invoiceA);
    expect(await state(alert)).toMatchObject({ done_by: 'payments' });
  });

  test('leaves alerts about another invoice, other triggers and other categories open', async () => {
    const otherPi = `pi_${randomUUID()}`;
    await failedLedgerRow(invoiceB, otherPi);
    const forB = await insertAlert({ paymentIntentId: otherPi });
    const stampedB = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceB });
    const wrongTrigger = await insertAlert({ paymentIntentId: otherPi, invoiceId: invoiceA, triggerKey: 'payment_received' });
    const wrongCategory = await insertAlert({ paymentIntentId: otherPi, invoiceId: invoiceA, category: 'ops' });
    await pay(invoiceA);
    for (const id of [forB, stampedB, wrongTrigger, wrongCategory]) {
      expect((await state(id)).done_at).toBeNull();
    }
  });

  test('does not close while the invoice is not paid', async () => {
    const alert = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceA });
    await PaymentPlans.completeActivePlansForInvoice(invoiceA);
    expect((await state(alert)).done_at).toBeNull();
  });

  test('keeps a first done_at and resolution a person already wrote; an already system-closed row is untouched', async () => {
    const mine = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceA });
    const first = new Date('2026-10-05T14:00:00Z');
    await db('notifications').where({ id: mine }).update({ done_at: first, done_by: randomUUID(), resolution: 'Called the customer' });
    const system = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceA });
    await db('notifications').where({ id: system }).update({ done_at: first, done_by: 'relevance', resolution: 'Moved on' });
    await pay(invoiceA);
    const after = await db('notifications').where({ id: mine }).first('done_at', 'done_by', 'resolution');
    expect(after.done_at.toISOString()).toBe(first.toISOString());
    expect(after.resolution).toBe('Called the customer');
    expect(after.done_by).toBe('payments');
    expect(await state(system)).toMatchObject({ done_by: 'relevance', resolution: 'Moved on' });
  });

  test('the repair sweep closes a bell whose invoice was paid without the hook, and leaves an unpaid one open', async () => {
    const { sweepSettledPaymentFailedAlerts } = require('../services/payment-failed-alert-close');
    // Paid by a path that never ran the hook (or raced it): only the status changed.
    const paidQuietly = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceA });
    await db('invoices').where({ id: invoiceA }).update({ status: 'paid', paid_at: new Date() });
    const stillOwed = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceB });
    expect((await state(paidQuietly)).done_at).toBeNull();
    await sweepSettledPaymentFailedAlerts({ conn: db });
    expect(await state(paidQuietly)).toMatchObject({ done_by: 'payments', resolution: 'The invoice was paid' });
    expect((await state(stillOwed)).done_at).toBeNull();
  });

  test('the repair sweep closes a parked Auto Pay alert once its month is paid, never while its stuck charge could still go through', async () => {
    const { sweepSettledPaymentFailedAlerts } = require('../services/payment-failed-alert-close');
    const parked = async (month, outcome) => {
      const pi = `pi_${randomUUID()}`;
      await db('payments').insert({ customer_id: customerId, processor: 'stripe', stripe_payment_intent_id: pi, amount: 89, status: 'failed',
        payment_date: `${month}-05`, description: 'WaveGuard Monthly', metadata: JSON.stringify({ billed_month: month, requires_action: true }) });
      const [row] = await db('notifications').insert({ recipient_type: 'admin', category: 'billing', title: 'Billing', body: 'parked',
        metadata: JSON.stringify({ dedupeKey: `autopay-sca-parked:${customerId}:${pi}`, customer_id: customerId, stripe_payment_intent_id: pi, intent_outcome: outcome }) }).returning('id');
      notificationIds.push(row.id);
      return row.id;
    };
    const [paid, stuck, processing, unpaid] = [await parked('2026-08', 'cancelled'), await parked('2026-08', 'unverified'), await parked('2026-09', 'cancelled'), await parked('2026-10', 'cancelled')];
    for (const [month, status] of [['2026-08', 'paid'], ['2026-09', 'processing']]) {
      await db('payments').insert({ customer_id: customerId, processor: 'stripe', amount: 89, status, payment_date: `${month}-20`, description: 'WaveGuard Monthly', metadata: JSON.stringify({ billed_month: month }) });
    }
    await sweepSettledPaymentFailedAlerts({ conn: db });
    expect(await state(paid)).toMatchObject({ done_by: 'payments', resolution: 'Monthly dues were paid' });
    for (const open of [stuck, processing, unpaid]) expect((await state(open)).done_at).toBeNull();
  });

  test('the repair sweep closes a combined bell once both invoices are paid, even when neither hook saw the other', async () => {
    const { sweepSettledPaymentFailedAlerts } = require('../services/payment-failed-alert-close');
    const piId = `pi_${randomUUID()}`;
    await failedLedgerRow(invoiceA, piId);
    await failedLedgerRow(invoiceB, piId);
    const alert = await insertAlert({ paymentIntentId: piId });
    await db('invoices').whereIn('id', [invoiceA, invoiceB]).update({ status: 'paid', paid_at: new Date() });
    await sweepSettledPaymentFailedAlerts({ conn: db });
    expect(await state(alert)).toMatchObject({ done_by: 'payments' });
  });

  test('the repair sweep takes over a row a person marked Done once its invoice is paid', async () => {
    const { sweepSettledPaymentFailedAlerts } = require('../services/payment-failed-alert-close');
    const alert = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceA });
    await db('notifications').where({ id: alert }).update({ done_at: new Date(), done_by: randomUUID(), resolution: 'Will call' });
    await db('invoices').where({ id: invoiceA }).update({ status: 'paid', paid_at: new Date() });
    await db('system_settings').where({ key: 'payment_failed_alert_sweep_cursor' }).del();
    await sweepSettledPaymentFailedAlerts({ conn: db });
    expect(await state(alert)).toMatchObject({ done_by: 'payments' });
  });

  test('the repair sweep pages past rows that stay unpaid and reaches a settled one', async () => {
    const { sweepSettledPaymentFailedAlerts } = require('../services/payment-failed-alert-close');
    await db('system_settings').where({ key: 'payment_failed_alert_sweep_cursor' }).del();
    const unpaid = [];
    for (let i = 0; i < 3; i += 1) unpaid.push(await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceB }));
    const settled = await insertAlert({ paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceA });
    await db('invoices').where({ id: invoiceA }).update({ status: 'paid', paid_at: new Date() });
    // Page size 1: rows from other tests and the 3 unpaid ones take pages first;
    // the cursor moves on each run, so the settled row is reached and closed.
    for (let run = 0; run < 200 && (await state(settled)).done_at == null; run += 1) {
      await sweepSettledPaymentFailedAlerts({ conn: db, page: 1 });
    }
    expect(await state(settled)).toMatchObject({ done_by: 'payments' });
    for (const id of unpaid) expect((await state(id)).done_at).toBeNull();
  });

  test('dispatch names the invoice from the PaymentIntent metadata when no ledger row exists', async () => {
    const piId = `pi_${randomUUID()}`;
    logPis.push(piId);
    await Dispatch.enqueuePaymentFailureNotification({ id: piId, amount: 12039, latest_charge: `ch_${randomUUID()}`,
      metadata: { waves_customer_id: customerId, waves_invoice_id: invoiceA } }, 'Your card was declined.', 'evt_x');
    const job = await db('stripe_payment_notification_log').where({ payment_intent_id: piId }).first('pending_payload');
    expect(job.pending_payload.invoiceId).toBe(invoiceA);
  });

  test('a combined failure with no ledger rows keeps its alert until every queued invoice is paid', async () => {
    const { sweepSettledPaymentFailedAlerts } = require('../services/payment-failed-alert-close');
    const { isFailedAllocationSettled } = require('../services/payment-failed-allocation');
    const piId = `pi_${randomUUID()}`;
    logPis.push(piId);
    await Dispatch.enqueuePaymentFailureNotification({ id: piId, amount: 24078, latest_charge: `ch_${randomUUID()}`,
      metadata: { waves_customer_id: customerId, waves_invoice_id: invoiceA, combined_allocation: `${invoiceA}:12039,${invoiceB}:12039` } },
    'Your card was declined.', 'evt_y');
    const job = await db('stripe_payment_notification_log').where({ payment_intent_id: piId }).first('pending_payload');
    expect(job.pending_payload.allocationInvoiceIds.sort()).toEqual([invoiceA, invoiceB].sort());
    // Only the anchor is paid: the allocation is not settled, and an alert carrying it stays open.
    await db('invoices').where({ id: invoiceA }).update({ status: 'paid', paid_at: new Date() });
    const attempt = { paymentIntentId: piId, invoiceId: invoiceA, allocationInvoiceIds: job.pending_payload.allocationInvoiceIds };
    expect(await isFailedAllocationSettled(db, attempt)).toBe(false);
    const alert = await insertAlert(attempt);
    await db('system_settings').where({ key: 'payment_failed_alert_sweep_cursor' }).del();
    await sweepSettledPaymentFailedAlerts({ conn: db });
    expect((await state(alert)).done_at).toBeNull();
    await db('invoices').where({ id: invoiceB }).update({ status: 'paid', paid_at: new Date() });
    await db('system_settings').where({ key: 'payment_failed_alert_sweep_cursor' }).del();
    await sweepSettledPaymentFailedAlerts({ conn: db });
    expect(await state(alert)).toMatchObject({ done_by: 'payments' });
  });

  test('an allocation list with an altered (non-UUID) element never auto-retires', async () => {
    const { isFailedAllocationSettled } = require('../services/payment-failed-allocation');
    await db('invoices').where({ id: invoiceA }).update({ status: 'paid', paid_at: new Date() });
    expect(await isFailedAllocationSettled(db, { paymentIntentId: `pi_${randomUUID()}`, invoiceId: invoiceA,
      allocationInvoiceIds: [invoiceA, '14f3d827-***2345'] })).toBe(false);
  });

  test('an unreadable combined allocation is queued as such and never auto-retires', async () => {
    const { isFailedAllocationSettled } = require('../services/payment-failed-allocation');
    const piId = `pi_${randomUUID()}`;
    logPis.push(piId);
    await Dispatch.enqueuePaymentFailureNotification({ id: piId, amount: 100, latest_charge: `ch_${randomUUID()}`,
      metadata: { waves_customer_id: customerId, waves_invoice_id: invoiceA, combined_allocation: 'garbage' } }, 'Declined', 'evt_z');
    const job = await db('stripe_payment_notification_log').where({ payment_intent_id: piId }).first('pending_payload');
    expect(job.pending_payload.allocationUnreadable).toBe(true);
    await db('invoices').where({ id: invoiceA }).update({ status: 'paid', paid_at: new Date() });
    expect(await isFailedAllocationSettled(db, { paymentIntentId: piId, invoiceId: invoiceA, allocationUnreadable: true })).toBe(false);
  });

  test('a combined attempt stays open after one invoice is paid and closes after both', async () => {
    const piId = `pi_${randomUUID()}`;
    await failedLedgerRow(invoiceA, piId);
    await failedLedgerRow(invoiceB, piId);
    const alert = await insertAlert({ paymentIntentId: piId, invoiceId: invoiceA });
    await pay(invoiceA);
    expect((await state(alert)).done_at).toBeNull();
    await pay(invoiceB);
    expect(await state(alert)).toMatchObject({ done_by: 'payments', resolution: 'The invoice was paid' });
  });

  test('a legacy non-UUID invoice id on the failed ledger row never throws and is ignored', async () => {
    const piId = `pi_${randomUUID()}`;
    await failedLedgerRow('legacy-123', piId);
    const alert = await insertAlert({ paymentIntentId: piId, invoiceId: invoiceA });
    await expect(pay(invoiceA)).resolves.toBeDefined();
    expect(await state(alert)).toMatchObject({ done_by: 'payments' });
  });

  async function queueFailureJob(piId) {
    logPis.push(piId);
    await db('stripe_payment_notification_log').insert({
      payment_intent_id: piId, outcome: 'failed', attempt_id: 'ch_x',
      pending_payload: JSON.stringify({ amount: 120.39, customerId, reason: 'Card declined' }),
    });
  }

  test('dispatch with a legacy non-UUID ledger id still raises the alert, with a null invoiceId', async () => {
    const piId = `pi_${randomUUID()}`;
    await failedLedgerRow('legacy-123', piId);
    await queueFailureJob(piId);
    await Dispatch.processPendingPaymentFailureNotifications({ limit: 50 });
    const call = triggerNotification.mock.calls.find(([, payload]) => payload.paymentIntentId === piId);
    expect(call[1]).toMatchObject({ invoiceId: null });
  });

  test('dispatch after the whole allocation was paid through another PaymentIntent raises nothing', async () => {
    const piId = `pi_${randomUUID()}`;
    await failedLedgerRow(invoiceA, piId);
    await queueFailureJob(piId);
    await db('invoices').where({ id: invoiceA }).update({ status: 'paid', paid_at: new Date() });
    await Dispatch.processPendingPaymentFailureNotifications({ limit: 50 });
    expect(triggerNotification.mock.calls.some(([, payload]) => payload.paymentIntentId === piId)).toBe(false);
    const job = await db('stripe_payment_notification_log').where({ payment_intent_id: piId }).first('pending_payload');
    expect(job.pending_payload).toBeNull();
  });

  test('a bill_payment_error bell ("Bank payment error") closes when its invoice is paid, by the hook and by the sweep', async () => {
    const { sweepSettledPaymentFailedAlerts } = require('../services/payment-failed-alert-close');
    const byHook = await insertAlert({ paymentIntentId: null, invoiceId: invoiceA, triggerKey: 'bill_payment_error' });
    const bySweep = await insertAlert({ paymentIntentId: null, invoiceId: invoiceB, triggerKey: 'bill_payment_error' });
    const stillOwed = await insertAlert({ paymentIntentId: null, invoiceId: randomUUID(), triggerKey: 'bill_payment_error' });
    await pay(invoiceA);
    expect(await state(byHook)).toMatchObject({ done_by: 'payments', resolution: 'The invoice was paid' });
    await db('invoices').where({ id: invoiceB }).update({ status: 'paid', paid_at: new Date() });
    await db('system_settings').where({ key: 'payment_failed_alert_sweep_cursor' }).del();
    await sweepSettledPaymentFailedAlerts({ conn: db });
    expect(await state(bySweep)).toMatchObject({ done_by: 'payments' });
    expect((await state(stillOwed)).done_at).toBeNull();
  });

  test('undoing a payment reopens a bill_payment_error bell only for its own invoice, not its PaymentIntent\'s other invoices', async () => {
    const { reopenPaymentFailedBells } = require('../services/invoice-manual-payment-undo');
    expect(reopenPaymentFailedBells).toBeInstanceOf(Function);
    const piId = `pi_${randomUUID()}`;
    await failedLedgerRow(invoiceA, piId);
    await failedLedgerRow(invoiceB, piId);
    const forA = await insertAlert({ paymentIntentId: piId, invoiceId: invoiceA, triggerKey: 'bill_payment_error' });
    const failedForA = await insertAlert({ paymentIntentId: piId, invoiceId: invoiceA });
    await db('invoices').whereIn('id', [invoiceA, invoiceB]).update({ status: 'paid', paid_at: new Date() });
    await PaymentPlans.completeActivePlansForInvoice(invoiceA);
    await PaymentPlans.completeActivePlansForInvoice(invoiceB);
    expect((await state(forA)).done_at).not.toBeNull();
    // invoice B's payment is undone: A's checkout bell stays closed; a payment_failed bell for the combined attempt reopens (existing rule)
    await db.transaction((trx) => reopenPaymentFailedBells(trx, invoiceB, new Date(Date.now() - 60000)));
    expect((await state(forA)).done_at).not.toBeNull();
    expect((await state(failedForA)).done_at).toBeNull();
    await db.transaction((trx) => reopenPaymentFailedBells(trx, invoiceA, new Date(Date.now() - 60000)));
    expect((await state(forA)).done_at).toBeNull();
  });

  test('supersedeOlderPaymentFailedAlertsForInvoice closes older single-invoice duplicates while protecting newer retries, combined allocations, and other invoices', async () => {
    const { supersedeOlderPaymentFailedAlertsForInvoice, SUPERSEDE_RESOLUTION } = require('../services/payment-failed-alert-close');
    const piOld = `pi_${randomUUID()}`;
    const piNew = `pi_${randomUUID()}`;
    const piCombined = `pi_${randomUUID()}`;
    const piLedgerCombined = `pi_${randomUUID()}`;
    const piOther = `pi_${randomUUID()}`;
    await failedLedgerRow(invoiceA, piLedgerCombined);
    await failedLedgerRow(invoiceB, piLedgerCombined);
    const oldAlert = await insertAlert({ paymentIntentId: piOld, invoiceId: invoiceA });
    const combinedAlert = await insertAlert({ paymentIntentId: piCombined, invoiceId: invoiceA, allocationInvoiceIds: [invoiceA, invoiceB] });
    const ledgerCombinedAlert = await insertAlert({ paymentIntentId: piLedgerCombined, invoiceId: invoiceA });
    const otherInvoiceAlert = await insertAlert({ paymentIntentId: piOther, invoiceId: invoiceB });
    await db('notifications').whereIn('id', [oldAlert, ledgerCombinedAlert]).update({ created_at: new Date('2026-12-20T05:00:00Z') });
    const newAlert = await insertAlert({ paymentIntentId: piNew, invoiceId: invoiceA });
    await db('notifications').where({ id: newAlert }).update({ created_at: new Date('2026-12-20T05:00:05Z') });

    // An older retry arriving late must NOT close the newer open bell
    expect(await supersedeOlderPaymentFailedAlertsForInvoice({
      invoiceId: invoiceA,
      keepDedupeKey: `payment-failed:${piOld}:ch_x`,
      conn: db,
    })).toBe(0);
    expect((await state(newAlert)).done_at).toBeNull();

    // Newer retry closes strictly older single-invoice duplicate, leaving itself, payload-combined, ledger-combined, and other-invoice open
    expect(await supersedeOlderPaymentFailedAlertsForInvoice({
      invoiceId: invoiceA,
      keepDedupeKey: `payment-failed:${piNew}:ch_x`,
      conn: db,
    })).toBe(1);
    expect(await state(oldAlert)).toMatchObject({ done_by: 'supersede', resolution: SUPERSEDE_RESOLUTION });
    expect((await state(newAlert)).done_at).toBeNull();
    expect((await state(combinedAlert)).done_at).toBeNull();
    expect((await state(ledgerCombinedAlert)).done_at).toBeNull();
    expect((await state(otherInvoiceAlert)).done_at).toBeNull();
  });
});
