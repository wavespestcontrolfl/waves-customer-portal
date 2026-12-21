'use strict';

/**
 * Shared guard for paid-Stripe-invoice "gap recovery" rows (invoices where Stripe
 * settled funds directly without inserting a matching row in `payments`).
 *
 * Used by all four gap-recovery sites so they can never drift:
 *   1. server/services/accounting/sync-bridge.js (`syncStripeInvoiceGapPayments`)
 *   2. server/services/pnl-report.js (`paidRevenueForWindow`)
 *   3. server/routes/admin-tax.js (`GET /export/tax-package` `gapRows`)
 *   4. server/routes/admin-dashboard.js (`paidRevenueTotal`, `paidRevenueDaily`)
 *
 * Excludes invoices settled off-Stripe (check, cash, Zelle, Venmo, PayPal, other
 * manual settlement) whose abandoned Stripe PaymentIntent id remained on the
 * invoice row before manual-payment cleanup. Uses an explicit off-Stripe exclusion
 * list rather than a card-only allowlist so Stripe Tap to Pay (`card_present`),
 * wallets, and ACH methods are never dropped.
 *
 * Handles partial manual payments and disputed Stripe charges safely:
 *   - Does NOT exclude on `payment_recorded_by` (partial manual payments stamp it
 *     while the remaining balance can still settle on Stripe).
 *   - Sibling matching counts (a) ANY payment row for the invoice's exact
 *     `stripe_payment_intent_id` or `stripe_charge_id` (including bounced
 *     `invoice_refund` markers so marker readers and invoice gap recovery are
 *     mutually exclusive across all four consumers), or (b) settled NON-Stripe
 *     (`processor IS DISTINCT FROM 'stripe'`, status `paid`/`refunded`, never
 *     `disputed`) payments for the invoice. Earlier disputed Stripe charges on
 *     a different PI never hide a replacement receipt, and partial off-Stripe
 *     payments reduce the recovered Stripe amount to the exact remaining balance.
 */

const OFF_STRIPE_PAYMENT_METHODS = Object.freeze([
  'check',
  'cash',
  'zelle',
  'venmo',
  'paypal',
  'other',
  'manual',
  'ach_manual',
  'wire',
  'money_order',
]);

const OFF_STRIPE_METHOD_SET = new Set(OFF_STRIPE_PAYMENT_METHODS);

/**
 * Pure check: returns true if an invoice row carries direct evidence of an off-Stripe
 * final settlement (archived or explicit off-Stripe final tender) and must never be
 * recovered as a missing Stripe receipt.
 */
function isOffStripeSettledInvoice(inv) {
  if (!inv || typeof inv !== 'object') return false;
  if (inv.archived_at != null) return true;
  const method = String(inv.payment_method || '').trim().toLowerCase();
  if (method && OFF_STRIPE_METHOD_SET.has(method)) return true;
  return false;
}

/**
 * SQL correlated subquery computing the total non-Stripe settled payments (paid or
 * refunded, never disputed, never refund markers) already logged in `payments` for
 * invoice alias `i`. Used both to exclude fully manually-settled invoices and to
 * recover only the remaining Stripe balance after a partial manual payment.
 */
function nonStripeSettledSumSql(alias = 'i') {
  const col = (name) => (alias ? `${alias}.${name}` : name);
  return `COALESCE((
    SELECT SUM(p_ns.amount)
    FROM payments as p_ns
    WHERE p_ns.status IN ('paid', 'refunded')
      AND COALESCE(p_ns.metadata->>'source', '') IS DISTINCT FROM 'invoice_refund'
      AND COALESCE(p_ns.processor, '') IS DISTINCT FROM 'stripe'
      AND (
        p_ns.metadata->>'invoice_id' = ${col('id')}::text
        OR (
          p_ns.customer_id = ${col('customer_id')}
          AND NULLIF(BTRIM(COALESCE(${col('invoice_number')}, '')), '') IS NOT NULL
          AND (
            p_ns.description = ('Invoice ' || ${col('invoice_number')})
            OR p_ns.description ILIKE ('Invoice ' || ${col('invoice_number')} || ' %')
            OR p_ns.description ILIKE ('Invoice ' || ${col('invoice_number')} || '—%')
            OR p_ns.description ILIKE ('Invoice ' || ${col('invoice_number')} || '-%')
          )
        )
      )
  ), 0)`;
}

/**
 * SQL expression for the remaining collectible Stripe gap amount on invoice alias `i`,
 * netting both applied account credit and any prior partial non-Stripe payments.
 */
function gapRemainingDueSql(alias = 'i', { hasPayments = true } = {}) {
  const col = (name) => (alias ? `${alias}.${name}` : name);
  const baseDue = `GREATEST(${col('total')} - COALESCE(${col('credit_applied')}, 0), 0)`;
  if (!hasPayments) return baseDue;
  return `GREATEST(${baseDue} - ${nonStripeSettledSumSql(alias)}, 0)`;
}

/**
 * Apply the canonical genuine-Stripe-gap WHERE clauses to a Knex query on `invoices`.
 */
function applyGenuineStripeGapFilter(queryBuilder, conn, { alias = 'i', hasPayments = true } = {}) {
  const col = (name) => (alias ? `${alias}.${name}` : name);
  const placeholders = OFF_STRIPE_PAYMENT_METHODS.map(() => '?').join(', ');

  let q = queryBuilder
    .where(col('status'), 'paid')
    .where(col('processor'), 'stripe')
    .whereNotNull(col('stripe_payment_intent_id'))
    .whereNull(col('archived_at'))
    .whereRaw(
      `LOWER(BTRIM(COALESCE(${col('payment_method')}, ''))) NOT IN (${placeholders})`,
      OFF_STRIPE_PAYMENT_METHODS,
    );

  if (hasPayments) {
    q = q
      .whereNotExists(function noGenuineStripePaymentForInvoice() {
        this.select(conn.raw('1'))
          .from('payments as p')
          .where((match) => {
            match.whereRaw(`p.stripe_payment_intent_id = ${col('stripe_payment_intent_id')}`)
              .orWhereRaw(
                `(NULLIF(BTRIM(COALESCE(${col('stripe_charge_id')}, '')), '') IS NOT NULL AND p.stripe_charge_id = ${col('stripe_charge_id')})`,
              );
          });
      })
      .whereRaw(`${gapRemainingDueSql(alias, { hasPayments: true })} >= 0.01`);
  }

  return q;
}

async function sumNonStripePaymentsUnderLock(conn, inv) {
  const invId = inv.id == null ? null : String(inv.id);
  const invNum = String(inv.invoice_number || '').trim();
  const customerId = inv.customer_id || null;
  const hasLegacyKey = Boolean(invNum && customerId);
  if (!invId && !hasLegacyKey) return 0;

  const row = await conn('payments as p')
    .whereIn('p.status', ['paid', 'refunded'])
    .whereRaw("COALESCE(p.metadata->>'source', '') IS DISTINCT FROM 'invoice_refund'")
    .whereRaw("COALESCE(p.processor, '') IS DISTINCT FROM 'stripe'")
    .where((match) => {
      if (invId) match.whereRaw("p.metadata->>'invoice_id' = ?", [invId]);
      if (hasLegacyKey) {
        const clause = invId ? 'orWhere' : 'where';
        match[clause]((byLegacy) => {
          byLegacy.where('p.customer_id', customerId)
            .whereRaw(
              '(p.description = ? OR p.description ILIKE ? OR p.description ILIKE ? OR p.description ILIKE ?)',
              [`Invoice ${invNum}`, `Invoice ${invNum} %`, `Invoice ${invNum}—%`, `Invoice ${invNum}-%`],
            );
        });
      }
    })
    .select(conn.raw('COALESCE(SUM(p.amount), 0)::text as total'))
    .first();

  return Math.max(0, Math.round((Number(row && row.total) || 0) * 100));
}

async function hasMatchingStripePaymentUnderLock(conn, inv) {
  const piId = inv.stripe_payment_intent_id || null;
  const chargeId = String(inv.stripe_charge_id || '').trim() || null;
  if (!piId && !chargeId) return false;

  const hit = await conn('payments as p')
    .where((match) => {
      if (piId) match.where('p.stripe_payment_intent_id', piId);
      if (chargeId) match[piId ? 'orWhere' : 'where']('p.stripe_charge_id', chargeId);
    })
    .first('p.id');
  return Boolean(hit);
}

/**
 * Lock-time inspection inside `postGapReceiptSerialized`:
 *  - Returns `{ skip: true, nonStripePaidCents }` when the invoice is off-Stripe
 *    settled, has a genuine payment row for THIS exact PaymentIntent or reconciled
 *    Stripe Charge, or non-Stripe payments already cover the invoice due.
 *  - Otherwise returns `{ skip: false, nonStripePaidCents }` so the caller recovers
 *    ONLY the remaining Stripe amount after deducting any partial non-Stripe payments.
 */
async function inspectGapInvoiceUnderLock(conn, inv, hasPayments = true) {
  if (!inv || isOffStripeSettledInvoice(inv)) return { skip: true, nonStripePaidCents: 0 };
  if (!hasPayments) return { skip: false, nonStripePaidCents: 0 };
  if (await hasMatchingStripePaymentUnderLock(conn, inv)) return { skip: true, nonStripePaidCents: 0 };

  const nonStripePaidCents = await sumNonStripePaymentsUnderLock(conn, inv);
  return { skip: false, nonStripePaidCents };
}

module.exports = {
  OFF_STRIPE_PAYMENT_METHODS,
  isOffStripeSettledInvoice,
  nonStripeSettledSumSql,
  gapRemainingDueSql,
  applyGenuineStripeGapFilter,
  inspectGapInvoiceUnderLock,
};
