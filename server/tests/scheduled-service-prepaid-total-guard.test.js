'use strict';

/**
 * Pack 3b billing guard tests — scheduled_service_prepaid must NEVER overwrite
 * or reduce `invoices.total`.
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  planScheduledServicePrepayment,
  completionInvoiceTotalDue,
  guardOpenPaymentIntentBeforePrepaid,
  assertPrepaymentSafeUnderLock,
} = require('../services/scheduled-service-prepaid');
const { invoiceAmountDue } = require('../services/invoice-helpers');

const NOW_SQL = 'NOW()';

function makeInvoice(overrides = {}) {
  return {
    id: 'inv-1',
    invoice_number: 'WPC-2026-9901',
    customer_id: 'cust-1',
    status: 'sent',
    total: '150.00',
    credit_applied: '0.00',
    amount_paid: '0.00',
    paid_at: null,
    notes: null,
    payment_method: null,
    payment_reference: null,
    ...overrides,
  };
}

function makeSvc(overrides = {}) {
  return {
    id: 'svc-1',
    customer_id: 'cust-1',
    prepaid_method: 'cash',
    prepaid_note: 'Paid at door',
    prepaid_at: '2026-12-17T14:00:00Z',
    ...overrides,
  };
}

describe('planScheduledServicePrepayment — never overwrites invoices.total', () => {
  test('full prepayment marks invoice paid, keeps invoices.total untouched, and resets amount_paid to 0', () => {
    const inv = makeInvoice({ total: '150.00' });
    const plan = planScheduledServicePrepayment(inv, makeSvc(), {
      prepaidCents: 15000,
      nowSql: NOW_SQL,
      stamp: '2026-12-17',
    });
    expect(plan.paidByPrepayment).toBe(true);
    expect(plan.prepaidCredit).toBe('150.00');
    expect(plan.invoiceUpdate).not.toHaveProperty('total');
    expect(plan.invoiceUpdate).toMatchObject({
      status: 'paid',
      paid_at: NOW_SQL,
      amount_paid: 0,
      stripe_payment_intent_id: null,
      processor: null,
      payment_method: 'cash',
      payment_reference: 'Paid at door',
    });
    const after = { ...inv, ...plan.invoiceUpdate };
    expect(Number(after.total)).toBe(150);
    expect(plan.paymentInsert).toMatchObject({
      customer_id: 'cust-1',
      amount: '150.00',
      status: 'paid',
      payment_date: '2026-12-17',
    });
    expect(JSON.parse(plan.paymentInsert.metadata)).toMatchObject({
      invoice_id: 'inv-1',
      scheduled_service_id: 'svc-1',
      source: 'scheduled_service_prepaid',
      method: 'cash',
      total_preserved: true,
    });
  });

  test('partial prepayment preserves invoices.total, records amount_paid, and reduces invoiceAmountDue to the exact remainder', () => {
    const inv = makeInvoice({ total: '150.00', status: 'sent' });
    const plan = planScheduledServicePrepayment(inv, makeSvc({ prepaid_method: 'zelle' }), {
      prepaidCents: 5000,
      nowSql: NOW_SQL,
      stamp: '2026-12-17',
    });
    expect(plan.paidByPrepayment).toBe(false);
    expect(plan.prepaidCredit).toBe('50.00');
    expect(plan.invoiceUpdate).not.toHaveProperty('total');
    expect(plan.invoiceUpdate.status).toBe('sent');
    expect(plan.invoiceUpdate.paid_at).toBeNull();
    expect(plan.invoiceUpdate.amount_paid).toBe(50);
    expect(plan.invoiceUpdate.stripe_payment_intent_id).toBeNull();
    expect(plan.invoiceUpdate.processor).toBeNull();

    const after = { ...inv, ...plan.invoiceUpdate };
    expect(Number(after.total)).toBe(150);
    expect(invoiceAmountDue(after)).toBe(100);
    expect(plan.paymentInsert.amount).toBe('50.00');
    expect(JSON.parse(plan.paymentInsert.metadata)).toMatchObject({
      invoice_id: 'inv-1',
      scheduled_service_id: 'svc-1',
      source: 'scheduled_service_prepaid',
      partial_payment: true,
    });
  });

  test('prepayment plus existing account credit settles the net amount due without reducing invoices.total', () => {
    const inv = makeInvoice({ total: '214.00', credit_applied: '50.00' });
    const plan = planScheduledServicePrepayment(inv, makeSvc(), {
      prepaidCents: 16400,
      nowSql: NOW_SQL,
      stamp: '2026-12-17',
    });
    expect(plan.paidByPrepayment).toBe(true);
    expect(plan.creditCents).toBe(16400);
    expect(plan.prepaidCredit).toBe('164.00');
    expect(plan.invoiceUpdate).not.toHaveProperty('total');
    expect(plan.invoiceUpdate.status).toBe('paid');
    expect(plan.invoiceUpdate.amount_paid).toBe(0);
    expect(plan.paymentInsert.amount).toBe('164.00');
  });

  test('over-prepayment caps applied credit at amount due without altering invoices.total', () => {
    const inv = makeInvoice({ total: '120.00' });
    const plan = planScheduledServicePrepayment(inv, makeSvc(), {
      prepaidCents: 20000,
      nowSql: NOW_SQL,
      stamp: '2026-12-17',
    });
    expect(plan.paidByPrepayment).toBe(true);
    expect(plan.prepaidCredit).toBe('120.00');
    expect(plan.invoiceUpdate).not.toHaveProperty('total');
    expect(plan.paymentInsert.amount).toBe('120.00');
  });

  test('completionInvoiceTotalDue returns 0 for settled paid/prepaid invoices and net remainder for open invoices', () => {
    expect(completionInvoiceTotalDue(null)).toBeNull();
    expect(completionInvoiceTotalDue(makeInvoice({ status: 'paid', total: '150.00', amount_paid: '0.00' }))).toBe(0);
    expect(completionInvoiceTotalDue(makeInvoice({ status: 'prepaid', total: '150.00', amount_paid: '0.00' }))).toBe(0);
    expect(completionInvoiceTotalDue(makeInvoice({ status: 'sent', total: '150.00', amount_paid: '50.00' }))).toBe(100);
    expect(completionInvoiceTotalDue(makeInvoice({ status: 'sent', total: '214.00', credit_applied: '50.00' }))).toBe(164);
  });

  test('both completion and charge-now prepayment paths delegate to planScheduledServicePrepayment and never write remainingTotal to invoices.total', () => {
    const completeSrc = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    const scheduleSrc = fs.readFileSync(path.join(__dirname, '../routes/admin-schedule.js'), 'utf8');
    expect(completeSrc).toContain('planScheduledServicePrepayment(lockedInvoice, svc');
    expect(scheduleSrc).toContain('planScheduledServicePrepayment(lockedInvoice, svc');
    expect(completeSrc).not.toContain('total: remainingTotal');
    expect(scheduleSrc).not.toContain('total: remainingTotal');
    expect(scheduleSrc).toContain('guardOpenPaymentIntentBeforePrepaid(db, invoice, svc');
    expect(scheduleSrc).toContain('const freshInvoice = await db(\'invoices\').where({ id: invoice.id }).first() || invoice;');
    expect(scheduleSrc).toContain('A payment is already in progress on this invoice');
    expect(scheduleSrc).toContain('A new payment session started on this invoice');
  });

  test('guardOpenPaymentIntentBeforePrepaid skips before canceling Stripe PI when already applied/part-paid, and refuses in-flight PI', async () => {
    const prepaidPiGuard = require('../services/prepaid-pi-guard');
    const spy = jest.spyOn(prepaidPiGuard, 'guardOpenPaymentIntentForPrepaid')
      .mockResolvedValue({ ok: false, reason: 'in_flight_terminal_pi' });
    const makeDb = (existingRow) => jest.fn(() => ({
      where: () => ({
        whereRaw: function wr() { return this; },
        first: async () => existingRow,
      }),
    }));
    try {
      // Already part-paid: must skip without touching Stripe PI
      const partPaid = await guardOpenPaymentIntentBeforePrepaid(
        makeDb(null),
        makeInvoice({ amount_paid: '50.00', stripe_payment_intent_id: 'pi_remaining_100' }),
        makeSvc(),
      );
      expect(partPaid).toEqual({ skip: true, ok: true, piId: null });
      expect(spy).not.toHaveBeenCalled();

      // Prepayment already applied: must skip without touching Stripe PI
      const alreadyApplied = await guardOpenPaymentIntentBeforePrepaid(
        makeDb({ id: 'pay-existing' }),
        makeInvoice({ stripe_payment_intent_id: 'pi_remaining_100' }),
        makeSvc(),
      );
      expect(alreadyApplied).toEqual({ skip: true, ok: true, piId: null });
      expect(spy).not.toHaveBeenCalled();

      // Unapplied prepayment + live Stripe PI: must run guard and refuse
      const verdict = await guardOpenPaymentIntentBeforePrepaid(
        makeDb(null),
        makeInvoice({ stripe_payment_intent_id: 'pi_live_terminal_123' }),
        makeSvc(),
        '[schedule]',
      );
      expect(verdict).toEqual({ skip: false, ok: false, piId: 'pi_live_terminal_123', reason: 'in_flight_terminal_pi' });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    const clean = await guardOpenPaymentIntentBeforePrepaid(makeDb(null), makeInvoice({ stripe_payment_intent_id: null }), makeSvc());
    expect(clean).toEqual({ skip: false, ok: true, piId: null });
  });

  test('assertPrepaymentSafeUnderLock refuses non-collectible, pending/ambiguous/orphaned saved-card charges, and unresolved card disputes as 409', async () => {
    const StripeService = require('../services/stripe');
    const spy = jest.spyOn(StripeService, 'assertNoInvoiceChargeReconciliationPending')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error('saved-card charge in progress'), { code: 'STRIPE_CHARGE_IN_PROGRESS' }))
      .mockRejectedValueOnce(Object.assign(new Error('orphaned Stripe charge'), { code: 'STRIPE_CHARGED_DB_FAILED' }));
    const makeTrx = (disputeRow) => jest.fn((table) => {
      expect(table).toBe('payments');
      return {
        whereRaw: function wr() { return this; },
        first: async () => disputeRow,
      };
    });
    try {
      await expect(assertPrepaymentSafeUnderLock(makeTrx(null), makeInvoice({ status: 'processing' })))
        .rejects.toMatchObject({ statusCode: 409, code: 'INVOICE_NOT_COLLECTIBLE' });
      await expect(assertPrepaymentSafeUnderLock(makeTrx({ id: 'pay-disp-1' }), makeInvoice()))
        .rejects.toMatchObject({ statusCode: 409, code: 'INVOICE_DISPUTE_OPEN' });
      await expect(assertPrepaymentSafeUnderLock(makeTrx(null), makeInvoice()))
        .rejects.toMatchObject({ statusCode: 409, code: 'STRIPE_CHARGE_IN_PROGRESS' });
      await expect(assertPrepaymentSafeUnderLock(makeTrx(null), makeInvoice()))
        .rejects.toMatchObject({ statusCode: 409, code: 'STRIPE_CHARGED_DB_FAILED' });
    } finally {
      spy.mockRestore();
    }
  });

  test('complete-scheduled-service suppresses autopay, payment links, and mobile collection whenever prepayment application is blocked', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/complete-scheduled-service.js'), 'utf8');
    // Every conflict exit inside applyPrepaidCreditToInvoice sets prepaidReconciliationHold = true and returns null
    const holdMarks = src.match(/prepaidReconciliationHold = true;\s*return null;/g) || [];
    expect(holdMarks.length).toBeGreaterThanOrEqual(3);
    // Both callers suppress invoice, payUrl, and invoiceCreated when held
    expect(src).toContain('if (prepaidReconciliationHold || !result) return { invoice: null, payUrl: null, invoiceCreated: false, alreadyPaid: false };');
    expect(src).toContain('if (prepaidReconciliationHold) {\n          invoice = null; payUrl = null; invoiceCreated = false;');
    expect(src).toContain('await resolvePrepaidInvoiceOutcome(preMintedInvoice, { checkSettled: true })');
    expect(src).toContain('&& !chemicalAddOnBillingHoldApplies && !prepaidReconciliationHold');
    expect(src).toContain('billingHeld: Boolean(chemicalAddOnBillingHoldApplies || anyUnpaidHeldOnVisit || prepaidReconciliationHold)');
  });
});
