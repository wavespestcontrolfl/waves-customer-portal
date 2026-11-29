const express = require('express');
const router = express.Router();
const db = require('../models/db');
const InvoiceService = require('../services/invoice');
const logger = require('../services/logger');
const { noStore } = require('../middleware/no-store');

// Receipt links are PERMANENT bearer URLs — the strongest case on the
// portal for keeping responses out of shared caches and search indexes.
router.use(noStore);
const { generateReceiptPDF } = require('../services/pdf/invoice-pdf');

// Public receipt routes — no auth required. Reuses the permanent invoice.token.
// Token is 64-char crypto-random and has no TTL — receipts are records, not
// actions, so customers may retrieve them months later for bookkeeping.

const { loadPaymentForInvoice } = require('../services/receipt-payment');
const { customerVisibleInvoiceNotes } = require('../services/invoice-notes');
const { receiptCardsForToken } = require('../services/receipt-cards');

// Token format gate before any database read (AGENTS.md, the public route
// baseline). The receipt token is the invoice's pay token, so this is the
// pay router's range (routes/pay-v2.js TOKEN_RE): 64-char hex today, 25 to
// 32 char url-safe on legacy rows. Production 2026-11-22, read-only: every
// invoice token on record passes, so no issued receipt link changes. A
// malformed token gets the unknown token's own 404, on both routes.
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
router.param('token', (req, res, next, token) => {
  if (!TOKEN_RE.test(String(token))) return res.status(404).json({ error: 'Receipt not found' });
  next();
});

// Add-a-service + referral cards (GATE_DOC_CROSS_SELL, owner 2026-11-21):
// the GET below carries them for a receipt that may show them
// (services/receipt-cards.js). Each card is a link into the Waves app; this
// router has no card tap route (services/app-link-cards.js).

// =========================================================================
// GET /api/receipt/:token — Receipt view data (paid invoice record)
// =========================================================================
router.get('/:token', async (req, res, next) => {
  try {
    const data = await InvoiceService.getByToken(req.params.token);
    if (!data) return res.status(404).json({ error: 'Receipt not found' });

    // Third-party Bill-To: the AP contact opening the receipt link must see the
    // payer as "Billed to" (the emailed receipt PDF already does).
    await require('../services/payer').attachToInvoice(data);

    // Inspection-credit deadline memo (Codex #3178 r28 P2): the SMS receipt
    // leg only sends this link, so a customer with no email would otherwise
    // never see the written deadline the emailed receipt carries. Same
    // helper as the email leg — offer-authoritative, payer-suppressed,
    // silent when there is nothing to say. Never throws.
    const creditMemo = await require('../services/invoice-email').inspectionCreditMemoForInvoice(data);

    const customer = data.customer || {};
    const lineItems = data.line_items || [];
    const payment = await loadPaymentForInvoice(data.id, data.customer_id, {
      stripePaymentIntentId: data.stripe_payment_intent_id,
      stripeChargeId: data.stripe_charge_id,
      invoiceNumber: data.invoice_number,
    }).catch((err) => {
      // Preserve the permanent viewer's existing invoice-only fallback.
      logger.warn(`[receipt-v2] payment lookup failed: ${err.message}`);
      return null;
    });

    const cards = await receiptCardsForToken(req.params.token);

    const refundAmount = payment ? Number(payment.refund_amount || 0) : 0;
    const totalPaid = payment ? Number(payment.amount || 0) : Number(data.total || 0);
    const remainingPaid = Math.max(0, totalPaid - refundAmount);
    const refundState = refundAmount > 0
      ? (refundAmount >= totalPaid ? 'fully_refunded' : 'partially_refunded')
      : null;

    // Read-only indicator for a WDO report waiting on this invoice's ACH
    // settlement (owner 2026-11-28): lets ReceiptPage show the release note
    // on the processing-receipt screen.
    const heldReport = await db('projects')
      .where({ invoice_id: data.id, project_type: 'wdo_inspection' })
      .whereIn('report_hold_status', ['held', 'releasing'])
      .first('id')
      .then(Boolean)
      .catch(() => false);

    res.json({
      invoice: {
        id: data.id,
        invoiceNumber: data.invoice_number,
        title: data.title,
        status: data.status,
        heldReport,
        lineItems,
        subtotal: parseFloat(data.subtotal),
        discountAmount: parseFloat(data.discount_amount),
        discountLabel: data.discount_label,
        taxRate: parseFloat(data.tax_rate),
        taxAmount: parseFloat(data.tax_amount),
        total: parseFloat(data.total),
        // Applied account credit reduces the cash charged — surface it so the
        // receipt page can show the deduction and visually reconcile to the total.
        creditApplied: parseFloat(data.credit_applied || 0),
        dueDate: data.due_date,
        paidAt: data.paid_at,
        paymentMethod: data.payment_method,
        cardBrand: data.card_brand,
        cardLastFour: data.card_last_four,
        notes: customerVisibleInvoiceNotes(data.notes),
        creditMemo: creditMemo || null,
      },
      service: {
        type: data.service_type,
        date: data.service_date,
        techName: data.tech_name,
      },
      customer: {
        firstName: customer.first_name,
        lastName: customer.last_name,
        tier: customer.waveguard_tier,
        address: customer.address_line1,
        city: customer.city,
        state: customer.state,
        zip: customer.zip,
        email: customer.email,
        isCommercial: customer.property_type === 'commercial' || customer.property_type === 'business',
      },
      payer: data.payer
        ? {
            name: data.payer.company_name || data.payer.display_name || null,
            email: data.payer.ap_email || null,
            address: data.payer.billing_address_line1 || null,
            city: data.payer.billing_city || null,
            state: data.payer.billing_state || null,
            zip: data.payer.billing_zip || null,
            poNumber: data.po_number || null,
          }
        // Fail closed: this receipt IS payer-billed (payer_id set) but the payer
        // couldn't be attached (legacy, no snapshot, inactive/deleted payer).
        // Serialize a third-party placeholder rather than null so the receipt
        // page does NOT render the homeowner as "Billed to" alongside the
        // payer's payment-method details.
        : data.payer_id
          ? {
              name: 'Third-party payer',
              email: null,
              address: null,
              city: null,
              state: null,
              zip: null,
              poNumber: data.po_number || null,
            }
          : null,
      payment: payment
        ? {
          amount: totalPaid,
          baseAmountCents: payment.base_amount_cents ?? null,
          surchargeAmountCents: payment.surcharge_amount_cents ?? 0,
          surchargeRateBps: payment.surcharge_rate_bps ?? 0,
          cardFunding: payment.card_funding ?? null,
          paymentDate: payment.payment_date,
          cardBrand: payment.card_brand || data.card_brand,
          cardLastFour: payment.card_last_four || data.card_last_four,
          refundAmount,
          refundStatus: payment.refund_status || refundState,
          refundedAt: payment.refunded_at,
          remainingPaid,
          state: data.status === 'paid'
            ? (refundState || 'paid')
            : data.status,
        }
        : null,
      ...cards,
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /api/receipt/:token/pdf — Bookkeeping-grade receipt PDF (paid only)
// =========================================================================
router.get('/:token/pdf', async (req, res, next) => {
  try {
    const data = await InvoiceService.getByToken(req.params.token);
    if (!data) return res.status(404).json({ error: 'Receipt not found' });
    // Receipt permanence: a paid invoice that is later (fully) refunded moves to
    // status 'refunded' but keeps a valid bookkeeping receipt for the payment that
    // occurred — the view route + payment lookup already serve refunded receipts,
    // so the PDF must too (otherwise a credit-applied full refund silently breaks
    // the existing receipt link).
    if (!['paid', 'refunded'].includes(data.status)) {
      return res.status(409).json({ error: 'Receipt not available — invoice unpaid' });
    }

    const payment = await loadPaymentForInvoice(data.id, data.customer_id, {
      stripePaymentIntentId: data.stripe_payment_intent_id,
      stripeChargeId: data.stripe_charge_id,
      invoiceNumber: data.invoice_number,
    }).catch((err) => {
      // Paid PDFs retain their fallback; refunded PDFs still refuse below.
      logger.warn(`[receipt-v2] payment lookup failed: ${err.message}`);
      return null;
    });
    // A refunded receipt MUST show the refund — if the payment/refund row can't be
    // resolved (e.g. a legacy row with neither metadata.invoice_id nor a matching
    // PI/charge), refuse rather than render a PDF that omits the refund and reads as
    // a plain 'paid' receipt for a refunded invoice.
    if (data.status === 'refunded' && !payment) {
      return res.status(409).json({ error: 'Receipt not available — refund record could not be resolved' });
    }
    // Keep the receipt's Bill-To consistent with the invoice (payer, not the
    // homeowner, when the job was third-party-billed).
    await require('../services/payer').attachToInvoice(data);
    // Fail closed: don't render the homeowner as Bill-To on a payer-billed
    // receipt PDF when the payer can't attach (legacy/inactive/deleted).
    if (!data.payer && data.payer_id) {
      data.payer = { company_name: 'Third-party payer', ap_email: null };
    }
    generateReceiptPDF(data, payment, res);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
