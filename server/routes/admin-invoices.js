const express = require('express');
const { randomUUID } = require('crypto');
const router = express.Router();
const { firstDeliveryOutcome, resolvedSendOutcome } = require('../services/invoice-send-outcome');
const multer = require('multer');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const { sendCharts } = require('../services/chart-window');
const InvoiceService = require('../services/invoice');
const InvoiceAttachments = require('../services/invoice-attachments');
const { sendInvoiceReceipt } = require('../services/invoice-receipt-resend');
const db = require('../models/db');
const { VALID_PAYMENT_METHODS, recordManualPayment, retireOpenPaymentIntentBeforeSettlement } = require('../services/invoice-manual-payment');
const { readCheckPhoto } = require('../services/check-photo');
const { findDuplicateCheckWarning } = require('../services/check-deposits');
const { UNDO_WINDOW_MS, undoManualPayment, describeManualPaymentUndo, paymentWouldBePermanent } = require('../services/invoice-manual-payment-undo');
const { undoManualPaymentLive, partialPaymentsLive, techCardOnFileLive, checkoutTenderReceiptLive, checkPhotoLive } = require('../config/feature-gates');
const logger = require('../services/logger');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { shortenOrPassthrough, invoiceShortCodePrefix } = require('../services/short-url');
const { assertInvoiceCollectible, INVOICE_UNCOLLECTIBLE_STATUSES, invoiceAmountDue, invoiceWithdrawnFromCustomer, invoiceHeldForChemicalReview, visitRefusesSettlement, isStaleClaimReviewHold } = require('../services/invoice-helpers');
const CustomerCredit = require('../services/customer-credit');
const PaymentPlans = require('../services/payment-plans');
const { generateInvoiceSummary, generateThankYouMessage } = require('../services/invoice-ai-summary');
const { getInvoiceEmailRecipients, getPrimaryContact } = require('../services/customer-contact');
const { publicPortalUrl } = require('../utils/portal-url');
const AnnualPrepayRenewals = require('../services/annual-prepay-renewals');
const { technicianServicesCustomer, isTechnicianRequest, technicianCurrentVisitFilter, technicianMayChargeCardOnFile } = require('../services/technician-visit-scope');
const { techHandlesBilling, billingAccess, billingTech, alertTechBilling, bellForCommitted, invoiceForCaller, money, customerOfInvoice } = require('../services/tech-billing');
const { applyCustomerSearchFilter, applyCustomerNameOrder, normalizedSearch } = require('../services/customer-list-search');
const { findSoundAlikeCustomers, shouldSearchSoundAlike } = require('../services/customer-name-search');

router.use(adminAuthenticate, requireTechOrAdmin);
// 2026-08-25 role lockdown: the invoice workspace is owner-only, with three
// staff exemptions. (1) The single-invoice GET (/:id exactly). The technician
// tap-to-pay checkout on the Dispatch surface reads it after tender to
// confirm settlement (PrepaySwitchSheet/AnnualPrepayLauncher); without it
// the flow false-fails into recovery. (2) Card on file at the visit
// (charge-card-quote and charge-card), only while GATE_TECH_CARD_ON_FILE is
// on; each handler pins a technician to its own visit today. (3) Record a
// payment, void and read what Zelle needs, for a technician who handles
// billing (tech-billing.js), on an invoice of a customer on their route. Named GET
// siblings (/stats, list, search, recipients, attachments, credit-context,
// followup) and every other mutation require the admin role.
// The id must be a UUID, in any letter case: Express matches routes without
// regard to case, so a name test let "/Stats" reach GET /stats (technician
// visibility audit H8, 2026-11-04).
const INVOICE_ID_SEGMENT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SINGLE_INVOICE_GET_RE = new RegExp(`^/${INVOICE_ID_SEGMENT}$`, 'i');
const CARD_ON_FILE_POST_RE = new RegExp(`^/${INVOICE_ID_SEGMENT}/(charge-card|charge-card-quote)$`, 'i');
const TECH_BILLING_POST_RE = new RegExp(`^/${INVOICE_ID_SEGMENT}/(record-payment|void)$`, 'i');
const TECH_BILLING_GET_RE = new RegExp(`^/${INVOICE_ID_SEGMENT}/zelle$`, 'i');
// The photo of a check, and undoing the payment it recorded (each route keeps a technician to their own). Looking a payment up to undo stays with the office.
const CHECK_PHOTO_RE = new RegExp(`^(GET|POST) /${INVOICE_ID_SEGMENT}/check-photo$|^POST /${INVOICE_ID_SEGMENT}/undo-payment$`, 'i');
function staffInvoiceExemption(req) {
  if (CHECK_PHOTO_RE.test(`${req.method} ${req.path}`)) return checkPhotoLive() && techHandlesBilling(req);
  if (req.method === 'GET') return SINGLE_INVOICE_GET_RE.test(req.path) || (TECH_BILLING_GET_RE.test(req.path) && techHandlesBilling(req));
  if (req.method !== 'POST') return false;
  if (CARD_ON_FILE_POST_RE.test(req.path)) return techCardOnFileLive();
  return TECH_BILLING_POST_RE.test(req.path) && techHandlesBilling(req);
}
router.use((req, res, next) => (staffInvoiceExemption(req) ? next() : requireAdmin(req, res, next)));

const BILLING_RECIPIENT_EMAIL_MAX_LENGTH = 200;

// Per-customer advisory-lock namespace for annual-prepay term creation. MUST
// match admin-customers.js so flagging an invoice here serializes against the
// Customer 360 annual-prepay routes (a shared lock prevents two routes from
// concurrently creating overlapping coverage for the same customer).
const ANNUAL_PREPAY_LOCK_NS = 0x4150;

// Map a recurring_interval_days value (used by the scheduler's "Custom (every N
// days)" option, and by month-based patterns stored as custom) to an annual-
// prepay coverage cadence, with tolerance. Returns null for intervals that don't
// correspond to a supported coverage cadence (e.g. weekly/biweekly or an
// arbitrary custom gap) so we never guess one.
// Moved to annual-prepay-renewals beside the other coverage-cadence helpers
// so the estimate spend panel resolves custom/interval-day series with the
// SAME mapping this route uses — one definition, no drift.
//
// Destructured at CALL time, never at module scope: annual-prepay-renewals
// and this route are in a require cycle, so at module-evaluation time
// AnnualPrepayRenewals._private can still be undefined depending on which
// module the process loaded first (it is — a top-level destructure here took
// down admin-payments-reconcile-routes). Same reason normalizeCoverageCadence
// below is read inside its function.

// Best-guess coverage for the annual-prepay modal: the customer's most common
// active RECURRING scheduled-service label (NOT the invoice title, which can be
// a plan label like "WaveGuard Bronze Annual Prepay"), plus the cadence carried
// on those real recurring rows. Used only to prefill a brand-new term so the
// standard Mark-prepaid flow auto-covers the real recurring visits; the operator
// can clear/override it. Returns null unless the customer has recurring history
// AND we can confidently determine its cadence — a one-off/initial treatment
// must NOT seed annual coverage, and we never guess a default cadence (the modal
// submits the suggestion as explicit, so a wrong guess mis-stamps visits).
async function suggestCoverageServiceType(customerId) {
  if (!customerId) return null;
  try {
    const rows = await db('scheduled_services')
      .where({ customer_id: customerId })
      .where('is_recurring', true)
      .whereNotIn('status', ['cancelled', 'canceled', 'rescheduled'])
      .whereNotNull('service_type')
      .orderBy('scheduled_date', 'desc')
      .limit(100)
      .select('service_type', 'recurring_pattern', 'recurring_interval_days');
    if (!rows.length) return null;
    const counts = new Map();
    for (const row of rows) {
      const t = String(row.service_type || '').trim();
      if (t) counts.set(t, (counts.get(t) || 0) + 1);
    }
    let serviceType = null;
    let bestN = 0;
    for (const [t, n] of counts) {
      if (n > bestN) { serviceType = t; bestN = n; }
    }
    if (!serviceType) return null;
    // Derive cadence ONLY from the chosen service's actual recurrence data — a
    // generic label like "Pest Control Service" carries its real cadence on the
    // rows, not in the name. We deliberately do NOT fall back to label inference
    // (which defaults to quarterly): the modal treats the suggested cadence as
    // explicit, so a guessed quarterly would mis-stamp a monthly/custom plan.
    const { normalizeCoverageCadence, cadenceFromIntervalDays } = AnnualPrepayRenewals._private;
    const cadenceCounts = new Map();
    for (const row of rows) {
      if (String(row.service_type || '').trim() !== serviceType) continue;
      // monthly_nth_weekday (scheduler's "nth weekday of month") is monthly;
      // normalizeCoverageCadence handles the named month cadences; custom/other
      // patterns fall to the interval-days mapping.
      const rawPattern = String(row.recurring_pattern || '').trim().toLowerCase();
      let c = rawPattern === 'monthly_nth_weekday'
        ? 'monthly'
        : normalizeCoverageCadence(row.recurring_pattern);
      if (!c) c = cadenceFromIntervalDays(row.recurring_interval_days);
      if (c) cadenceCounts.set(c, (cadenceCounts.get(c) || 0) + 1);
    }
    let cadence = null;
    let cadenceBest = 0;
    for (const [c, n] of cadenceCounts) {
      if (n > cadenceBest) { cadence = c; cadenceBest = n; }
    }
    // No determinable cadence → no prefill, so the operator sets coverage
    // explicitly rather than us submitting a guessed quarterly default.
    if (!cadence) return null;
    return { serviceType, cadence };
  } catch (err) {
    logger.warn(`[admin-invoices] coverage service suggestion skipped: ${err.message}`);
    return null;
  }
}

function aggregateAttachmentMemoryStorage() {
  return {
    _handleFile(req, file, cb) {
      const chunks = [];
      let fileBytes = 0;
      let done = false;

      const fail = (err) => {
        if (done) return;
        done = true;
        chunks.length = 0;
        file.stream.resume();
        cb(err);
      };

      file.stream.on('limit', () => {
        fail(InvoiceAttachments.attachmentError('Invoice attachments cannot total more than 25 MB', 400));
      });

      file.stream.on('data', (chunk) => {
        if (done) return;
        const nextTotal = Number(req.invoiceAttachmentUploadBytes || 0) + chunk.length;
        if (nextTotal > InvoiceAttachments.MAX_ATTACHMENT_TOTAL_BYTES) {
          fail(InvoiceAttachments.attachmentError('Invoice attachments cannot total more than 25 MB', 400));
          return;
        }
        req.invoiceAttachmentUploadBytes = nextTotal;
        fileBytes += chunk.length;
        chunks.push(chunk);
      });

      file.stream.on('error', fail);
      file.stream.on('end', () => {
        if (done) return;
        done = true;
        cb(null, {
          buffer: Buffer.concat(chunks, fileBytes),
          size: fileBytes,
        });
      });
    },
    _removeFile(_req, file, cb) {
      delete file.buffer;
      cb(null);
    },
  };
}

const attachmentUpload = multer({
  storage: aggregateAttachmentMemoryStorage(),
  limits: {
    files: InvoiceAttachments.MAX_ATTACHMENT_COUNT,
    fileSize: InvoiceAttachments.MAX_ATTACHMENT_TOTAL_BYTES,
  },
  fileFilter: (_req, file, cb) => {
    if (!InvoiceAttachments.isAllowedDeclaredFile(file)) {
      return cb(InvoiceAttachments.attachmentError(
        'Supported attachment types are JPG, PNG, GIF, TIFF, BMP, and PDF',
        400
      ));
    }
    return cb(null, true);
  },
});

function normalizeAttachmentUploadError(err, _req, _res, next) {
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return next(InvoiceAttachments.attachmentError('Invoice attachments cannot total more than 25 MB', 400));
  }
  if (err?.code === 'LIMIT_FILE_COUNT' || err?.code === 'LIMIT_UNEXPECTED_FILE') {
    return next(InvoiceAttachments.attachmentError(
      `Invoices can have at most ${InvoiceAttachments.MAX_ATTACHMENT_COUNT} attachments`,
      400
    ));
  }
  if (err?.status && !err.statusCode) {
    err.statusCode = err.status;
    err.isOperational = true;
  }
  return next(err);
}

function parseReviewDelayMinutes(body = {}) {
  if (!body.requestReview) return null;
  if (body.reviewTiming === 'now') return 0;
  if (body.reviewTiming === 'tomorrow_8') {
    const targetDay = etDateString(addETDays(new Date(), 1));
    const target = parseETDateTime(`${targetDay}T08:00`);
    return Math.max(0, Math.ceil((target.getTime() - Date.now()) / 60000));
  }
  if (body.reviewTiming === 'custom') {
    if (body.reviewScheduledFor) {
      const target = parseETDateTime(body.reviewScheduledFor);
      if (!Number.isNaN(target.getTime())) {
        return Math.max(0, Math.ceil((target.getTime() - Date.now()) / 60000));
      }
    }
    return 120;
  }
  const raw = body.reviewDelayMinutes;
  if (raw === undefined || raw === null || raw === '') return 120;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes)) return 120;
  const rounded = Math.max(0, Math.round(minutes));
  const maxDelayMinutes = 60 * 24 * 30;
  return Math.min(rounded, maxDelayMinutes);
}

function parseScheduledReviewDelayMinutes(body = {}, scheduledSendAt = new Date()) {
  if (!body.requestReview) return null;
  // Delays stored on scheduled invoices are relative to the eventual send,
  // not relative to the time the admin creates the schedule.
  if (body.reviewTiming === 'now') return 0;
  if (body.reviewTiming === 'tomorrow_8') {
    const targetDay = etDateString(addETDays(scheduledSendAt, 1));
    const target = parseETDateTime(`${targetDay}T08:00`);
    return Math.max(0, Math.ceil((target.getTime() - scheduledSendAt.getTime()) / 60000));
  }
  if (body.reviewTiming === 'custom' && body.reviewScheduledFor) {
    const target = parseETDateTime(body.reviewScheduledFor);
    if (!Number.isNaN(target.getTime())) {
      if (target.getTime() <= scheduledSendAt.getTime()) {
        const err = new Error('reviewScheduledFor must be after scheduledFor');
        err.statusCode = 400;
        err.isOperational = true;
        throw err;
      }
      return Math.ceil((target.getTime() - scheduledSendAt.getTime()) / 60000);
    }
  }
  return parseReviewDelayMinutes(body);
}

function paymentPlanFollowupStopReason(paymentPlanId) {
  return `payment_plan_created:${paymentPlanId || 'unknown'}`;
}

// The bar's plan, on the LOCKED invoice row: the debt must still verifiably be the customer's (the live Bill-To resolver; the
// snapshot payer_id is NULL when a payer was assigned later), and no reminder worker may own the reminder row (its send would go
// out after the plan stopped the row). The reminder row is locked here, so a worker's claim either committed first (seen) or
// waits for this transaction. Either answer is the card's PREVIEW_CHANGED: re-asking re-derives the card, which refuses.
async function assertBarPlanOwnershipAndReminder(trx, lockedInvoice) {
  const refuse = (message) => { const e = new Error(message); e.statusCode = 409; e.previewChanged = true; return e; };
  if (lockedInvoice.payer_id || require('../services/invoice-helpers').invoiceWithdrawnFromCustomer(lockedInvoice)
    || await require('../services/invoice-payer-ownership').invoicePayerOwnership(lockedInvoice, trx) !== null) {
    throw refuse('The invoice is billed to a payer (or who owes it could not be verified), so no payment plan was created.');
  }
  const seq = await trx('invoice_followup_sequences').where({ invoice_id: lockedInvoice.id }).forUpdate().first('touch_claimed_at');
  if (seq?.touch_claimed_at) throw refuse('A reminder for this invoice is being sent right now, so no payment plan was created.');
}

async function stopInvoiceFollowupsForPaymentPlan(invoiceId, {
  paymentPlanId = null,
  adminId = null,
  database = db,
} = {}) {
  if (!invoiceId) return 0;
  return database('invoice_followup_sequences')
    .where({ invoice_id: invoiceId })
    .where(function planStoppableSequences() {
      // Live shapes, plus a sequence left 'stopped' by a PRIOR payment plan
      // (codex r12 P1): a settled plan's stop survives (stopOnPayment skips
      // stopped rows), and without restamping it to the NEW plan's reason the
      // replacement plan's cancel would fail the ownership check and leave
      // reminders off. ALL 'completed' rows are included too (codex PR r2+r3
      // P1s): a completed sequence — whether plan-settled (stamp retained) or
      // naturally exhausted (no stamp, every touch sent) — is invisible to
      // both hasActiveSequence and isDunningStopped, so without restamping it
      // 'stopped' here the legacy late-payment path keeps sending reminders
      // under the new plan. Admin stops with unrelated reasons keep their
      // stamp (only 'stopped' rows check the plan-owned reason).
      this.whereIn('status', ['active', 'paused', 'autopay_hold', 'completed'])
        .orWhere(function planOwnedStoppedRow() {
          this.where('status', 'stopped')
            .where('stopped_reason', 'like', 'payment_plan_created:%');
        });
    })
    .update({
      status: 'stopped',
      // The stamp carries the PRE-PLAN status (`:prev=<status>`) so cancel
      // can restore it faithfully (codex PR r8 P1): a pause saved with an
      // EMPTY reason left no other durable trace, and cancel used to
      // reactivate reminders the admin had explicitly held. `status` here
      // reads the row's pre-update value (SQL UPDATE semantics).
      stopped_reason: database.raw('? || status', [`${paymentPlanFollowupStopReason(paymentPlanId)}:prev=`]),
      stopped_by_admin_id: adminId || null,
      next_touch_at: null,
    });
}

/**
 * Re-arm dunning for a cancelled payment plan, INSIDE the cancel transaction
 * (codex r6 P1: a post-commit read raced concurrent plan creation — a fresh
 * plan's stop could be resumed under a live plan). The invoice row is locked
 * by the caller, which serializes against plan creation's own locked trx.
 * Resumes ONLY a plan-owned sequence: stopped_reason carries this plan's
 * payment_plan_created:<id> stamp, in either the in-trx 'stopped' shape or
 * the post-commit pauseSequence 'paused'/payment_plan_created shape (the
 * stamp survives the pause). Returns 'schedule' when no sequence exists so
 * the caller arms one post-commit via scheduleForInvoice.
 */
async function rearmFollowupsForCancelledPlan(trx, invoiceId, planId) {
  // FOR UPDATE (codex PR r6 P2): pauseSequence/stopSequence write this row
  // without taking the invoice lock, so a non-locking read here could
  // observe the plan-owned state, lose the race to a concurrent admin
  // pause/stop, and then resumeSequence would steamroll that fresh control
  // back to 'active'. Locking the row serializes: their write either
  // committed first (we see and honor it) or waits until this trx commits.
  const seq = await trx('invoice_followup_sequences')
    .where({ invoice_id: invoiceId })
    .forUpdate()
    .first('id', 'status', 'stopped_reason', 'paused_reason', 'is_autopay_held');
  if (!seq) return 'schedule';
  // The stamp is either the bare legacy form (`payment_plan_created:<id>`)
  // or the current form carrying the pre-plan status
  // (`payment_plan_created:<id>:prev=<status>`).
  const stampBase = paymentPlanFollowupStopReason(planId);
  const stamp = String(seq.stopped_reason || '');
  const stampMatches = stamp === stampBase || stamp.startsWith(`${stampBase}:prev=`);
  const planOwned = stampMatches
    && (seq.status === 'stopped'
      || (seq.status === 'paused' && seq.paused_reason === 'payment_plan_created'));
  if (!planOwned) return 'untouched';
  const prePlanStatus = stamp.startsWith(`${stampBase}:prev=`)
    ? stamp.slice(`${stampBase}:prev=`.length)
    : null;
  // A pre-plan ADMIN pause is restored FIRST (codex PR r9 P1): pauseSequence
  // leaves is_autopay_held set, so an autopay-held sequence the admin then
  // explicitly paused must come back as PAUSED — restoring the hold instead
  // would let a later autopay-failure release resume reminders despite the
  // explicit hold. The prev=paused stamp (and, for legacy bare stamps, a
  // non-plan paused_reason) identifies it; the is_autopay_held flag rides
  // along untouched, reproducing the exact pre-plan shape.
  if (seq.paused_reason !== 'payment_plan_created'
    && (prePlanStatus === 'paused' || seq.paused_reason)) {
    await trx('invoice_followup_sequences').where({ id: seq.id }).update({
      status: 'paused',
      stopped_reason: null,
      stopped_by_admin_id: null,
      next_touch_at: null,
      updated_at: new Date(),
    });
    return 'restored_pause';
  }
  // Autopay customers re-enter the HOLD, not the active cadence (codex PR r1
  // P1): resumeSequence would set status 'active' with a due time and the
  // next cron would dun a customer whose card is on autopay — the existing
  // failure-threshold release flow (releaseFromAutopayHold) owns when a held
  // sequence starts reminding.
  if (seq.is_autopay_held) {
    await trx('invoice_followup_sequences').where({ id: seq.id }).update({
      status: 'autopay_hold',
      stopped_reason: null,
      stopped_by_admin_id: null,
      next_touch_at: null,
      updated_at: new Date(),
    });
    return 'held';
  }
  const FollowUpsSvc = require('../services/invoice-followups');
  await FollowUpsSvc.resumeSequence(invoiceId, trx);
  return 'resumed';
}

function cleanOptionalText(value, max = 120) {
  if (value == null) return null;
  const trimmed = String(value).trim().replace(/\s+/g, ' ');
  return trimmed ? trimmed.slice(0, max) : null;
}

function cleanEmail(value) {
  if (value == null) return '';
  return String(value).trim().toLowerCase();
}

function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail(value));
}

function invoiceRecipientOverrideError(email, saveBillingRecipient = false) {
  if (saveBillingRecipient !== undefined && typeof saveBillingRecipient !== 'boolean') {
    return 'saveBillingRecipient must be true or false.';
  }
  if (!email) return null;
  if (!isEmailLike(email)) {
    return 'Enter a valid invoice recipient email.';
  }
  if (cleanEmail(email).length > BILLING_RECIPIENT_EMAIL_MAX_LENGTH) {
    return saveBillingRecipient
      ? 'Billing recipient email must be 200 characters or fewer.'
      : 'Invoice recipient email must be 200 characters or fewer.';
  }
  return null;
}

function fullName(customer = {}) {
  return [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim()
    || customer.company_name
    || customer.first_name
    || '';
}

function publicEmailRecipient(recipient) {
  if (!recipient?.email) return null;
  return {
    email: recipient.email,
    name: recipient.name || '',
    role: recipient.role || 'recipient',
  };
}

// The payer's own number, when its pay-link text follows the accepted email (GATE_PAYER_INVOICE_SMS); null when no text goes.
async function payerSmsPhoneFor(invoice, customer) {
  const { payerTextInvoiceProblem, payerTextNumber } = require('../services/messaging/validators/payer-recipient');
  if (!require('../config/feature-gates').payerInvoiceSmsLive() || payerTextInvoiceProblem(invoice)) return null;
  const payer = await db('payers').where({ id: invoice.payer_id }).first('active', 'ap_phone');
  return payerTextNumber(payer, customer).to || null;
}

async function getInvoiceDeliveryRecipients(invoiceId) {
  const invoice = await db('invoices')
    .where({ id: invoiceId })
    .select(
      'id', 'customer_id', 'invoice_number', 'payer_id', 'payer_snapshot', 'status', 'sent_at',
      'payer_statement_id', 'scheduled_send_error', 'total', 'credit_applied', 'amount_paid',
    )
    .first();
  if (!invoice) return null;

  const customer = await db('customers')
    .where({ id: invoice.customer_id })
    .select('id', 'first_name', 'last_name', 'company_name', 'email', 'phone')
    .first();
  if (!customer) return null;

  // Third-party Bill-To: a payer-billed invoice is delivered to the payer's AP
  // inbox, never the homeowner — homeowner SMS is suppressed server-side (it
  // would expose the payer's pay link / card last4). Report the payer AP as the
  // only email recipient and NO SMS recipient, so the admin UI gates Send
  // Invoice / Send Receipt / Record-Payment-receipt correctly. A payer with no
  // usable AP email (or an unattachable/deactivated payer) reports no recipient
  // → Send stays disabled until the operator adds an AP email or one-off.
  if (invoice.payer_id) {
    const PayerService = require('../services/payer');
    await PayerService.attachToInvoice(invoice);
    const payerRcpt = invoice.payer ? PayerService.payerRecipient(invoice.payer) : null;
    return {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoice_number,
      customerId: customer.id,
      customerName: fullName(customer),
      payerBilled: true,
      primaryContact: {
        name: payerRcpt?.name || '',
        email: payerRcpt?.email || '',
        phone: '',
        role: 'payer',
      },
      smsRecipient: null,
      payerSmsPhone: await payerSmsPhoneFor(invoice, customer),
      emailRecipient: payerRcpt,
      billingPreference: {
        name: payerRcpt?.name || '',
        email: payerRcpt?.email || '',
      },
    };
  }

  const prefs = await db('notification_prefs')
    .where({ customer_id: invoice.customer_id })
    .first()
    .catch(() => null);
  const primary = getPrimaryContact(customer);
  const [emailRecipient] = getInvoiceEmailRecipients(customer, prefs || {});

  return {
    invoiceId: invoice.id,
    invoiceNumber: invoice.invoice_number,
    customerId: customer.id,
    customerName: fullName(customer),
    primaryContact: {
      name: fullName(customer) || primary.name || '',
      email: customer.email || '',
      phone: customer.phone || '',
      role: 'primary',
    },
    smsRecipient: primary.phone ? {
      name: fullName(customer) || primary.name || '',
      phone: primary.phone,
      role: 'primary',
    } : null,
    emailRecipient: publicEmailRecipient(emailRecipient),
    billingPreference: {
      name: prefs?.billing_contact_name || '',
      email: prefs?.billing_email || '',
    },
  };
}

async function saveBillingRecipientPreference(customerId, { email, name }) {
  const updates = {
    billing_email: email,
    billing_contact_name: name || null,
    updated_at: new Date(),
  };
  await db.transaction(async (trx) => {
    const existing = await trx('notification_prefs')
      .where({ customer_id: customerId })
      .forUpdate()
      .first('id');
    if (!existing) {
      // Canonical helper first (marketing flags NULL) — a bare insert would
      // take the legacy true defaults and mint marketing consent.
      const { createDefaultCustomerRows } = require('../services/customer-default-rows');
      await createDefaultCustomerRows(trx, customerId);
    }
    // billing_email is an ownership source for the bounce recovery: the
    // address key is taken after the row, like every other address writer.
    await require('../utils/customer-comms-lock').lockAssignedCustomerEmails(trx, updates);
    await trx('notification_prefs')
      .where({ customer_id: customerId })
      .update(updates);
  });
}

// GET /charts?period=6m: the Dashboard tab
router.get('/charts', sendCharts('6m', (period) => require('../services/invoice-charts').invoiceCharts(period)));

// GET /stats
router.get('/stats', async (req, res, next) => {
  try {
    const stats = await InvoiceService.getStats();
    res.json(stats);
  } catch (err) { next(err); }
});

// GET / — list invoices
router.get('/', async (req, res, next) => {
  try {
    const {
      status,
      customer_id,
      customerId,
      limit = 50,
      page = 1,
      archived: archivedRaw,
      search,
      from,
      to,
      sort,
    } = req.query;
    // archived=only → archived-only view; archived=all → include both.
    // Default (any other value or unset) = hide archived.
    const archived = archivedRaw === 'only' || archivedRaw === '1' || archivedRaw === 'true'
      ? 'only'
      : archivedRaw === 'all'
      ? 'all'
      : 'hide';
    const limitNum = parseInt(limit, 10) || 50;
    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const offset = (pageNum - 1) * limitNum;
    const { invoices, total } = await InvoiceService.list({
      status,
      customerId: customer_id || customerId,
      limit: limitNum,
      offset,
      archived,
      search,
      from,
      to,
      sort,
      // Rows that tie on date or amount keep one order, so "Load more" never skips or repeats one.
      stableOrder: true,
    });
    // The Invoices page shows "Undo payment" only while GATE_UNDO_MANUAL_PAYMENT is on, and lets the amount be typed (a part payment) only
    // while GATE_PARTIAL_PAYMENTS is on.
    res.json({ invoices, total, page: pageNum, undoPaymentEnabled: undoManualPaymentLive(), partialPaymentsEnabled: partialPaymentsLive() });
  } catch (err) { next(err); }
});

// Archived (soft-deleted) customers keep active=true — scope on deleted_at like whereLiveCustomer (services/customer-stages.js).
const billableCustomers = () => db('customers').where({ active: true }).whereNull('deleted_at');
const PICKER_COLUMNS = ['id', 'first_name', 'last_name', 'phone', 'email', 'waveguard_tier', 'address_line1', 'city', 'property_type'];

// Names that sound like the typed one, the best first, when few customers match it exactly. Marked, so a picker sets them apart.
async function soundAlikeCustomers(search, exact) {
  if (!shouldSearchSoundAlike(search, exact.length, exact)) return [];
  const ranked = await findSoundAlikeCustomers(db, search, { scopeQuery: billableCustomers().select('id'), exactIds: exact.map((row) => row.id) });
  const rows = await billableCustomers().whereIn('id', ranked.map((entry) => entry.id)).select(PICKER_COLUMNS);
  return ranked.flatMap(({ id }) => rows.filter((row) => row.id === id)).map((row) => ({ ...row, approximate: true }));
}

// GET /customers/search — quick customer search for invoice creation (admin-only via router guard)
router.get('/customers/search', async (req, res, next) => {
  try {
    const q = normalizedSearch(req.query.q);
    if (!q) return res.json({ customers: [], total: 0 });
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 10), 100);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const query = applyCustomerSearchFilter(billableCustomers(), q, { homes: true, secondaryContacts: true });
    const counted = query.clone().count('* as count').first();
    const [customers, { count }] = await Promise.all([
      applyCustomerNameOrder(query, q, 'asc', { secondaryContacts: true })
        .select(PICKER_COLUMNS)
        .limit(limit)
        .offset((page - 1) * limit),
      counted,
    ]);
    const total = Number(count);
    const suggest = req.query.suggest === '1' && page === 1 && customers.length === total;
    res.json({ customers: suggest ? [...customers, ...await soundAlikeCustomers(q, customers)] : customers, total });
  } catch (err) { next(err); }
});

// GET /customers/:customerId/properties — the saved properties a line item may
// name on a multi-property invoice (owner 2026-10-24: no gate). Customer-facing-
// safe columns only; the editor shows its picker only with 2+ properties.
router.get('/customers/:customerId/properties', requireAdmin, async (req, res, next) => {
  try {
    const properties = await db('customer_properties')
      .where({ customer_id: req.params.customerId, active: true })
      .select('id', 'label', 'is_primary', 'address_line1', 'address_line2', 'city', 'state', 'zip')
      .orderBy([{ column: 'is_primary', order: 'desc' }, { column: 'created_at', order: 'asc' }]);
    res.json({ properties });
  } catch (err) { next(err); }
});

// GET /service-records/:customerId — get recent services for a customer (to link invoice)
router.get('/service-records/:customerId', async (req, res, next) => {
  try {
    const records = await db('service_records')
      .where({ customer_id: req.params.customerId })
      .leftJoin('technicians', 'service_records.technician_id', 'technicians.id')
      .select('service_records.id', 'service_records.service_date', 'service_records.service_type',
        'service_records.status', 'technicians.name as tech_name')
      .orderBy('service_date', 'desc')
      .limit(20);
    res.json({ records });
  } catch (err) { next(err); }
});

// POST /notes/ai — draft a customer-facing invoice summary. Pulls one-tap
// context from a linked completed visit (serviceRecordId + source toggles) and
// blends in any line items / typed input the operator adds.
router.post('/notes/ai', requireAdmin, async (req, res, next) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(400).json({ error: 'AI not configured' });

    const result = await generateInvoiceSummary({
      input: req.body.input,
      customerName: req.body.customerName,
      customerId: req.body.customerId,
      services: req.body.services,
      serviceRecordId: req.body.serviceRecordId,
      sources: req.body.sources,
    });
    if (result.error) return res.status(400).json({ error: result.error });

    logger.info(`[invoices] ai-notes ${result.notes.length} chars (sources: ${result.sourcesUsed.join(',') || 'none'})`);
    res.json({ notes: result.notes, sourcesUsed: result.sourcesUsed });
  } catch (err) {
    logger.error(`[invoices] ai-notes failed: ${err.message}`);
    next(err);
  }
});

// POST /email-message/ai — draft a short, warm thank-you message for the
// invoice email body (separate from the service summary; never on the PDF).
router.post('/email-message/ai', requireAdmin, async (req, res, next) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) return res.status(400).json({ error: 'AI not configured' });

    const result = await generateThankYouMessage({
      customerName: req.body.customerName,
      serviceType: req.body.serviceType,
      input: req.body.input,
    });
    if (result.error) return res.status(400).json({ error: result.error });

    logger.info(`[invoices] ai-thank-you ${result.message.length} chars`);
    res.json({ message: result.message });
  } catch (err) {
    logger.error(`[invoices] ai-thank-you failed: ${err.message}`);
    next(err);
  }
});

// GET /:id/recipients — preview invoice delivery recipients before sending
// ── Zelle payment notices (parked by the bank-feed reconciler) ──
// The park queue for Capital One Zelle notices the reconciler could not
// settle on its own (services/zelle-notice-reconciler.js). Static paths —
// declared BEFORE every /:id route so Express never reads "payment-notices"
// as an invoice id, and listed in NAMED_INVOICE_GETS so the single-invoice
// staff exemption above does not apply (admin only). These stay live with
// the bank-feed gate off so parked history remains actionable after a kill.
const PAYMENT_NOTICE_LIST_MAX = 100;
// The reconciler raises one review alert per parked notice; resolving the
// notice here is its done-when (docs/admin-notifications.md). Never fails
// the resolution itself.
async function closeZelleNoticeAlert(noticeId, reason, resolution) {
  try {
    const { noticeAlertKey } = require('../services/zelle-notice-reconciler');
    await require('../services/admin-alert-episodes').closeAdminAlertKeys(db, [noticeAlertKey(noticeId)], reason, { resolution });
  } catch (err) {
    logger.warn(`[admin-invoices:payment-notices] alert close failed for ${noticeId}: ${err.message}`);
  }
}
router.get('/payment-notices', requireAdmin, async (req, res, next) => {
  try {
    const status = req.query.status === 'all' ? null : 'parked';
    const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 50), PAYMENT_NOTICE_LIST_MAX);
    const q = db('inbound_payment_notices').orderBy('received_at', 'desc').limit(limit);
    if (status) q.where({ status });
    const rows = await q.select('*');
    // The source email's subject, so a notice with no payer or amount (a legacy retry-marked email
    // retired from the removed email path; prod had 0 on 2026-11-26) can be told apart and checked.
    const emailIds = rows.map((r) => r.email_id).filter(Boolean);
    const subjects = new Map();
    if (emailIds.length) {
      for (const e of await db('emails').whereIn('id', emailIds).select('id', 'subject')) subjects.set(String(e.id), e.subject || null);
    }
    const withSubjects = rows.map((r) => (r.email_id ? { ...r, email_subject: subjects.get(String(r.email_id)) || null } : r));
    const { enrichParkedNotices } = require('../services/zelle-parked-review');
    const notices = await enrichParkedNotices(withSubjects, { database: db });
    res.json({ notices });
  } catch (err) { next(err); }
});

async function findLiveExactNoticeInvoice(amountCents, invoiceId) {
  const { openSelfPayInvoicesByAmountDue, MAX_AMOUNT_CANDIDATES } = require('../services/open-balance');
  const page = await openSelfPayInvoicesByAmountDue(amountCents);
  const hit = page.find((r) => r.id === invoiceId);
  if (hit || page.length < MAX_AMOUNT_CANDIDATES) return hit || null;
  return (await openSelfPayInvoicesByAmountDue(amountCents, { invoiceId })).find((r) => r.id === invoiceId) || null;
}

// POST /payment-notices/:id/apply { invoiceId } — the operator's one-click
// resolution of a parked notice: settle `invoiceId` through the SAME
// recordManualPayment path the reconciler uses (Zelle tender, receipt email +
// SMS — owner ruling 2026-09-02), then close the notice. The invoice is
// re-checked LIVE (exact cents, open self-pay, payer re-resolved) and the
// notice is claimed before anything settles — the client's choice and the
// stored candidate list are never trusted on their own.
router.post('/payment-notices/:id/apply', requireAdmin, async (req, res, next) => {
  const { id } = req.params;
  try {
    const invoiceId = typeof req.body?.invoiceId === 'string' ? req.body.invoiceId.trim() : '';
    if (!invoiceId) return res.status(400).json({ error: 'invoiceId is required' });
    const notice = await db('inbound_payment_notices').where({ id }).first();
    if (!notice) return res.status(404).json({ error: 'Payment notice not found' });
    if (notice.status !== 'parked') {
      return res.status(409).json({ error: `Payment notice is ${notice.status}, not parked`, status: notice.status });
    }
    if (notice.amount_cents == null) {
      return res.status(400).json({ error: 'This notice carries no amount — record the payment from the invoice instead' });
    }
    // A bank-feed notice settles only the credit the bank still lists as it
    // was read: Plaid can withdraw or correct a transaction (an open row is
    // replaced under the same Plaid id, a reviewed one carries the change).
    // Checked again under the bank-row lock in the settlement fence below.
    const { bankEvidenceHolds, BANK_CHANGED_ERROR } = require('../services/zelle-notice-reconciler');
    if (!(await bankEvidenceHolds(db, notice))) {
      return res.status(409).json({ error: BANK_CHANGED_ERROR });
    }
    // LIVE eligibility, never the stored list (which is only the dropdown and
    // deliberately includes ±$5 leads and may be stale): the invoice must be
    // an open self-pay invoice whose amount due equals the notice to the
    // cent RIGHT NOW, and pass the payer re-resolution — a $117 notice can
    // never settle a $120 invoice, and a since-paid or since-reassigned
    // invoice is refused.
    const { rowIsSelfPayDue } = require('../services/open-balance');
    const exact = await findLiveExactNoticeInvoice(notice.amount_cents, invoiceId);
    if (!exact || !(await rowIsSelfPayDue(exact.customer_id, exact))) {
      return res.status(400).json({ error: 'Invoice is not an open self-pay invoice with exactly this amount due — pick an exact-amount invoice, or record the payment from the invoice itself' });
    }
    // Claim COMMITTED first (parked → processing, stamped with the invoice and
    // the recorder this Apply writes onto it): recordManualPayment commits the
    // ledger on its own connection, so a failure between that commit and the
    // close below must leave a claim the reconciler's stale sweep can match
    // to the settled invoice and close (closeIfSettled) — never a parked row
    // inviting a second Apply for money already recorded. The partial UNIQUE
    // index on matched_invoice_id has the DATABASE refuse two notices on one
    // invoice.
    const recordedBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';
    // The transfer may already be on the ledger with no notice row (the
    // operator's own Add-payment tap, or a late sync settlement after this
    // notice was swept): a Zelle-paid invoice for this customer at these
    // cents inside the window refuses — unless the notice was parked as
    // possible_duplicate, which is exactly the operator overriding that.
    const { directZelleRecentlyRecorded, zelleReference } = require('../services/zelle-notice-reconciler');
    if (notice.park_reason !== 'possible_duplicate' && await directZelleRecentlyRecorded(exact, notice.amount_cents)) {
      return res.status(409).json({ error: 'A Zelle payment at this amount was already recorded for this customer within 14 days — check the customer\'s invoices; if this is a second transfer, record it from the invoice and ignore this notice' });
    }
    const claimToken = randomUUID();
    let claimed;
    try {
      claimed = await db('inbound_payment_notices').where({ id, status: 'parked' }).update({
        status: 'processing', claim_token: claimToken, match_method: 'manual', matched_invoice_id: invoiceId, matched_customer_id: exact.customer_id, applied_by: recordedBy, updated_at: db.fn.now(),
      });
    } catch (err) {
      if (err.code !== '23505') throw err;
      return res.status(409).json({ error: 'Another payment notice is already settling this invoice' });
    }
    if (!claimed) {
      const current = await db('inbound_payment_notices').where({ id }).first('status');
      return res.status(409).json({ error: `Payment notice is ${current?.status || 'gone'}, not parked`, status: current?.status || null });
    }
    // NO transaction held across the settlement (recordManualPayment opens
    // its own; an outer one would let a sync settlement and this Apply each
    // hold one of the two pool connections and wait forever for the inner
    // one). The committed claim is the serialization: a second Apply or an
    // Ignore requires `parked` (409 now), the reconciler's sweep leaves a
    // fresh processing claim alone, and the close below is a CAS on
    // `processing` — a lost close is recovered by closeIfSettled.
    const zelleRef = zelleReference(notice.payer_name);
    let settled;
    try {
      settled = await recordManualPayment(invoiceId, {
        method: 'zelle',
        reference: zelleRef,
        note: notice.memo ? `Zelle memo: ${notice.memo}` : '',
        recordedBy,
        // The operator tapped Apply: the invoice-issued closeout writes them
        // up as the actor of the visit transition (GitHub r3 P2 #4127).
        recordedByTechnicianId: req.technicianId || null,
        sendReceipt: true,
        via: 'both',
        // Atomic with the paid flip: the exact-cent check above is advisory
        // (dropdown truth); the fence under the invoice lock is what
        // guarantees the ledger records the notice's amount or nothing.
        expectedAmountCents: notice.amount_cents,
        // The self-pay check above is likewise pre-lock: re-run on the
        // locked invoice so a payer assigned meanwhile refuses.
        requireSelfPay: true,
        // The OPERATOR tapped Apply: the receipt is operator-initiated,
        // exactly like Add payment (automated stays false). Pre-lock and
        // under the invoice lock (FOR UPDATE through the paid flip): our
        // claim must still be ours, and a bank-feed notice's bank row must
        // still hold, FOR SHARE under the lock (`locked`, second call).
        settlementFence: async (conn, locked) => Boolean(await conn('inbound_payment_notices')
          .where({ id, status: 'processing', claim_token: claimToken })
          .forUpdate()
          .first('id'))
          && bankEvidenceHolds(conn, notice, { lock: !!locked }),
      });
    } catch (err) {
      // A statusCode-shaped refusal settled nothing. Anything else may have
      // thrown AFTER the ledger committed — ask the invoice, and never hand a
      // settled notice back to the queue as failed.
      const refusal = [400, 404, 409].includes(err.statusCode);
      // Same fingerprint the reconciler's sweep uses (paid + Zelle + this
      // recorder + this notice's payer reference) — a paid invoice under a
      // shared display name is not proof this Zelle transfer was recorded.
      const { settledInvoiceFor } = require('../services/zelle-notice-reconciler');
      const paid = refusal ? null : await settledInvoiceFor(invoiceId, { recordedBy, reference: zelleRef });
      if (paid) {
        logger.error(`[admin-invoices:payment-notices] ${invoiceId} settled but a later step threw (${err.message}) — closing notice ${id} as applied, receipt unknown`);
        settled = { invoice: paid, receipt: null };
      } else {
        await db('inbound_payment_notices').where({ id, status: 'processing', claim_token: claimToken })
          .update({ status: 'parked', park_reason: 'apply_failed', apply_error: refusal ? err.message : `Settlement outcome uncertain (${err.message}) — check the invoice before applying`, matched_invoice_id: null, applied_by: null, updated_at: db.fn.now() });
        throw err;
      }
    }
    const { invoice, receipt } = settled;
    const closed = await db('inbound_payment_notices').where({ id, status: 'processing', claim_token: claimToken }).update({
      status: 'applied',
      park_reason: null,
      apply_error: null,
      match_method: 'manual',
      matched_invoice_id: invoiceId,
      matched_customer_id: invoice?.customer_id || exact.customer_id,
      applied_at: db.fn.now(),
      applied_by: recordedBy,
      updated_at: db.fn.now(),
    });
    if (!closed) {
      // The ledger committed. Our token still on the row = the sweep parked
      // our claim during a slow settlement → force the row to match the
      // ledger. A different token = someone reclaimed the notice → leave
      // their claim alone and surface it.
      const current = await db('inbound_payment_notices').where({ id }).first('claim_token', 'status');
      if (current && current.claim_token === claimToken) {
        logger.error(`[admin-invoices:payment-notices] notice ${id} was ${current.status} after ${invoiceId} settled — forcing applied to match the ledger`);
        await db('inbound_payment_notices').where({ id, claim_token: claimToken }).update({
          status: 'applied', park_reason: null, apply_error: null, match_method: 'manual', matched_invoice_id: invoiceId,
          matched_customer_id: invoice?.customer_id || exact.customer_id, applied_at: db.fn.now(), applied_by: recordedBy, updated_at: db.fn.now(),
        });
      } else {
        logger.error(`[admin-invoices:payment-notices] notice ${id} was RECLAIMED (${current?.status || 'gone'}) before ${invoiceId}'s settlement closed — leaving the new claim alone`);
        await require('../services/notification-service').notifyAdmin('payment', 'Zelle payment needs review',
          `${notice.payer_name || 'Unknown payer'} · $${(notice.amount_cents / 100).toFixed(2)} settled ${invoice?.invoice_number || invoiceId} AFTER the notice was reclaimed — verify it was not applied to a second invoice`,
          { link: '/admin/invoices', dedupeKey: `zelle-notice:${id}:late`, metadata: { noticeId: id }, bellDefault: true })
          .catch((e) => logger.warn(`[admin-invoices:payment-notices] owner notification failed: ${e.message}`));
      }
    }
    // A bank-feed notice has no email row to stamp.
    if (notice.email_id) {
      await db('emails').where({ id: notice.email_id }).update({ auto_action: `zelle_notice_applied:${invoice?.invoice_number || exact.invoice_number}`, updated_at: new Date() })
        .catch((err) => logger.warn(`[admin-invoices:payment-notices] auto_action stamp failed: ${err.message}`));
    }
    await closeZelleNoticeAlert(id, 'zelle notice applied', `Recorded on ${invoice?.invoice_number || exact.invoice_number}`);
    res.json({ ok: true, invoice, receipt });
  } catch (err) {
    if ([400, 404, 409].includes(err.statusCode)) {
      return res.status(err.statusCode).json({
        error: err.message,
        ...(err.currentStatus !== undefined ? { current_status: err.currentStatus } : {}),
      });
    }
    logger.error(`[admin-invoices] payment-notice apply failed: ${err.message}`);
    next(err);
  }
});

router.post('/payment-notices/:id/ignore', requireAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    const changed = await db('inbound_payment_notices')
      .where({ id, status: 'parked' })
      .update({ status: 'ignored', updated_at: db.fn.now() });
    if (!changed) {
      const notice = await db('inbound_payment_notices').where({ id }).first('status');
      if (!notice) return res.status(404).json({ error: 'Payment notice not found' });
      return res.status(409).json({ error: `Payment notice is ${notice.status}, not parked`, status: notice.status });
    }
    await closeZelleNoticeAlert(id, 'zelle notice ignored', 'Ignored on the Invoices page');
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.get('/:id/recipients', requireAdmin, async (req, res, next) => {
  try {
    const recipients = await getInvoiceDeliveryRecipients(req.params.id);
    if (!recipients) return res.status(404).json({ error: 'Invoice not found' });
    res.json(recipients);
  } catch (err) { next(err); }
});

const { sanitizeTechInvoicePayload } = require('../services/tech-response-filter');

// Explicit field-checkout allowlist for technician single-invoice reads so
// permanent public bearer tokens, itemized subtotal/tax/total/amount_paid,
// third-party payer snapshots (AP email / address), annual-prepay plan pricing,
// saved card metadata, discounts, credits, and office notes can never leak.
function techSafeInvoicePayload(invoice) {
  return sanitizeTechInvoicePayload(invoice);
}

// What a technician may read with GET /:id (technician visibility audit A10,
// 2026-11-04): an invoice bound to one of its own visits TODAY (ET), or the
// prepay invoice of an annual prepay term for a customer it serves (the
// prepay switch mints that invoice with no visit link, then re-reads it after
// tender). Not the customer's other invoices. Admins read any invoice.
async function technicianMayReadInvoice(req, invoice) {
  if (!isTechnicianRequest(req)) return true;
  if (invoice.scheduled_service_id) {
    const visit = await technicianCurrentVisitFilter(
      req,
      db('scheduled_services')
        .where({ 'scheduled_services.id': invoice.scheduled_service_id, customer_id: invoice.customer_id })
        .where('scheduled_services.scheduled_date', etDateString()),
    ).first('scheduled_services.id');
    return !!visit;
  }
  const prepayTerm = await db('annual_prepay_terms').where({ prepay_invoice_id: invoice.id }).first('id');
  return !!prepayTerm && technicianServicesCustomer(req, invoice.customer_id);
}

// GET /:id — single invoice with full details. The router's GET exemption
// above lets a technician token reach this handler for their own tap-to-pay
// checkout (PrepaySwitchSheet / AnnualPrepayLauncher re-reading after
// tender) — so a technician request is scoped here by
// technicianMayReadInvoice and stripped of bearer tokens & office-only
// billing fields via techSafeInvoicePayload. Admin requests are unscoped.
router.get('/:id', async (req, res, next) => {
  try {
    const invoice = await InvoiceService.getById(req.params.id);
    if (!invoice) return res.status(404).json({ error: 'Not found' });
    if (!(await technicianMayReadInvoice(req, invoice))) {
      return res.status(404).json({ error: 'Not found' });
    }
    // A technician is authorised per customer by an assignment at ONE
    // property: a multi-property invoice's frozen line addresses would name
    // the customer's other homes, so they are dropped (money fields kept),
    // like accountProperties on the technician Customer 360 payload.
    if (isTechnicianRequest(req)) {
      // The visit payment sheet shows Card on File to a technician only when
      // this invoice is one it may charge (GATE_TECH_CARD_ON_FILE), judged on
      // the stored lines before techSafeInvoicePayload omits line_items.
      invoice.tech_card_on_file = techCardOnFileLive() && await technicianMayChargeCardOnFile(req, invoice);
      return res.json(techSafeInvoicePayload(invoice));
    }
    // Coverage-service suggestion for the annual-prepay modal (real recurring
    // service, not the invoice title). Modal-only; safe to attach for admin GETs.
    invoice.suggested_coverage = await suggestCoverageServiceType(invoice.customer_id);
    res.json(invoice);
  } catch (err) { next(err); }
});

// GET /:id/zelle — what the visit's Zelle screen shows: who to pay, how much, and the invoice number. Read-only. When it may be offered:
// services/visit-zelle.js.
router.get('/:id/zelle', billingAccess(customerOfInvoice), async (req, res) => {
  try {
    // The customer the guard checked: an invoice moved to someone else since is refused, not answered for its new owner.
    const customerId = req.billingCustomerId || await customerOfInvoice(req);
    if (!customerId) return res.status(404).json({ error: 'Not found' });
    return res.json(await require('../services/visit-zelle').visitZelle({ customerId, invoiceId: req.params.id }));
  } catch (err) {
    logger.warn(`[admin-invoices] Zelle check failed for invoice ${req.params.id}: ${err.message}`);
    return res.status(503).json({ error: 'Zelle could not be checked.' });
  }
});

// GET /:id/attachments — list invoice-level files
router.get('/:id/attachments', async (req, res, next) => {
  try {
    const invoice = await db('invoices').where({ id: req.params.id }).first('id');
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const attachments = await InvoiceAttachments.list(req.params.id);
    res.json({ attachments });
  } catch (err) { next(err); }
});

// POST /:id/attachments — upload up to 10 files / 25 MB total per invoice
router.post('/:id/attachments', requireAdmin, attachmentUpload.array('attachments', InvoiceAttachments.MAX_ATTACHMENT_COUNT), normalizeAttachmentUploadError, async (req, res, next) => {
  try {
    const invoice = await db('invoices').where({ id: req.params.id }).first();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const attachments = await InvoiceAttachments.upload(invoice, req.files || [], {
      uploadedByTechId: req.technicianId || null,
    });
    await db('activity_log').insert({
      customer_id: invoice.customer_id,
      action: 'invoice_attachment_uploaded',
      description: `Attached ${attachments.length} file${attachments.length === 1 ? '' : 's'} to invoice ${invoice.invoice_number}`,
    }).catch((err) => logger.warn(`[admin-invoices] attachment activity_log insert failed: ${err.message}`));
    res.status(201).json({ attachments });
  } catch (err) { next(err); }
});

// GET /:id/attachments/:attachmentId/url — signed S3 URL for admin preview/download
router.get('/:id/attachments/:attachmentId/url', async (req, res, next) => {
  try {
    const attachment = await InvoiceAttachments.getForInvoice(req.params.id, req.params.attachmentId);
    if (!attachment) return res.status(404).json({ error: 'Attachment not found' });
    const url = await InvoiceAttachments.signedViewUrl(attachment);
    res.json({ url });
  } catch (err) { next(err); }
});

// DELETE /:id/attachments/:attachmentId — remove invoice attachment
router.delete('/:id/attachments/:attachmentId', requireAdmin, async (req, res, next) => {
  try {
    const invoice = await db('invoices').where({ id: req.params.id }).first();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const removed = await InvoiceAttachments.remove(req.params.id, req.params.attachmentId);
    await db('activity_log').insert({
      customer_id: invoice.customer_id,
      action: 'invoice_attachment_deleted',
      description: `Removed ${removed.file_name} from invoice ${invoice.invoice_number}`,
    }).catch((err) => logger.warn(`[admin-invoices] attachment delete activity_log insert failed: ${err.message}`));
    res.json({ ok: true });
  } catch (err) { next(err); }
});


// POST / — create invoice manually
// Named so the Intelligence Bar's create_invoice card (createInvoiceFromBar, below) runs this very handler.
function shouldReconcileSetupFeeAfterCreate(stampedEstimateId, ibApproved) {
  return Boolean(stampedEstimateId) && ibApproved?.deferSetupFeeReconcile !== true;
}

async function runIbPostCreateHook(trx, ibApproved, created) {
  if (typeof ibApproved?.callerPostCreate === 'function') {
    await ibApproved.callerPostCreate(trx, created);
  }
}

const invoiceCreateHandler = async (req, res, next) => {
  try {
    // req.ibApprovedCreate is set only by createInvoiceFromBar (never an HTTP field): the scope the card was approved under
    // (the total, the customer, the visit link, the invoices on the visit, who pays). The create then runs in one transaction,
    // re-checks that scope under the mint lock before it mints, and rolls back if it or the computed total differs. The page's
    // path is unchanged.
    const ibApproved = req.ibApprovedCreate;
    const ibExpectedTotalCents = ibApproved?.expectedTotalCents;
    const { customerId, serviceRecordId, title, lineItems, notes, emailMessage, dueDate, taxRate, discountIds, serviceDate, expected_discount_stacking: expectedDiscountStacking } = req.body;
    if (!customerId) return res.status(400).json({ error: 'customerId required' });
    if (!lineItems?.length) return res.status(400).json({ error: 'lineItems required' });
    if (serviceDate && !/^\d{4}-\d{2}-\d{2}$/.test(String(serviceDate))) {
      return res.status(400).json({ error: 'serviceDate must be YYYY-MM-DD' });
    }

    // Serialize LINKED manual creates under the shared mint lock (owner
    // ruling 2026-08-25, Codex #3476): an invoice attached to a scheduled
    // visit must not commit between a completion-alert transaction's
    // coverage scans and its instruction write. Unlinked creates keep the
    // untransacted best-effort path (see InvoiceService.create's accrual
    // comment for why every create is not blanket-wrapped).
    let linkedScheduledServiceId = null;
    if (serviceRecordId) {
      // FAIL CLOSED (Codex P0): a lookup error must not silently take the
      // unlinked/unlocked path — only a successful read proving no
      // scheduled visit may skip the mint lock. The error propagates and
      // the operator retries.
      const srLink = await db('service_records')
        .where({ id: serviceRecordId })
        .first('scheduled_service_id');
      linkedScheduledServiceId = srLink?.scheduled_service_id || null;
    }
    // A STAMPED manual invoice ("accepted estimate #<id>" in notes — the
    // exact linkage the setup-fee alert instructs) serializes on the
    // alert's own dedupe advisory lock, so it can never commit between
    // the alert transaction's coverage scans and its instruction write,
    // and it retires the alert immediately after creation (Codex P0).
    const stampedEstimateId = require('../services/setup-fee-alert-reconcile').acceptedEstimateIdFromNotes(notes);
    const createArgs = {
      customerId,
      serviceRecordId,
      // Persist the visit link too (Codex P0): reconciliation credits an
      // invoice to a SECONDARY parked visit only via scheduled_service_id.
      ...(linkedScheduledServiceId ? { scheduledServiceId: linkedScheduledServiceId } : {}),
      title, lineItems, notes, emailMessage, dueDate, taxRate, discountIds, serviceDate,
      ...(expectedDiscountStacking !== undefined ? { expectedDiscountStacking } : {}),
    };
    const invoice = (linkedScheduledServiceId || stampedEstimateId || ibExpectedTotalCents !== undefined)
      ? await db.transaction(async (trx) => {
        if (linkedScheduledServiceId) {
          const { acquireScheduledInvoiceMintLock } = require('../services/scheduled-invoice-mint');
          await acquireScheduledInvoiceMintLock(trx, linkedScheduledServiceId);
        }
        if (stampedEstimateId) {
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`unminted_setup_fee_manual_billing:${stampedEstimateId}`]);
        }
        if (ibApproved) await require('../services/intelligence-bar/create-invoice-tools').recheckApprovedScope(trx, ibApproved);
        const created = await InvoiceService.create({ ...createArgs, database: trx });
        if (ibExpectedTotalCents !== undefined && Math.round((Number(created.total) || 0) * 100) !== ibExpectedTotalCents) {
          throw Object.assign(new Error('The invoice total differs from the one the card showed, so nothing was created.'),
            { isOperational: true, statusCode: 409, code: 'IB_TOTAL_MISMATCH' });
        }
        if (ibApproved) require('../services/intelligence-bar/create-invoice-tools').assertCreatedBillTo(created, ibApproved);
        await runIbPostCreateHook(trx, ibApproved, created);
        return created;
      })
      : await InvoiceService.create(createArgs);
    if (shouldReconcileSetupFeeAfterCreate(stampedEstimateId, ibApproved)) {
      // Post-commit retirement: the new coverage rewrites/resolves the
      // parked alert now, not on the next completion. Best-effort — the
      // invoice exists either way, and completion reconciles again.
      await require('../services/setup-fee-alert-reconcile')
        .reconcileSetupFeeAlert({
          customerId: invoice.customer_id,
          sourceEstimateId: stampedEstimateId,
          actorLabel: ` manual-invoice ${invoice.id}:`,
        })
        .catch((err) => logger.error(`[admin-invoices] setup-fee alert reconcile failed after manual invoice ${invoice.id}: ${err.message}`));
    }

    const domain = publicPortalUrl();
    const payUrl = await shortenOrPassthrough(`${domain}/pay/${invoice.token}`, {
      kind: 'invoice', entityType: 'invoices', entityId: invoice.id, customerId: invoice.customer_id,
      codePrefix: invoiceShortCodePrefix(invoice),
    });
    res.status(201).json({
      ...invoice,
      payUrl,
    });
  } catch (err) {
    if (err?.isOperational && err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    next(err);
  }
};
router.post('/', requireAdmin, invoiceCreateHandler);

// POST /from-service — create from service record (convenience)
// Named so the Intelligence Bar's create_invoice card (createInvoiceFromServiceFromBar, below) runs this very handler.
const invoiceFromServiceHandler = async (req, res, next) => {
  try {
    // req.ibApprovedCreate is set only by the bar's shim (never an HTTP field): the scope the card was approved under. The
    // bar's create re-checks it under the visit's mint lock before minting, refuses to consume an estimate deposit
    // (refuseDepositCredit) and rolls back if the total differs from the card's.
    const ibApproved = req.ibApprovedCreate;
    const { serviceRecordId, amount, description, taxRate } = req.body;
    if (!serviceRecordId) return res.status(400).json({ error: 'serviceRecordId required' });
    if (!amount) return res.status(400).json({ error: 'amount required' });

    const mint = (database) => InvoiceService.createFromService(serviceRecordId, {
      amount: parseFloat(amount), description, taxRate,
      ...(ibApproved ? { refuseDepositCredit: true, ...(ibApproved.payerDueDate ? { dueDate: ibApproved.payerDueDate } : {}) } : {}),
      ...(database ? { database } : {}),
    });
    const invoice = ibApproved
      ? await db.transaction(async (trx) => {
        await require('../services/intelligence-bar/create-invoice-tools').recheckApprovedScope(trx, ibApproved);
        const created = await mint(trx);
        if (Math.round((Number(created.total) || 0) * 100) !== ibApproved.expectedTotalCents) {
          throw Object.assign(new Error('The invoice total differs from the one the card showed, so nothing was created.'),
            { isOperational: true, statusCode: 409, code: 'IB_TOTAL_MISMATCH' });
        }
        require('../services/intelligence-bar/create-invoice-tools').assertCreatedBillTo(created, ibApproved);
        return created;
      })
      : await mint();
    // Coverage-creating transition (PR #3476): a linked from-service
    // invoice may satisfy a parked setup-fee alert — retire it now, not
    // on the daily sweep. Post-commit, best-effort.
    await require('../services/setup-fee-alert-reconcile')
      .reconcileSetupFeeAlertForInvoice(invoice)
      .catch((err) => logger.error(`[admin-invoices] setup-fee alert reconcile failed after from-service invoice ${invoice?.id}: ${err.message}`));

    const domain = publicPortalUrl();
    const payUrl = await shortenOrPassthrough(`${domain}/pay/${invoice.token}`, {
      kind: 'invoice', entityType: 'invoices', entityId: invoice.id, customerId: invoice.customer_id,
      codePrefix: invoiceShortCodePrefix(invoice),
    });
    res.status(201).json({
      ...invoice,
      payUrl,
    });
  } catch (err) {
    if (err?.isOperational && err.statusCode && ['IB_TOTAL_MISMATCH', 'IB_SCOPE_CHANGED'].includes(err.code)) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    next(err);
  }
};
router.post('/from-service', requireAdmin, invoiceFromServiceHandler);

// POST /batch — create identical invoice for multiple customers
// Body: { customerIds: string[], title, lineItems, notes?, dueDate?, taxRate?, sendImmediately?: boolean }
router.post('/batch', requireAdmin, async (req, res, next) => {
  try {
    const { customerIds, title, lineItems, notes, dueDate, taxRate, sendImmediately, batchKey } = req.body || {};
    if (!Array.isArray(customerIds) || customerIds.length === 0) {
      return res.status(400).json({ error: 'customerIds[] required' });
    }
    if (!lineItems?.length) return res.status(400).json({ error: 'lineItems required' });
    if (batchKey !== undefined
      && (typeof batchKey !== 'string' || !batchKey.trim() || batchKey.length > 100)) {
      return res.status(400).json({ error: 'batchKey must be a non-empty string (max 100 chars)' });
    }

    const domain = publicPortalUrl();
    const created = [];
    const failed = [];
    const skipped = [];
    // A 'sending' claim older than this is treated as a crashed worker's
    // stale claim (claimInvoiceForSend stamps updated_at when it takes the
    // claim); a live send finishes in seconds, not minutes.
    const STALE_SEND_CLAIM_MS = 15 * 60 * 1000;
    // Canonical fingerprint of this batch's payload, persisted beside the
    // key on every created row: a keyed duplicate whose fingerprint differs
    // is the SAME key reused with CHANGED terms — a misuse, not a retry.
    // Without this, a changed re-submit silently kept the old invoices for
    // existing customers while minting the new terms for the rest.
    const batchFingerprint = batchKey
      ? require('crypto').createHash('sha256').update(JSON.stringify({
        // The customer set is part of the request's identity: without it,
        // reusing a key with an expanded/changed list would bill (and text)
        // the new customers under the old key. Sorted-unique so ordering
        // never breaks a legitimate retry.
        customerIds: [...new Set(customerIds.map(String))].sort(),
        title, lineItems, notes: notes || null, dueDate: dueDate || null,
        taxRate: taxRate ?? null, sendImmediately: !!sendImmediately,
      })).digest('hex')
      : null;
    // Claim the key ATOMICALLY for the whole batch BEFORE creating anything:
    // the registry PK makes the first request bind the key to its payload,
    // and every later (or concurrent) request with a different payload is
    // refused up front — a per-row check alone lets one key mint invoices
    // with conflicting terms across the customer loop. Same key + same
    // fingerprint proceeds (that IS the retry the key exists for).
    if (batchKey) {
      await db('invoice_batch_keys')
        .insert({ batch_key: batchKey, fingerprint: batchFingerprint })
        .onConflict('batch_key')
        .ignore();
      const registered = await db('invoice_batch_keys')
        .where({ batch_key: batchKey })
        .first('fingerprint');
      if (registered && registered.fingerprint !== batchFingerprint) {
        return res.status(409).json({
          error: 'This batch key was already used with a DIFFERENT payload (title/line items/terms changed). Use a fresh batch key for a new billing run.',
          code: 'BATCH_KEY_PAYLOAD_MISMATCH',
        });
      }
    }

    for (const customerId of customerIds) {
      // Shared disposition for a keyed duplicate, whether it surfaced on the
      // pre-check SELECT (retry) or the 23505 unique-index loss (concurrent
      // race): recover stale 'sending' claims, and complete an UNFINISHED
      // immediate send instead of reporting a skipped "success" while the
      // winning row sits as an unsent draft. Runs the same for both entry
      // points so the concurrent loser can't strand delivery. Declared
      // OUTSIDE the try — the 23505 handler in the catch calls it too.
      const settleKeyedDuplicate = async (existing, reason) => {
        const entry = {
          customerId,
          invoiceId: existing.id,
          invoiceNumber: existing.invoice_number,
          reason,
        };
        // Same key, different payload = a MISUSED key, not a retry: refuse
        // it loudly instead of silently keeping the old invoice's terms for
        // this customer while other customers get the changed terms. A
        // fingerprint-less row (pre-column) can't be compared — treated as
        // a retry, matching the pre-fingerprint behavior.
        if (batchFingerprint && existing.batch_fingerprint
          && existing.batch_fingerprint !== batchFingerprint) {
          failed.push({
            customerId,
            invoiceId: existing.id,
            invoiceNumber: existing.invoice_number,
            error: 'This batch key was already used with a DIFFERENT payload (title/line items/terms changed). Use a fresh batch key for a new billing run.',
          });
          return;
        }
        // A row stuck in 'sending' is either a live concurrent send or a
        // crashed worker's stale claim. Either way this route does NOT touch
        // it: the crashed worker may have delivered before dying, the claim
        // can originate from sent/viewed/overdue resends (so no status here
        // is safe to restore blindly), and stale-claim recovery already has
        // one central owner — processScheduledSends flips >10-min 'sending'
        // rows to 'scheduled' with a recovery note on every cron pass.
        // Report it and let that mechanism run; the operator verifies
        // delivery before any manual resend.
        if (existing.status === 'sending') {
          const claimAgeMs = Date.now() - new Date(existing.updated_at || 0).getTime();
          entry.reason = claimAgeMs > STALE_SEND_CLAIM_MS
            ? 'This invoice has a crashed send claim — automatic recovery will park it for review within minutes; verify whether the customer was texted before resending'
            : 'A send for this invoice is in progress right now — not re-sent';
          skipped.push(entry);
          return;
        }
        // Round-1 Codex P2 (PR #4633): a keyed retry whose row processScheduledSends
        // already parked sits at status 'scheduled' (the park clears
        // scheduled_send_at, not the status), so it would otherwise fall
        // through the draft-only branch below and never reach the
        // stale-claim review hold handling — checked here, BEFORE that
        // branch, so a parked row is always reported held.
        if (isStaleClaimReviewHold(existing)) {
          entry.reason = 'Invoice is parked under a stale-claim review hold (delivery unverified) — not sent; use Resend to confirm and clear it';
          entry.sent = { sent: false, held: true, code: 'stale_claim_review_hold' };
          skipped.push(entry);
          return;
        }
        // Finish an UNFINISHED immediate send: the first attempt may have
        // crashed between insert and delivery (or delivery failed),
        // leaving the row draft — a keyed retry must complete it, not
        // strand it. claimInvoiceForSend inside the send path is the
        // concurrency guard (a send already in flight throws and is
        // reported, never doubled). Non-draft rows were delivered or
        // deliberately moved on — never re-text those.
        if (sendImmediately && existing.status === 'draft') {
          // Round-1 Codex P1 (PR #4633): a keyed retry of create-and-send
          // is a first delivery BY DEFINITION — the batch/create call that
          // minted this row has never delivered it under any other
          // request. Deriving the flag from the row's own stamps (a
          // provider-accept whose finalize crashed leaves sms_sent_at set)
          // used to read the SAME row as an ordinary resend and re-text
          // the customer a second time; unconditionally true lets the
          // already-delivered guard (order-fixed above) catch it instead.
          const firstDeliveryOnly = true;
          try {
            entry.sent = existing.payer_id
              ? await InvoiceService.sendViaSMSAndEmail(existing.id, { firstDeliveryOnly, operatorInitiated: true, holdExempt: 'operator', actorTechnicianId: req.technicianId || null })
              : await InvoiceService.sendViaSMS(existing.id, { firstDeliveryOnly, operatorInitiated: true, holdExempt: 'operator', actorTechnicianId: req.technicianId || null });
            // Codex round-5 audit P1 (#4131 slice 4): converge a RESOLVED
            // held outcome onto the SAME { held: true } shape the thrown
            // form already reports below — the shared classifier again.
            const resolvedOutcome = resolvedSendOutcome(entry.sent);
            if (resolvedOutcome?.type === 'held') {
              entry.reason = resolvedOutcome.reason;
              entry.sent = { sent: false, held: true, code: resolvedOutcome.code };
            }
            // Codex round-9 audit P2 (#4131 slice 4) follow-up: the SAME
            // RESOLVED completed-terminal-void convergence /batch/send and
            // /:id/send already carry — a keyed retry hitting this code
            // must not report a completed, correct void as a batch
            // failure via the raw ok:false shape below.
            if (resolvedOutcome?.type === 'noop') {
              entry.sent = { sent: false, ok: true, code: resolvedOutcome.code,
                already_delivered: resolvedOutcome.already_delivered, queued_delivery: resolvedOutcome.queued_delivery,
                in_progress: resolvedOutcome.in_progress, settled_zero_due: resolvedOutcome.settled_zero_due,
                voided: resolvedOutcome.voided };
            }
          } catch (sendErr) {
            const outcome = firstDeliveryOutcome(sendErr, firstDeliveryOnly);
            if (outcome?.type === 'held') {
              entry.reason = outcome.reason;
              entry.sent = { sent: false, held: true, code: outcome.code };
              skipped.push(entry);
              return;
            }
            if (outcome?.type === 'noop') {
              entry.sent = { sent: false, ok: true, code: outcome.code,
                already_delivered: outcome.already_delivered, queued_delivery: outcome.queued_delivery,
                in_progress: outcome.in_progress, settled_zero_due: outcome.settled_zero_due };
              skipped.push(entry);
              return;
            }
            logger.error(`[admin-invoices:batch] retry send failed for ${existing.id}: ${sendErr.message}`);
            entry.sent = { sent: false, error: sendErr.message };
          }
        }
        skipped.push(entry);
      };
      try {
        // Idempotent retry: this loop has no transaction across customers, so
        // retrying a keyed request after a partial-failure response must not
        // re-create rows that already landed (and re-text them when
        // sendImmediately is set). The key is persisted on invoices.batch_key
        // — this SELECT is the fast path, and the partial unique index
        // (customer_id, batch_key) settles the concurrent case atomically in
        // the 23505 handler below. Unkeyed requests keep the old behavior —
        // deliberate repeat billing stays possible.
        if (batchKey) {
          const existing = await db('invoices')
            .where({ customer_id: customerId, batch_key: batchKey })
            .first('id', 'invoice_number', 'status', 'payer_id', 'updated_at', 'batch_fingerprint', 'sent_at', 'sms_sent_at', 'email_sent_at', 'scheduled_send_at', 'scheduled_send_error');
          if (existing) {
            await settleKeyedDuplicate(existing,
              'This batch key already created an invoice for this customer (retry detected)');
            continue;
          }
        }
        const invoice = await InvoiceService.create({
          customerId, title, lineItems, notes, dueDate, taxRate,
          batchKey: batchKey || null,
          batchFingerprint,
        });
        let sendResult = null;
        if (sendImmediately) {
          try {
            // Third-party Bill-To: a payer-billed invoice can't be delivered by
            // the homeowner SMS (sendViaSMS short-circuits to payer_billed and
            // never finalizes). Route it through the email-capable path so the
            // payer AP inbox receives it and the invoice is finalized; self-pay
            // invoices keep the existing SMS-only immediate send. Freshly
            // created here — always a first delivery.
            sendResult = invoice.payer_id
              ? await InvoiceService.sendViaSMSAndEmail(invoice.id, { firstDeliveryOnly: true, operatorInitiated: true, holdExempt: 'operator', actorTechnicianId: req.technicianId || null })
              : await InvoiceService.sendViaSMS(invoice.id, { firstDeliveryOnly: true, operatorInitiated: true, holdExempt: 'operator', actorTechnicianId: req.technicianId || null });
            // Codex round-5 audit P1 (#4131 slice 4): converge a RESOLVED
            // held outcome onto the SAME { held: true } shape the thrown
            // form below already reports — the shared classifier again.
            const resolvedOutcome = resolvedSendOutcome(sendResult);
            if (resolvedOutcome?.type === 'held') {
              sendResult = { sent: false, held: true, code: resolvedOutcome.code };
            }
            // Same RESOLVED completed-terminal-void convergence as the
            // keyed-retry branch above — a fresh create+send hitting this
            // code must not report a completed, correct void as a batch
            // failure via the raw ok:false shape below.
            if (resolvedOutcome?.type === 'noop') {
              sendResult = { sent: false, ok: true, code: resolvedOutcome.code,
                already_delivered: resolvedOutcome.already_delivered, queued_delivery: resolvedOutcome.queued_delivery,
                in_progress: resolvedOutcome.in_progress, settled_zero_due: resolvedOutcome.settled_zero_due,
                voided: resolvedOutcome.voided };
            }
          } catch (sendErr) {
            const outcome = firstDeliveryOutcome(sendErr, true);
            if (outcome?.type === 'held') {
              sendResult = { sent: false, held: true, code: outcome.code };
            } else if (outcome?.type === 'noop') {
              sendResult = { sent: false, ok: true, code: outcome.code,
                already_delivered: outcome.already_delivered, queued_delivery: outcome.queued_delivery,
                in_progress: outcome.in_progress, settled_zero_due: outcome.settled_zero_due };
            } else {
              logger.error(`[admin-invoices:batch] send failed for ${invoice.id}: ${sendErr.message}`);
              sendResult = { sent: false, error: sendErr.message };
            }
          }
        }
        created.push({
          customerId,
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoice_number,
          total: invoice.total,
          payUrl: await shortenOrPassthrough(`${domain}/pay/${invoice.token}`, {
            kind: 'invoice', entityType: 'invoices', entityId: invoice.id, customerId,
            codePrefix: invoiceShortCodePrefix(invoice),
          }),
          sent: sendResult,
        });
      } catch (err) {
        // Concurrent keyed retries can both pass the pre-check SELECT; the
        // partial unique index (customer_id, batch_key) makes the second
        // insert lose — the invoice exists, so report it skipped, not failed.
        if (batchKey && err?.code === '23505'
          && `${err.constraint || ''} ${err.detail || ''}`.includes('batch_key')) {
          // The winner of the concurrent race may have committed its insert
          // and then died BEFORE delivering (crash between insert and send)
          // — a skipped result with failed_count 0 would then read as
          // "batch complete" while the invoice sits as an unsent draft.
          // Load the winning row's status and run the same recovery as the
          // pre-check branch: finish a draft immediate-send, release a
          // stale claim, leave live sends alone.
          const winner = await db('invoices')
            .where({ customer_id: customerId, batch_key: batchKey })
            .first('id', 'invoice_number', 'status', 'payer_id', 'updated_at', 'batch_fingerprint', 'sent_at', 'sms_sent_at', 'email_sent_at', 'scheduled_send_at', 'scheduled_send_error');
          if (winner) {
            await settleKeyedDuplicate(winner,
              'This batch key already created an invoice for this customer (concurrent retry)');
          } else {
            skipped.push({
              customerId,
              invoiceId: null,
              invoiceNumber: null,
              reason: 'This batch key already created an invoice for this customer (concurrent retry)',
            });
          }
          continue;
        }
        logger.error(`[admin-invoices:batch] create failed for ${customerId}: ${err.message}`);
        failed.push({ customerId, error: err.message });
      }
    }

    res.json({
      total: customerIds.length,
      created_count: created.length,
      failed_count: failed.length,
      skipped_count: skipped.length,
      created,
      failed,
      skipped,
    });
  } catch (err) { next(err); }
});

// One tap never messages more customers than this, for invoices or receipts.
const BATCH_SEND_MAX = 25;

// POST /batch/send — send multiple existing invoices via SMS + email
// Body: { invoiceIds: string[], resendIds?: string[] }, at most BATCH_SEND_MAX.
// resendIds: the picked rows the operator confirmed will go out AGAIN. Every other row is a first delivery only, so a
// list left open on a phone never repeats what another sender delivered since.
router.post('/batch/send', requireAdmin, async (req, res, next) => {
  try {
    const { invoiceIds, resendIds } = req.body || {};
    const confirmedResends = new Set(resendIds || []);
    if (!Array.isArray(invoiceIds) || invoiceIds.length === 0) {
      return res.status(400).json({ error: 'invoiceIds[] required' });
    }
    if (invoiceIds.length > BATCH_SEND_MAX) {
      return res.status(400).json({ error: `Send at most ${BATCH_SEND_MAX} invoices at a time` });
    }

    const sent = [];
    // A resolved zero-due settlement (the common pre-claim path) is a
    // genuine no-send success — nothing was texted or emailed, so counting
    // it as "sent" with both channels false reads as a mystery failure
    // (Codex round-3 P2 #4131). Counted and reported separately.
    const settled = [];
    const failed = [];
    const held = [];
    const skipped = [];

    for (const invoiceId of new Set(invoiceIds)) {
      // Shared with the catch below: a conflict on a confirmed resend must still fail the batch entry.
      const firstDeliveryOnly = !confirmedResends.has(invoiceId);
      try {
        const result = await InvoiceService.sendViaSMSAndEmail(invoiceId, { firstDeliveryOnly, operatorInitiated: true, holdExempt: 'operator', actorTechnicianId: req.technicianId || null });
        if (result.ok && (result.settled_zero_due || result.covered_by_credit)) {
          // covered_by_credit is the chokepoint's sibling settled flag
          // (credit consumed, nothing sent): bucketing it as "sent" with
          // both channels false is the same mystery-success read this
          // route already avoids for settled_zero_due (round-8 audit P1).
          settled.push({ invoiceId, code: result.settled_zero_due ? 'settled_zero_due' : 'covered_by_credit' });
        } else if (result.ok) {
          sent.push({
            invoiceId,
            channels: { sms: Boolean(result.sms?.ok), email: Boolean(result.email?.ok) },
            already_delivered: Boolean(result.already_delivered),
            queued_delivery: Boolean(result.queued_delivery),
          });
        } else {
          // Codex round-5 audit P1 (#4131 slice 4): a RESOLVED
          // deposit_settlement_pending (the chokepoint's settlement
          // refusal) used to fall straight into the generic failure below
          // — a held-for-now retryable state reported as a batch failure.
          // Same held treatment as the thrown form, and as /:id/send's
          // 409, via the shared classifier.
          const resolvedOutcome = resolvedSendOutcome(result);
          if (resolvedOutcome?.type === 'held') {
            held.push({ invoiceId, code: resolvedOutcome.code, reason: resolvedOutcome.reason });
            continue;
          }
          // Codex round-9 audit P2 (#4131 slice 4): a RESOLVED completed
          // terminal void (INVOICE_VISIT_TERMINAL) is the same no-op
          // success the thrown-form catch below already files as
          // `settled` — before this it fell straight into the generic
          // failure just below, counting a completed void as a batch
          // failure with nothing left for an operator to fix.
          if (resolvedOutcome?.type === 'noop') {
            settled.push({ invoiceId, code: resolvedOutcome.code });
            continue;
          }
          const error = [result.sms?.error && `sms: ${result.sms.error}`, result.email?.error && `email: ${result.email.error}`]
            .filter(Boolean)
            .join(' | ') || 'no channel succeeded';
          logger.error(`[admin-invoices:batch-send] ${invoiceId}: ${error}`);
          failed.push({ invoiceId, error });
        }
      } catch (err) {
        const outcome = firstDeliveryOutcome(err, firstDeliveryOnly);
        // Held, not a batch failure or a send — nothing was attempted; an
        // operator's own explicit Resend is the way off the hold.
        if (outcome?.type === 'held') {
          held.push({ invoiceId, code: outcome.code, reason: outcome.reason });
          continue;
        }
        // A first delivery finding the invoice already owned by another
        // live delivery is a no-op, not a batch failure — same
        // treatment as /:id/send (round-6 P1 #4131). An explicit resend
        // hitting the same code is a real conflict — falls through to
        // failed below, matching /:id/send's non-first-delivery path.
        if (outcome?.type === 'noop') {
          // Voided: its visit never ran. Skipped: another sender delivered it, has it queued or is sending it now.
          (outcome.voided ? settled : skipped).push({ invoiceId, code: outcome.code });
          continue;
        }
        logger.error(`[admin-invoices:batch-send] ${invoiceId}: ${err.message}`);
        failed.push({ invoiceId, error: err.message });
      }
    }

    res.json({
      total: invoiceIds.length,
      sent_count: sent.length,
      settled_count: settled.length,
      failed_count: failed.length,
      held_count: held.length,
      skipped_count: skipped.length,
      sent,
      settled,
      failed,
      held,
      skipped,
    });
  } catch (err) { next(err); }
});

// Why the batch leaves a receipt out, by what the receipt claim answered.
const RECEIPT_SKIP_REASONS = {
  notPaid: 'invoice_not_paid',
  inFlight: 'receipt_delivery_in_flight',
  alreadySent: 'receipt_already_sent',
  mayHaveArrived: 'receipt_may_have_arrived',
};
const receiptSkipReason = (claim) => RECEIPT_SKIP_REASONS[Object.keys(RECEIPT_SKIP_REASONS).find((key) => claim[key])];

// One receipt of the batch, by email and by text, under its claim. `unsure`: a provider did not answer, so that leg may have
// arrived. The automatic job is then held instead of handed back, and no later batch repeats the receipt.
async function sendBatchReceipt(invoiceId, claim, technicianId) {
  const { sendReceiptEmail } = require('../services/invoice-email');
  const { recordOperatorReceiptDelivered, releaseOperatorReceiptClaim } = require('../services/receipt-delivery-queue');
  const { smsDelivery } = require('../services/invoice-receipt-resend');
  const { closeOutVisitForIssuedInvoice } = require('../services/invoice-issued-closeout');
  const out = { emailOk: false, smsOk: false, unsure: false, errs: [] };
  let emailRes = null;
  try {
    // The same paid-closeout retry as the single resend below (GitHub r7
    // P2 #4127): a payment-triggered closeout that committed but left its
    // post-commit work pending is finished here too, ahead of both legs.
    // GATE_REPORT_AFTER_PAY: like the single resend, it records no hold.
    await closeOutVisitForIssuedInvoice({ invoiceId, trigger: 'paid', actorTechnicianId: technicianId, recordHold: false });

    emailRes = (await sendReceiptEmail(invoiceId).catch((err) => ({ ok: false, error: err.message }))) || null;
    out.emailOk = emailRes?.ok === true;
    if (out.emailOk) await recordOperatorReceiptDelivered(claim, 'email');
    else if (emailRes?.error) out.errs.push(`email: ${emailRes.error}`);

    // The batch path pairs every SMS with the sendReceiptEmail attempt
    // above — declare the sidecar so email-only customers skip the text.
    // operatorInitiated: the admin confirmed "Send N receipts via
    // SMS + email?" for these specific invoices, same as the single
    // manual-resend routes below — without it an after-hours batch
    // holds the SMS leg, the email success stamps receipt_sent_at,
    // and the chosen text is dropped for good.
    let thrown = null;
    const sms = await InvoiceService.sendReceipt(invoiceId, { hasEmailLeg: true, operatorInitiated: true })
      .catch((err) => { thrown = err; return { sent: false, reason: err.message }; });
    // Judged by the provider's answer: a text it accepted is sent, even when the bookkeeping after it failed.
    const text = smsDelivery(sms, thrown);
    out.smsOk = text === 'sent';
    if (out.smsOk) await recordOperatorReceiptDelivered(claim, 'sms');
    else out.errs.push(`sms: ${sms?.reason || sms?.code || 'not-sent'}`);
    out.unsure = emailRes?.deliveryOutcome === 'uncertain' || text === 'unknown';

    if (out.emailOk || out.smsOk) await db('invoices').where({ id: invoiceId }).update({ receipt_sent_at: db.fn.now() });
  } finally {
    await releaseOperatorReceiptClaim(claim, {
      emailDelivered: out.emailOk, smsDelivered: out.smsOk, smsResult: { sent: out.smsOk }, emailResult: emailRes, holdForReconciliation: out.unsure,
    });
  }
  return out;
}

// POST /batch/send-receipts — first receipts for multiple paid invoices.
// Same shape as /batch/send but gated to status='paid' (skipped otherwise)
// and capped at BATCH_SEND_MAX to prevent accidental mass-sends from
// the Needs-receipt filter. That list offers only receipts nobody has sent,
// so one that went out since it loaded is skipped. Each invoice goes through
// the same email + SMS pipeline as /:id/send-receipt.
router.post('/batch/send-receipts', requireAdmin, async (req, res, next) => {
  try {
    const { invoiceIds } = req.body || {};
    if (!Array.isArray(invoiceIds) || invoiceIds.length === 0) {
      return res.status(400).json({ error: 'invoiceIds[] required' });
    }
    if (invoiceIds.length > BATCH_SEND_MAX) {
      return res.status(400).json({ error: `Send at most ${BATCH_SEND_MAX} receipts at a time` });
    }

    const { claimReceiptJobForOperatorSend } = require('../services/receipt-delivery-queue');
    const sent = [];
    const failed = [];
    const skipped = [];

    for (const invoiceId of new Set(invoiceIds)) {
      const invoice = await db('invoices').where({ id: invoiceId }).first();
      if (!invoice) {
        failed.push({ invoiceId, error: 'not found' });
        continue;
      }
      if (invoice.status !== 'paid') {
        skipped.push({ invoiceId, reason: `status=${invoice.status}` });
        continue;
      }

      // The single resend's queued-job claim, taken before the closeout so a queued receipt cannot deliver during it.
      let claim;
      try {
        // requirePaid: the status read above can be overtaken by an Undo of the payment; the claim re-reads it under the claim lock.
        claim = await claimReceiptJobForOperatorSend(invoiceId, { sawUnsent: true, requirePaid: true });
      } catch (err) {
        failed.push({ invoiceId, error: `receipt claim failed: ${err.message}` });
        continue;
      }
      if (receiptSkipReason(claim)) {
        skipped.push({ invoiceId, reason: receiptSkipReason(claim) });
        continue;
      }

      const { emailOk, smsOk, unsure, errs } = await sendBatchReceipt(invoiceId, claim, req.technicianId || null);

      if (emailOk || smsOk) {
        await db('activity_log').insert({
          customer_id: invoice.customer_id,
          action: 'invoice_receipt_sent',
          description: `Receipt sent for invoice ${invoice.invoice_number}`
            + ` (${[emailOk && 'email', smsOk && 'sms'].filter(Boolean).join(' + ')})`
            + ' — batch',
        }).catch((err) => logger.warn(`[admin-invoices:batch-send-receipts] activity_log insert failed: ${err.message}`));
        sent.push({ invoiceId, channels: { email: emailOk, sms: smsOk } });
      } else {
        logger.error(`[admin-invoices:batch-send-receipts] ${invoiceId}: ${errs.join(' | ')}`);
        failed.push({ invoiceId, error: errs.join(' | ') || 'no channel succeeded', ...(unsure && { reason: RECEIPT_SKIP_REASONS.mayHaveArrived }) });
      }
    }

    res.json({
      total: invoiceIds.length,
      sent_count: sent.length,
      failed_count: failed.length,
      skipped_count: skipped.length,
      sent,
      failed,
      skipped,
    });
  } catch (err) { next(err); }
});

// PUT /:id — update invoice
// Named so the Intelligence Bar's edit_invoice card (editInvoiceFromBar, below) runs this very handler.
async function releaseChemicalReviewHoldById(invoiceId) {
  return db.transaction(async (trx) => {
    const locked = await trx('invoices').where({ id: invoiceId }).forUpdate().first();
    if (!locked) return { status: 404, body: { error: 'Not found' } };
    const lockedStatus = String(locked.status || '').trim().toLowerCase();
    if (INVOICE_UNCOLLECTIBLE_STATUSES.includes(lockedStatus) || invoiceWithdrawnFromCustomer(locked)) {
      return { status: 409, body: { error: 'Invoice is no longer collectible', code: 'invoice_not_collectible' } };
    }
    if (!invoiceHeldForChemicalReview(locked)) {
      return { status: 409, body: { error: 'Invoice is not under a chemical add-on review hold', code: 'not_held_for_chemical_review' } };
    }
    const updated = await trx('invoices')
      .where({ id: invoiceId, scheduled_send_error: locked.scheduled_send_error })
      .update({ scheduled_send_error: null, scheduled_send_at: null, updated_at: new Date() });
    if (!updated) {
      return { status: 409, body: { error: 'Invoice hold state changed during review release — refresh and retry', code: 'hold_state_changed' } };
    }
    return { status: 200 };
  });
}

function isSoleChemicalHoldReleaseBody(req) {
  const body = req.body;
  return Boolean(!req.ibExpectedEdit && body && body.releaseChemicalReviewHold === true && Object.keys(body).length === 1);
}

async function tryHandleChemicalHoldRelease(req, res) {
  if (!req.body || !Object.prototype.hasOwnProperty.call(req.body, 'releaseChemicalReviewHold')) return false;
  if (!isSoleChemicalHoldReleaseBody(req)) {
    res.status(400).json({ error: 'releaseChemicalReviewHold must be sent alone as { releaseChemicalReviewHold: true }' });
    return true;
  }
  const release = await releaseChemicalReviewHoldById(req.params.id);
  if (release.status !== 200) { res.status(release.status).json(release.body); return true; }
  const refreshed = await InvoiceService.getById(req.params.id);
  if (!refreshed) res.status(404).json({ error: 'Not found' });
  else res.json(refreshed);
  return true;
}

const SEND_OUTCOME_CONFLICT_CODES = new Set(['deposit_settlement_pending', 'INVOICE_CHEMICAL_ADDON_HOLD']);
const SEND_RESULT_CONFLICT_CODES = new Set([
  'deposit_settlement_pending', 'INVOICE_VISIT_TERMINAL_UNVOIDED', 'balance_changed_retry', 'INVOICE_CHEMICAL_ADDON_HOLD',
]);

function withSendConflictError(result) {
  return { ...result, error: result.error || result.reason || 'Invoice is held for review before sending' };
}

// An edit the update refuses, in the answer the page and the bar's preview both read.
function sendInvoiceEditError(err, res, next) {
  // Codex pre-push audit P1 (round 4 on PR #4655): the discount-stacking
  // gate-divergence check (calculateUpdateFinancials) throws a plain
  // isOperational/statusCode error, same shape POST / already surfaces —
  // never matches the editability-guard message regex below, so it must
  // be checked first or it would fall through to the generic next(err).
  if (err?.isOperational && err.statusCode) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  // Editability guards (status race, live PaymentIntent, payment plan,
  // annual prepay, deposit/account credit, applied-money/dispute fence)
  // are operator-actionable conflicts, not server faults — surface them
  // so the UI can toast the reason. "could not verify the" covers every
  // fail-closed verify fence ("Could not verify the X — refusing to
  // edit"): a transient read failure is a retry, not a server fault.
  if (/can be edited|already started paying|annual prepay term|active payment plan|deposit credit|account credit applied|payment already applied|part payment on it|payment dispute|sending right now|just went out|saved-card charge|could not verify the/i.test(err.message)) {
    return res.status(409).json({ error: err.message });
  }
  if (/Invalid line-item discount/i.test(err.message)) {
    return res.status(400).json({ error: err.message });
  }
  next(err);
}
const invoiceUpdateHandler = async (req, res, next) => {
  try {
    if (await tryHandleChemicalHoldRelease(req, res)) return;
    // Pre-edit provenance FIRST (Codex PR r12 P2): an edit can strip the
    // "accepted estimate #" note along with a tracked line — the post-edit
    // row then carries no linkage and the regression would hide until the
    // daily sweep. Reconcile under BOTH provenances (idempotent by key).
    let preEditRow = null;
    try {
      preEditRow = await db('invoices')
        .where({ id: req.params.id })
        .first('id', 'notes', 'scheduled_service_id', 'customer_id');
    } catch { preEditRow = null; /* provenance capture is best-effort */ }
    // req.ibExpectedEdit is set only by editInvoiceFromBar (never an HTTP field): the invoice version and new total the
    // card showed, enforced inside InvoiceService.update. The page's call is unchanged.
    const invoice = req.ibExpectedEdit
      ? await InvoiceService.update(req.params.id, req.body, { expected: req.ibExpectedEdit })
      : await InvoiceService.update(req.params.id, req.body);
    // Coverage-changing transition (PR #3476): a line-item edit can add or
    // remove the charge the setup-fee alert tracks — reconcile post-commit.
    const reconcile = require('../services/setup-fee-alert-reconcile');
    await reconcile.reconcileSetupFeeAlertForInvoice(invoice)
      .catch((err) => logger.error(`[admin-invoices] setup-fee alert reconcile failed after edit ${req.params.id}: ${err.message}`));
    if (preEditRow) {
      await reconcile.reconcileSetupFeeAlertForInvoice(preEditRow)
        .catch((err) => logger.error(`[admin-invoices] pre-edit setup-fee alert reconcile failed for ${req.params.id}: ${err.message}`));
    }
    if (!invoice) return res.status(404).json({ error: 'Not found' });
    res.json(invoice);
  } catch (err) {
    sendInvoiceEditError(err, res, next);
  }
};
router.put('/:id', requireAdmin, invoiceUpdateHandler);

// POST /:id/send — send invoice via SMS + email
// SMS fires via InvoiceService.sendViaSMS (the invoice_sent template);
// email via the branded sendInvoiceEmail helper with the PDF attached.
// Either channel failing alone doesn't abort the other — returns per-
// channel status so the UI can toast accordingly. Missing phone / email
// on the customer record is treated as "channel skipped", not an error.
router.post('/:id/send', requireAdmin, invoiceSendHandler);
function validateSendCcEmail(invoiceCcEmail) {
  if (invoiceCcEmail != null && typeof invoiceCcEmail !== 'string') {
    return { error: 'The CC must be one email address' };
  }
  const ccEmail = cleanEmail(invoiceCcEmail);
  if (ccEmail && ccEmail.length > BILLING_RECIPIENT_EMAIL_MAX_LENGTH) {
    return { error: `CC email address must be ${BILLING_RECIPIENT_EMAIL_MAX_LENGTH} characters or fewer` };
  }
  if (ccEmail && !isEmailLike(ccEmail)) {
    return { error: 'Invalid CC email address' };
  }
  return { ccEmail };
}

function shouldPersistOverrideBillingRecipient(shouldSave, overrideEmail, result) {
  return Boolean(
    shouldSave
    && overrideEmail
    && result?.email?.ok === true
    && !result?.already_delivered
    && !result?.email?.alreadyDelivered,
  );
}

async function persistBillingRecipientAfterSend(invoiceId, { email, name }) {
  try {
    const invoice = await db('invoices')
      .where({ id: invoiceId })
      .select('customer_id', 'payer_id', 'payer_statement_id', 'scheduled_send_error')
      .first();
    // Third-party Bill-To / withdrawn invoice: never persist an AP address onto
    // the homeowner's billing recipient prefs.
    if (!invoice || invoice.payer_id || invoice.payer_statement_id || invoiceWithdrawnFromCustomer(invoice)) return;
    await saveBillingRecipientPreference(invoice.customer_id, { email, name });
  } catch (err) {
    logger.warn(`[admin-invoices:send] saveBillingRecipientPreference failed for invoice ${invoiceId} (${err?.code || err?.name || 'error'})`);
  }
}

function buildInvoiceSendOptions({
  requestReview, reviewDelayMinutes, emailRecipientOverride, ccEmail, firstDeliveryOnly, overridesReviewHold, req,
}) {
  return {
    requestReview,
    reviewDelayMinutes,
    emailRecipientOverride,
    ...(ccEmail ? { emailCc: ccEmail } : {}),
    firstDeliveryOnly,
    overridesReviewHold,
    operatorInitiated: true,
    actorTechnicianId: req.technicianId || null,
    ...(req.ibApprovedSend ? {
      expectedTotal: req.ibApprovedSend.expectedTotal,
      expectedRecipients: req.ibApprovedSend.recipients,
      expectedVersion: req.ibApprovedSend.version || null,
      skipAccountCreditAutoApply: true,
      holdExempt: null,
      refusalOnly: true,
      channels: req.ibApprovedSend.channel === 'email' ? ['email'] : ['sms'], adoptsQueuedInvoiceSend: false,
      emailCc: req.ibApprovedSend.channel === 'email' ? (req.ibApprovedSend.cc || null) : null,
    } : {}),
  };
}

async function invoiceSendHandler(req, res, next) {
  try {
    const { id } = req.params;
    const {
      requestReview,
      invoiceRecipientEmail,
      invoiceRecipientName,
      saveBillingRecipient,
      invoiceCcEmail,
      firstDelivery,
      checkoutSendInvoice,
      resend,
    } = req.body || {};
    const reviewDelayMinutes = parseReviewDelayMinutes(req.body || {});
    // The client states its intent explicitly (third audit P1 #4131 — an
    // inferred override let a caller that merely LOOKED like a resend
    // clear a parked row it never asked to override): { firstDelivery:
    // true } is a FIRST delivery — a linked invoice the completion (or a
    // concurrent send) already claimed and delivered between the caller's
    // own pre-check and this request must not be re-claimed as an
    // intentional resend, and it may never clear the stale-claim review
    // hold either. { resend: true } is a DELIBERATE operator Resend — the
    // one and only way to clear that hold. Neither flag (legacy callers)
    // is an ordinary send: ok to claim a normal row, but still not
    // authorized to override a parked one. operatorInitiated keeps its own
    // unrelated meaning (the quiet-hours send-window bypass, etc.) and
    // stays unconditionally true on every admin route, same as main.
    const firstDeliveryOnly = firstDelivery === true;
    const isCheckoutSendInvoice = firstDeliveryOnly && checkoutSendInvoice === true;
    const overridesReviewHold = resend === true;
    // Fourth audit gap #4131: the two flags express opposite intents (never
    // delivered vs. deliberately reclaiming a parked row) — a request
    // naming both is a client bug, refused loudly rather than silently
    // picking one.
    if (firstDeliveryOnly && overridesReviewHold) {
      return res.status(400).json({
        error: 'A send request cannot be both a first delivery and a deliberate Resend — pass only one of firstDelivery or resend',
        code: 'conflicting_send_intent',
      });
    }
    const overrideEmail = cleanEmail(invoiceRecipientEmail);
    const overrideName = cleanOptionalText(invoiceRecipientName);
    // One CC address for the invoice email (a copy of the same email and PDF). Never saved.
    const ccCheck = validateSendCcEmail(invoiceCcEmail);
    if (ccCheck.error) {
      return res.status(400).json({ error: ccCheck.error, code: 'invalid_cc' });
    }
    const ccEmail = ccCheck.ccEmail;
    const shouldSaveBillingRecipient = saveBillingRecipient === true;
    let emailRecipientOverride = null;

    if (overrideEmail) {
      const recipientError = invoiceRecipientOverrideError(overrideEmail, saveBillingRecipient);
      if (recipientError) {
        return res.status(400).json({ error: recipientError });
      }
      emailRecipientOverride = {
        email: overrideEmail,
        name: overrideName || undefined,
      };
    }

    const sendOpts = buildInvoiceSendOptions({
      requestReview, reviewDelayMinutes, emailRecipientOverride, ccEmail, firstDeliveryOnly, overridesReviewHold, req,
    });
    let result;
    try {
      const guarded = await require('../services/closeout-card-skip').sendInvoiceWithCheckoutSkip(db, {
        isCheckoutSendInvoice, invoiceId: id, actorId: req.technicianId || null, recordedByRole: req.techRole || null,
        firstDeliveryOnly, logger, send: () => InvoiceService.sendViaSMSAndEmail(id, { holdExempt: 'operator', ...sendOpts }),
      });
      if (guarded.conflict) return res.status(guarded.conflict.status).json(guarded.conflict.body);
      result = guarded.result;
    } catch (err) {
      const outcome = firstDeliveryOutcome(err, firstDeliveryOnly);
      if (outcome?.type === 'noop') {
        logger.info(`[admin-invoices] first delivery of invoice ${id} skipped (${outcome.code}): ${err.message}`);
        return res.json({
          ok: true,
          already_delivered: outcome.already_delivered,
          queued_delivery: outcome.queued_delivery,
          in_progress: outcome.in_progress,
          settled_zero_due: outcome.settled_zero_due,
          sms: { ok: false, code: outcome.code },
          email: { ok: false, code: outcome.code },
        });
      }
      if (SEND_OUTCOME_CONFLICT_CODES.has(outcome?.code)) {
        return res.status(409).json({
          ok: false, code: outcome.code, error: outcome.reason,
          sms: { ok: false, code: outcome.code }, email: { ok: false, code: outcome.code },
        });
      }
      throw err;
    }
    if (SEND_RESULT_CONFLICT_CODES.has(result.code)) {
      return res.status(409).json(withSendConflictError(result));
    }
    if (result.code === 'INVOICE_VISIT_TERMINAL') {
      return res.json({
        ok: true, code: result.code, voided: true,
        sms: { ok: false, code: result.code }, email: { ok: false, code: result.code },
      });
    }
    if (!result.ok) {
      return res.status(400).json({
        ...result,
        error: result.error || result.sms?.error || result.email?.error
          || 'Invoice send failed on both channels',
      });
    }
    if (shouldPersistOverrideBillingRecipient(shouldSaveBillingRecipient, overrideEmail, result)) {
      await persistBillingRecipientAfterSend(id, { email: overrideEmail, name: overrideName });
    }
    res.json(result);
  } catch (err) {
    // Pre-push audit P1 (PR #4633): a concurrent claim already owns
    // delivery — retryable (the other request may finish any moment), same
    // 409 treatment as "already in progress" below, but its own message
    // doesn't match that regex.
    if (err?.code === 'delivery_in_progress') {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    if (/already paid|paid invoice|voided|processing|already in progress|not sendable/i.test(err.message)) {
      return res.status(/processing|already in progress/i.test(err.message) ? 409 : 400).json({ error: err.message, code: err.code });
    }
    next(err);
  }
}

// The bar's schedule-send, on the locked invoice row: runs `update` only while the debt verifiably is still the customer's
// (null verdict). A payer, or an answer that cannot be verified, schedules nothing ([] = the handler's PREVIEW_CHANGED).
// An invoice parked under the stale-claim review hold (delivery unverified, shown as "Needs review") schedules nothing either
// (null): a schedule would clear the hold's evidence, so only the Invoices page's own Resend is the way off it.
async function scheduleIfCustomerOwned(invoiceId, update) {
  return db.transaction(async (trx) => {
    const locked = await trx('invoices').where({ id: invoiceId }).forUpdate().first();
    if (isStaleClaimReviewHold(locked)) return null;
    if (!locked || await require('../services/invoice-payer-ownership').invoicePayerOwnership(locked, trx) !== null) return [];
    return update(trx);
  });
}

// POST /:id/schedule-send — send invoice later via the scheduler.
// Named so the Intelligence Bar's schedule_invoice_send card (scheduleSendFromBar, below) runs this very handler.
const invoiceScheduleSendHandler = async (req, res, next) => {
  try {
    const { scheduledFor, requestReview } = req.body || {};
    if (!scheduledFor) return res.status(400).json({ error: 'scheduledFor required' });
    const when = parseETDateTime(scheduledFor);
    if (Number.isNaN(when.getTime())) return res.status(400).json({ error: 'invalid scheduledFor' });
    if (when.getTime() <= Date.now()) return res.status(400).json({ error: 'scheduledFor must be in the future' });
    const reviewDelayMinutes = parseScheduledReviewDelayMinutes(req.body || {}, when);

    // Phase 2: never queue an accrued invoice into the individual send scheduler —
    // it is delivered on the consolidated statement (processScheduledSends would
    // churn failed sends against the statement-only send guard).
    const target = await db('invoices').where({ id: req.params.id }).first('payer_statement_id');
    if (target?.payer_statement_id) {
      return res.status(400).json({ error: 'Invoice is billed on the payer’s monthly statement; it cannot be scheduled for individual send.' });
    }

    // A combined-visit invoice WITHDRAWN to a third-party payer records that
    // move only in scheduled_send_error, and this route would clear it —
    // making the invoice collectible from the homeowner again and queuing it
    // for delivery to them (Codex #4311 r29 P0). The Bill-To reconciliation
    // is what releases such a row; scheduling is refused until then.
    const scheduleTarget = await db('invoices').where({ id: req.params.id }).first('scheduled_send_error');
    const invoiceHelpers = require('../services/invoice-helpers');
    if (invoiceHelpers.invoiceWithdrawnFromCustomer(scheduleTarget)) {
      return res.status(409).json({
        error: 'This invoice is billed to a third-party payer and has been withdrawn from the customer — clear the Bill-To first.',
        code: 'invoice_withdrawn_from_customer',
      });
    }
    if (invoiceHelpers.invoiceHeldForChemicalReview(scheduleTarget)) {
      return res.status(409).json({
        error: 'This invoice is held for office billing review of a chemical area add-on — review and send or clear the hold first.',
        code: 'INVOICE_CHEMICAL_ADDON_HOLD',
      });
    }

    const scheduleUpdate = (dbh) => dbh('invoices')
      .where({ id: req.params.id })
      .whereIn('status', ['draft', 'scheduled'])
      .whereNull('payer_statement_id')
      .whereRaw("(scheduled_send_error IS NULL OR (scheduled_send_error NOT LIKE 'payer_billed:%' AND scheduled_send_error NOT LIKE 'chemical_addon_review:%'))")
      // req.ibApprovedSchedule is set only by scheduleSendFromBar (never an HTTP field): the invoice edit time the card
      // showed, as one more predicate on this UPDATE. The page's call is unchanged.
      .modify((q) => {
        if (req.ibApprovedSchedule) q.whereRaw("date_trunc('milliseconds', updated_at) = ?::timestamptz", [new Date(req.ibApprovedSchedule.updatedAtMs).toISOString()]);
      })
      .update({
        status: 'scheduled',
        scheduled_send_at: when,
        scheduled_send_attempts: 0,
        // The accepted-Text/pending-Email marker (a Text leg the visit summary text carries)
        // and chemical review-hold stamps survive any reschedule.
        scheduled_send_error: db.raw("CASE WHEN scheduled_send_error LIKE 'BILLING_EMAIL_PENDING_AFTER_CHANNEL_ACCEPTED%' OR scheduled_send_error LIKE 'SUMMARY_TEXT_PLANNED%' OR scheduled_send_error LIKE 'chemical_addon_review:%' THEN scheduled_send_error ELSE NULL END"),
        scheduled_request_review: Boolean(requestReview),
        scheduled_review_delay_minutes: requestReview ? reviewDelayMinutes : null,
        updated_at: new Date(),
      })
      .returning('*');
    // The bar's schedule also re-asks, on the LOCKED invoice row, who owes the invoice right now (the live Bill-To resolver: a
    // payer assigned through the customer default or the scheduled service leaves every invoice column below untouched).
    const updated = req.ibApprovedSchedule ? await scheduleIfCustomerOwned(req.params.id, scheduleUpdate) : await scheduleUpdate(db);
    if (updated === null) {
      return res.status(409).json({ error: 'This invoice is parked for review (its earlier send could not be verified), so nothing was scheduled. Review it on the Invoices page.', code: 'PREVIEW_CHANGED' });
    }
    const [invoice] = updated;
    if (!invoice) {
      if (req.ibApprovedSchedule) return res.status(409).json({ error: 'The invoice changed after the card was shown, so nothing was scheduled.', code: 'PREVIEW_CHANGED' });
      return res.status(404).json({ error: 'Not found' });
    }
    res.json({ ok: true, invoice });
  } catch (err) { next(err); }
};
router.post('/:id/schedule-send', requireAdmin, invoiceScheduleSendHandler);

// POST /:id/charge-card-quote — exact saved-card amount, including the
// funding-aware card fee and projected account credit. No money moves here.
// Card on file at the visit (GATE_TECH_CARD_ON_FILE, owner 2026-11-04 D4 A):
// the router admits a technician to the two card-on-file routes only while
// the gate is on; here the invoice must be bound to the technician's own
// visit today, completed. 404, so an invoice id seen elsewhere
// confirms nothing. Admins pass.
async function technicianCardOnFileInvoice(req) {
  if (!isTechnicianRequest(req)) return { ok: true, invoice: null };
  const invoice = await db('invoices').where({ id: req.params.id })
    .first('id', 'customer_id', 'invoice_number', 'scheduled_service_id', 'line_items');
  return { ok: !!invoice && techCardOnFileLive() && await technicianMayChargeCardOnFile(req, invoice), invoice };
}

// Card only at the visit: a technician's quote or charge takes one of the
// invoice customer's saved CARDS, never a saved bank account, and only a card
// whose recorded consent authorizes charges for visits and invoices (never a
// card saved only for one estimate's card hold, whose consent covers that
// hold alone; Codex security #7587). The charge checks both again where it
// loads the method (requireCardMethod, requireGeneralChargeConsent).
// Returns null when the card may be used, else the refusal text.
async function technicianSavedCardRefusal(invoice, paymentMethodId) {
  const method = await db('payment_methods').where({ id: paymentMethodId, customer_id: invoice.customer_id })
    .first('method_type', 'stripe_payment_method_id');
  if (String(method?.method_type || '').toLowerCase() !== 'card') return TECH_CARD_ONLY_ERROR;
  const { hasEnrollmentScopedConsent } = require('../services/payment-method-consents');
  if (!(await hasEnrollmentScopedConsent(invoice.customer_id, method.stripe_payment_method_id))) return TECH_CARD_CONSENT_ERROR;
  return null;
}
const TECH_CARD_ONLY_ERROR = 'Card on file at the visit takes a saved card, not a bank account.';
const TECH_CARD_CONSENT_ERROR = 'This card was not saved for visit charges. Take the payment by Tap to Pay or manual card.';

router.post('/:id/charge-card-quote', async (req, res) => {
  try {
    const { paymentMethodId } = req.body || {};
    if (!paymentMethodId) return res.status(400).json({ error: 'paymentMethodId required' });
    const techQuote = await technicianCardOnFileInvoice(req);
    if (!techQuote.ok) return res.status(404).json({ error: 'Invoice not found' });
    const quoteRefusal = techQuote.invoice ? await technicianSavedCardRefusal(techQuote.invoice, paymentMethodId) : null;
    if (quoteRefusal) return res.status(400).json({ error: quoteRefusal });
    const StripeService = require('../services/stripe');
    const quote = await StripeService.quoteInvoiceSavedCardCharge(req.params.id, paymentMethodId);
    return res.json({ quote });
  } catch (err) {
    logger.warn(`[admin-invoices] charge-card quote failed: ${err.message}`);
    return res.status(400).json({ error: err.message });
  }
});

// POST /:id/charge-card — charge a saved card on file against this invoice.
// Body: { paymentMethodId } (our internal payment_methods.id).
// The card must belong to the invoice customer. Succeeds by calling
// Stripe off-session with confirm:true; webhook marks the invoice paid.
// What the charge really did: account credit can cover the invoice, and then no card is charged.
const savedCardBell = (result) => (result.covered_by_credit
  ? { what: 'invoice paid by account credit', did: 'covered it with account credit' }
  : { what: `${money(result.amount)} saved-card charge`, did: 'charged the saved card', paymentId: result.paymentIntentId });

// Stripe took the charge but it was not recorded here, or its outcome is unknown: the admins hear about that one too.
async function bellForUnsettledCharge(req, invoice, err) {
  if (['STRIPE_CHARGED_DB_FAILED', 'STRIPE_AMBIGUOUS_OUTCOME'].includes(err.code)) {
    await alertTechBilling(req, { invoice, what: 'unconfirmed card charge', did: 'charged the saved card and the result needs checking in Stripe' });
  }
  throw err;
}

// Named so the Intelligence Bar's charge_saved_card card (chargeSavedCardFromBar, below) runs this very handler.
async function chargeCardHandler(req, res) {
  try {
    const { paymentMethodId, expectedTotal } = req.body || {};
    if (!paymentMethodId) return res.status(400).json({ error: 'paymentMethodId required' });
    const techCharge = await technicianCardOnFileInvoice(req);
    if (!techCharge.ok) return res.status(404).json({ error: 'Invoice not found' });
    // A technician charges only the total it was quoted, and only a card.
    if (techCharge.invoice && [undefined, null, ''].includes(expectedTotal)) {
      return res.status(400).json({ error: 'expectedTotal required' });
    }
    const chargeRefusal = techCharge.invoice ? await technicianSavedCardRefusal(techCharge.invoice, paymentMethodId) : null;
    if (chargeRefusal) return res.status(400).json({ error: chargeRefusal });

    // Account credit is auto-applied INSIDE chargeInvoiceWithSavedCard — after it
    // validates the saved card + triages a stale PI, all in the same locked
    // transaction — and on full coverage it commits 'prepaid' and returns
    // { covered_by_credit: true } instead of charging. Do NOT pre-apply here: a
    // stale/invalid paymentMethodId would otherwise consume credit before the
    // card check throws, leaving the invoice reduced/edit-locked with no charge.
    const StripeService = require('../services/stripe');
    const result = await StripeService.chargeInvoiceWithSavedCard(
      req.params.id,
      paymentMethodId,
      techCharge.invoice
        // A technician never overrides a collections hold or a stopped
        // collection; the visit is judged again under the charge's own lock,
        // and a payer-billed visit refuses there too. A cash/Zelle amount
        // recorded on the visit that the completion has not yet applied to
        // this invoice refuses (the gross total would charge over it).
        ? {
          expectedTotal,
          refuseWhenDunningStopped: true,
          requireSelfPayScheduledServiceId: techCharge.invoice.scheduled_service_id,
          requireInvoiceScheduledServiceBinding: true,
          requireTechnicianCardOnFileFor: { techRole: req.techRole, technicianId: req.technicianId },
          requireCardMethod: true,
          requireGeneralChargeConsent: true,
          requireBookedVisitLinesOnly: true,
          requireNoUnappliedVisitPrepayment: true,
          refuseWhenActivePaymentPlan: true,
          refuseWhenAutopayOptedOut: true,
          requirePerformedVisit: true,
        }
        // An admin ordered this charge explicitly: exempt from the default
        // collections dispute-hold guard (an operator may override a hold).
        // The override is recorded at the charge boundary (stripe.js) when a
        // dispute hold is active, naming this admin.
        : {
          expectedTotal,
          operatorOverride: true,
          assertBeforeMoneyMoves: req.ibAssertBeforeMoneyMoves,
          overrideTrail: {
            actorId: req.technicianId || null, ip: req.ip, userAgent: req.get('user-agent') || null,
            route: 'admin_invoice_charge_card', invoiceId: req.params.id,
          },
        },
    ).catch((err) => bellForUnsettledCharge(req, techCharge.invoice, err));
    await alertTechBilling(req, { invoice: techCharge.invoice, ...savedCardBell(result) });
    res.json({ success: true, ...result });
  } catch (err) {
    logger.error(`[admin-invoices] charge-card failed: ${err.message}`);
    // Stripe already collected the money, but the local invoice/payment write
    // rolled back. Returning the generic 400 below makes the mobile sheet
    // re-enable Charge and invites a second collection once the one-minute
    // Stripe idempotency bucket rolls over.
    if (err.code === 'STRIPE_CHARGED_DB_FAILED') {
      return res.status(409).json({
        error: `Charge succeeded at Stripe (PI ${err.stripePaymentIntentId}) but could not be recorded. DO NOT charge again — an admin must reconcile it.`,
        code: err.code,
        orphan: true,
        stripe_payment_intent_id: err.stripePaymentIntentId,
      });
    }
    // A connection/API failure without a returned PaymentIntent has an unknown
    // outcome: Stripe may have accepted it. Keep this non-retryable for the same
    // reason as a confirmed orphan charge.
    if (err.code === 'STRIPE_AMBIGUOUS_OUTCOME') {
      return res.status(409).json({
        error: 'Charge outcome is uncertain — Stripe may have processed it. DO NOT charge again until an admin checks Stripe.',
        code: err.code,
        ambiguous: true,
      });
    }
    if (err.code === 'STRIPE_CHARGE_IN_PROGRESS') {
      return res.status(409).json({
        error: 'A saved-card charge is already in progress or awaiting reconciliation. DO NOT charge again until an admin verifies it.',
        code: err.code,
        in_progress: true,
      });
    }
    res.status(400).json({ error: err.message });
  }
}
router.post('/:id/charge-card', chargeCardHandler);

// POST /:id/void — void invoice
// Named so the Intelligence Bar's void_invoice card (voidInvoiceFromBar, below) runs this very handler.
const invoiceVoidHandler = async (req, res, next) => {
  try {
    // req.ibExpectedVoid is set only by voidInvoiceFromBar (never an HTTP field): the invoice version the card
    // showed, enforced inside voidInvoice. The page's call is unchanged.
    const invoice = req.ibExpectedVoid
      ? await InvoiceService.voidInvoice(req.params.id, { expected: req.ibExpectedVoid })
      : await (isTechnicianRequest(req)
        ? bellForCommitted(req, (tech) => InvoiceService.voidInvoice(req.params.id, { billingTech: tech }), ({ total }) => ({ what: `voided ${money(total)} invoice`, did: 'voided it' }))
        : InvoiceService.voidInvoice(req.params.id));
    res.json(invoiceForCaller(req, invoice));
  } catch (err) {
    if (/Invoice not found/i.test(err.message)) {
      return res.status(404).json({ error: err.message });
    }
    // Business refusals from voidInvoice / assertInvoiceVoidable (paid or
    // in-flight payment, finalized payer statement, unverifiable/live
    // PaymentIntent, concurrent status change) are operator-actionable
    // conflicts, not server faults — surface them as 409 so the UI can
    // toast the reason instead of an opaque 500 (mirrors the PUT mapper).
    if (/^Cannot void|finalized payer statement|resolve it before voiding|already in flight|while voiding|re-check and retry the void/i.test(err.message)) {
      return res.status(409).json({ error: err.message });
    }
    next(err);
  }
};
router.post('/:id/void', billingAccess(customerOfInvoice), invoiceVoidHandler);

// POST /:id/unvoid — restore an accidentally-voided invoice to an editable,
// collectible draft. InvoiceService.unvoidInvoice fails closed on any void
// that returned money state (deposit credit, prepay term, finalized
// statement, live/unverifiable payment session) — those refusals are
// operator-actionable conflicts, surfaced as 409 so the UI toasts the
// reason (mirrors the /void mapper).
// Named so the Intelligence Bar's unvoid_invoice card (unvoidInvoiceFromBar, below) runs this very handler.
const invoiceUnvoidHandler = async (req, res, next) => {
  try {
    // req.ibExpectedUnvoid is set only by unvoidInvoiceFromBar (never an HTTP field): the invoice version the card showed.
    const invoice = req.ibExpectedUnvoid
      ? await InvoiceService.unvoidInvoice(req.params.id, { expected: req.ibExpectedUnvoid })
      : await InvoiceService.unvoidInvoice(req.params.id);
    res.json(invoice);
  } catch (err) {
    if (/Invoice not found/i.test(err.message)) {
      return res.status(404).json({ error: err.message });
    }
    if (err?.code === 'PREVIEW_CHANGED' && err.statusCode) {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    if (/^Cannot unvoid|^Only a voided invoice|finalized payer statement|resolve it before unvoiding|live payment session|re-check and retry|could not verify the|saved-card charge|unresolved charge attempt|unresolved Stripe charge/i.test(err.message)) {
      return res.status(409).json({ error: err.message });
    }
    next(err);
  }
};
router.post('/:id/unvoid', requireAdmin, invoiceUnvoidHandler);

// POST /:id/annual-prepay — flag an existing invoice as an annual prepayment.
// Creates (or re-activates) the linked annual_prepay_terms row and stamps
// invoices.annual_prepay_term_id — that link is what surfaces the coverage
// banner on the pay page + PDF. Defaults: coverage starts on the service date
// (or today) for 12 months, prepay amount = invoice total. Idempotent per
// invoice (annual_prepay_terms has a unique prepay_invoice_id).
//
// When coverageServiceType + coverageVisitCount (+ optional coverageCadence)
// are supplied, the linked term also seeds/auto-stamps that many scheduled
// visits prepaid on payment (the same coverage behavior as the Customer 360
// annual-prepay flow). Omitting them preserves the legacy display-only flag.
router.post('/:id/annual-prepay', requireAdmin, async (req, res, next) => {
  try {
    const {
      termStart, termEnd, months, planLabel, prepayAmount, monthlyRate,
      coverageServiceType, coverageVisitCount, coverageCadence,
    } = req.body || {};
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    if (termStart && !ymd.test(String(termStart))) {
      return res.status(400).json({ error: 'termStart must be YYYY-MM-DD' });
    }
    if (termEnd && !ymd.test(String(termEnd))) {
      return res.status(400).json({ error: 'termEnd must be YYYY-MM-DD' });
    }

    const invoice = await db('invoices').where({ id: req.params.id }).first();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

    const { dateOnly, addMonthsSameDay } = AnnualPrepayRenewals._private;
    const start = termStart || dateOnly(invoice.service_date) || undefined;
    let end = termEnd || undefined;
    if (!end && months != null && months !== '') {
      const span = parseInt(months, 10);
      if (!Number.isFinite(span) || span < 1 || span > 60) {
        return res.status(400).json({ error: 'months must be between 1 and 60' });
      }
      end = addMonthsSameDay(dateOnly(start) || etDateString(), span);
    }
    if (start && end && dateOnly(end) <= dateOnly(start)) {
      return res.status(400).json({ error: 'termEnd must be after termStart' });
    }

    const resolvedAmount = prepayAmount != null && prepayAmount !== ''
      ? Number(prepayAmount)
      : Number(invoice.total || 0);
    if (!Number.isFinite(resolvedAmount) || resolvedAmount < 0) {
      return res.status(400).json({ error: 'prepayAmount must be a non-negative number' });
    }

    const resolvedMonthly = monthlyRate != null && monthlyRate !== ''
      ? Number(monthlyRate)
      : null;
    if (resolvedMonthly != null && (!Number.isFinite(resolvedMonthly) || resolvedMonthly < 0)) {
      return res.status(400).json({ error: 'monthlyRate must be a non-negative number' });
    }

    // Coverage fields are optional. When present, the term seeds + auto-stamps
    // the covered visits prepaid (so completing them doesn't re-invoice the
    // customer who already paid the year up front); when omitted they stay
    // `undefined` and createTermForAnnualPrepay leaves the term display-only.
    let resolvedVisitCount;
    if (coverageVisitCount != null && coverageVisitCount !== '') {
      const vc = parseInt(coverageVisitCount, 10);
      if (!Number.isInteger(vc) || vc < 1 || vc > 24) {
        return res.status(400).json({ error: 'coverageVisitCount must be between 1 and 24' });
      }
      resolvedVisitCount = vc;
    }
    const resolvedServiceType = coverageServiceType !== undefined
      ? (cleanOptionalText(coverageServiceType) || null)
      : undefined;
    const resolvedCadence = coverageCadence !== undefined
      ? (cleanOptionalText(coverageCadence) || null)
      : undefined;

    // Mirror the client guard server-side: a service type with no valid visit
    // count is incomplete coverage. The term would store the service type but
    // refreshTermSnapshot needs BOTH to seed/stamp, so the invoice would look
    // coverage-configured while its visits still bill normally. Reject it so a
    // stale client or direct API call can't persist that half state.
    if (resolvedServiceType && resolvedVisitCount === undefined) {
      return res.status(400).json({
        error: 'coverageVisitCount is required when coverageServiceType is set',
      });
    }

    const coverageEnabled = !!resolvedServiceType && resolvedVisitCount !== undefined;

    // Visit coverage needs a positive amount to stamp: applyPrepaidCoverageForTerm
    // bails unless prepay_amount > 0, and completion billing only skips visits
    // with a positive prepaid_amount. A zero-amount coverage term would look
    // configured but still re-invoice every covered visit, so reject it.
    if (coverageEnabled && !(resolvedAmount > 0)) {
      return res.status(400).json({
        error: 'A positive prepay amount is required to enable visit coverage',
      });
    }

    // Coverage stamps prepay_amount split across the covered visits, and
    // completion billing only suppresses a visit when its prepaid_amount >= the
    // amount it would bill. If the operator lowers the prepay amount below the
    // invoice total, the per-visit stamp can fall short and covered visits still
    // invoice despite the customer having paid. Require the stamped amount to be
    // at least the invoice total when coverage is enabled (the Customer 360 flow
    // likewise stamps the full invoice total).
    const invoiceTotalForCoverage = Number(invoice.total) || 0;
    if (coverageEnabled && resolvedAmount + 1e-9 < invoiceTotalForCoverage) {
      return res.status(400).json({
        error: `When covering visits, the prepay amount must be at least the invoice total ($${invoiceTotalForCoverage.toFixed(2)}).`,
      });
    }

    // Per-customer overlap guard, mirroring the Customer 360 annual-prepay
    // routes. Now that this endpoint can create real visit coverage, a second
    // overlapping term would let two terms fight over the same scheduled visits
    // (double-counting / mis-stamping). Serialize the check + create under the
    // same per-customer advisory lock + transaction the Customer 360 routes use,
    // so two concurrent flags can't both pass a preflight read and insert
    // overlapping coverage. Always run the check when coverage is enabled
    // (incl. editing an existing term), excluding only this invoice's own term;
    // a display-only flag owns no visits, so it skips the guard.
    let term;
    try {
      term = await db.transaction(async (trx) => {
        // Codex #4971 round-20 P1 (charge.js:925): this route can edit an
        // EXISTING term's term_start/term_end/prepay_amount (the "existing"
        // branch of createTermForAnnualPrepay below), which is exactly the
        // parent-decision-sensitive write the renewal charge's own
        // withParentDecisionLock gate exists for — a term-window move (or an
        // amount change) between chargeRefusalUnderGate's validation and the
        // Stripe submission. Take the gate FIRST, before the overlap lock
        // (gate → customer → invoice → term, the ordering every other
        // termite writer follows): termite-only (acquireTermiteGateAtEntry
        // no-ops when this invoice names no termite term) and keyed on the
        // invoice, so it finds the term this edit is actually about even
        // though the term id itself isn't known yet at this point.
        await AnnualPrepayRenewals.acquireTermiteGateAtEntry(trx, { invoiceIds: [invoice.id] });
        await trx.raw(
          'SELECT pg_advisory_xact_lock(?, hashtext(?))',
          [ANNUAL_PREPAY_LOCK_NS, String(invoice.customer_id)],
        );
        // The term's owner comes from the LOCKED invoice row (Codex #3109
        // r26): a merge-undo can repoint this invoice while the request is
        // in flight, and a term minted with the pre-transaction owner
        // splits from its invoice. The FOR UPDATE also serializes against
        // the undo's reverse repoint — whichever commits second sees the
        // other (the undo's new prepay-term child probe refuses on ours).
        const lockedInvoiceRow = await trx('invoices')
          .where({ id: invoice.id }).forUpdate().first('id', 'customer_id', 'total', 'line_items');
        if (!lockedInvoiceRow) {
          const notFound = new Error('Invoice not found');
          notFound.statusCode = 404;
          throw notFound;
        }
        // The advisory overlap lock above was keyed on the PRE-transaction
        // owner (r30): if a merge-undo repointed the invoice while this
        // request waited, adopting the live owner while holding the OLD
        // owner's key would let a concurrent request holding the proper
        // key create competing coverage terms. Restart retryably — the
        // retry keys the lock correctly from the start.
        if (String(lockedInvoiceRow.customer_id) !== String(invoice.customer_id)) {
          const moved = new Error("This invoice's customer changed while creating the term (a merge was undone) — reload and try again.");
          moved.statusCode = 409;
          moved.isOperational = true;
          moved.code = 'INVOICE_OWNER_CHANGED';
          throw moved;
        }
        const termCustomerId = lockedInvoiceRow.customer_id;

        // Lawn rounds is the lawn plan's own calendar (Codex #7008 r6; the same
        // check as Customer 360). Judge the EFFECTIVE pair, the submitted fields
        // over this invoice's stored term, so a partial edit cannot pair rounds
        // with another service.
        if (resolvedCadence !== undefined || resolvedServiceType !== undefined) {
          const storedTerm = await trx('annual_prepay_terms')
            .where({ prepay_invoice_id: invoice.id })
            .first('coverage_cadence', 'coverage_service_type');
          const refusal = require('../services/prepay-cadence').lawnRoundsCoverageErrorForEdit({
            submittedCadence: resolvedCadence, submittedServiceType: resolvedServiceType, storedTerm,
          });
          if (refusal) {
            const refused = new Error(refusal.error);
            refused.statusCode = 400;
            refused.isOperational = true;
            refused.code = refusal.code;
            throw refused;
          }
        }

        if (coverageEnabled) {
          const ownTerm = await trx('annual_prepay_terms')
            .where({ prepay_invoice_id: invoice.id })
            .first('id');
          // Proper interval overlap: this term's [start, end] vs the other
          // term's [term_start, term_end]. Comparing only this start against the
          // latest other term_end would falsely 409 when editing an older term
          // whose window ends before a separate future renewal begins.
          const startYmd = dateOnly(start) || etDateString();
          const endYmd = dateOnly(end) || addMonthsSameDay(startYmd, 12);
          let overlapQuery = trx('annual_prepay_terms')
            .where({ customer_id: termCustomerId })
            .where(function overlapStatus() {
              this.whereIn('status', ['payment_pending', 'active', 'renewal_pending', 'renewed', 'switch_plan'])
                .orWhere(function lapsedRenewalStillInTerm() {
                  this.where('status', 'cancelled').andWhere('renewal_decision', 'cancel');
                });
            })
            .where('term_start', '<=', endYmd)
            .where('term_end', '>=', startYmd);
          if (ownTerm) overlapQuery = overlapQuery.whereNot('id', ownTerm.id);
          const overlapTerm = await overlapQuery.orderBy('term_start', 'asc').first('id', 'term_start', 'term_end');
          if (overlapTerm) {
            const oStart = dateOnly(overlapTerm.term_start);
            const oEnd = dateOnly(overlapTerm.term_end);
            const message = `Customer already has an annual prepay term covering ${oStart} through ${oEnd}. Choose coverage dates outside that window, or apply coverage from that term.`;
            const err = new Error(message);
            err.annualPrepayOverlap = { error: message, activeTermId: overlapTerm.id, activeTermStart: oStart, activeTermEnd: oEnd };
            throw err;
          }
        }

        // Annual rate review (GATE_RATE_REVIEW): this route can write a
        // same-family successor term too, so it honours the noticed renewal
        // amount like the Customer 360 renewal routes — checked under the
        // customer's annual-prepay lock (taken above), with the candidate
        // term rows locked against the nightly apply; a different amount
        // needs acknowledgeNoticedAmount. Gate off = no read.
        if (require('../config/feature-gates').rateReviewLive()) {
          const RateReviewApply = require('../services/rate-review-apply');
          // An edit of this invoice's own term with no start sent keeps that
          // term's dates (createTermForAnnualPrepay preserves them) — judge
          // the preserved start, never today.
          const linkedTermForNotice = await trx('annual_prepay_terms')
            .where({ prepay_invoice_id: invoice.id })
            .first('id', 'term_start', 'coverage_service_type');
          const noticeArgs = { customerId: termCustomerId, coverageServiceType: resolvedServiceType === undefined ? (linkedTermForNotice?.coverage_service_type || null) : resolvedServiceType, termStart: start || dateOnly(linkedTermForNotice?.term_start) || null, today: etDateString(), lock: true, editingTermId: linkedTermForNotice?.id || null, visitCount: resolvedVisitCount ?? null };
          // Both amounts must match the notice: what the customer actually
          // pays for the coverage — the locked invoice's total GROSS of any
          // deposit credit (a paid deposit is prior payment riding as a
          // negative deposit_credit line, the same gross basis the Customer
          // 360 renewal records), judged FIRST so the prompt and the override
          // log name the real charge — AND the term's prepay amount (an
          // editable field). A $468 invoice marked with prepayAmount 484
          // still charges $468, so it needs the same acknowledgement.
          const depositCredit = InvoiceService._parseInvoiceLineItems(lockedInvoiceRow.line_items)
            .filter((li) => li && li.category === 'deposit_credit')
            .reduce((sum, li) => sum + Math.abs(Number(li.amount) || 0), 0);
          const chargedTotal = Math.round((Number(lockedInvoiceRow.total) + depositCredit) * 100) / 100;
          const totalDiffers = Number.isFinite(chargedTotal) && Math.round(chargedTotal * 100) !== Math.round(resolvedAmount * 100);
          let noticed = totalDiffers ? await RateReviewApply.noticedRenewalAmountConflict(trx, { ...noticeArgs, amount: chargedTotal }) : null;
          if (!noticed) noticed = await RateReviewApply.noticedRenewalAmountConflict(trx, { ...noticeArgs, amount: resolvedAmount });
          if (noticed && req.body?.acknowledgeNoticedAmount !== true) throw RateReviewApply.noticedRenewalAmountError(noticed);
          if (noticed) {
            await RateReviewApply.recordNoticedAmountOverride(trx, { customerId: termCustomerId, conflict: noticed, adminUserId: req.technicianId || null, adminName: req.technician?.name || null, source: 'invoice_annual_prepay', invoiceId: invoice.id });
          }
        }

        return AnnualPrepayRenewals.createTermForAnnualPrepay({
          customerId: termCustomerId,
          prepayInvoiceId: invoice.id,
          planLabel: cleanOptionalText(planLabel) || invoice.title || 'Annual Prepay',
          monthlyRate: resolvedMonthly,
          prepayAmount: resolvedAmount,
          termStart: start || null,
          termEnd: end || null,
          coverageServiceType: resolvedServiceType,
          coverageVisitCount: resolvedVisitCount,
          coverageCadence: resolvedCadence,
          conn: trx,
        });
      });
    } catch (err) {
      if (err && err.annualPrepayOverlap) return res.status(409).json(err.annualPrepayOverlap);
      if (err && err.noticedRenewalAmount) return res.status(409).json(err.noticedRenewalAmount);
      throw err;
    }
    if (!term) {
      return res.status(409).json({ error: 'Annual prepay is not available for this account' });
    }

    const updated = await InvoiceService.getById(invoice.id);
    res.json({ ok: true, term, invoice: updated });
  } catch (err) { next(err); }
});

// DELETE /:id/annual-prepay — remove the annual-prepay flag from an invoice
// that was marked by mistake. The invoice itself survives as an ordinary
// invoice, so the term is cancelled through the canonical pipeline the
// void/refund sync uses (ADMIN-BUG-R16 — a raw status write here left the
// customer on billing_mode 'annual_prepay', never billed again, and covered
// visit invoices closed) only when that cannot double-bill:
// - a decided term (renewed / switch_plan / decided lapse) is refused;
// - a prepay with any payment on it is refused (owner ruling 2026-09-26):
//   the payment stays on the surviving invoice, so undoing coverage would
//   bill the covered work again — a refund is the way to end it;
// - a prepay born from an accepted estimate, minted by the on-site switch or
//   carrying a rodent setup fee is refused: its own flow owns collection and
//   the charges it replaced — voiding it is the way to end it.
// Re-marking later re-activates a term this route cancelled.
router.delete('/:id/annual-prepay', requireAdmin, async (req, res, next) => {
  const refuse = (message) => {
    const err = new Error(message);
    err.statusCode = 409;
    err.isOperational = true;
    return err;
  };
  const INVOICE_FIELDS = ['id', 'customer_id', 'annual_prepay_term_id', 'status', 'paid_at', 'payment_recorded_at', 'credit_applied', 'stripe_payment_intent_id'];
  // Why removing this flag would double-bill or destroy a decided term, or
  // null. Read-only, so it runs before anything is touched (the pay-page
  // triage cancels a live session) and again under the locks.
  const removalRefusal = async (conn, row) => {
    if (!row.annual_prepay_term_id) return null;
    const term = await conn('annual_prepay_terms').where({ id: row.annual_prepay_term_id }).first('status', 'renewal_decision', 'source_estimate_id');
    if (term?.renewal_decision) {
      return `This term already has a renewal decision (${term.renewal_decision}) and cannot be removed this way — use the renewal workflow instead.`;
    }
    // A prepay born from an accepted estimate is not a mistaken flag: the
    // accept flow owns its collection (a durable card auto-charge job can
    // still charge the surviving invoice), so it ends by voiding.
    if (term?.source_estimate_id) {
      return 'This annual prepay came from an accepted estimate, so it is not a flag set by mistake. Void the invoice instead — voiding is how an accepted prepay is cancelled.';
    }
    // Money on the invoice itself, not only the term's status: the Stripe
    // webhook commits the invoice paid before it activates the term (and
    // survives an activation failure), and a partial or in-flight payment
    // never activates it. Same evidence the covered-invoice reopen reads.
    const paymentOnInvoice = ['paid', 'prepaid'].includes(String(row.status || '').toLowerCase())
      || row.paid_at || row.payment_recorded_at || Number(row.credit_applied) > 0
      || AnnualPrepayRenewals.ACTIVE_STATUSES.includes(term?.status)
      // Disputed money is unresolved money, not absent money (ADMIN-BUG-R17-
      // FINDING-3): an open dispute marks the charge's payments row
      // 'disputed', reopens the invoice as overdue (clearing paid_at) and
      // demotes the term to payment_pending — none of the checks above see
      // it. 'disputed' joins the status set, and dispute_invoice_id joins
      // the metadata keys, mirroring the SAME applied-money fence
      // InvoiceService.update runs for a retotal (server/services/invoice.js)
      // — a card-on-file charge's payments row carries no invoice_id at all,
      // only dispute_invoice_id stamped at dispute time.
      || await conn('payments')
        .whereIn('status', ['paid', 'processing', 'disputed'])
        .whereRaw(
          "(metadata::jsonb ->> 'invoice_id' = ? OR metadata::jsonb ->> 'dispute_invoice_id' = ? OR metadata::jsonb ->> 'waves_invoice_id' = ?)",
          [row.id, row.id, row.id],
        )
        .first('id');
    if (paymentOnInvoice) {
      return 'This annual prepay has a payment on it, so removing the flag would leave that payment on the invoice while the covered visits are billed again. To end the coverage, refund the invoice — a refund cancels the coverage and returns the money.';
    }
    if (await InvoiceService.prepayReplacedCharges(conn, row.id)) {
      return 'This annual prepay replaced other charges when it was created (an on-site switch or a rodent setup fee). Void the invoice instead — voiding cancels the coverage and restores those charges.';
    }
    return null;
  };
  try {
    const invoice = await db('invoices').where({ id: req.params.id }).first(INVOICE_FIELDS);
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const refusal = await removalRefusal(db, invoice);
    if (refusal) return res.status(409).json({ error: refusal });

    // Saved-card claim fence (mirrors apply-credit): a card charge whose
    // process died right after the Stripe call can succeed there while its
    // DB transaction rolls back, leaving this invoice with no payment row
    // and no PI while its stripe_invoice_charge_attempts row is still
    // claimed/submitted. removalRefusal's payment checks above (status,
    // paid_at, payments table) see none of that and would pass, so ask the
    // fence directly before touching anything — not yet in a transaction,
    // so a stale-claim promotion here commits on its own statement.
    try {
      await require('../services/stripe').assertNoInvoiceChargeReconciliationPending(invoice.id);
    } catch (fenceErr) {
      if (['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'].includes(fenceErr.code)) {
        return res.status(409).json({ error: `${fenceErr.message} — resolve it before removing the annual prepay flag` });
      }
      throw fenceErr;
    }

    // Retire an open pay-page session, the one mechanism apply-credit and
    // manual payments use: a customer confirming it after coverage is removed
    // would pay for coverage that no longer exists. Money already moving, or a
    // session that cannot be verified, refuses. Only when there is a flag to
    // remove; the PI id is re-checked under the invoice lock below.
    const openPiId = invoice.stripe_payment_intent_id || null;
    if (invoice.annual_prepay_term_id) {
      const openPi = await retireOpenPaymentIntentBeforeSettlement(invoice, { action: 'removing the annual prepay flag' });
      if (openPi) return res.status(openPi.status).json({ error: openPi.error });
    }

    // Visit invoices this term settled as coverage, which the cancel reopens.
    // Settlement stopped their reminders and the reopen skips the re-arm
    // inside a transaction, so it runs after commit (below).
    let coveredInvoiceIds = [];
    const txResult = await db.transaction(async (trx) => {
      // Chokepoint B (pre-push lock order): the parent-decision gate for the
      // termite term this flag removal cancels is the FIRST lock — gate →
      // customer → invoice → term, the charge path's own order.
      await AnnualPrepayRenewals.acquireTermiteGateAtEntry(trx, { invoiceIds: [invoice.id] });
      // Customer before invoice — the order reverse-prepaid and apply-credit
      // take, and the cancel below locks the customer too — then re-read the
      // invoice under its own lock: a payment landing on it waits for us.
      await trx('customers').where({ id: invoice.customer_id }).forUpdate().first('id');
      const locked = await trx('invoices').where({ id: invoice.id }).forUpdate().first(INVOICE_FIELDS);
      if (!locked || locked.customer_id !== invoice.customer_id
        || locked.annual_prepay_term_id !== invoice.annual_prepay_term_id) {
        throw refuse('This invoice changed while the annual prepay flag was being removed — retry.');
      }
      // A customer opened a NEW payment session after the triage above.
      if ((locked.stripe_payment_intent_id || null) !== openPiId) {
        throw refuse('A new payment session started for this invoice — retry removing the annual prepay flag.');
      }
      const lockedRefusal = await removalRefusal(trx, locked);
      if (lockedRefusal) throw refuse(lockedRefusal);
      // Saved-card claim fence again under the lock (mirrors apply-credit): a
      // charge could have started between the pre-check above and this lock.
      // assertNoInvoiceChargeReconciliationPending can itself WRITE on this
      // same trx (promoting a stale 'claimed' row to 'ambiguous' once its
      // active window has passed) — return a sentinel instead of throwing so
      // the transaction still COMMITS that promotion, and map it to a
      // refusal outside, after commit (same shape as apply-credit's own
      // chargeReconciliationPending handling).
      try {
        await require('../services/stripe').assertNoInvoiceChargeReconciliationPending(invoice.id, trx);
      } catch (fenceErr) {
        if (['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'].includes(fenceErr.code)) {
          return { chargeReconciliationPending: `${fenceErr.message} — resolve it before removing the annual prepay flag` };
        }
        throw fenceErr;
      }
      const termId = locked.annual_prepay_term_id;
      // The invoice survives as an ordinary one: drop the triaged (now
      // cancelled) session with the flag, or every edit refuses it as a live
      // payment.
      await trx('invoices')
        .where({ id: invoice.id })
        .update({
          annual_prepay_term_id: null,
          ...(termId && openPiId ? { stripe_payment_intent_id: null } : {}),
          updated_at: new Date(),
        });
      if (termId) {
        coveredInvoiceIds = await trx('invoices')
          .where({ annual_prepay_covered_term_id: termId, status: 'prepaid' })
          .pluck('id');
        // Canonical cancel in this transaction: stamp clear, covered-invoice
        // reopen, pending-window/WaveGuard credit reversal and the billing-mode
        // reset to the recorded prior mode. throwOnError: an explicit operator
        // action rolls back whole rather than stranding the customer between
        // states.
        const cancelled = await AnnualPrepayRenewals.cancelTermWithRestorations(termId, trx, { throwOnError: true });
        // A decision recorded after the check above leaves the guarded update
        // matching nothing — refuse rather than unlinking a decided term.
        if (!cancelled) {
          throw refuse('This term already has a renewal decision and cannot be removed this way — use the renewal workflow instead.');
        }
        // Detach any scheduled visits attachScheduledServices() stamped while
        // the term was active — pricing-reality-check treats a non-null
        // annual_prepay_term_id as "Annual Prepay", so leaving them linked keeps
        // visits reported/seeded as prepaid after the flag is removed. Only
        // non-terminal rows: a completed/invoiced visit's billing history
        // must not be rewritten by this cleanup. SAME exclusion set
        // clearPrepaidStampsForTerm uses (ADMIN-BUG-R17-FINDING-5) — a
        // narrower hand-picked list here left skipped/rescheduled rows'
        // coverage-history link severed while their stamp (which
        // clearPrepaidStampsForTerm deliberately preserves for those
        // statuses) survived, orphaning the audit trail.
        await trx('scheduled_services')
          .where({ annual_prepay_term_id: termId })
          .whereNotIn('status', Array.from(AnnualPrepayRenewals.PREPAID_UPDATE_EXCLUDED_STATUSES))
          .update({ annual_prepay_term_id: null, updated_at: new Date() });
      }
      // This invoice stops being an annual prepay here. A cancelled term
      // still carrying dispute_suspended_at (a lost dispute, or a
      // reverse-prepaid demotion) is revivable: syncTermForInvoicePayment
      // brings it back when its prepay invoice is paid. Paying this invoice
      // later as an ordinary one must never restore annual coverage, so clear
      // the marker on its cancelled terms. Column-guarded like the stamps.
      const termCols = await AnnualPrepayRenewals.annualPrepayColumns(trx);
      if (termCols.dispute_suspended_at) {
        await trx('annual_prepay_terms')
          .where({ prepay_invoice_id: locked.id })
          .whereIn('status', ['cancelled', 'canceled'])
          .whereNotNull('dispute_suspended_at')
          .update({ dispute_suspended_at: null, updated_at: new Date() });
      }
      return null;
    });

    if (txResult?.chargeReconciliationPending) {
      return res.status(409).json({ error: txResult.chargeReconciliationPending });
    }

    // Re-arm reminders on the invoices the cancel actually reopened (a
    // cash-paid one keeps its coverage marker and is skipped), the same way
    // reverse-prepaid does: resumeSequenceIfSystemResumable leaves an office
    // stop stopped, and scheduleForInvoice creates a sequence if none exists.
    if (coveredInvoiceIds.length) {
      const FollowUps = require('../services/invoice-followups');
      const reopenedIds = await db('invoices')
        .whereIn('id', coveredInvoiceIds)
        .whereNull('annual_prepay_covered_term_id')
        .pluck('id');
      for (const reopenedId of reopenedIds) {
        try {
          await FollowUps.resumeSequenceIfSystemResumable(reopenedId);
          await FollowUps.scheduleForInvoice(reopenedId);
        } catch (err) {
          logger.warn(`[admin-invoices:remove-annual-prepay] follow-up re-arm failed for ${reopenedId}: ${err.message}`);
        }
      }
    }

    const updated = await InvoiceService.getById(invoice.id);
    res.json({ ok: true, invoice: updated });
  } catch (err) { next(err); }
});

// POST /:id/archive — tuck a voided invoice out of the default list view.
// Void-only precondition: refusing paid/sent/draft because "archive" is
// meaningful only as a final shelving step on a row that has no activity
// left. Returns the updated row so the UI can update in place.
// Named so the Intelligence Bar's archive_invoice card (archiveInvoiceFromBar, below) runs this very handler.
// req.ibExpectedArchive is set only by that shim (never an HTTP field): the invoice version the card showed.
const invoiceArchiveHandler = async (req, res, next) => {
  try {
    const { invoiceVersionChanged, applyInvoiceVersion } = require('../services/invoice-bar-expected');
    const expected = req.ibExpectedArchive || null;
    const invoice = await db('invoices').where({ id: req.params.id }).first();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    if (invoiceVersionChanged(invoice, expected)) {
      return res.status(409).json({ error: 'Invoice changed while archiving — re-check and retry', code: 'PREVIEW_CHANGED' });
    }
    if (invoice.status !== 'void') {
      return res.status(400).json({ error: `Only voided invoices can be archived (current status: ${invoice.status})` });
    }
    if (invoice.archived_at) return res.json(invoice);  // idempotent
    const [updated] = await applyInvoiceVersion(db('invoices').where({ id: req.params.id }), expected)
      .update({ archived_at: db.fn.now(), updated_at: db.fn.now() })
      .returning('*');
    if (!updated && expected) {
      return res.status(409).json({ error: 'Invoice changed while archiving — re-check and retry', code: 'PREVIEW_CHANGED' });
    }
    res.json(updated);
  } catch (err) { next(err); }
};
router.post('/:id/archive', requireAdmin, invoiceArchiveHandler);

// GET /:id/receipt-address — the address this invoice's documents display
// (receipt page, PDF, billing emails): its frozen snapshot, else the live
// customer address.
router.get('/:id/receipt-address', async (req, res, next) => {
  try {
    const { getInvoiceDisplayedAddress } = require('../services/invoice-address');
    const address = await getInvoiceDisplayedAddress(db, req.params.id);
    if (!address) return res.status(404).json({ error: 'Invoice not found' });
    res.json({ address });
  } catch (err) { next(err); }
});

// PUT /:id/receipt-address — correct the address printed on ONE invoice and
// its receipt, at any status (a paid invoice included). Presentation only:
// amounts, status, the customer profile and payer bill-to are untouched, and
// nothing is re-sent — the operator resends the receipt if they want to.
// The before/after audit row commits with the change.
router.put('/:id/receipt-address', async (req, res, next) => {
  try {
    const { correctInvoiceAddressAudited } = require('../services/invoice-address');
    const result = await correctInvoiceAddressAudited(db, req.params.id, req.body || {}, {
      actorId: req.technicianId || null, ip: req.ip, userAgent: req.get('user-agent') || null,
    });
    if (!result) return res.status(404).json({ error: 'Invoice not found' });
    if (result.drift === 'void') return res.status(409).json({ error: 'A void invoice\'s address cannot be changed.', code: 'invoice_void' });
    res.json({ address: result.after });
  } catch (err) {
    if (err?.isOperational && err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    next(err);
  }
});

// POST /:id/unarchive — pulls an archived invoice back into the default view.
// Named so the Intelligence Bar's unarchive_invoice card (unarchiveInvoiceFromBar, below) runs this very handler.
// req.ibExpectedUnarchive is set only by that shim (never an HTTP field): the invoice version the card showed.
const invoiceUnarchiveHandler = async (req, res, next) => {
  try {
    const { invoiceVersionChanged, applyInvoiceVersion } = require('../services/invoice-bar-expected');
    const expected = req.ibExpectedUnarchive || null;
    const invoice = await db('invoices').where({ id: req.params.id }).first();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    if (invoiceVersionChanged(invoice, expected)) {
      return res.status(409).json({ error: 'Invoice changed while unarchiving — re-check and retry', code: 'PREVIEW_CHANGED' });
    }
    if (!invoice.archived_at) return res.json(invoice);  // idempotent
    const [updated] = await applyInvoiceVersion(db('invoices').where({ id: req.params.id }), expected)
      .update({ archived_at: null, updated_at: db.fn.now() })
      .returning('*');
    if (!updated && expected) {
      return res.status(409).json({ error: 'Invoice changed while unarchiving — re-check and retry', code: 'PREVIEW_CHANGED' });
    }
    res.json(updated);
  } catch (err) { next(err); }
};
router.post('/:id/unarchive', requireAdmin, invoiceUnarchiveHandler);

// POST /:id/send-receipt — operator-triggered receipt delivery for a paid
// invoice. Hits the branded email + the invoice_receipt SMS template, then
// stamps invoices.receipt_sent_at so the UI can mark the service closed.
// Body: { memo?: string (≤400 chars), via?: 'email'|'sms'|'both' (default 'both') }
router.post('/:id/send-receipt', requireAdmin, async (req, res, next) => {
  try {
    const { memo, via = 'both' } = req.body || {};
    // The one writer, shared with the Intelligence Bar resend_receipt tool.
    const { status, body, delivery } = await sendInvoiceReceipt(req.params.id, { memo, via, actorTechnicianId: req.technicianId || null });
    // Per-leg certainty ('sent' | 'not_sent' | 'unknown' | 'not_requested') rides along so the dialog
    // never offers to resend a text or email that may already have reached the customer.
    res.status(status).json(body && delivery ? { ...body, delivery } : body);
  } catch (err) { next(err); }
});

// POST /:id/record-payment — log an off-Stripe payment (cash, check,
// Zelle, Venmo, or other) against an open invoice. Marks the invoice paid,
// stops the follow-up sequence, and optionally fires the receipt in
// the same call so the operator can close the bill in one tap.
//
// Body: {
//   method:       'cash' | 'check' | 'zelle' | 'venmo' | 'paypal' | 'other'  (required)
//   reference?:   string  — check #, Zelle confirmation, Venmo/PayPal transaction ID, etc.  (≤200 chars)
//   note?:        string  — operator note appended to invoice notes  (≤400 chars)
//   sendReceipt?: boolean — fire receipt SMS/email after marking paid (default true)
//   via?:         'email' | 'sms' | 'both'  — receipt channels (default 'both')
//   amount?:      number  — dollars received (owner 2026-10-29). Absent = the whole balance owed, as before. Equal to the balance owed =
//                 the same. Less = a PART payment, only behind GATE_PARTIAL_PAYMENTS (no receipt, the invoice stays open). More = 400.
//                 Ignored for the Intelligence Bar card, which records the whole balance only.
//   checkoutTender?: true  — sent by the dispatch checkout's Cash / Check sheet, with totalSeen (the amount in dollars the sheet showed).
//                 With GATE_CHECKOUT_TENDER_RECEIPT on it overrides sendReceipt (the receipt goes through the automatic receipt queue,
//                 which honors the customer's receipt choices) and records exactly that amount as amount + owedSeen (a balance that
//                 moved since is the usual 409). Cash and check only; ignored for the Intelligence Bar card.
// }
//
// Settlement semantics (refusals, tenders, ledger, receipt) are documented on
// recordManualPayment in services/invoice-manual-payment.js.
const VALID_PAYMENT_PLAN_FREQUENCIES = ['weekly', 'biweekly', 'monthly'];

function parsePositiveMoney(value, field) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    const err = new Error(`${field} must be a positive amount`);
    err.statusCode = 400;
    err.isOperational = true;
    throw err;
  }
  return Math.round(amount * 100) / 100;
}

function parseDateOnly(value, field) {
  if (!value) {
    const err = new Error(`${field} is required`);
    err.statusCode = 400;
    err.isOperational = true;
    throw err;
  }
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) {
    const err = new Error(`${field} must be a valid YYYY-MM-DD date`);
    err.statusCode = 400;
    err.isOperational = true;
    throw err;
  }
  return String(value).slice(0, 10);
}

// A payment plan's dates must not be in the past, and the first payment cannot come before the plan starts (the same rules
// the Intelligence Bar card applies). Equal dates are fine. Both are YYYY-MM-DD strings, so they compare as text.
function assertPaymentPlanDates(planStartDate, nextPaymentDate, today) {
  const problem = (planStartDate < today && 'planStartDate cannot be in the past')
    || (nextPaymentDate < today && 'nextPaymentDate cannot be in the past')
    || (nextPaymentDate < planStartDate && 'nextPaymentDate cannot be before planStartDate');
  if (!problem) return;
  const err = new Error(problem);
  err.statusCode = 400;
  err.isOperational = true;
  throw err;
}

// req.ibApprovedPayment is set only by recordPaymentFromBar (the Intelligence Bar card): the amount due the card showed, the
// card's settlementFence (its invoice pin, held-report and annual-plan checks, run before the Stripe retirement and again under
// the invoice row lock), and that the invoice is still
// the customer's own (re-proved under the row lock, like the Zelle paths). The Invoices page never sets it, so its call is unchanged.
// A part payment (GATE_IB_RECORD_PAYMENT_PARTIAL, owner 2026-10-29) adds `part: { amountCents, owedCentsSeen }` to the approval, built from the
// card's own pin and never from the request body; the writer then gets the internal barApprovedPart marker (and re-checks both gates).
const cardPinsOf = (req, tech) => (req.ibApprovedPayment
  ? {
    expectedAmountCents: req.ibApprovedPayment.expectedAmountCents,
    settlementFence: req.ibApprovedPayment.settlementFence,
    requireSelfPay: true,
    ...(req.ibApprovedPayment.part ? { barApprovedPart: true } : {}),
  }
  // A technician never settles a payer-billed invoice, and records the whole balance only, at the amount their sheet showed.
  : isTechnicianRequest(req) && { requireSelfPay: true, billingTech: tech, expectedAmountCents: seenCentsOf(req.body) });

// The card is told what the post-payment closeout did (the Invoices page's answer is unchanged).
const cardResultOf = (req, closeout) => (req.ibApprovedPayment ? { closeout: closeout || null } : {});

// Named so the Intelligence Bar's record_payment card (recordPaymentFromBar, below) runs this very handler.
// The dispatch checkout's Cash or Check sheet marks its body `checkoutTender: true` with `totalSeen`, the amount owed it showed and the
// technician took (GATE_CHECKOUT_TENDER_RECEIPT, owner 2026-11-18, after a check paid at the visit got no receipt): the receipt is queued
// with the payment, and that amount is recorded through the page's own amount + owedSeen fence (checked before any Stripe session is
// retired and again under the invoice lock), so the receipt never confirms a sum nobody took. Cash and check only (the two tenders the
// sheets take), never the Intelligence Bar card. The tender also carries requireSelfPay, so a payer assigned while the sheet was
// open is refused (409) before anything is written. Returns null (not a checkout tender: the body stands, as before), { totalSeenCents, receiptHoldMs },
// or { invalid: true } (a marked tender with no usable amount, or one that is not a JSON number: refused, nothing recorded).
const CHECKOUT_TENDER_METHODS = ['cash', 'check'];
// The amount owed the sheet showed, in whole cents; null when it is missing, not a JSON number or not a usable amount.
function seenCentsOf(body) {
  const totalSeen = body?.totalSeen;
  if (typeof totalSeen !== 'number') return null;
  const cents = Math.round(totalSeen * 100);
  return Number.isFinite(totalSeen) && cents > 0 && Math.abs(totalSeen * 100 - cents) < 1e-6 ? cents : null;
}
// The payment came from a photo of the check: its receipt waits while the screen offers Undo.
const fromPhoto = (req) => req.body?.holdReceipt === true;
// A photo records a payment by itself only while Undo can take it back, and never the same check twice. The writer asks before it touches the customer's pay page and again
// under the invoice lock.
const photoFenceOf = (req) => (fromPhoto(req) ? {
  // 'none': a visit that starts between this check and the payment is left open, so the payment can still be undone.
  settlementFence: Object.assign(async (conn, locked) => {
    const invoice = locked || await conn('invoices').where({ id: req.params.id }).first();
    const already = await findDuplicateCheckWarning(conn, {
      customerId: invoice.customer_id, checkNumber: String(req.body.reference || '').trim(), amountCents: seenCentsOf(req.body), recDate: etDateString(),
    });
    const problem = already || ((await paymentWouldBePermanent(conn, invoice)) && 'This payment could not be undone');
    if (!problem) return true;
    throw Object.assign(new Error(`${problem}, so the photo did not record it. Check the number, then tap Record payment.`), { statusCode: 409, isOperational: true });
  }, { closeoutTarget: 'none' }),
} : {});
// What the screen's Undo takes back: the payment just recorded, while the undo rules allow it. Not known = no Undo.
async function photoUndoOf(req, settledPaymentId) {
  if (!fromPhoto(req)) return {};
  const undo = await describeManualPaymentUndo(req.params.id).catch(() => null);
  return undo?.eligible && undo.payment.id === settledPaymentId ? { paymentId: settledPaymentId } : {};
}
const photoCheckOf = (body) => checkPhotoLive() && body.checkoutTender === true && body.method === 'check' && typeof body.reference === 'string' && /^\d{1,10}$/.test(body.reference);
function checkoutTenderOf(req) {
  const { checkoutTender, method } = req.body || {};
  const totalSeenCents = seenCentsOf(req.body);
  // A technician takes cash or a check only, and always says what the sheet showed, whatever the receipt gate says.
  if (isTechnicianRequest(req) && !(totalSeenCents && CHECKOUT_TENDER_METHODS.includes(method))) return { invalid: true };
  // Switched off while the photo was being read: nothing is recorded without the amount check, the held receipt and Undo.
  // It also always names the check number it read and, like every visit checkout, the amount it showed.
  if (fromPhoto(req) && !photoCheckOf(req.body)) return { invalid: true };
  if (checkoutTender !== true || !CHECKOUT_TENDER_METHODS.includes(method) || req.ibApprovedPayment || !checkoutTenderReceiptLive()) return null;
  return totalSeenCents ? { totalSeenCents, receiptHoldMs: fromPhoto(req) ? UNDO_WINDOW_MS : 0 } : { invalid: true };
}

const recordPaymentHandler = async (req, res, next) => {
  try {
    const { id } = req.params;
    const {
      method,
      reference,
      note,
      sendReceipt = true,
      via = 'both',
      amount,
      owedSeen,
    } = req.body || {};

    if (!method || !VALID_PAYMENT_METHODS.includes(method)) {
      return res.status(400).json({
        error: `method must be one of: ${VALID_PAYMENT_METHODS.join(', ')}`,
      });
    }
    // The amount the office typed, in whole cents. Only the Invoices page sends one: the Intelligence Bar card records the whole balance,
    // fenced by its own expectedAmountCents, so a stray amount in its body is dropped here. The one exception is a part payment the card
    // priced (req.ibApprovedPayment.part, internal, built by the bar's tool only for a part card): its figures come from that approval, never
    // from the body, and the writer refuses it (400, nothing recorded, never a whole-balance fallback) unless both part gates are on.
    let amountCents = null;
    let barOwedCentsSeen = null;
    const barPart = req.ibApprovedPayment?.part || null;
    if (barPart) {
      amountCents = barPart.amountCents;
      barOwedCentsSeen = barPart.owedCentsSeen;
    } else if (amount != null && amount !== '' && !req.ibApprovedPayment) {
      const dollars = Number(amount);
      amountCents = Math.round(dollars * 100);
      if (!Number.isFinite(dollars) || !(amountCents > 0) || Math.abs(dollars * 100 - amountCents) > 1e-6) {
        return res.status(400).json({ error: 'amount must be a dollar amount above $0.00, with at most two decimals' });
      }
    }
    // The amount owed the page showed beside that amount: the writer refuses when it is no longer what is owed (a repeat submit).
    let owedCentsSeen = barOwedCentsSeen;
    if (!barPart && amountCents != null && owedSeen != null && owedSeen !== '') {
      const dollars = Number(owedSeen);
      owedCentsSeen = Number.isFinite(dollars) ? Math.round(dollars * 100) : null;
    }
    const checkout = checkoutTenderOf(req);
    if (checkout?.invalid) return res.status(400).json({ error: 'Open the visit again and take the payment again. Nothing was recorded.' });
    if (checkout) {
      amountCents = checkout.totalSeenCents;
      owedCentsSeen = checkout.totalSeenCents;
    }
    if (sendReceipt && !['email', 'sms', 'both'].includes(via)) {
      return res.status(400).json({ error: "via must be 'email', 'sms', or 'both'" });
    }
    const recordedBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';

    // Guards, PI retirement, the collection transaction, ledger row, side
    // effects and the receipt all live in services/invoice-manual-payment.js
    // — the one manual-settlement path (shared with the Zelle notice
    // reconciler). Refusals arrive as statusCode-shaped errors.
    const { invoice, receipt, closeout, partial, settledPaymentId } = await bellForCommitted(req, (tech) => recordManualPayment(id, {
      method, reference, note, recordedBy, sendReceipt: Boolean(checkout) || sendReceipt, via, recordedByTechnicianId: req.technicianId || null,
      // requireSelfPay: the checkout refuses in-person collection for a payer-billed visit when it opens, but a Bill-To change
      // while the sheet is open can keep the same balance. The existing self-pay fence (pre-lock and on the locked row) refuses it.
      ...(checkout ? { checkoutTender: true, requireSelfPay: true, receiptHoldMs: checkout.receiptHoldMs, ...photoFenceOf(req) } : {}),
      ...(amountCents != null ? { amountCents, owedCentsSeen } : {}),
      ...cardPinsOf(req, tech),
    }), ({ settledAmount, settledPaymentId }) => ({ what: `${money(settledAmount)} ${method} payment`, did: 'recorded it', paymentId: settledPaymentId }));
    res.json({ ok: true, invoice: invoiceForCaller(req, invoice), receipt, ...(await photoUndoOf(req, settledPaymentId)), ...(partial ? { partial } : {}), ...cardResultOf(req, closeout) });
  } catch (err) {
    // 400 / 404 refusals and the 409-shaped conflicts (combined-session
    // reservation, PI in flight, lost race — the latter carries the
    // invoice's current status) surface as-is, not as 500s.
    if ([400, 404, 409].includes(err.statusCode)) {
      return res.status(err.statusCode).json({
        error: err.message,
        ...(err.currentStatus !== undefined ? { current_status: err.currentStatus } : {}),
        // A card's pin (amount due / invoice version), or the amount the page typed no longer matching what is owed.
        ...(err.drift || err.amountMismatch ? { code: 'PREVIEW_CHANGED' } : {}),
      });
    }
    logger.error(`[admin-invoices] record-payment failed: ${err.message}`);
    next(err);
  }
};
router.post('/:id/record-payment', billingAccess(customerOfInvoice), recordPaymentHandler);

// GET /:id/check-photo — does the Check screen offer a photo? Not when the payment could not be undone. POST { photo } (a JPEG data URL) → { number, amountCents }, each null when it was
// not read clearly. Nothing is recorded or kept here (services/check-photo.js). 404 while GATE_CHECK_PHOTO is off.
router.get('/:id/check-photo', billingAccess(customerOfInvoice), async (req, res, next) => {
  if (!checkPhotoLive()) return res.status(404).json({ error: 'Not found' });
  try {
    const invoice = await db('invoices').where({ id: req.params.id }).first();
    if (!invoice) return res.status(404).json({ error: 'Not found' });
    return res.json({ enabled: !(await paymentWouldBePermanent(db, invoice)) });
  } catch (err) {
    return next(err);
  }
});
router.post('/:id/check-photo', billingAccess(customerOfInvoice), async (req, res, next) => {
  if (!checkPhotoLive()) return res.status(404).json({ error: 'Not found' });
  try {
    const invoice = await db('invoices').where({ id: req.params.id }).first();
    if (!invoice) return res.status(404).json({ error: 'Not found' });
    // The visit may have moved on since the button was offered: no photo is sent to be read for a payment it could not record.
    if (await paymentWouldBePermanent(db, invoice)) return res.status(409).json({ error: 'This check can’t be recorded from a photo any more. Type the check number.' });
    return res.json(await readCheckPhoto({ invoiceId: req.params.id, technicianId: req.technicianId, photo: req.body?.photo }));
  } catch (err) {
    return err.statusCode ? res.status(err.statusCode).json({ error: err.message }) : next(err);
  }
});

// GET /:id/undo-payment — can the manual payment on this invoice be undone? The Invoices page asks before it opens the confirm, so the
// rules live in one place (services/invoice-manual-payment-undo.js). 404 while GATE_UNDO_MANUAL_PAYMENT is off.
router.get('/:id/undo-payment', requireAdmin, async (req, res, next) => {
  try {
    if (!undoManualPaymentLive()) return res.status(404).json({ error: 'Not found' });
    res.json(await describeManualPaymentUndo(req.params.id));
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: err.message });
    next(err);
  }
});

// POST /:id/undo-payment — reverse a manual payment, also on a later day or after its receipt went out (owner 2026-12-28). The admins get
// a Billing bell each time. `correction` in the answer is the text the page may offer to send; nothing is sent here.
// Body: { reason: string (required, <=400 chars), paymentId: the payment id GET returned (required; a different payment now → 409) }. The writer is undoManualPayment (also the future Intelligence Bar tool's); refusals
// arrive as statusCode-shaped errors (400 no reason, 404, 409 not eligible with a plain `error` and a `code`). 404 while the gate is off.
router.post('/:id/undo-payment', billingAccess(customerOfInvoice), async (req, res, next) => {
  try {
    if (!undoManualPaymentLive()) return res.status(404).json({ error: 'Not found' });
    const undoneBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';
    const result = await undoManualPayment(req.params.id, {
      reason: req.body?.reason, paymentId: req.body?.paymentId, undoneBy, undoneByTechnicianId: req.technicianId || null, billingTech: billingTech(req),
    });
    // Its own key: the bell for recording this payment carries the payment's id.
    await alertTechBilling(req, {
      invoice: result.invoice, what: `undone $${result.payment.amount.toFixed(2)} payment`, did: `undid a ${result.payment.method} payment`,
      paymentId: `undo:${result.payment.id}`, office: true,
    });
    // The correction text (the customer's number and message) is the office's.
    res.json({ ok: true, ...result, invoice: invoiceForCaller(req, result.invoice), ...(isTechnicianRequest(req) ? { correction: undefined } : {}) });
  } catch (err) {
    if ([400, 404, 409].includes(err.statusCode)) {
      return res.status(err.statusCode).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    logger.error(`[admin-invoices] undo-payment failed: ${err.message}`);
    next(err);
  }
});


// GET /:id/credit-context — available account credit + this invoice's
// amount due, for the Apply-credit / Mark-prepaid modal.
router.get('/:id/credit-context', async (req, res, next) => {
  try {
    const invoice = await db('invoices').where({ id: req.params.id })
      .first('id', 'customer_id', 'total', 'credit_applied', 'amount_paid', 'status', 'invoice_number');
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    const total = CustomerCredit.round2(invoice.total || 0);
    const amountDue = invoiceAmountDue(invoice);
    const balance = (await CustomerCredit.getBalance(invoice.customer_id)) || 0;
    res.json({
      customer_id: invoice.customer_id,
      invoice_number: invoice.invoice_number,
      total,
      credit_applied: CustomerCredit.round2(invoice.credit_applied || 0),
      amount_due: amountDue,
      balance,
    });
  } catch (err) { next(err); }
});

// POST /:id/apply-credit — draw down the customer's account credit to cover
// this invoice in full and mark it prepaid (the prepaid / quarterly-prepay
// flow). Account credit is the holding bucket for money paid ahead (recorded
// via Customer 360 "Issue credit") or any goodwill/adjustment. Revenue is
// recognized when cash is RECEIVED (a cash-backed prepayment books its payment
// row at issuance), NOT here — applying credit only covers the invoice.
//
// Body: {
//   waiveSetupFee?: boolean — record that the WaveGuard initial/setup fee was
//                             waived for this prepaid invoice (flag only, like
//                             the annual-prepay setupFeeWaived display flag —
//                             does NOT recompute line-item totals).
//   note?:          string  — operator note (≤400 chars).
// }
//
// Full coverage only: credit must cover the entire amount due. Partial
// application is deliberately NOT supported — leaving an invoice collectible
// for a remainder would let the Stripe/Terminal pay paths still charge the
// full `invoice.total` (they price off total, not total − credit), over-
// collecting. To prepay part of a bill, lower the invoice first.
//
// On success the invoice becomes terminal `prepaid` (+ `paid_at`, so AR
// dashboards and annual-prepay activation — both keyed on `paid_at` — treat
// it as closed). Any already-open PaymentIntent is cancelled first so a stale
// session can't charge the card after the credit is consumed; if that PI has
// money in flight the request is refused for manual review.

// req.ibApprovedCredit is set only by applyCreditFromBar (never an HTTP field): what the card showed, checked again under the
// customer and invoice locks. The page passes none.
async function assertCardStillHolds(approved, trx, locked) {
  if (!approved) return;
  const customer = await trx('customers').where({ id: locked.customer_id }).first('account_credits');
  const plan = await trx('payment_plans').where({ invoice_id: locked.id, status: 'active' }).first('id');
  const annualTerm = await require('../services/invoice-prepay').resolveInvoiceTermId(locked, trx, { strict: true });
  const { cardFactsOf } = require('../services/intelligence-bar/apply-credit-tools');
  const cents = (value) => Math.round(Number(value) * 100);
  const same = cents(invoiceAmountDue(locked)) === approved.dueCents && cents(customer.account_credits) === approved.balanceCents
    && (plan?.id || null) === approved.paymentPlanId && !annualTerm
    && JSON.stringify(cardFactsOf(locked)) === JSON.stringify(approved.facts);
  if (!same) throw Object.assign(new Error('The invoice or the credit changed after the card was shown'), { statusCode: 409, isOperational: true });
}

// A visit the card named closes only as the card showed it; one the card did not name stays open.
function cardCloseoutPins(approved) {
  return approved ? { approvedTarget: approved.closeout?.visitId || 'none', approvedVisit: approved.closeout } : {};
}

// Kept with the settlement, as recordManualPayment does, so the retry sweep honors the same visit. Only for the bar's card.
async function recordCardCloseoutPin(trx, invoiceId, req) {
  if (!req.ibApprovedCredit) return;
  const { approvedTarget, approvedVisit } = cardCloseoutPins(req.ibApprovedCredit);
  await require('../services/invoice-issued-closeout')
    .recordApprovedPaidCloseoutTarget(invoiceId, approvedTarget, { conn: trx, actorTechnicianId: req.technicianId, approvedVisit });
}

async function runApplyCreditPostCommitEffects({
  id, covered, cover, balanceAfter, recordedBy, trimmedNote, technicianId, actorRole, approvedCredit,
}) {
  try {
    const FollowUps = require('../services/invoice-followups');
    await FollowUps.stopOnPayment(id);
  } catch (err) {
    logger.warn(`[admin-invoices:apply-credit] stopOnPayment failed: ${err.message}`);
  }

  try {
    const ReviewService = require('../services/review-request');
    await ReviewService.enrollForPaidInvoice(covered, { source: 'apply_credit' });
  } catch (err) {
    logger.warn(`[admin-invoices:apply-credit] review enrollment failed: ${err.message}`);
  }

  const final = await db('invoices').where({ id }).first();
  try {
    await AnnualPrepayRenewals.syncTermForInvoicePayment(final);
  } catch (err) {
    logger.warn(`[admin-invoices:apply-credit] annual prepay activation failed: ${err.message}`);
  }

  try {
    await require('../services/setup-fee-alert-reconcile').reconcileSetupFeeAlertForInvoice(final);
  } catch (err) {
    logger.warn(`[admin-invoices:apply-credit] setup-fee alert reconcile failed: ${err.message}`);
  }

  try {
    const { closeOutVisitForIssuedInvoice } = require('../services/invoice-issued-closeout');
    await closeOutVisitForIssuedInvoice({
      invoiceId: id,
      trigger: 'paid',
      actorTechnicianId: technicianId || null,
      actorRole: actorRole || null,
      ...cardCloseoutPins(approvedCredit),
    });
  } catch (err) {
    logger.warn(`[admin-invoices:apply-credit] visit closeout failed: ${err.message}`);
  }

  await db('activity_log').insert({
    customer_id: covered.customer_id,
    action: 'invoice_marked_prepaid',
    description: `$${cover.toFixed(2)} account credit applied to ${covered.invoice_number}`
      + ` — marked PREPAID (remaining credit $${balanceAfter.toFixed(2)}) — ${recordedBy}`
      + (trimmedNote ? ` — ${trimmedNote.slice(0, 120)}` : ''),
  }).catch((err) => logger.warn(`[admin-invoices:apply-credit] activity_log insert failed: ${err.message}`));

  return final;
}

router.post('/:id/apply-credit', requireAdmin, async (req, res, next) => {
  try {
    const { id } = req.params;
    const { waiveSetupFee = false, note } = req.body || {};
    const trimmedNote = typeof note === 'string' ? note.trim().slice(0, 400) : '';
    const recordedBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';

    // ── Pre-checks (no lock): status, amount due, sufficient balance ──
    const invoice = await db('invoices').where({ id }).first();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    // Third-party Bill-To: account credit belongs to the homeowner. A
    // payer-billed or statement-accrued invoice is owed by the payer, not the
    // homeowner — drawing down the service customer's credit to mark the AP
    // invoice prepaid would consume the wrong party's money. Reject it before
    // any state change (and re-check inside the locked transaction below).
    if (invoice.payer_id || invoice.payer_statement_id || invoiceWithdrawnFromCustomer(invoice)) {
      return res.status(400).json({ error: 'Invoice is billed to a third-party payer — account credit cannot be applied to payer invoices' });
    }
    try {
      assertInvoiceCollectible(invoice);
    } catch (err) {
      return res.status(invoice.status === 'processing' ? 409 : 400).json({ error: err.message });
    }
    const total = CustomerCredit.round2(invoice.total || 0);
    if (total <= 0) {
      return res.status(400).json({ error: 'Invoice has no amount to collect (total is $0)' });
    }
    const amountDue = invoiceAmountDue(invoice);
    if (amountDue <= 0) {
      return res.status(400).json({ error: 'Invoice is already fully covered by credit' });
    }
    const balance = (await CustomerCredit.getBalance(invoice.customer_id)) || 0;
    if (balance + 0.005 < amountDue) {
      return res.status(400).json({
        error: `Insufficient account credit — balance is $${balance.toFixed(2)}, `
          + `invoice needs $${amountDue.toFixed(2)}. Issue more credit first, or lower the invoice.`,
      });
    }

    // ── Cancel any open collection session (pre-lock Stripe triage) ──
    // openPiId is re-checked under the row lock below (a PI stamped between
    // this triage and the lock means a concurrent /setup won the seam).
    const openPiId = invoice.stripe_payment_intent_id || null;
    const openPi = await retireOpenPaymentIntentBeforeSettlement(invoice, { action: 'applying credit' });
    if (openPi) return res.status(openPi.status).json({ error: openPi.error });

    // ── Atomic credit draw-down + prepaid transition ──
    let outcome;
    try {
      outcome = await db.transaction(async (trx) => {
        // Codex pre-push P2 (round 2 of the owner's audit): lock the
        // customer row before the invoice row — postCreditMovement below
        // also locks the customer, and this route's old invoice-then-
        // customer order could deadlock against the customer-first order
        // settleZeroBalance now uses (server/services/invoice.js). The
        // pre-transaction `invoice` read above already carries customer_id.
        await trx('customers').where({ id: invoice.customer_id }).forUpdate().first('id');
        const locked = await trx('invoices').where({ id }).forUpdate().first();
        if (!locked) {
          const err = new Error('Invoice not found'); err.statusCode = 404; err.isOperational = true; throw err;
        }
        // Local pre-push audit P1 (round 2, Claude fallback): the customer
        // lock above is sourced from the UNLOCKED pre-transaction `invoice`
        // read — the removed invoice-first code used to lock the customer
        // off `locked.customer_id`, read fresh under the invoice's own
        // lock, which was merge-safe. A customer merge repointing this
        // invoice's owner between that outer read and this lock would
        // otherwise hold the WRONG (retired) customer while
        // postCreditMovement below posts against the invoice's CURRENT
        // (survivor) customer with no lock on it — the exact race
        // settleZeroBalance's own owner-changed guard
        // (server/services/invoice.js) exists to close. Re-verify here too.
        if (locked.customer_id !== invoice.customer_id) {
          const err = new Error('This invoice\'s owner changed — retry applying credit');
          err.statusCode = 409; err.isOperational = true; throw err;
        }
        if (locked.payer_id || locked.payer_statement_id || invoiceWithdrawnFromCustomer(locked)) {
          const err = new Error('Invoice is billed to a third-party payer — account credit cannot be applied to payer invoices');
          err.statusCode = 409; err.isOperational = true; throw err;
        }
        try {
          assertInvoiceCollectible(locked);
        } catch (err) {
          err.statusCode = locked.status === 'processing' ? 409 : 400; err.isOperational = true; throw err;
        }
        // Saved-card claim fence (ADMIN-BUG-R20, mirrors recordManualPayment):
        // a card charge whose process died right after the Stripe call
        // leaves this invoice 'sent' with its stripe_invoice_charge_attempts
        // row still 'claimed'/submitted. Every other collection rail asks
        // assertNoInvoiceChargeReconciliationPending first — applying account
        // credit here without it would draw down the customer's credit while
        // that same card charge is still pending reconciliation (double
        // collection once the webhook lands and quarantines it as an orphan).
        // Codex round-2 P2: assertNoInvoiceChargeReconciliationPending can
        // itself WRITE on this same trx — promoting a stale 'claimed' row
        // to 'ambiguous' once its active window has passed
        // (promoteStaleSavedCardClaim, services/stripe.js). Re-throwing
        // its mapped error here would roll back that promotion along with
        // everything else in this transaction, so every LATER attempt
        // re-reads the same stale, not-yet-promoted claim and keeps
        // reporting "in progress" forever instead of "ambiguous,
        // reconcile it". Return a refusal sentinel instead (mirrors
        // recordManualPayment's chargeReconciliationPending) so the
        // transaction COMMITS — the promotion sticks — and map it to 409
        // outside, after commit.
        try {
          await require('../services/stripe').assertNoInvoiceChargeReconciliationPending(id, trx);
        } catch (fenceErr) {
          if (['STRIPE_CHARGE_IN_PROGRESS', 'STRIPE_AMBIGUOUS_OUTCOME', 'STRIPE_CHARGED_DB_FAILED'].includes(fenceErr.code)) {
            return { chargeReconciliationPending: `${fenceErr.message} — resolve it before applying credit` };
          }
          throw fenceErr;
        }
        // A customer could have opened /pay/:token/setup between our pre-lock
        // PI triage and this row lock, minting a NEW PaymentIntent (its own
        // lock released by now). If the invoice's PI changed from the one we
        // triaged/cancelled, refuse — the operator retries and the new PI gets
        // triaged. Without this, we'd consume credit while a live client
        // secret could still charge the card.
        if ((locked.stripe_payment_intent_id || null) !== (openPiId || null)) {
          const err = new Error('A new payment session started for this invoice — retry applying credit');
          err.statusCode = 409; err.isOperational = true; throw err;
        }
        const lockedDue = invoiceAmountDue(locked);
        if (lockedDue <= 0) {
          const err = new Error('Invoice is already fully covered by credit'); err.statusCode = 400; err.isOperational = true; throw err;
        }
        await assertCardStillHolds(req.ibApprovedCredit, trx, locked);
        // Visit fence under the same lock (mirrors recordManualPayment): a
        // cancelled / no-show / skipped visit's invoice takes no credit —
        // the cancel voids it (restoring credit); consuming credit against
        // it here would race that void (#3878 r2).
        // Lock order customer → visit (same as recordManualPayment and the
        // rest of the repo): the customer row is already locked above (moved
        // ahead of the invoice lock for the Codex P2 fix), so this fence
        // still runs strictly after it.
        {
          const neverRan = await visitRefusesSettlement(trx, locked.scheduled_service_id);
          if (neverRan) {
            const err = new Error(`This invoice's visit is ${neverRan.replace('_', '-')} — no credit was applied. Void or reissue the invoice first.`);
            err.statusCode = 409; err.isOperational = true; err.code = 'visit_never_ran'; throw err;
          }
        }

        // Consume the credit (throws 400 on insufficient balance → rolls back).
        const { balanceAfter } = await CustomerCredit.postCreditMovement({
          customerId: locked.customer_id,
          delta: -lockedDue,
          source: 'invoice_prepaid',
          invoiceId: id,
          note: trimmedNote || null,
          createdBy: recordedBy,
        }, trx);

        const updates = {
          credit_applied: CustomerCredit.round2(CustomerCredit.round2(locked.credit_applied || 0) + lockedDue),
          status: 'prepaid',
          prepaid_prev_status: locked.status,
          prepaid_at: trx.fn.now(),
          prepaid_by: recordedBy,
          // Stamp paid_at so paid_at-keyed paths (AR dashboards, annual-prepay
          // activation) treat the prepaid invoice as closed. Status stays
          // 'prepaid' so collected-revenue stats (keyed on status='paid')
          // don't double-count against the payments ledger row below.
          paid_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        };
        if (waiveSetupFee) updates.setup_fee_waived = true;
        await trx('invoices').where({ id }).update(updates);
        await recordCardCloseoutPin(trx, id, req);
        // Fully credit-covered — any active payment plan is done collecting.
        await PaymentPlans.completeActivePlansForInvoice(id, trx);

        // No payments-ledger row here. Revenue is recognized when cash is
        // RECEIVED — a cash-backed prepayment books its payment row at credit
        // issuance (POST /admin/customers/:id/credits, kind=prepayment);
        // goodwill/adjustment credit is non-cash and never booked. Booking
        // again at application would double-count cash or tax courtesy credit
        // as income (owner decision 2026-06-17).

        return { invoice: locked, cover: lockedDue, balanceAfter };
      });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
      throw err;
    }

    if (outcome?.chargeReconciliationPending) {
      return res.status(409).json({ error: outcome.chargeReconciliationPending });
    }

    const { invoice: covered, cover, balanceAfter } = outcome;
    const final = await runApplyCreditPostCommitEffects({
      id,
      covered,
      cover,
      balanceAfter,
      recordedBy, trimmedNote,
      technicianId: req.technicianId, actorRole: req.techRole, approvedCredit: req.ibApprovedCredit,
    });
    res.json({
      ok: true,
      invoice: final,
      applied: cover,
      fully_covered: true,
      balance: balanceAfter,
    });
  } catch (err) {
    logger.error(`[admin-invoices] apply-credit failed: ${err.message}`);
    next(err);
  }
});

// POST /:id/reverse-prepaid — undo a prepaid invoice: restore the consumed
// account credit to the customer and reopen the invoice for collection. This
// is the repair path for credit applied to the wrong invoice (a prepaid
// invoice is otherwise non-voidable / edit-locked to protect the credit).
//
// Body: { note?: string }
//
// The cash row booked at credit issuance is intentionally left in place — the
// money is simply held as account credit again. Reopens to `sent` (collectible
// again). Body note is appended to the credit ledger + activity entry.
router.post('/:id/reverse-prepaid', requireAdmin, async (req, res, next) => {
  // A DECIDED term (renewal_decision set) must not be touched by this repair
  // path — the renewal workflow owns its paid window. Read-only, mirrors
  // remove-flag's own removalRefusal decided-term check; run BOTH unlocked
  // (pre-transaction) and again under the invoice's row lock, and both BEFORE
  // postCreditMovement — not only before the guarded status update further
  // down — so a decided term is refused before any credit/invoice/stamp
  // mutation (ADMIN-BUG-R17-FINDING-4). Without this, the guarded update
  // matching zero rows left credit already posted, the invoice already
  // reopened and the per-visit stamps already cleared, with the billing-mode
  // reset silently skipped.
  // lock: under the reversal's transaction the term row is locked (after the
  // customer and invoice, the order this route already takes), so a
  // recordDecision cannot commit between this check and the demotion below.
  const decidedTermRefusal = async (conn, termId, { lock = false } = {}) => {
    if (!termId) return null;
    const query = conn('annual_prepay_terms').where({ id: termId });
    if (lock) query.forUpdate();
    const term = await query.first('renewal_decision');
    if (term?.renewal_decision) {
      return `This term already has a renewal decision (${term.renewal_decision}) and cannot be reversed this way — use the renewal workflow instead.`;
    }
    return null;
  };
  try {
    const { id } = req.params;
    const { note } = req.body || {};
    const trimmedNote = typeof note === 'string' ? note.trim().slice(0, 400) : '';
    const recordedBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';

    let outcome;
    try {
      // Codex pre-push P2 (round 2 of the owner's audit): an unlocked
      // pre-read of customer_id, so the customer row can be locked before
      // the invoice row inside the transaction — postCreditMovement below
      // also locks the customer, and this route's old invoice-then-
      // customer order could deadlock against settleZeroBalance's now
      // customer-first order (server/services/invoice.js).
      const preCustomer = await db('invoices').where({ id }).first('customer_id', 'status', 'annual_prepay_term_id');
      if (preCustomer && preCustomer.status === 'prepaid' && preCustomer.annual_prepay_term_id) {
        const preRefusal = await decidedTermRefusal(db, preCustomer.annual_prepay_term_id);
        if (preRefusal) {
          const err = new Error(preRefusal); err.statusCode = 409; err.isOperational = true; throw err;
        }
      }
      outcome = await db.transaction(async (trx) => {
        // Chokepoint B (Codex #4971 pre-push P1, lock order): un-paying a
        // termite annual term moves it out of renewal-charge-eligible state,
        // so the parent-decision gate is this transaction's FIRST lock —
        // before the customer / invoice / term row locks below. The renewal
        // charge holds the gate and then asks for the customer row; taking
        // the rows first made the two wait on each other until the 5s
        // lock_timeout aborted the reversal. No-op without a termite term.
        await AnnualPrepayRenewals.acquireTermiteGateAtEntry(trx, { invoiceIds: [id] });
        if (preCustomer) await trx('customers').where({ id: preCustomer.customer_id }).forUpdate().first('id');
        const locked = await trx('invoices').where({ id }).forUpdate().first();
        if (!locked) {
          const err = new Error('Invoice not found'); err.statusCode = 404; err.isOperational = true; throw err;
        }
        // Local pre-push audit P1 (round 2, Claude fallback): the pre-read
        // above is unlocked and can go stale — a customer merge repointing
        // this invoice's owner in that window would otherwise hold the
        // WRONG (retired) customer while postCreditMovement below posts
        // against the invoice's CURRENT (survivor) customer with no lock
        // on it. Re-verify under the invoice's own lock, same guard as
        // settleZeroBalance's own owner-changed check.
        if (preCustomer && locked.customer_id !== preCustomer.customer_id) {
          const err = new Error('This invoice\'s owner changed — retry reversing the applied credit');
          err.statusCode = 409; err.isOperational = true; throw err;
        }
        // Reversible: a fully-covered prepaid invoice, OR a still-collectible
        // invoice carrying a PARTIAL auto-applied credit. The latter is otherwise
        // edit-locked (credit_applied > 0 blocks editing) with no way to return
        // the credit short of voiding — this is that return path.
        const isPrepaid = locked.status === 'prepaid';
        const isCollectibleWithCredit = !isPrepaid
          && !INVOICE_UNCOLLECTIBLE_STATUSES.includes(locked.status)
          // 'sending' isn't in INVOICE_UNCOLLECTIBLE_STATUSES, but a concurrent
          // send may hold the claim and be delivering a reduced-amount pay link —
          // reversing here would pull the credit out from under it (same race
          // reverseAppliedCredit guards). Refuse while a send is in flight.
          && String(locked.status || '').toLowerCase() !== 'sending'
          && CustomerCredit.round2(locked.credit_applied || 0) > 0;
        if (!isPrepaid && !isCollectibleWithCredit) {
          const err = new Error('Only a prepaid invoice or one with partially applied account credit can be reversed'); err.statusCode = 400; err.isOperational = true; throw err;
        }
        // A partial reversal raises the invoice's amount due (credit_applied → 0),
        // but an active payment plan was built against the REDUCED amount due — its
        // total_balance wouldn't move, so reversing here would under-collect and
        // desync AR. Refuse until the plan is cancelled/recreated. (Mirrors the
        // apply-side active-plan guard; a fully-prepaid invoice is exempt — it is
        // credit-covered with nothing on a collection plan.)
        if (isCollectibleWithCredit) {
          const activePlan = await trx('payment_plans')
            .where({ invoice_id: id, status: 'active' })
            .first('id');
          if (activePlan) {
            const err = new Error('This invoice has an active payment plan built against the reduced balance — cancel or recreate the plan before reversing the applied credit'); err.statusCode = 409; err.isOperational = true; throw err;
          }
        }
        const restore = CustomerCredit.round2(locked.credit_applied || 0);
        if (restore <= 0) {
          const err = new Error('No applied credit to restore'); err.statusCode = 400; err.isOperational = true; throw err;
        }

        // Re-check under the lock: a decision recorded after the unlocked
        // pre-check (above) must still refuse BEFORE any mutation — a
        // partial-credit reversal never activated a term, so this only
        // applies to the fully-prepaid case.
        if (isPrepaid && locked.annual_prepay_term_id) {
          const lockedRefusal = await decidedTermRefusal(trx, locked.annual_prepay_term_id, { lock: true });
          if (lockedRefusal) {
            const err = new Error(lockedRefusal); err.statusCode = 409; err.isOperational = true; throw err;
          }
        }

        // B-33: lock linked WDO projects (canonical invoices → projects order)
        // and refuse reversing a prepaid invoice once its held FDACS report
        // has started releasing or been delivered.
        await require('../services/project-report-hold').assertNoReleasedWdoReportHoldForInvoice(
          trx,
          id,
          { lock: true, action: 'reverse_prepaid', when: isPrepaid },
        );

        const { balanceAfter } = await CustomerCredit.postCreditMovement({
          customerId: locked.customer_id,
          delta: restore,
          source: 'adjustment',
          invoiceId: id,
          note: `Prepaid reversal for ${locked.invoice_number}${trimmedNote ? ` — ${trimmedNote}` : ''}`,
          createdBy: recordedBy,
        }, trx);

        if (isPrepaid) {
          // Restore the status the invoice held before it was prepaid (draft/
          // scheduled/sent/viewed/overdue); fall back to 'sent' for older rows
          // minted before prepaid_prev_status existed.
          await trx('invoices').where({ id }).update({
            status: locked.prepaid_prev_status || 'sent',
            credit_applied: 0,
            prepaid_at: null,
            prepaid_by: null,
            prepaid_prev_status: null,
            paid_at: null,
            setup_fee_waived: false,
            updated_at: trx.fn.now(),
          });
        } else {
          // Partial credit on a still-collectible invoice. If a PaymentIntent was
          // minted against the reduced amount due, reversing the credit raises the
          // amount due while that PI could still settle for the lower amount —
          // refuse (fail closed, under this row lock) and let the operator resolve
          // the open session first. (apply-credit cancels the PI before applying;
          // this is the symmetric guard for the reverse direction. The whole
          // transaction — including the credit restore above — rolls back.)
          if (locked.stripe_payment_intent_id) {
            const err = new Error('This invoice has an open payment session — resolve it before reversing the applied credit');
            err.statusCode = 409; err.isOperational = true; throw err;
          }
          // Return the credit and clear credit_applied — the status and stamps are
          // already correct, and this re-opens the invoice for editing.
          await trx('invoices').where({ id }).update({
            credit_applied: 0,
            updated_at: trx.fn.now(),
          });
        }

        // If apply-credit had activated a linked annual-prepay term, un-pay it:
        // drop the term back to payment_pending and clear the future-visit
        // prepaid stamps so covered visits bill normally again. A later real
        // payment reactivates it (renewal-decided terms are left untouched).
        // Prepaid-only: a partial credit on a collectible invoice never activated
        // a term.
        if (isPrepaid && locked.annual_prepay_term_id) {
          // ADMIN-BUG-R17-FINDING-1: stamp the SAME dispute_suspended_at
          // marker suspendActiveTermsForDisputedInvoice uses to demote a
          // term without holding ordinary billing hostage.
          // getPaymentPendingCustomerIds excludes any payment_pending term
          // carrying this marker from its pending-prepay set — without it, a
          // legacy-monthly customer's demoted term reads as an ordinary
          // accept-pending prepay, billing-cron guard 5 skips their monthly
          // charge, and they stay unbilled until the annual invoice is paid
          // or voided. The marker also anchors
          // reconcileDisputeWindowMonthlyDues: if the customer later repays
          // the annual invoice, syncTermForInvoicePayment's marker-gated
          // revival credits back any monthly dues collected while this term
          // sat demoted and clears the marker — the SAME later-repayment
          // reconciliation the dispute-suspend path gets for free. Column-
          // guarded exactly like suspendActiveTermsForDisputedInvoice's own
          // inline demotion (pre-migration boots degrade to no exemption,
          // never a crash).
          const termCols = await AnnualPrepayRenewals.annualPrepayColumns(trx);
          const demotion = { status: 'payment_pending', updated_at: trx.fn.now() };
          if (termCols.dispute_suspended_at) demotion.dispute_suspended_at = trx.fn.now();
          const demotedCount = await trx('annual_prepay_terms')
            .where({ id: locked.annual_prepay_term_id })
            .whereNull('renewal_decision')
            .whereNotIn('status', ['cancelled', 'canceled'])
            .update(demotion);
          // Zero rows is expected only for a term that is already cancelled.
          // Anything else (a decision that got past the check) refuses, so
          // the credit, the reopened invoice and the stamp clear all roll back
          // instead of committing against a term that kept its coverage.
          if (!demotedCount) {
            const current = await trx('annual_prepay_terms')
              .where({ id: locked.annual_prepay_term_id })
              .first('status', 'renewal_decision');
            if (current && !['cancelled', 'canceled'].includes(current.status)) {
              const err = new Error(current.renewal_decision
                ? `This term already has a renewal decision (${current.renewal_decision}) and cannot be reversed this way — use the renewal workflow instead.`
                : 'This term changed while the reversal was running. Nothing was changed; try again.');
              err.statusCode = 409; err.isOperational = true;
              throw err;
            }
          }
          // throwOnError → if stamp cleanup fails, the whole reversal rolls
          // back rather than restoring credit while visits stay stamped free.
          await AnnualPrepayRenewals.clearPrepaidStampsForTerm(locked.annual_prepay_term_id, trx, { throwOnError: true });
          // ADMIN-BUG-R17: pair the SAME demotion the dispute-suspend path
          // pairs it with (annual-prepay-renewals.js suspendActiveTermsForDisputedInvoice)
          // — a payment_pending term must never leave the customer stranded
          // in billing_mode='annual_prepay': the completion gate deliberately
          // never auto-invoices unpriced annual-prepay visits (the coverage
          // check is stamp-based, not amount-based), so a visit completing
          // before the reopened invoice is repaid would be serviced FREE, and
          // the monthly cron also skips 'annual_prepay' outright. throwOnError
          // for the same reason as the stamp clear above — a swallowed
          // failure here is exactly the nothing-bills limbo this fixes.
          // resetBillingModeAfterTermCancel only needs id + customer_id (it
          // re-reads prior_billing_mode itself), so no extra fetch is needed.
          if (demotedCount) {
            await AnnualPrepayRenewals.resetBillingModeAfterTermCancel(
              { id: locked.annual_prepay_term_id, customer_id: locked.customer_id },
              trx,
              { throwOnError: true },
            );
          }
        }

        return { invoice: locked, restore, balanceAfter };
      });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
      throw err;
    }

    const { invoice: reversed, restore, balanceAfter } = outcome;

    // apply-credit completed the follow-up sequence (stopOnPayment); the invoice
    // is collectible again, so re-arm reminders. resumeSequence reactivates an
    // existing (completed) row; scheduleForInvoice creates one if none exists.
    // ADMIN-BUG-R54: stopOnPayment no-ops on an already-'stopped' row, so an
    // admin who stopped dunning BEFORE the credit was applied still has a
    // 'stopped' row here — resumeSequence has no status guard (the operator's
    // own /followup/resume route needs it to lift an admin stop on request),
    // so calling it unconditionally would silently re-arm a stop the office
    // chose and erase who stopped it and why. resumeSequenceIfSystemResumable
    // checks eligibility and resumes under one lock, so a concurrent admin
    // stop can never land in the gap between the check and the write.
    try {
      const FollowUps = require('../services/invoice-followups');
      await FollowUps.resumeSequenceIfSystemResumable(id);
      await FollowUps.scheduleForInvoice(id);
    } catch (err) {
      logger.warn(`[admin-invoices:reverse-prepaid] follow-up re-arm failed: ${err.message}`);
    }

    await db('activity_log').insert({
      customer_id: reversed.customer_id,
      action: 'invoice_prepaid_reversed',
      description: `Prepaid reversed on ${reversed.invoice_number} — $${restore.toFixed(2)} credit`
        + ` restored (balance $${balanceAfter.toFixed(2)}), invoice reopened — ${recordedBy}`
        + (trimmedNote ? ` — ${trimmedNote.slice(0, 120)}` : ''),
    }).catch((err) => logger.warn(`[admin-invoices:reverse-prepaid] activity_log insert failed: ${err.message}`));

    const final = await db('invoices').where({ id }).first();
    res.json({ ok: true, invoice: final, restored: restore, balance: balanceAfter });
  } catch (err) {
    logger.error(`[admin-invoices] reverse-prepaid failed: ${err.message}`);
    next(err);
  }
});

// POST /:id/payment-plan — create a customer payment plan for this invoice
// and fire the lifecycle confirmation email. The notification helper already
// dedupes on payment_plan_id, so repeated sends won't spam the customer.
// Named so the Intelligence Bar's create_payment_plan card (createPaymentPlanFromBar, below) runs this very handler.
const paymentPlanCreateHandler = async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const invoice = await db('invoices').where({ id }).first();
    if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
    // Third-party Bill-To: a payment plan is a homeowner-scoped arrangement
    // (payment_plans.customer_id) that pauses the invoice's collection path. A
    // payer-billed invoice is owed by the payer, not the homeowner — reject it
    // here before inserting a plan / pausing follow-ups (a payer-facing plan
    // flow is Phase 2).
    if (invoice.payer_id) {
      return res.status(400).json({ error: 'Invoice is billed to a third-party payer — payment plans are not supported for payer invoices' });
    }
    try {
      assertInvoiceCollectible(invoice);
    } catch (err) {
      return res.status(invoice.status === 'processing' ? 409 : 400).json({ error: err.message });
    }
    if (parseFloat(invoice.total || 0) <= 0) {
      return res.status(400).json({ error: 'Invoice has no amount to collect (total is $0)' });
    }
    const activePlan = await db('payment_plans')
      .where({ invoice_id: invoice.id, status: 'active' })
      .first('id');
    if (activePlan) {
      return res.status(409).json({ error: 'Invoice already has an active payment plan' });
    }

    const paymentFrequency = cleanOptionalText(body.paymentFrequency || body.payment_frequency, 40);
    if (!VALID_PAYMENT_PLAN_FREQUENCIES.includes(paymentFrequency)) {
      return res.status(400).json({
        error: `paymentFrequency must be one of: ${VALID_PAYMENT_PLAN_FREQUENCIES.join(', ')}`,
      });
    }

    // Server-authoritative plan balance: amount DUE (total − applied account
    // credit) is the canonical max. CLAMP any client-supplied totalBalance to it —
    // a stale admin modal posts the pre-credit invoice.total, which would create a
    // plan that over-collects the applied credit.
    const amountDue = invoiceAmountDue(invoice);
    const totalBalance = Math.min(
      parsePositiveMoney(body.totalBalance ?? body.total_balance ?? amountDue, 'totalBalance'),
      amountDue,
    );
    const paymentAmount = parsePositiveMoney(body.paymentAmount ?? body.payment_amount, 'paymentAmount');
    if (paymentAmount > totalBalance) {
      return res.status(400).json({ error: 'paymentAmount cannot exceed totalBalance' });
    }

    const planStartDate = parseDateOnly(body.planStartDate || body.plan_start_date || etDateString(), 'planStartDate');
    const nextPaymentDate = parseDateOnly(body.nextPaymentDate || body.next_payment_date, 'nextPaymentDate');
    assertPaymentPlanDates(planStartDate, nextPaymentDate, etDateString());
    const paymentMethodId = body.paymentMethodId || body.payment_method_id || null;
    const notes = cleanOptionalText(body.notes || body.note, 500);
    const createdBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';

    let paymentPlan;
    try {
      const adminId = req.user?.id || req.technicianId || null;
      paymentPlan = await db.transaction(async (trx) => {
        // Re-read the invoice under a row lock so a concurrent seam auto-apply can't
        // lower amount due between the earlier read and this insert and leave a plan
        // that over-collects the now-applied credit. Re-clamp the balance to the FRESH
        // amount due and re-validate the installment against it.
        const lockedInvoice = await trx('invoices').where({ id: invoice.id }).forUpdate().first();
        // The invoice can vanish between the pre-transaction read and this
        // lock (hard delete during a cleanup) — refuse rather than insert a
        // plan attributed from a stale snapshot of a row that no longer
        // exists.
        if (!lockedInvoice) {
          const e = new Error('Invoice no longer exists');
          e.statusCode = 409; throw e;
        }
        // req.ibApprovedPlan is set only by createPaymentPlanFromBar (never an HTTP field): the invoice edit time the
        // card showed, checked on this locked row. The page's call is unchanged.
        if (req.ibApprovedPlan) {
          const liveMs = lockedInvoice.updated_at ? new Date(lockedInvoice.updated_at).getTime() : null;
          if (liveMs !== req.ibApprovedPlan.updatedAtMs) {
            const e = new Error('The invoice changed after the card was shown, so no payment plan was created.');
            e.statusCode = 409; e.previewChanged = true; throw e;
          }
          await assertBarPlanOwnershipAndReminder(trx, lockedInvoice);
        }
        // Re-assert collectibility on the LOCKED row: a record-payment /
        // apply-credit / webhook settlement can commit while this request
        // waits on the lock, and inserting a fresh 'active' plan on a
        // just-settled invoice would edit-lock it all over again with
        // nothing left to collect (codex r1 P1).
        try {
          assertInvoiceCollectible(lockedInvoice);
        } catch (err) {
          err.statusCode = 409; throw err;
        }
        const lockedAmountDue = invoiceAmountDue(lockedInvoice);
        const lockedTotalBalance = Math.min(totalBalance, lockedAmountDue);
        if (!(lockedTotalBalance > 0)) {
          const e = new Error('Invoice has no remaining balance after applied account credit — no payment plan needed');
          e.statusCode = 409; throw e;
        }
        if (paymentAmount > lockedTotalBalance) {
          const e = new Error('paymentAmount cannot exceed the invoice balance after applied account credit');
          e.statusCode = 400; throw e;
        }
        const [createdPlan] = await trx('payment_plans')
          .insert({
            // Attribute from the LOCKED row, never the pre-transaction read:
            // this insert runs after WAITING on the invoice row lock, and a
            // customer merge/undo can repoint invoices.customer_id in that
            // window — a plan pinned to the stale owner would govern the
            // invoice's collection path under the wrong customer (same bug
            // class as the settlement-ownership fix in stripe-webhook.js).
            customer_id: lockedInvoice.customer_id,
            invoice_id: invoice.id,
            payment_method_id: paymentMethodId,
            total_balance: lockedTotalBalance,
            payment_amount: paymentAmount,
            payment_frequency: paymentFrequency,
            plan_start_date: planStartDate,
            next_payment_date: nextPaymentDate,
            status: 'active',
            notes,
            created_by: createdBy,
            created_by_user_id: req.technicianId || null,
          })
          .returning('*');

        await stopInvoiceFollowupsForPaymentPlan(invoice.id, {
          paymentPlanId: createdPlan?.id,
          adminId,
          database: trx,
        });

        return createdPlan;
      });
    } catch (err) {
      if (err?.code === '23505' && String(err.constraint || '').includes('payment_plans_one_active_per_invoice')) {
        return res.status(409).json({ error: 'Invoice already has an active payment plan' });
      }
      // Under-lock re-clamp validations (balance covered by credit / installment too
      // large after credit) surface as client errors, not 500s.
      if (err?.statusCode === 400 || err?.statusCode === 409) {
        return res.status(err.statusCode).json({ error: err.message, ...(err.previewChanged ? { code: 'PREVIEW_CHANGED' } : {}) });
      }
      throw err;
    }

    // Post-commit attribution rides the CREATED plan row (returning('*')),
    // which carries the locked-row customer_id the plan was inserted with.
    const planCustomerId = paymentPlan.customer_id || invoice.customer_id;
    const PaymentLifecycleEmail = require('../services/payment-lifecycle-email');
    // Confirmation-vs-cancel coordination (codex PR r3/r4/r6): the ACTIVE
    // check runs under the invoice row lock (the cancel trx's first lock)
    // in its own SHORT transaction that commits BEFORE the provider call —
    // holding a row lock across a slow SendGrid request would block
    // settlement, cancellation, edits, and webhook processing for this
    // invoice. A cancel therefore either committed before the check (we
    // see it and suppress) or serializes after it; the residual
    // commit-to-dispatch window is the irreducible provider-boundary race
    // — the durable idempotencyKey keeps retries single, and a cancel
    // landing in that window owns its own messaging. Fail closed: an
    // unreadable status suppresses the confirmation.
    const planStillActive = await db.transaction(async (trx) => {
      await trx('invoices').where({ id }).forUpdate().first();
      const planNow = await trx('payment_plans')
        .where({ id: paymentPlan.id })
        .first('status');
      return !!(planNow && planNow.status === 'active');
    }).catch(() => false);
    const emailResult = planStillActive
      ? await PaymentLifecycleEmail.sendPaymentPlanConfirmed({
        customerId: planCustomerId,
        paymentPlanId: paymentPlan.id,
        paymentMethodId,
        plan: paymentPlan,
        invoiceId: invoice.id,
        // The bar's card: the recipient it showed (or none). A different live recipient is sent nothing. The page passes none.
        ...(req.ibApprovedPlan ? { expectedRecipientDigest: req.ibApprovedPlan.emailRecipientDigest } : {}),
        idempotencyKey: `payment.plan_confirmed:${paymentPlan.id}:${planCustomerId}`,
      }).catch((err) => ({ ok: false, error: err.message }))
      : { ok: false, skipped: true, error: 'Plan is no longer active — confirmation email suppressed' };

    // NOTE: no post-commit pauseSequence here (codex r9 P1). The in-trx
    // stopInvoiceFollowupsForPaymentPlan above already stopped the sequence
    // with this plan's stamped reason; an unconditional pause after the
    // email could land AFTER a concurrent cancel's transactional re-arm and
    // disable dunning with no active plan left.

    await db('activity_log').insert({
      customer_id: planCustomerId,
      action: 'payment_plan_created',
      description: `Payment plan created for invoice ${invoice.invoice_number || invoice.id}: `
        + `$${paymentAmount.toFixed(2)} ${paymentFrequency} toward $${Number(paymentPlan.total_balance).toFixed(2)} — ${createdBy}`,
      metadata: {
        invoice_id: invoice.id,
        payment_plan_id: paymentPlan.id,
        email_result: emailResult,
      },
    }).catch((err) => logger.warn(`[admin-invoices:payment-plan] activity_log insert failed: ${err.message}`));

    res.status(201).json({
      ok: true,
      paymentPlan,
      email: emailResult,
    });
  } catch (err) {
    logger.error(`[admin-invoices] payment-plan failed: ${err.message}`);
    next(err);
  }
};
router.post('/:id/payment-plan', requireAdmin, paymentPlanCreateHandler);

// POST /:id/payment-plan/cancel — cancel the invoice's active payment plan.
// Plans are record-only (no collector yet), but an `active` row blocks invoice
// edits, credit reversal and auto-credit — this is the only admin exit.
// Named so the Intelligence Bar's cancel_payment_plan card (cancelPaymentPlanFromBar, below) runs this very handler.
const paymentPlanCancelHandler = async (req, res, next) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const reason = cleanOptionalText(body.reason, 300);
    // Expected plan id from the UI (codex r10 P1): a delayed/retried cancel
    // for plan A must never cancel a REPLACEMENT plan B created since. When
    // provided, both the locked lookup and the idempotent-retry probe are
    // conditioned on this exact plan.
    const expectedPlanId = cleanOptionalText(body.paymentPlanId || body.payment_plan_id, 64);
    if (!expectedPlanId) {
      // Required (codex r12 P1): without it a delayed/duplicate cancel could
      // select whichever plan is active NOW — possibly a replacement plan.
      return res.status(400).json({ error: 'paymentPlanId is required — cancel names the exact plan being cancelled' });
    }
    const cancelledBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';
    let outcome;
    try {
      outcome = await db.transaction(async (trx) => {
        const invoice = await trx('invoices').where({ id }).forUpdate().first();
        if (!invoice) {
          const e = new Error('Invoice not found'); e.statusCode = 404; throw e;
        }
        const plan = await trx('payment_plans')
          .where({ invoice_id: id, status: 'active', id: expectedPlanId })
          .forUpdate()
          .first();
        if (!plan) {
          // Idempotent retry (codex r3 P1): the plan may already be cancelled
          // from a previous call whose post-commit follow-up re-arm failed.
          // Surface that plan so the re-arm below runs again instead of 409ing
          // the operator into a permanently reminder-less invoice.
          const lastCancelled = await trx('payment_plans')
            .where({ invoice_id: id, status: 'cancelled', id: expectedPlanId })
            .orderBy('cancelled_at', 'desc')
            .first();
          // req.ibApprovedPlanCancel is set only by cancelPaymentPlanFromBar (never an HTTP field): the card approved cancelling
          // THIS active plan, so a plan another admin already cancelled is not this approval's work. No retry path for the
          // bar: PREVIEW_CHANGED, and nothing is reported as done by it.
          if (req.ibApprovedPlanCancel) {
            const e = new Error('The payment plan changed after the card was shown (it is no longer active), so nothing was cancelled.');
            e.statusCode = 409; e.previewChanged = true; throw e;
          }
          if (lastCancelled) return { invoice, plan: lastCancelled, alreadyCancelled: true, rearm: await rearmFollowupsForCancelledPlan(trx, id, lastCancelled.id) };
          const e = new Error('Invoice has no active payment plan'); e.statusCode = 409; throw e;
        }
        // An ACH payment in flight blocks cancellation (codex PR r7 P1):
        // 'processing' is terminal to resumeSequence, so cancelling now
        // leaves the plan-owned stop un-rearmed — and if the ACH later
        // FAILS and the invoice reopens, no active plan remains while the
        // stale stop suppresses reminders forever. Wait for the payment to
        // resolve: success completes the plan, failure reopens the invoice
        // and the cancel then re-arms normally. Mirrors voidInvoice's
        // processing refusal.
        if (String(invoice.status || '') === 'processing') {
          const e = new Error('A payment is processing on this invoice — wait for it to settle (the plan completes) or fail (then cancel), and retry.');
          e.statusCode = 409;
          throw e;
        }
        // Settlement may have won the race (codex PR r4 P2): the paid flip
        // committed, but the webhook's post-commit plan completion hasn't
        // run yet. Cancelling now would strand the plan-owned sequence
        // 'stopped' forever — resumeSequence no-ops on a terminal invoice
        // and the completion helper then finds no active plan — so a later
        // dispute reopen would find isDunningStopped() true with no plan.
        // Complete the plan (and release its sequence) instead: the same
        // transition settlement itself owed, decided under the invoice lock.
        if (['paid', 'prepaid'].includes(String(invoice.status || ''))) {
          await PaymentPlans.completeActivePlansForInvoice(id, trx);
          const settled = await trx('payment_plans').where({ id: plan.id }).first();
          return {
            invoice,
            plan: settled || plan,
            completedInsteadOfCancelled: true,
            rearm: 'untouched',
          };
        }
        const now = new Date();
        const [cancelled] = await trx('payment_plans')
          .where({ id: plan.id, status: 'active' })
          .update({ status: 'cancelled', cancelled_at: now, cancelled_by: cancelledBy, updated_at: now })
          .returning('*');
        if (!cancelled) {
          const e = new Error('Payment plan changed before it could be cancelled'); e.statusCode = 409; throw e;
        }
        return { invoice, plan: cancelled, rearm: await rearmFollowupsForCancelledPlan(trx, id, cancelled.id) };
      });
    } catch (err) {
      if (err?.statusCode === 404 || err?.statusCode === 409) {
        return res.status(err.statusCode).json({ error: err.message, ...(err.previewChanged ? { code: 'PREVIEW_CHANGED' } : {}) });
      }
      throw err;
    }

    const { invoice, plan, alreadyCancelled, completedInsteadOfCancelled, rearm } = outcome;

    if (completedInsteadOfCancelled) {
      // Settlement won the race — the plan was completed, not cancelled, and
      // dunning stays released (the invoice is paid). Tell the operator what
      // actually happened instead of confirming a cancel that didn't occur.
      return res.json({
        ok: true,
        paymentPlan: plan,
        completedInsteadOfCancelled: true,
        message: 'This invoice settled while cancelling — the payment plan was completed (not cancelled). No reminders are armed on a paid invoice.',
      });
    }

    // No sequence row existed at cancel time (decided under the invoice lock):
    // arm one now via the existing mechanism, exactly like reverse-prepaid —
    // scheduleForInvoice takes its own invoice lock and re-verifies
    // schedulability, and a concurrent plan creation serializes on that same
    // lock (its in-trx stop runs before or after this whole arm).
    // 'untouched' runs it too (Codex #3493 r7): a plan created on an
    // UNVOIDED invoice can't take ownership of its retained system void
    // stop (the plan restamp skips non-plan stop reasons), so the cancel's
    // own re-arm helper leaves that row stranded 'invoice_voided'.
    // scheduleForInvoice's re-arm branch lifts exactly that stop — plan now
    // gone — and is a no-op for every other untouched stop/pause (admin
    // controls, drafts, other reasons stay put).
    if (rearm === 'schedule' || rearm === 'untouched') {
      try {
        const FollowUpsSvc = require('../services/invoice-followups');
        await FollowUpsSvc.scheduleForInvoice(id);
      } catch (err) {
        // Do NOT acknowledge success (codex r11 P1): the plan is already
        // cancelled, so a 200 here would hide that the reopened invoice has
        // no dunning armed and nothing would ever retry. A 502 makes the
        // operator retry; the idempotent already-cancelled path re-runs this
        // re-arm on that retry.
        logger.error(`[admin-invoices:payment-plan-cancel] plan ${plan.id} cancelled but follow-up scheduling failed: ${err.message}`);
        return res.status(502).json({
          error: 'The payment plan was cancelled, but re-arming invoice reminders failed — retry the cancel to arm them',
          paymentPlan: plan,
          alreadyCancelled: true,
        });
      }
    }

    // Idempotent by lookup, not by the alreadyCancelled flag (codex PR r8
    // P2): a 502 on the re-arm leg committed the cancellation without its
    // audit line, and the successful retry then arrived as alreadyCancelled
    // — skipping the insert left that cancellation permanently absent from
    // activity_log. Best-effort like the insert itself.
    try {
      const existingAudit = await db('activity_log')
        .where({ action: 'payment_plan_cancelled' })
        .whereRaw("metadata::jsonb ->> 'payment_plan_id' = ?", [String(plan.id)])
        .first('id');
      if (!existingAudit) {
        await db('activity_log').insert({
          customer_id: plan.customer_id || invoice.customer_id,
          action: 'payment_plan_cancelled',
          description: `Payment plan cancelled for invoice ${invoice.invoice_number || invoice.id}`
            + `${reason ? ` — ${reason}` : ''} — ${cancelledBy}`,
          metadata: {
            invoice_id: invoice.id,
            payment_plan_id: plan.id,
            reason,
          },
        });
      }
    } catch (err) {
      logger.warn(`[admin-invoices:payment-plan-cancel] activity_log insert failed: ${err.message}`);
    }

    res.json({ ok: true, paymentPlan: plan, ...(alreadyCancelled ? { alreadyCancelled: true } : {}) });
  } catch (err) {
    logger.error(`[admin-invoices] payment-plan cancel failed: ${err.message}`);
    next(err);
  }
};
router.post('/:id/payment-plan/cancel', requireAdmin, paymentPlanCancelHandler);

// ─────────────────────────────────────────────────────────────
// Per-invoice follow-up sequence (Day 0/3/7/14/30 reminder chain)
// ─────────────────────────────────────────────────────────────
const FollowUps = require('../services/invoice-followups');
const followupConfig = require('../config/invoice-followups');

// GET /:id/followup — current sequence state + config
router.get('/:id/followup', async (req, res, next) => {
  try {
    const seq = await db('invoice_followup_sequences').where({ invoice_id: req.params.id }).first();
    // A customer on combined reminders (customer-dunning/wiring.js): the panel shows the combined step
    // and invoice count, and send-now must confirm that step (Codex #5503 r2 P1). null otherwise.
    // An invoice with no reminder row of its own can still be on the combined balance: the summary is
    // then answered only when the combined reminder really names this invoice.
    const Wiring = require('../services/customer-dunning/wiring');
    const customerSchedule = seq
      ? await Wiring.customerScheduleSummary(seq.customer_id)
      : await Wiring.customerScheduleSummaryForInvoice(req.params.id);
    res.json({
      sequence: seq || null,
      customerSchedule,
      // Config-field rename: steps now expose daysAfterSend (PR #106
      // anchored the cadence to invoice.sent_at). daysAfterDue is kept
      // as an alias so any pre-update client still renders a number.
      // The live cadence: Day 90 ladder when GATE_DUNNING_LADDER_90 is on.
      steps: FollowUps.followupSteps().map(s => ({
        id: s.id,
        label: s.label,
        daysAfterSend: s.daysAfterSend,
        daysAfterDue: s.daysAfterSend,
      })),
      autopayFailureThreshold: followupConfig.autopayFailureThreshold,
    });
  } catch (err) { next(err); }
});

// POST /:id/followup/pause
// The four follow-up control handlers are named so the Intelligence Bar's reminder cards (followupControlFromBar,
// sendReminderNowFromBar, below) run these very handlers.
const REMINDER_CHANGED_ANSWER = { error: 'The invoice reminders changed after the card was shown, so nothing was changed.', code: 'PREVIEW_CHANGED' };
const invoiceFollowupPauseHandler = async (req, res, next) => {
  try {
    const { reason, until } = req.body || {};
    // adminAuthenticate populates req.technicianId (never req.user) — the
    // old req.user?.id recorded every pause with a NULL admin id, leaving a
    // blank-reason pause with no durable admin fingerprint for the
    // void-stop re-arm to preserve (Codex #3493 r7; same bug the stop
    // route had).
    // req.ibApprovedControl is set only by followupControlFromBar (never an HTTP field): the reminder id, status and step
    // the card showed, enforced by the service under the reminder row (409 PREVIEW_CHANGED). The page passes none.
    const changed = await FollowUps.pauseSequence(req.params.id, {
      reason, until, adminId: req.technicianId || null,
      ...(req.ibApprovedControl ? { approved: req.ibApprovedControl } : {}),
    });
    if (changed?.previewChanged) return res.status(409).json(REMINDER_CHANGED_ANSWER);
    res.json({ ok: true });
  } catch (err) { next(err); }
};
router.post('/:id/followup/pause', requireAdmin, invoiceFollowupPauseHandler);

// POST /:id/followup/resume
const invoiceFollowupResumeHandler = async (req, res, next) => {
  try {
    const changed = req.ibApprovedControl
      ? await FollowUps.resumeSequence(req.params.id, undefined, { approved: req.ibApprovedControl })
      : await FollowUps.resumeSequence(req.params.id);
    if (changed?.previewChanged) return res.status(409).json(REMINDER_CHANGED_ANSWER);
    res.json({ ok: true });
  } catch (err) { next(err); }
};
router.post('/:id/followup/resume', requireAdmin, invoiceFollowupResumeHandler);

// POST /:id/followup/stop
const invoiceFollowupStopHandler = async (req, res, next) => {
  try {
    const { reason } = req.body || {};
    // adminAuthenticate populates req.technicianId (never req.user) — the
    // old req.user?.id recorded every admin stop with a NULL admin id,
    // erasing the attribution the void-stop preservation keys on
    // (Codex #3493 r5).
    const changed = await FollowUps.stopSequence(req.params.id, {
      reason, adminId: req.technicianId || null,
      ...(req.ibApprovedControl ? { approved: req.ibApprovedControl } : {}),
    });
    if (changed?.previewChanged) return res.status(409).json(REMINDER_CHANGED_ANSWER);
    if (changed?.needsInvoicesPage) return res.status(409).json({ error: 'This invoice is part of another invoice’s combined card payment that is still unpaid. Stopping it cancels that payment session, which the bar does not do.', code: 'NEEDS_INVOICES_PAGE' });
    res.json({ ok: true });
  } catch (err) { next(err); }
};
router.post('/:id/followup/stop', requireAdmin, invoiceFollowupStopHandler);

// POST /:id/followup/send-now — fires the next touch immediately
const invoiceFollowupSendNowHandler = async (req, res, next) => {
  try {
    // Authenticated operator click — "now" means now: the SMS leg is exempt
    // from the 8AM-8PM send window (validators/send-window.js). The 10:16 ET
    // cron path passes nothing and stays fenced.
    // A customer on combined reminders: the click sends the schedule's current
    // step, and only with the operator's explicit confirmation of that step
    // ({ combined: true, scheduleId, stepIndex } — what GET /:id/followup
    // showed). Without it nothing is sent: 409 COMBINED_CONFIRM_REQUIRED, so a
    // stale panel can never send the combined step unseen (Codex #5503 r2 P1).
    const body = req.body || {};
    const combined = body.combined === true
      ? { scheduleId: typeof body.scheduleId === 'string' ? body.scheduleId : null, stepIndex: Number.isInteger(body.stepIndex) ? body.stepIndex : null }
      : null;
    // req.ibApprovedReminder is set only by sendReminderNowFromBar (never an HTTP field): the invoice edit time and the
    // reminder id, step and status the card showed. The service judges it under the invoice and reminder row locks, before
    // it re-arms or claims anything, and returns what each channel did (`reminder`). A difference sends nothing (409
    // PREVIEW_CHANGED). The page's call and answer are unchanged.
    const approved = req.ibApprovedReminder || null;
    const routed = await FollowUps.sendNextTouchNow(req.params.id, approved
      ? { operatorInitiated: true, combined, approved, report: true }
      : { operatorInitiated: true, combined });
    if (routed?.reason === 'preview_changed') return res.status(409).json({ error: routed.message, code: 'PREVIEW_CHANGED' });
    // Nothing to send (no sequence, a finished one, a paid or void invoice): never a 200 the panel
    // would read as "Done".
    if (routed?.reason === 'nothing_to_send') return res.status(409).json({ error: routed.message, code: 'NOT_SENT' });
    // A customer on a customer-level reminder schedule: the click sent (or
    // refused to send) the schedule's current step (dunning consolidation §8).
    if (routed?.routedTo === 'customer_schedule') {
      const Wiring = require('../services/customer-dunning/wiring');
      const result = Wiring.httpResult(routed);
      // On the customer's activity log like the customer page's send-now (who, when, what happened).
      // Best effort: a failed lookup never turns the press's answer into a 500.
      try {
        const invoice = await db('invoices').where({ id: req.params.id }).first('customer_id');
        if (invoice?.customer_id) {
          await Wiring.recordStaffControl({
            customerId: invoice.customer_id, control: 'send-now', adminId: req.technicianId || null, result, via: 'invoice',
          });
        }
      } catch (err) {
        logger.warn(`[admin-invoices] combined send-now activity record failed for invoice ${req.params.id}: ${err.message}`);
      }
      return res.status(result.status).json(result.body);
    }
    res.json(routed?.report ? { ok: true, reminder: routed.report } : { ok: true });
  } catch (err) { next(err); }
};
router.post('/:id/followup/send-now', requireAdmin, invoiceFollowupSendNowHandler);

router._private = {
  invoiceRecipientOverrideError,
  paymentPlanFollowupStopReason,
  stopInvoiceFollowupsForPaymentPlan,
};

// The Intelligence Bar's send_invoice (owner ruling 2026-10-07) runs the
// SAME handler as POST /:id/send, without an HTTP request (the #6086 adapter pattern): the handler gets the
// only request fields it reads and a capture response, and the promise
// resolves the reply it would send, { status, json }. An error passed to
// next() rejects. The ib* fields exist only here, so the HTTP routes never
// set them.
function runInvoiceHandler(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    Promise.resolve(handler(req, res, reject)).catch(reject);
  });
}
function barRequest(invoiceId, body, actor, extra) {
  return { params: { id: invoiceId }, body, technicianId: actor?.technicianId || null, ip: null, get: () => null, ...extra };
}
// approvedSend: { expectedTotal } — the invoice total the card showed.
function sendInvoiceFromBar({ invoiceId, body, actor, approvedSend }) {
  return runInvoiceHandler(invoiceSendHandler, barRequest(invoiceId, body, actor, { ibApprovedSend: approvedSend }));
}

// The Intelligence Bar's record_payment runs the SAME handler as POST /:id/record-payment. `body` is exactly what the
// Invoices page sends with its Send receipt switch off: the shim forces sendReceipt=false and drops via, so the bar never sends a
// receipt from here (a receipt is a separate act: resend_receipt, or the Invoices page). The recorder is the staff member's name as
// the page path would read it from the login; approvedPayment: { expectedAmountCents, settlementFence, part? } (part: the card's
// { amountCents, owedCentsSeen } for a part payment; the tool builds it only while GATE_IB_RECORD_PAYMENT_PARTIAL and GATE_PARTIAL_PAYMENTS are on,
// and the writer re-checks both).
function recordPaymentFromBar({ invoiceId, body, actor, approvedPayment }) {
  const { via: _via, ...withoutVia } = body || {};
  return runInvoiceHandler(recordPaymentHandler, barRequest(invoiceId, { ...withoutVia, sendReceipt: false }, actor, {
    technician: actor?.name || actor?.email ? { name: actor.name || null, email: actor.email || null } : undefined,
    ibApprovedPayment: approvedPayment,
  }));
}

// charge_saved_card: the body the Card on file sheet posts, the quoted total bound in. The bar offers it to the owner login only.
// assertBeforeMoneyMoves re-checks what the card showed inside the charge's transaction; the page passes none.
function chargeSavedCardFromBar({ invoiceId, paymentMethodId, expectedTotal, actor, assertBeforeMoneyMoves }) {
  return runInvoiceHandler(chargeCardHandler, barRequest(invoiceId, { paymentMethodId, expectedTotal }, actor, { techRole: 'admin', ibAssertBeforeMoneyMoves: assertBeforeMoneyMoves }));
}

// apply_account_credit: approvedCredit is { dueCents, balanceCents, paymentPlanId, closeout, facts } as the card showed them. The bar offers it to the owner login only.
function applyCreditFromBar({ invoiceId, actor, approvedCredit }) {
  // The page's own handler, as registered above.
  const { route } = router.stack.find((layer) => layer.route?.path === '/:id/apply-credit');
  return runInvoiceHandler(route.stack.at(-1).handle, barRequest(invoiceId, {}, actor, {
    techRole: 'admin', technician: { name: actor?.name || null, email: actor?.email || null }, ibApprovedCredit: approvedCredit,
  }));
}

// expected: the invoice version the void_invoice card showed (voidInvoice's `expected` option).
function voidInvoiceFromBar({ invoiceId, expected }) {
  return runInvoiceHandler(invoiceVoidHandler, { params: { id: invoiceId }, body: {}, ibExpectedVoid: expected });
}

// The Intelligence Bar's invoice edit cards (services/intelligence-bar/invoice-edit-tools.js) run the SAME handlers as the
// Invoices page. `expected` is the invoice version the card showed (services/invoice-bar-expected.js); the page passes none.
// body: only the fields the card showed. The actor is the staff member's name as the page path reads it from the login.
function barActorRequest(actor, extra) {
  return {
    technician: actor?.name || actor?.email ? { name: actor.name || null, email: actor.email || null } : undefined,
    ...extra,
  };
}
function editInvoiceFromBar({ invoiceId, body, actor, expected }) {
  return runInvoiceHandler(invoiceUpdateHandler, barRequest(invoiceId, body, actor, barActorRequest(actor, { ibExpectedEdit: expected })));
}
// change_invoice_amounts' card: what the save above would produce, or its refusal. Nothing is written.
function previewInvoiceEditFromBar({ invoiceId, body }) {
  return runInvoiceHandler(async (req, res, next) => {
    try {
      res.json(await InvoiceService.update(req.params.id, req.body, { preview: true }));
    } catch (err) {
      sendInvoiceEditError(err, res, next);
    }
  }, barRequest(invoiceId, body));
}
function archiveInvoiceFromBar({ invoiceId, expected }) {
  return runInvoiceHandler(invoiceArchiveHandler, { params: { id: invoiceId }, body: {}, ibExpectedArchive: expected });
}
function unarchiveInvoiceFromBar({ invoiceId, expected }) {
  return runInvoiceHandler(invoiceUnarchiveHandler, { params: { id: invoiceId }, body: {}, ibExpectedUnarchive: expected });
}
function unvoidInvoiceFromBar({ invoiceId, expected }) {
  return runInvoiceHandler(invoiceUnvoidHandler, { params: { id: invoiceId }, body: {}, ibExpectedUnvoid: expected });
}

// The Intelligence Bar's reminder cards (GATE_IB_INVOICE_REMINDERS) run the SAME handlers as the Invoices page's
// follow-up panel and Schedule send, without an HTTP request. Pause, resume and stop send nothing. `body` is exactly what
// the panel posts ({ reason } for pause and stop).
const FOLLOWUP_CONTROL_HANDLERS = {
  pause: invoiceFollowupPauseHandler,
  resume: invoiceFollowupResumeHandler,
  stop: invoiceFollowupStopHandler,
};
// approved: { sequenceId, status, stepIndex } — the reminder state the card showed; the service enforces it on the reminder row.
function followupControlFromBar({ invoiceId, control, body, actor, approved }) {
  const handler = FOLLOWUP_CONTROL_HANDLERS[control];
  if (!handler) return Promise.reject(new Error(`Unknown follow-up control: ${control}`));
  return runInvoiceHandler(handler, barRequest(invoiceId, body, actor, { ibApprovedControl: approved }));
}
// approvedReminder: { invoiceUpdatedAtMs, sequenceId, status, stepIndex } — what the send-now card showed. The body is the
// panel's own (no combined confirmation: the bar never sends a combined step).
function sendReminderNowFromBar({ invoiceId, actor, approvedReminder }) {
  return runInvoiceHandler(invoiceFollowupSendNowHandler, barRequest(invoiceId, undefined, actor, { ibApprovedReminder: approvedReminder }));
}
// approvedSchedule: { updatedAtMs } — the invoice edit time the schedule card showed. body: { scheduledFor } (an Eastern
// wall-clock string, as the page posts); the bar never asks for a review request.
function scheduleSendFromBar({ invoiceId, body, actor, approvedSchedule }) {
  return runInvoiceHandler(invoiceScheduleSendHandler, barRequest(invoiceId, body, actor, { ibApprovedSchedule: approvedSchedule }));
}

// The Intelligence Bar's payment-plan cards (GATE_IB_PAYMENT_PLAN) run the SAME handlers as the Invoices page's Payment plan
// dialog and Cancel plan. The creator is the staff member's name as the page path reads it from the login.
// approvedPlan: { updatedAtMs } — the invoice edit time the create card showed, re-asserted on the locked invoice row.
function createPaymentPlanFromBar({ invoiceId, body, actor, approvedPlan }) {
  return runInvoiceHandler(paymentPlanCreateHandler, barRequest(invoiceId, body, actor, {
    technician: actor?.name || actor?.email ? { name: actor.name || null, email: actor.email || null } : undefined,
    ibApprovedPlan: approvedPlan,
  }));
}
// approvedCancel: { planId } — the active plan the cancel card showed; a plan no longer active under the lock is PREVIEW_CHANGED.
function cancelPaymentPlanFromBar({ invoiceId, body, actor, approvedCancel }) {
  return runInvoiceHandler(paymentPlanCancelHandler, barRequest(invoiceId, body, actor, {
    ibApprovedPlanCancel: approvedCancel,
    technician: actor?.name || actor?.email ? { name: actor.name || null, email: actor.email || null } : undefined,
  }));
}

// The Intelligence Bar's create_invoice runs the SAME handlers as POST / (manual create) and POST /from-service (a completed
// visit's own convenience route). `body` is exactly the carded body; `approved` is the scope the card showed (total, customer,
// visit link, invoices on the visit), re-checked in the same transaction as the create. A DRAFT only: neither handler sends.
function createInvoiceFromBar({ body, approved }) {
  return runInvoiceHandler(invoiceCreateHandler, { body, ibApprovedCreate: approved });
}
function createInvoiceFromServiceFromBar({ body, approved }) {
  return runInvoiceHandler(invoiceFromServiceHandler, { body, ibApprovedCreate: approved });
}

module.exports = router;
module.exports.editInvoiceFromBar = editInvoiceFromBar;
module.exports.previewInvoiceEditFromBar = previewInvoiceEditFromBar;
module.exports.archiveInvoiceFromBar = archiveInvoiceFromBar;
module.exports.unarchiveInvoiceFromBar = unarchiveInvoiceFromBar;
module.exports.unvoidInvoiceFromBar = unvoidInvoiceFromBar;
module.exports.sendInvoiceFromBar = sendInvoiceFromBar;
module.exports.recordPaymentFromBar = recordPaymentFromBar;
module.exports.chargeSavedCardFromBar = chargeSavedCardFromBar;
module.exports.applyCreditFromBar = applyCreditFromBar;
module.exports.voidInvoiceFromBar = voidInvoiceFromBar;
module.exports.followupControlFromBar = followupControlFromBar;
module.exports.sendReminderNowFromBar = sendReminderNowFromBar;
module.exports.scheduleSendFromBar = scheduleSendFromBar;
module.exports.createPaymentPlanFromBar = createPaymentPlanFromBar;
module.exports.cancelPaymentPlanFromBar = cancelPaymentPlanFromBar;
module.exports.createInvoiceFromBar = createInvoiceFromBar;
module.exports.createInvoiceFromServiceFromBar = createInvoiceFromServiceFromBar;
module.exports.getInvoiceDeliveryRecipients = getInvoiceDeliveryRecipients;
