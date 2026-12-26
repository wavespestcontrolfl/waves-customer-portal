/**
 * Transactional invoice + receipt emails. Layered on top of the existing
 * SMS-only flow (InvoiceService.sendInvoice / .sendReceipt) — does not
 * replace it. Brand-matched HTML with the shared customer CTA and invoice/receipt
 * PDF attached.
 *
 * Uses its own nodemailer transporter (same SMTP settings as email.js) so
 * we can attach PDFs without modifying the thin one-off email wrapper.
 */

const { isDeepStrictEqual } = require('node:util');
const logger = require('./logger');
const db = require('../models/db');
const { invoiceAmountDue, SEND_FINALIZABLE_STATUSES } = require('./invoice-helpers');
const { buildInvoicePDFBuffer, buildReceiptPDFBuffer } = require('./pdf/invoice-pdf');
const { loadInvoiceAnnualPrepay } = require('./invoice-prepay');
const { wrapEmail, ctaButton, currency, formatDate, plainText, colors, stripeFooterLine } = require('./email-template');
const EmailTemplateLibrary = require('./email-template-library');
const sendgrid = require('./sendgrid-mail');
const { shortenOrPassthrough, invoiceShortCodePrefix } = require('./short-url');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { formatDateOnly } = require('../utils/date-only');
const { getInvoiceEmailRecipients, getReceiptEmailRecipients } = require('./customer-contact');
const PayerService = require('./payer');
const { publicPortalUrl } = require('../utils/portal-url');
const { smtpFallbackAllowed } = require('./email-fallback-gate');
const { isEnabled } = require('../config/feature-gates');
const { billingChannelAllowed } = require('./billing-delivery-channels');
const {
  loadBillingEmailContext, dispatchUnderBillingEmailAuthority,
} = require('./billing-channel-email-authority');
const { billingEmailRefusal } = require('./billing-email-sender');
const { storedEmailAcceptedAt } = require('./messaging/billing-channel-routing');
const BillingEmailDetails = require('./billing-email-details');
const { customerVisibleInvoiceNotes } = require('./invoice-notes');

function acceptedInvoiceEmailEvidence(result) {
  return result.deduped ? { deduped: true, sentAt: storedEmailAcceptedAt(result.message) } : {};
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let cachedTransporter = null;
function getTransporter() {
  if (cachedTransporter) return cachedTransporter;
  if (!process.env.GOOGLE_SMTP_PASSWORD) return null;
  const nodemailer = require('nodemailer');
  cachedTransporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    auth: {
      user: 'contact@wavespestcontrol.com',
      pass: process.env.GOOGLE_SMTP_PASSWORD,
    },
  });
  return cachedTransporter;
}

function canFallbackFromTemplateEmailError(err) {
  return /relation .*email_templates.* does not exist|active template not found|template version not found|template not found/i.test(err?.message || '');
}

function pdfAttachment(filename, buffer) {
  return {
    filename,
    content: buffer.toString('base64'),
    type: 'application/pdf',
    disposition: 'attachment',
  };
}

function clean(value) {
  if (value == null) return '';
  return String(value).trim();
}

function cleanEmail(value) {
  return clean(value).toLowerCase();
}

function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail(value));
}

function publicRecipient(recipient = {}) {
  return {
    email: recipient.email || '',
    name: recipient.name || '',
    role: recipient.role || 'recipient',
  };
}

function appendPayUrlParams(url, params = null) {
  if (!params || typeof params !== 'object') return url;
  try {
    const parsed = new URL(url);
    Object.entries(params).forEach(([key, value]) => {
      if (value == null || value === '') return;
      parsed.searchParams.set(key, String(value));
    });
    return parsed.toString();
  } catch {
    return url;
  }
}

// A pay/receipt link delivered to a third party is minted under the homeowner's
// customerId: a payer-billed invoice goes to the payer's AP inbox, and an
// operator's recipientOverride sends it to a one-off AP/bookkeeper inbox even
// when the invoice has no payer. Marking the code lets the customer activity
// timeline tell that recipient's click from the homeowner's engagement. The
// marker follows the RESOLVED recipient: payer invoices, or a recipient that is
// neither the customer's own email nor the customer's own billing contact.
// Every other mint is byte-for-byte unchanged (the purpose stays
// 'payer_invoice'; the timeline reads it as "invoice recipient").
const payerCodeMarker = (invoice, recipient = null, ownEmails = [], { copied = false } = {}) => {
  const marked = { channel: 'email', purpose: 'payer_invoice' };
  // A CC'd copy reaches a second address with the same link: a click cannot be told apart.
  if ((invoice && invoice.payer_id) || copied) return marked;
  const to = cleanEmail(recipient && recipient.email);
  if (!to) return {};
  return ownEmails.map(cleanEmail).filter(Boolean).includes(to) ? {} : marked;
};

// The CC addresses for one invoice email: one address (or a list), cleaned, valid, without the
// recipient's own address. Returns { list } or { error }.
function invoiceCcList(cc, recipientEmail) {
  if (cc == null || cc === '') return { list: [] };
  const raw = (Array.isArray(cc) ? cc : [cc]).map(cleanEmail).filter(Boolean);
  if (raw.some((email) => !isEmailLike(email))) return { error: 'Invalid CC email address' };
  const to = cleanEmail(recipientEmail);
  return { list: [...new Set(raw)].filter((email) => email !== to) };
}

function invoiceRecipientFor(customer, prefs, recipientOverride) {
  const overrideEmail = cleanEmail(recipientOverride?.email);
  if (overrideEmail) {
    if (!isEmailLike(overrideEmail)) {
      return { error: 'Invalid invoice recipient email' };
    }
    return {
      recipient: {
        email: overrideEmail,
        name: clean(recipientOverride?.name).slice(0, 120),
        role: clean(recipientOverride?.role) || 'invoice_override',
      },
    };
  }
  const [recipient] = getInvoiceEmailRecipients(customer, prefs || {});
  return { recipient };
}

const INVOICE_EMAIL_CUSTOMER_COLUMNS = ['id', 'first_name', 'last_name', 'email', 'phone', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'property_type', 'company_name'];

// The invoice email address as resolved RIGHT NOW on `database` (the locked handoff's handle), in the sender's normal form, or
// null when it cannot be read or there is none. The bar's email card compares it with the approved address.
async function freshInvoiceEmailAddress(database, customerId) {
  try {
    const customer = await database('customers').where({ id: customerId }).select(...INVOICE_EMAIL_CUSTOMER_COLUMNS).first();
    if (!customer) return null;
    const prefs = await database('notification_prefs').where({ customer_id: customerId }).first();
    return cleanEmail(invoiceRecipientFor(customer, prefs || {}, null).recipient?.email) || null;
  } catch {
    return null;
  }
}

// The customer row, delivery preferences and channel choice the invoice email is addressed
// from: the raw customers row (no account-primary fallback) and the customer's own
// notification_prefs, refused the way sendInvoiceEmail refuses. One function for the
// sender and for anything that must know whether this email would go (the visit-summary
// fold, billing-text-verdict.js), so they cannot drift apart.
async function loadInvoiceEmailContext(invoice, options = {}) {
  const customer = await db('customers').where({ id: invoice.customer_id })
    .select(...INVOICE_EMAIL_CUSTOMER_COLUMNS)
    .first();
  if (!customer) return { refusal: { ok: false, error: 'Customer not found' } };
  let prefsLookupFailed = false;
  const prefs = await db('notification_prefs').where({ customer_id: invoice.customer_id }).first().catch(() => {
    prefsLookupFailed = true;
    return null;
  });
  if (options.billingDeliveryCategory && !invoice.payer_id) {
    if (prefsLookupFailed) return { refusal: { ok: false, error: 'Invoice delivery preferences unavailable', code: 'billing_prefs_unavailable' } };
    if (billingChannelAllowed(prefs || {}, options.billingDeliveryCategory, 'email') === false) {
      return { refusal: { ok: false, skipped: true, error: 'billing_email_not_selected', code: 'billing_email_not_selected' } };
    }
  }
  return { customer, prefs };
}

// The pay link as the Intelligence Bar's card shows it (the reminder card's token): the card's email and the send's re-render
// are both fingerprinted with it, so the short link minted at send time is not part of the approval.
const INVOICE_EMAIL_PAY_LINK_TOKEN = '[pay link]';

// The Intelligence Bar's send_invoice email (channel 'email') passes:
//   previewOnly            the card: the email is built exactly as a send builds it and its rendered fingerprint (subject, text,
//                          template content hash, one digest) is returned instead of sending. Nothing is written: no claim
//                          check, no short link, no PDF, no email row.
//   expectedRecipientEmail the address the card showed; a different resolved recipient refuses (recipient_changed).
//   expectedEmailDigest    the card's fingerprint digest; the send re-renders with the token and refuses a different email.
//   expectedContentHash    the card's template content hash; sendTemplate refuses a different active template.
//   verifyOwner            the card's live owner / plan / delivery-choice check, run again at the provider handoff.
// A bar send never falls back to SMTP (the card showed the template's email).
//   operatorInitiated      an office send (invoice.js passes it): the payer text below may go outside the 8 AM to 8 PM window.
//
// The ONE chokepoint of a payer invoice's email: the office send (invoice.js sendViaSMSAndEmail), the automatic visit-completion
// send (complete-scheduled-service.js sendPayerInvoiceToApIfEligible) and every resend call this function. After the provider has
// ACCEPTED the email (sendInvoiceEmailCore returned ok), a payer-billed invoice's pay link is also texted to the payer's AP phone
// (GATE_PAYER_INVOICE_SMS, payer-invoice-sms.js). The text never changes the email's result; an office send to a payer also
// gets the text's own outcome (payerText), because its popup named the number.
async function sendInvoiceEmail(invoiceId, options = {}) {
  const emailResult = await sendInvoiceEmailCore(invoiceId, options);
  if (emailResult && emailResult.ok === true && emailResult.preview !== true) {
    const payerText = await textPayerAfterAcceptedEmail(invoiceId, options, emailResult);
    if (payerText && options.operatorInitiated === true && emailResult.recipient?.role === 'payer') return { ...emailResult, payerText };
  }
  return emailResult;
}

// Best effort: a refused or failed text is logged by the sender (a window-held automatic text is queued by the sender for the
// window open), and nothing here throws. Returns the text's outcome as a delivery leg, or null when none was attempted.
// A one-off recipient (recipientOverride: an operator naming a bookkeeper or realtor) did not receive the payer's email, so no
// payer text follows it. The text's episode is the persisted email row (emailMessageId), the same value on a send and on its
// provider-deduped replay. The SMTP fallback has no row or replay, so its episode is the acceptance time. A deduped replay with
// neither a row id nor a stored time is not provably a new episode: no text.
async function textPayerAfterAcceptedEmail(invoiceId, options, emailResult) {
  if (options.previewOnly === true || options.recipientOverride) return null;
  if (emailResult.deduped && !emailResult.emailMessageId && !emailResult.sentAt) return null;
  try {
    const { sendPayerInvoiceText } = require('./payer-invoice-sms');
    const text = await sendPayerInvoiceText({
      invoiceId,
      operatorInitiated: options.operatorInitiated === true,
      emailMessageId: emailResult.emailMessageId || null,
      emailAcceptedAt: emailResult.deduped ? emailResult.sentAt : new Date(),
    });
    return { ok: text.sent || text.code === 'already_texted', error: text.reason, deliveryOutcome: text.deliveryOutcome };
  } catch (err) {
    logger.warn(`[invoice-email] payer text hook failed for invoice ${invoiceId}: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

function invoiceEmailHoldRefusal(invoice, options) {
  if (invoice.payer_statement_id) {
    return { ok: false, error: 'Invoice is billed on the payer’s monthly statement; not sent individually.' };
  }
  if (!options.recipientOverride && require('./invoice-helpers').invoiceWithdrawnFromCustomer(invoice)) {
    logger.warn(`[invoice-email] Invoice ${invoice.invoice_number} was withdrawn to a third-party payer — not emailing the customer.`);
    return { ok: false, error: 'Invoice is billed to a third-party payer; not sent to the customer.' };
  }
  if (require('./invoice-helpers').invoiceHeldForChemicalReview(invoice)) {
    logger.warn(`[invoice-email] Invoice ${invoice.invoice_number} is held for chemical add-on review — not emailing.`);
    return {
      ok: false,
      error: 'Invoice is held for office billing review of a chemical area add-on; not sent.',
      code: 'INVOICE_CHEMICAL_ADDON_HOLD',
    };
  }
  return null;
}

function isReportPubliclyLinkable(rec, customer) {
  if (!rec?.report_view_token || rec.report_template_version !== 'service_report_v1' || customer?.property_type === 'commercial') return false;
  let notes = rec.structured_notes;
  if (typeof notes === 'string') { try { notes = JSON.parse(notes); } catch { notes = null; } }
  return notes?.reportHeld !== true && notes?.reportHeld !== 'true' && (!notes?.typedReportDelivery || notes.typedReportDelivery === 'auto_send');
}
function invoiceRecordLookupFilter(invoice) {
  if (invoice.service_record_id) return { id: invoice.service_record_id, customer_id: invoice.customer_id };
  return invoice.scheduled_service_id ? { scheduled_service_id: invoice.scheduled_service_id, customer_id: invoice.customer_id } : null;
}
function completedVisitFromRecord(rec, invoice, customer, domain) {
  const reportUrl = isReportPubliclyLinkable(rec, customer) ? `${domain}/report/${rec.report_view_token}` : null;
  return { visitId: invoice.scheduled_service_id || rec.scheduled_service_id || null, serviceType: rec.service_type || invoice.service_type || '', visitDate: rec.service_date || invoice.service_date || null, reportUrl };
}
async function findCompletedInvoiceVisit(invoice, customer, domain) {
  const filter = invoiceRecordLookupFilter(invoice);
  if (!filter) return null;
  const rec = await db('service_records').where(filter).orderBy('created_at', 'desc')
    .first('id', 'scheduled_service_id', 'status', 'service_type', 'service_date', 'report_view_token', 'report_template_version', 'structured_notes').catch(() => null);
  if (rec) return rec.status === 'completed' ? completedVisitFromRecord(rec, invoice, customer, domain) : null;
  if (!invoice.scheduled_service_id) return null;
  const svc = await db('scheduled_services').where({ id: invoice.scheduled_service_id, customer_id: invoice.customer_id }).first('id', 'status', 'service_type', 'scheduled_date').catch(() => null);
  return svc?.status === 'completed' ? { visitId: svc.id, serviceType: svc.service_type || invoice.service_type || '', visitDate: svc.scheduled_date || invoice.service_date || null, reportUrl: null } : null;
}
function isSelfPayHomeownerInvoice({ invoice, customer, recipient, effectiveOverride, ccList, previewOnly, barApproved }) {
  const holderEmail = cleanEmail(customer?.email);
  return !previewOnly && !barApproved && !effectiveOverride && !invoice?.payer_id && (!Array.isArray(ccList) || ccList.length === 0)
    && recipient?.role === 'primary' && Boolean(holderEmail) && cleanEmail(recipient?.email) === holderEmail;
}
async function resolveInvoicePendingAgreementOpt(params) {
  const closeoutAgreements = require('./closeout-pending-agreement');
  if (!closeoutAgreements.isCloseoutGateOn() || !isSelfPayHomeownerInvoice(params)) return { templateOpt: {} };
  try {
    const visit = await findCompletedInvoiceVisit(params.invoice, params.customer, params.domain);
    if (!visit || await closeoutAgreements.isServiceCommercialForAgreement({ customer_id: params.invoice.customer_id, scheduled_service_id: visit.visitId, service_type: visit.serviceType }, { db })) return { templateOpt: {} };
    const append = await closeoutAgreements.buildCloseoutPendingAgreementAppend({ customerId: params.invoice.customer_id, serviceType: visit.serviceType, visitId: visit.visitId, visitDate: visit.visitDate, reportUrl: visit.reportUrl, db });
    return append ? { templateOpt: { bodyAppend: append }, bodyAppend: append, ...visit } : { templateOpt: {} };
  } catch (err) {
    logger.warn(`[invoice-email] pending agreement note skipped (code=${err?.code || 'none'})`);
    return { templateOpt: {} };
  }
}
async function postSendInvoiceAgreementReminder(ctx, invoice, sendResult) {
  if (sendResult?.deduped) return;
  await require('./closeout-pending-agreement').maybeTriggerCloseoutReminder(ctx.bodyAppend, {
    customerId: invoice.customer_id, serviceType: ctx.serviceType || invoice.service_type || '',
    visitId: ctx.visitId || invoice.scheduled_service_id || null, visitDate: ctx.visitDate || invoice.service_date || null, db, logger,
  });
}

async function sendInvoiceEmailCore(invoiceId, options = {}) {
  const invoice = await db('invoices').where({ id: invoiceId }).first();
  if (!invoice) return { ok: false, error: 'Invoice not found' };
  const previewOnly = options.previewOnly === true;
  const barApproved = Boolean(options.expectedEmailDigest);
  // An office send, a bar send and an automated email-only sender with a live verifyOwner guard never discard
  // provider-handoff provenance: a timeout after handoff began is 'uncertain', so the send holds the claim for review and
  // says so, instead of reading as a failure that invites a duplicate email.
  const preserveDeliveryOutcome = barApproved || options.operatorInitiated === true || typeof options.verifyOwner === 'function';
  const claimToken = options.claimToken || null;
  if (!previewOnly && (invoice.send_claim_token || null) !== claimToken) {
    return { ok: false, error: 'Invoice send claim changed; delivery not attempted', code: 'send_claim_lost' };
  }
  try {
    await require('./estimate-deposits').assertInvoiceDepositSettlementReady(db, invoice, { lock: false });
  } catch (err) {
    return { ok: false, error: err.message, code: err.code };
  }
  // Statement accrual, third-party withdrawal, and chemical add-on review holds
  // all fail closed at this email chokepoint.
  const holdRefusal = invoiceEmailHoldRefusal(invoice, options);
  if (holdRefusal) return holdRefusal;
  // Amount the customer pays = total − applied account credit (what Stripe charges).
  const amountDue = invoiceAmountDue(invoice);
  const emailContext = await loadInvoiceEmailContext(invoice, options);
  if (emailContext.refusal) return emailContext.refusal;
  const { customer, prefs } = emailContext;

  // Third-party Bill-To reroute. When this invoice carries a payer snapshot,
  // attach the payer (for the PDF bill-to block) and — unless the operator
  // passed an explicit one-off override — route the email to the payer's AP
  // inbox automatically. A payer with no usable AP email must NOT fall back to
  // the homeowner billing contact: that would bill the wrong party and expose
  // the third-party bill (PDF + pay link). Instead we fail so the operator can
  // add the payer's AP email (or set an explicit recipient) and resend.
  await PayerService.attachToInvoice(invoice);
  // Fail-safe for the PDF Bill-To: a payer-billed invoice whose payer can't
  // attach (legacy/no-snapshot, or the payer was deactivated) leaves
  // invoice.payer unset, and billBlock would then render the HOMEOWNER as
  // Bill-To. With an explicit AP-recipient override the payer guard below is
  // skipped, so the AP would receive a payer invoice billed to the homeowner.
  // Synthesize the same "Third-party payer" placeholder the public PDF routes
  // use so the bill-to is never the homeowner. payerRecipient() of this
  // placeholder is null, so the no-override branch below still fails closed.
  if (invoice.payer_id && !invoice.payer) {
    invoice.payer = { company_name: 'Third-party payer', ap_email: null };
  }
  let effectiveOverride = options.recipientOverride || null;
  if (!effectiveOverride && invoice.payer_id) {
    // Keyed on payer_id (the column), NOT the attached object: a payer-billed
    // invoice whose payer can't be attached (no snapshot + live payer
    // inactive/missing) must still route to the payer AP only. Fail CLOSED when
    // no payer recipient resolves — never fall through to the homeowner.
    effectiveOverride = (invoice.payer ? PayerService.payerRecipient(invoice.payer) : null) || null;
    if (!effectiveOverride) {
      logger.warn(`[invoice-email] Payer invoice ${invoice.invoice_number} has no usable AP recipient — not sending (operator must add a payer AP email or specify a recipient).`);
      return { ok: false, error: 'Payer invoice has no usable AP recipient; not sent. Add an AP email to the payer or specify a recipient.' };
    }
  }

  const { recipient, error: recipientError } = invoiceRecipientFor(customer, prefs, effectiveOverride);
  if (recipientError) return { ok: false, error: recipientError };
  if (!recipient?.email) return { ok: false, error: 'No invoice recipient email' };
  const recipientPayload = publicRecipient(recipient);
  // The operator's CC (the Invoices page Send): a second address gets the same email and PDF. It is
  // treated like a one-off recipient: no card on file, no other invoices' balance.
  const { list: ccList, error: ccError } = invoiceCcList(options.cc, recipient.email);
  if (ccError) return { ok: false, error: ccError, code: 'invalid_cc', recipient: recipientPayload };
  if (options.expectedRecipientEmail !== undefined && cleanEmail(recipient.email) !== options.expectedRecipientEmail) {
    return { ok: false, code: 'recipient_changed', deliveryOutcome: 'not_sent', recipient: recipientPayload,
      error: 'The invoice email address is not the one the approval showed; the email was not sent' };
  }
  if ((previewOnly || barApproved) && !sendgrid.isConfigured()) {
    return { ok: false, code: 'email_unavailable', deliveryOutcome: 'not_sent', error: 'Invoice email is not set up', recipient: recipientPayload };
  }

  // Freeze the AP email this invoice was actually DELIVERED to onto the payer
  // snapshot (shared with the project combined-send path), so the (async)
  // receipt and the pay page route to the same AP contact even if the payer row
  // is later edited/deactivated. Only runs on a successful send.
  const persistPayerApIfNeeded = () => PayerService.freezeApEmail(invoice, recipient.email, db, { claimToken });
  // Provider ACCEPTED the message — stamp durable delivery evidence FIRST
  // (idempotent; the ambiguous-send UI reads it: a draft row carrying the
  // stamp is never offered an automatic resend), then run post-provider
  // bookkeeping best-effort. A bookkeeping failure after acceptance must
  // never flip a delivered email into a reported send failure (the caller
  // restores the claim to draft on failure, and a later automatic resend
  // would duplicate the delivered email).
  const markEmailDelivered = async ({ deduped = false, sentAt = null } = {}) => {
    try {
      const updated = await db('invoices')
        .where({ id: invoice.id, send_claim_token: claimToken })
        .update({
          email_sent_at: deduped
            ? db.raw('COALESCE(email_sent_at, ?::timestamptz)', [sentAt])
            : new Date(),
          updated_at: new Date(),
        });
      if (updated === 0) return;
    } catch (err) {
      logger.warn(`[invoice-email] email_sent_at stamp failed for ${invoice.invoice_number}: ${err.message}`);
      return;
    }
    try {
      await persistPayerApIfNeeded();
    } catch (err) {
      logger.warn(`[invoice-email] payer AP freeze failed post-delivery (non-blocking) for ${invoice.invoice_number}: ${err.message}`);
    }
  };

  const domain = publicPortalUrl();
  const longPayUrl = appendPayUrlParams(`${domain}/pay/${invoice.token}`, options.payUrlParams);
  const payUrl = previewOnly ? INVOICE_EMAIL_PAY_LINK_TOKEN : await shortenOrPassthrough(longPayUrl, {
    kind: 'invoice',
    entityType: 'invoices',
    entityId: invoice.id,
    customerId: customer.id,
    codePrefix: invoiceShortCodePrefix(invoice),
    ...payerCodeMarker(invoice, recipient, [customer.email, getInvoiceEmailRecipients(customer, prefs || {})[0]?.email], { copied: ccList.length > 0 }),
  });
  // The previous-balance read behind the email note below AND the attached
  // PDF's "Previous balance" block, so the two always agree. Same gate and
  // recipient rules as the note (see its comment). Lookup failure sends
  // exactly as today.
  // A customer under a collections DISPUTE hold was told all billing
  // follow-up is on hold (owner ruling 2026-09-30). An operator or customer
  // exemption still sends THIS invoice, but it never names the rest of the
  // balance: the shared messaging predicate is asked WITHOUT the exemption,
  // so any hold, or a hold read that fails, leaves the balance out.
  let previousBalance = null;
  if (isEnabled('balanceVisibility') && !invoice.payer_id && invoice.customer_id && !effectiveOverride && !ccList.length) {
    try {
      const { messagingHeldByCollectionHold } = require('./collections/collection-hold');
      const hold = await messagingHeldByCollectionHold(invoice.customer_id);
      if (!hold.held) {
        const { openBalanceSummary } = require('./open-balance');
        previousBalance = await openBalanceSummary(invoice.customer_id, { excludeInvoiceId: invoice.id, displayLimit: 10 });
      }
    } catch (prevErr) {
      logger.warn(`[invoice-email] previous-balance lookup failed for ${invoice.invoice_number}: ${prevErr.message}`);
    }
  }
  // "Pay everything at once" (the note below) AND the PDF's itemized block
  // only when this invoice's Pay button would really collect the WHOLE stated
  // balance: the pay page's combined selection must cover every open invoice
  // counted here. It leaves out invoices on a payment plan or with reminders
  // stopped, a disputed customer's invoices, and micro-deposit or in-flight
  // payments, and credit or a capture hold make the charge single-invoice.
  // Its siblings come from the same open-invoice read, so the same count and
  // cents mean the same invoices. Otherwise the note keeps pointing at each
  // invoice's own link and the PDF prints no block, so the PDF never shows an
  // invoice in red that the pay page and reminders have set aside. It also
  // needs a COMPLETE read: the block prints a "Total account balance", and a
  // total missing a row is worse than no block. Any lookup failure keeps the
  // original email.
  let combined = null;
  let linkPaysEverything = false;
  if (previousBalance?.complete && previousBalance.total > 0 && isEnabled('payIncludeBalance')) {
    try {
      combined = await require('../routes/pay-v2').payPageCombinedBalance(invoice);
      linkPaysEverything = !!combined
        && combined.invoices.length === previousBalance.count
        && Math.round(combined.total * 100) === Math.round(previousBalance.total * 100);
    } catch (combinedErr) {
      logger.warn(`[invoice-email] combined-balance check failed for ${invoice.invoice_number}: ${combinedErr.message}`);
    }
  }
  const invoiceForPdf = { ...invoice, customer, line_items: invoice.line_items || [] };
  invoiceForPdf.annual_prepay = await loadInvoiceAnnualPrepay(invoiceForPdf);
  if (linkPaysEverything) {
    const totalCents = Math.round(previousBalance.total * 100);
    invoiceForPdf.previous_balance = {
      invoices: previousBalance.invoices.map((inv) => ({
        invoiceNumber: inv.invoice_number,
        // Service names ride the EMAILED PDF only: it reaches the customer's
        // own saved recipient. The public /pay surfaces never carry them.
        serviceType: inv.service_type || null,
        serviceDate: inv.service_date,
        dueDate: inv.due_date,
        pastDue: inv.is_overdue === true,
        amountDue: invoiceAmountDue(inv),
      })),
      moreCount: previousBalance.moreCount,
      total: totalCents / 100,
      // The bottom line is the pay page's own figure: this invoice plus every
      // other open one, what the Pay button charges.
      combinedTotal: combined.combinedTotal,
      totalLabel: 'Total account balance',
    };
  }
  let pdfBuffer;
  try {
    if (!previewOnly) pdfBuffer = await buildInvoicePDFBuffer(invoiceForPdf);
  } catch (err) {
    logger.error(`[invoice-email] PDF build failed for ${invoice.invoice_number}: ${err.message}`);
    return { ok: false, error: 'PDF generation failed' };
  }
  const attachmentCountRow = await db('invoice_attachments')
    .where({ invoice_id: invoice.id })
    .count('* as count')
    .first()
    .catch(() => ({ count: 0 }));
  const extraAttachmentCount = Number(attachmentCountRow?.count || 0);

  const first = recipient.name || customer.first_name || 'there';
  // Phrase the service as "your <type> service" so a concrete type reads
  // naturally ("take care of your Quarterly Pest Control service", not
  // "take care of Quarterly Pest Control"); the no-type fallback already
  // carries its own "your".
  const svcPhrase = invoice.service_type ? `your ${invoice.service_type} service` : 'your recent service';
  const heading = 'Your invoice from Waves';
  const attachmentNote = extraAttachmentCount > 0
    ? ` ${extraAttachmentCount} additional attachment${extraAttachmentCount === 1 ? ' is' : 's are'} available from the online invoice.`
    : '';
  const intro = `Hi ${first}, thank you for letting us take care of ${svcPhrase}. Your invoice for ${currency(amountDue)} is ready — the full breakdown is attached as a PDF, and you can pay online in a few taps.${attachmentNote}`;
  const introHtml = `Hi ${escapeHtml(first)}, thank you for letting us take care of ${escapeHtml(svcPhrase)}. Your invoice for ${escapeHtml(currency(amountDue))} is ready — the full breakdown is attached as a PDF, and you can pay online in a few taps.${attachmentNote}`;
  // Customer-facing service summary (the AI-written / operator-edited note that
  // already shows on the invoice PDF). Render it as its own paragraph so the
  // summary reaches the customer in the email body, not just the attachment.
  const summaryNote = clean(customerVisibleInvoiceNotes(invoice.notes)).slice(0, 1200);
  const summaryEscaped = escapeHtml(summaryNote);
  const summaryHtml = summaryNote
    ? `<div class="dm-box" style="margin-top:16px;padding:14px 16px;background:#F8FCFE;border:1px solid #CFE7F5;border-radius:12px;font-family:${colors.FONT};font-size:14px;line-height:1.55;color:${colors.BODY};white-space:pre-wrap;">${summaryEscaped}</div>`
    : '';
  // Operator-written personal thank-you note (invoice.email_message), rendered
  // after the service summary and above the line-item table. Plain paragraph
  // (no info-card chrome) so it reads as a personal note, distinct from the
  // boxed service summary above it.
  const thankYouNote = clean(invoice.email_message).slice(0, 800);
  const thankYouEscaped = escapeHtml(thankYouNote);
  const thankYouHtml = thankYouNote
    ? `<div class="dm-page-text" style="margin-top:16px;font-family:${colors.FONT};font-size:14px;line-height:1.55;color:${colors.BODY};white-space:pre-wrap;">${thankYouEscaped}</div>`
    : '';
  // Previous balance (owner ruling 2026-08-08, dark behind
  // GATE_BALANCE_VISIBILITY; self-pay invoices only — a payer AP inbox must
  // never see the homeowner's unrelated balance). One display-only sentence:
  // the old invoices stay intact with their own pay links (all reachable from
  // this invoice's pay page), and the CTA amount stays this invoice's own —
  // nothing is folded into this bill. Rides the invoice_message template slot
  // on the SendGrid path so the live invoice.sent template needs no edit;
  // lookup failure sends the email exactly as today.
  // Suppressed for ANY recipient override (pre-push r3 P0): an operator
  // one-off send routes THIS invoice to an arbitrary address (bookkeeper,
  // realtor) — that recipient is authorized for this invoice only, never for
  // the account's balance across unrelated invoices. Only the customer's own
  // saved billing recipient may see the note. (effectiveOverride also covers
  // the payer-AP reroute, belt-and-braces with the payer_id check.) A CC is
  // the same kind of one-off recipient, so a CC'd send carries no note either.)
  let previousBalanceNote = '';
  // linkPaysEverything was decided above, with the PDF block (see there).
  if (previousBalance?.total > 0 && linkPaysEverything) {
    previousBalanceNote = `Reminder: your account also has a previous balance of ${currency(previousBalance.total)} from ${previousBalance.count === 1 ? 'an earlier invoice' : `${previousBalance.count} earlier invoices`}. You can pay everything at once from this invoice's payment link, or see each invoice in your customer portal at portal.wavespestcontrol.com or in the Waves app.`;
  } else if (previousBalance?.total > 0) {
    previousBalanceNote = `Reminder: your account also has a previous balance of ${currency(previousBalance.total)} from ${previousBalance.count === 1 ? 'an earlier invoice' : `${previousBalance.count} earlier invoices`}, separate from this invoice. Each earlier invoice has its own payment link in the text or email it arrived with, and you can always see your full balance in your customer portal at portal.wavespestcontrol.com.`;
  }
  const previousBalanceEscaped = escapeHtml(previousBalanceNote);
  const previousBalanceHtml = previousBalanceNote
    ? `<div class="dm-box" style="margin-top:16px;padding:14px 16px;background:#F8FCFE;border:1px solid #CFE7F5;border-radius:12px;font-family:${colors.FONT};font-size:14px;line-height:1.55;color:${colors.BODY};">${previousBalanceEscaped}</div>`
    : '';
  const introWithSummary = `${introHtml}${summaryHtml}${thankYouHtml}${previousBalanceHtml}`;
  const lines = [
    ['Invoice', escapeHtml(invoice.invoice_number)],
    ['Service', escapeHtml(invoice.service_type || '—')],
    invoice.service_date ? ['Service date', escapeHtml(formatDateOnly(invoice.service_date))] : null,
    invoice.due_date ? ['Due', escapeHtml(formatDateOnly(invoice.due_date))] : null,
    ['Amount due', escapeHtml(currency(amountDue)), true],
  ].filter(Boolean);
  const html = wrapEmail({
    preheader: `Invoice ${escapeHtml(invoice.invoice_number)} — ${escapeHtml(currency(amountDue))} due.`,
    heading,
    intro: introWithSummary,
    lines,
    ctaHref: escapeHtml(payUrl),
    ctaLabel: `Pay ${escapeHtml(currency(amountDue))}`,
    footerNote: (extraAttachmentCount > 0
      ? `Your PDF invoice is attached. Additional invoice attachments are available from the payment link. Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY} with any questions.`
      : `Your PDF invoice is attached. Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY} with any questions.`)
      + stripeFooterLine(),
  });
  const text = plainText([
    `Hi ${first},`,
    '',
    intro,
    summaryNote || null,
    thankYouNote || null,
    previousBalanceNote || null,
    '',
    `Invoice: ${invoice.invoice_number}`,
    invoice.service_type ? `Service: ${invoice.service_type}` : null,
    invoice.due_date ? `Due: ${formatDateOnly(invoice.due_date)}` : null,
    `Amount due: ${currency(amountDue)}`,
    '',
    `Pay online: ${payUrl}`,
    extraAttachmentCount > 0 ? `${extraAttachmentCount} additional invoice attachment${extraAttachmentCount === 1 ? ' is' : 's are'} available from that link.` : null,
    '',
    `Questions? Reply to this email or call ${WAVES_SUPPORT_PHONE_DISPLAY}.`,
    'Thank you,\nThe Waves Team',
  ]);

  const invoiceDispatchOwnershipRefusal = async (trx, current) => {
    // Re-check chemical add-on review hold under the invoice lock for EVERY
    // recipient (including explicit recipientOverride) in case a hold landed
    // while the PDF or template was rendering.
    const helpers = require('./invoice-helpers');
    if (helpers.invoiceHeldForChemicalReview(current)) {
      boundaryRefusal = {
        code: 'INVOICE_CHEMICAL_ADDON_HOLD',
        reason: 'Invoice is held for office billing review of a chemical area add-on; not sent.',
      };
      return { ok: false, ...boundaryRefusal };
    }
    if (!effectiveOverride) {
      const ownership = await helpers.selfPayAtDispatch(invoice.id, trx)();
      if (ownership.ok !== true) return ownership;
    }
    return null;
  };

  let boundaryRefusal = null;
  const invoiceAtDispatch = async (dispatch) => {
    let providerStarted = false;
    let providerAccepted = false;
    try {
      const settle = (database) => require('./estimate-deposits').withInvoiceDepositSettlement(
        invoice.id,
        async (trx, current) => {
          if ((current.send_claim_token || null) !== claimToken) {
            return { ok: false, reason: 'Invoice send claim changed; delivery not attempted', code: 'send_claim_lost' };
          }
          if (!SEND_FINALIZABLE_STATUSES.includes(current.status)) {
            return { ok: false, reason: `Invoice is no longer sendable (status: ${current.status || 'unknown'}); delivery not attempted`, code: 'invoice_not_sendable' };
          }
          if (claimToken) {
            let scheduledServiceId = current.scheduled_service_id || null;
            if (!scheduledServiceId && current.service_record_id) {
              const record = await trx('service_records')
                .where({ id: current.service_record_id })
                .first('scheduled_service_id');
              scheduledServiceId = record?.scheduled_service_id || null;
            }
            const terminalVisit = await require('./invoice-helpers')
              .visitRefusesSettlement(trx, scheduledServiceId);
            if (terminalVisit) {
              boundaryRefusal = { code: 'INVOICE_VISIT_TERMINAL', reason: `Linked visit is ${terminalVisit}; delivery not attempted` };
              return { ok: false, ...boundaryRefusal };
            }
          }
          // Reconciliation can finish while the PDF or template renders,
          // leaving no pending ledger balance. Compare the locked row after
          // the ledger fence with the values used by BOTH the email and PDF.
          if (invoiceAmountDue(current) <= 0
            || invoiceAmountDue(current) !== amountDue
            || !isDeepStrictEqual(current.line_items || [], invoice.line_items || [])) {
            return { ok: false, reason: 'Invoice balance changed while preparing email; retry delivery' };
          }
          const ownershipRefusal = await invoiceDispatchOwnershipRefusal(trx, current);
          if (ownershipRefusal) return ownershipRefusal;
          // The bar's live check (who owes it, annual plan, delivery choice, totals, a scheduled send), on the locked
          // handle right before the provider call, as the text leg runs it. Fail closed: a verifier that throws refuses.
          if (options.verifyOwner) {
            let ownerRefusal = 'The bar could not verify who owes this invoice, so it was not sent.';
            try { ownerRefusal = await options.verifyOwner({ ...current }, trx); } catch { /* keep the fail-closed text */ }
            if (ownerRefusal) {
              boundaryRefusal = { code: 'approved_version_changed', reason: typeof ownerRefusal === 'object' ? ownerRefusal.message : ownerRefusal };
              return { ok: false, ...boundaryRefusal };
            }
          }
          // Collections DISPUTE hold, re-read at THIS email provider boundary on the locked
          // handle (owner ruling 2026-09-30): a hold that committed while the PDF/template
          // rendered still stops the pay link - retryable + deferred, never terminal (savepoint
          // read, fail closed). Payer-billed and the explicit operator/customer exemptions skip it.
          // A trusted exemption skips a plain dispute hold only; a fallback hold still stops it.
          if (!current.payer_id) {
            const collectionHold = require('./collections/collection-hold');
            const held = await collectionHold.messagingHeldByCollectionHold(current.customer_id, trx,
              { ignoreDisputeHold: collectionHold.holdExemptionApplies(options.holdExempt) });
            if (held.held) {
              const defer = collectionHold.holdDeferOutcome(held);
              boundaryRefusal = { code: defer.code, reason: defer.reason, retryable: true, deferred: true, nextAllowedAt: defer.nextAllowedAt };
              return { ok: false, ...boundaryRefusal };
            }
          }
          if (options.billingDeliveryCategory && !current.payer_id) {
            let freshPrefs;
            try {
              freshPrefs = await trx('notification_prefs').where({ customer_id: current.customer_id }).first();
            } catch {
              boundaryRefusal = { code: 'billing_prefs_unavailable',
                reason: 'Invoice delivery preferences unavailable', retryable: true };
              return { ok: false, ...boundaryRefusal };
            }
            if (billingChannelAllowed(freshPrefs || {}, options.billingDeliveryCategory, 'email') === false) {
              return { ok: false, reason: 'billing_email_not_selected' };
            }
          }
          // The bar's approved address, re-read here under the customer-comms lock (taken first, below): the customer edit
          // route changes the email without the invoice lock, so an address changed while the email was prepared is refused.
          if (options.expectedRecipientEmail !== undefined
            && await freshInvoiceEmailAddress(trx, current.customer_id) !== options.expectedRecipientEmail) {
            boundaryRefusal = { code: 'recipient_changed', reason: 'The invoice email address is not the one the approval showed; the email was not sent' };
            return { ok: false, ...boundaryRefusal };
          }
          providerStarted = true;
          await dispatch();
          providerAccepted = true;
          return { ok: true };
        },
        ...(database ? [database] : []),
      );
      // The bar's email card holds the customer-comms lock (the comms writers' own lock, tried, never waited on) from the
      // address re-read through the provider request, in the text leg's order: comms first, then the invoice row.
      const outcome = options.expectedRecipientEmail !== undefined
        ? await db.transaction(async (lockTrx) => {
          if (!(await require('../utils/customer-comms-lock').tryLockCustomerComms(lockTrx, invoice.customer_id))) {
            boundaryRefusal = { code: 'recipient_busy', reason: 'The customer\'s contact details are being changed; the email was not sent. Try again in a minute.' };
            return { ok: false, ...boundaryRefusal };
          }
          return settle(lockTrx);
        })
        : await settle();
      return outcome || { ok: false, reason: 'Invoice could not be re-read before delivery' };
    } catch (err) {
      // The provider accepted the email before the read-only transaction's
      // commit failed. Preserve the accepted outcome so no caller retries a
      // message already delivered; the normal delivery stamp remains
      // best-effort and idempotent.
      if (providerAccepted) {
        logger.error(`[invoice-email] Provider accepted invoice ${invoice.invoice_number} but deposit-settlement handoff could not close: ${err.message}`);
        return { ok: true, settlementHandoffError: err.message };
      }
      // Once the request began, only the email library can classify the
      // provider outcome (including a fast webhook proving delivery). Let its
      // provider-error recovery run instead of reporting a pre-dispatch guard
      // refusal and making the queued attempt immediately retryable.
      if (providerStarted) throw err;
      if (boundaryRefusal) return { ok: false, ...boundaryRefusal };
      return { ok: false, reason: err.message, code: err.code };
    }
  };

  // GATE_BILLING_EMAIL_DETAILS (dark): the service, service date, full street
  // address and payment method on file. The
  // template rows are variable-driven, so gate off nothing below is filled and
  // the email is exactly what it was.
  const detailsLive = BillingEmailDetails.billingEmailDetailsLive();
  let detailPayload = {};
  if (detailsLive) {
    // Details are additive: any lookup failure sends the email without them.
    try {
      const service = await BillingEmailDetails.invoiceServiceDetails(invoice);
      detailPayload = {
        service_label: service.label,
        service_date: service.date,
        property_full_address: await BillingEmailDetails.invoicePropertyAddress(invoice, customer),
        // An operator's one-off recipient or a payer's AP inbox must never see
        // the homeowner's card: only the customer's own delivery names it.
        // A distinct saved billing contact (notification_prefs.billing_email)
        // is a third party here too: the RESOLVED recipient must be the
        // customer's own primary address, not just "no override".
        payment_method: await BillingEmailDetails.payMethodOnFileLabel(invoice, {
          allowed: !effectiveOverride
            && !ccList.length
            && recipient.role === 'primary'
            && !!cleanEmail(customer.email)
            && cleanEmail(recipient.email) === cleanEmail(customer.email),
        }),
      };
    } catch (err) {
      detailPayload = {};
      logger.warn(`[invoice-email] detail lookup failed for ${invoice.invoice_number}: ${err.message}`);
    }
  }

  const templatePayload = {
    first_name: first,
    invoice_url: payUrl,
    invoice_number: invoice.invoice_number,
    amount_due: currency(amountDue),
    due_date: invoice.due_date ? formatDateOnly(invoice.due_date) : '',
    service_label: invoice.service_type || '',
    service_date: invoice.service_date ? formatDateOnly(invoice.service_date) : '',
    invoice_summary: summaryNote,
    // The previous-balance sentence rides the existing invoice_message
    // slot so the live template renders it with no template edit; the
    // operator note (when present) stays first.
    invoice_message: [thankYouNote, previousBalanceNote].filter(Boolean).join('\n\n'),
    attachment_note: extraAttachmentCount > 0
      ? `${extraAttachmentCount} additional invoice attachment${extraAttachmentCount === 1 ? ' is' : 's are'} available from the payment link.`
      : 'Your PDF invoice is attached.',
    ...detailPayload,
  };
  const bodyAppendOpt = await resolveInvoicePendingAgreementOpt({ invoice, customer, recipient, effectiveOverride, ccList, domain, previewOnly, barApproved });
  if (previewOnly || barApproved) {
    const fingerprint = await require('./invoice-followups').renderedEmailFingerprint('invoice.sent', { ...templatePayload, invoice_url: INVOICE_EMAIL_PAY_LINK_TOKEN }).catch(() => null);
    if (previewOnly) {
      return fingerprint
        ? { ok: true, preview: true, recipient: recipientPayload, cc: ccList, email: fingerprint }
        : { ok: false, code: 'email_unavailable', error: 'The invoice email template is not set up', recipient: recipientPayload };
    }
    if (!fingerprint || fingerprint.digest !== options.expectedEmailDigest) {
      return { ok: false, code: 'email_content_changed', deliveryOutcome: 'not_sent', recipient: recipientPayload,
        error: 'The invoice email changed after the card was shown; it was not sent' };
    }
  }

  if (sendgrid.isConfigured()) {
    try {
      const result = await EmailTemplateLibrary.sendTemplate({
        templateKey: 'invoice.sent',
        ...(options.expectedContentHash ? { expectedContentHash: options.expectedContentHash } : {}),
        to: recipient.email,
        ...(ccList.length ? { cc: ccList } : {}),
        payload: templatePayload, ...bodyAppendOpt.templateOpt, recipientType: 'customer', recipientId: invoice.customer_id || null,
        triggerEventId: `invoice_sent:${invoice.id}`,
        categories: ['invoice_sent'],
        attachments: [pdfAttachment(`invoice-${invoice.invoice_number}.pdf`, pdfBuffer)],
        // Recheck self-pay ownership at provider handoff (Codex #4311 r46 P1) so a homeowner
        // never receives a pay link for debt moved to AP mid-send; payer invoices stay allowed.
        withProviderHandoff: invoiceAtDispatch,
      });
      // A suppressed/blocked recipient (unsubscribed, on the suppression list)
      // resolves with sent:false — it was NOT delivered, so don't report ok:true.
      // Callers that finalize an invoice off `.ok` (e.g. the dispatch
      // payer-completion send, where the homeowner SMS path is suppressed) would
      // otherwise mark a never-delivered invoice as sent.
      if (result?.sent === false) {
        const refusal = boundaryRefusal || result;
        logger.warn(`[invoice-email] Template invoice email NOT delivered for ${invoice.invoice_number} (${refusal.reason || 'blocked/suppressed'})`);
        return { ok: false, blocked: !!result.blocked, error: refusal.reason || 'Email suppressed',
          code: refusal.code, deliveryOutcome: boundaryRefusal ? 'not_sent' : result.deliveryOutcome,
          ...(refusal.retryable ? { retryable: true } : {}),
          ...(refusal.deferred ? { deferred: true, nextAllowedAt: refusal.nextAllowedAt } : {}),
          recipient: recipientPayload };
      }
      const evidence = acceptedInvoiceEmailEvidence(result);
      await markEmailDelivered(evidence);
      await postSendInvoiceAgreementReminder(bodyAppendOpt, invoice, result);
      logger.info(`[invoice-email] Template invoice email sent for ${invoice.invoice_number} to ${recipient.role || 'recipient'} ${invoice.customer_id || 'unknown'}`);
      // emailMessageId: the persisted email_messages row. A provider-deduped replay returns the ORIGINAL row, so the id is the
      // same on a send and on its replay: it is the payer text's episode key (payer-invoice-sms.js).
      return { ok: true, messageId: result.message?.provider_message_id || null, emailMessageId: result.message?.id || null,
        recipient: recipientPayload, payUrl, ...(ccList.length ? { cc: ccList } : {}), ...evidence };
    } catch (err) {
      // The bar's pinned template changed between its render check and the send's own resolve: nothing was sent.
      if (barApproved && /reviewed email content changed/i.test(err?.message || '')) {
        return { ok: false, code: 'email_content_changed', deliveryOutcome: 'not_sent', recipient: recipientPayload,
          error: 'The invoice email changed after the card was shown; it was not sent' };
      }
      if (barApproved || !canFallbackFromTemplateEmailError(err)) {
        logger.error(`[invoice-email] Template send failed for ${invoice.invoice_number}: ${err.message}`);
        return { ok: false, error: err.message, recipient: recipientPayload,
          ...(preserveDeliveryOutcome ? { deliveryOutcome: EmailTemplateLibrary.thrownSendDeliveryOutcome(err) } : {}) };
      }
      logger.warn(`[invoice-email] Template unavailable for ${invoice.invoice_number}; falling back to SMTP: ${err.message}`);
    }
  }

  if (!smtpFallbackAllowed()) {
    logger.error(`[invoice-email] SMTP fallback disabled in production for ${invoice.invoice_number} — SendGrid template send required`);
    return { ok: false, error: 'Email send unavailable: SendGrid template path failed and SMTP fallback is disabled in production', recipient: recipientPayload };
  }

  const transporter = getTransporter();
  if (!transporter) return { ok: false, error: 'Email not configured', recipient: recipientPayload };

  try {
    const verdict = await invoiceAtDispatch(() => transporter.sendMail({
      from: '"Waves Pest Control, LLC" <contact@wavespestcontrol.com>',
      to: recipient.email,
      ...(ccList.length ? { cc: ccList } : {}),
      subject: `Invoice ${invoice.invoice_number} — ${currency(amountDue)}`,
      html,
      text,
      attachments: [{
        filename: `invoice-${invoice.invoice_number}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf',
      }],
    }));
    if (verdict.ok !== true) return { ok: false, error: verdict.reason, code: verdict.code,
      deliveryOutcome: boundaryRefusal ? 'not_sent' : undefined,
      ...(verdict.retryable ? { retryable: true } : {}),
      ...(verdict.deferred ? { deferred: true, nextAllowedAt: verdict.nextAllowedAt } : {}),
      recipient: recipientPayload };
    await markEmailDelivered();
    logger.info(`[invoice-email] Invoice email sent for ${invoice.invoice_number} to ${recipient.role || 'recipient'} ${invoice.customer_id || 'unknown'}`);
    return { ok: true, recipient: recipientPayload, payUrl, ...(ccList.length ? { cc: ccList } : {}) };
  } catch (err) {
    logger.error(`[invoice-email] Send failed for ${invoice.invoice_number}: ${err.message}`);
    return {
      ok: false,
      error: err.message,
      recipient: recipientPayload,
      ...(preserveDeliveryOutcome ? { deliveryOutcome: 'uncertain' } : {}),
    };
  }
}

/**
 * The inspection-credit promise for a receipt, or '' when there is none.
 *
 * Derived from the OFFER row rather than passed in by callers: every
 * receipt path (webhook auto-send, operator resend, delivery queue) then
 * states the promise without each one having to thread it, and the copy
 * always reflects the terms actually FROZEN on the offer — never a
 * re-derived guess that a later config edit could drift.
 *
 * Only an offer still open and unexpired is announced: once it has been
 * redeemed the credit is already on the account, and a lapsed one is no
 * longer true. Never throws — a receipt must go out regardless.
 */
async function inspectionCreditMemoForInvoice(invoice) {
  try {
    // Deliberately NOT gated on the live feature flag (Codex #3178 r25
    // P2): the persisted OFFER row is the authority. Offers only ever
    // exist for promises made while the lane was live (or recovered from a
    // committed opt-in marker), so a dark lane with no offers announces
    // nothing — while a recovered promise's resend, whose offer-scoped
    // idempotency key is consumed by THIS send, must carry the memo now or
    // the customer permanently misses their written deadline.
    if (!invoice?.customer_id) return '';
    // A payer-billed invoice goes to a third party's AP inbox — never
    // announce the homeowner's credit there (Codex #3175 r4 P1).
    if (invoice.payer_id) return '';
    // Scoped to THIS invoice's visit, not "the customer's earliest open
    // offer": an unrelated service receipt, an old resend, or a second
    // inspection would otherwise announce another inspection's terms.
    const visitId = invoice.scheduled_service_id || null;
    if (!visitId) return '';
    // Shared lookup + copy with the service-report email (owner ruling
    // 2026-08-12) — one mechanism, so the receipt and the report can
    // never state different terms. The FROZEN expiry rides through — a
    // resend must state the same deadline, never a recomputed "N days
    // left". Lazy require: this module and inspection-credit reference
    // each other (queueCreditReceiptResend → sendReceiptEmail).
    const { inspectionCreditMemoForVisit } = require('./inspection-credit');
    if (invoice.visit_completion_packet_id) {
      const members = await db('visit_completion_packet_items as i')
        .join('visit_completion_packets as p', 'p.id', 'i.packet_id')
        .join('scheduled_services as s', 's.id', 'i.scheduled_service_id')
        .where({ 'i.invoice_id': invoice.id, 'i.packet_id': invoice.visit_completion_packet_id,
          's.customer_id': invoice.customer_id })
        .whereRaw('p.visit_id = s.visit_id').orderBy('s.id').select('s.id', 's.service_type');
      const notes = await Promise.all(members.map(async (member) => {
        const note = await inspectionCreditMemoForVisit(member.id);
        return note ? `${member.service_type}: ${note}` : '';
      }));
      return notes.filter(Boolean).join('\n');
    }
    return await inspectionCreditMemoForVisit(visitId);
  } catch (err) {
    logger.warn(`[invoice-email] inspection credit memo lookup failed: ${err.message}`);
    return '';
  }
}

// A routed receipt's refusal, classified like every other billing sender's
// (billing-email-sender.js) and reported in the vocabulary its callers (the
// receipt delivery queue, the no-show fee receipt) already settle on: no
// address and an unselected Email at the first read are their expected
// skips, a suppression is a blocked send, and anything else (a
// choice or recipient that moved at the handoff, an invoice no longer this
// customer's to be paid for, a recheck that could not run) is an aborted
// handoff the durable owner retries.
function routedReceiptRefusal(block, { atHandoff = false } = {}) {
  const refusal = billingEmailRefusal(block);
  if (refusal.blocked) return { ok: false, error: refusal.reason, blocked: true };
  if (refusal.reason === 'missing_email') return { ok: false, error: 'No receipt recipient email' };
  if (block.code === 'BILLING_PREFERENCES_CHANGED' && !atHandoff) {
    return { ok: false, skipped: true, error: 'billing_email_not_selected', code: 'billing_email_not_selected' };
  }
  return { ok: false, error: String(block.reason || block.code || 'Receipt email refused'), code: 'receipt_handoff_aborted' };
}

// The one answer to "who gets this paid receipt by email" — shared by
// sendReceiptEmail (the receipt worker and the operator resends) and the
// Intelligence Bar closeout repair's confirmation card, so the card can never
// name a different inbox than the send reaches. Attaches the payer to
// `invoice` (callers read invoice.payer afterwards). Returns
// { ok: true, recipient, customer, authorityInput } or the same refusal sendReceiptEmail
// answers with ({ ok: false, error, code? }).
async function resolveReceiptEmailRecipient(invoice, { billingDeliveryCategory = null } = {}) {
  const customer = await db('customers').where({ id: invoice.customer_id })
    .select('id', 'first_name', 'last_name', 'email', 'phone', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'property_type', 'company_name', 'active', 'monthly_rate', 'autopay_enabled', 'autopay_paused_until', 'billing_mode', 'waveguard_tier')
    .first();
  // A routed receipt (the receipt delivery queue, the no-show fee) is billing
  // mail: its recipient, the customer's receipt channel choice and the
  // portal-wide switch come from the shared billing email authority (owner
  // ruling 2026-09-27), read here and again under its locks at the provider
  // handoff. A payer-billed receipt goes to the payer's AP inbox instead.
  const authorityInput = billingDeliveryCategory && !invoice.payer_id ? {
    customerId: invoice.customer_id, invoiceId: invoice.id, channel: 'email',
    metadata: { billingDeliveryCategory: billingDeliveryCategory },
  } : null;
  let routedRecipient = null;
  if (authorityInput) {
    let context;
    try {
      context = await loadBillingEmailContext(authorityInput);
    } catch (err) {
      logger.warn(`[invoice-email] receipt billing email context unavailable for ${invoice.invoice_number}: ${err.message}`);
      return { ok: false, error: 'Receipt delivery preferences unavailable', code: 'billing_prefs_unavailable' };
    }
    if (context.error) return routedReceiptRefusal(context.error);
    routedRecipient = { ...context.recipient, email: context.recipientEmail };
  }
  const prefs = routedRecipient ? null
    : await db('notification_prefs').where({ customer_id: invoice.customer_id }).first().catch(() => null);
  // Third-party Bill-To: a payer-billed receipt may go ONLY to the payer's AP
  // inbox — the receipt PDF/page exposes the payer's payment-method last4, so we
  // never fall back to the homeowner. No usable AP email => no recipient
  // (returned as the standard "No receipt recipient email" skip, which the
  // receipt delivery queue treats as an expected non-actionable skip rather than
  // retrying forever); the operator fixes the AP email.
  await PayerService.attachToInvoice(invoice);
  // Keyed on payer_id (the column), not the attached object: a payer-billed
  // invoice whose payer can't be attached (inactive/missing live payer, no
  // snapshot) must still NEVER fall back to the homeowner (would leak the
  // payer's card last4). No payer recipient → standard no-recipient skip.
  const recipient = invoice.payer_id
    ? (invoice.payer ? PayerService.payerRecipient(invoice.payer) : null)
    : routedRecipient || getReceiptEmailRecipients(customer, prefs || {})[0];
  if (!recipient?.email) return { ok: false, error: 'No receipt recipient email' };
  return { ok: true, recipient, customer, authorityInput };
}

// The caller's last check, fail closed: allowed only when it returns exactly true (a throw refuses). No
// check passed = allowed.
// The facts also carry the customer's payment-receipt opt-out, read here at the boundary (after the
// rendering and the PDF): the manual email ignores the opt-out, so a caller that approved a send with it
// disclosed (or absent) binds it like the recipient. null = unreadable (a binding caller refuses on it).
async function callerHandoffAllows(beforeProviderHandoff, facts, invoice) {
  if (typeof beforeProviderHandoff !== 'function') return true;
  try {
    return (await beforeProviderHandoff({ ...facts, optedOut: await receiptOptedOutNow(invoice) })) === true;
  } catch { return false; }
}

// The payment-receipt opt-out as it stands now, through the queue's own reader (receiptEmailOptOutState,
// required lazily: that module requires this one). null when the settings cannot be read.
async function receiptOptedOutNow(invoice) {
  if (!invoice) return null;
  try {
    const { receiptEmailOptOutState } = require('./receipt-delivery-queue');
    const state = await receiptEmailOptOutState(invoice);
    return state.prefsLookupFailed ? null : state.receiptKillSwitch === true;
  } catch { return null; }
}

// What an email send is about to hand the provider: the recipient and the amount it prints (2 decimals).
function receiptHandoffFacts(recipient, amountDue, invoice) {
  return {
    channel: 'email',
    to: recipient.email,
    amount: Number.isFinite(amountDue) ? Number(amountDue).toFixed(2) : '0.00',
    // The paid instant (ms) the email and its PDF state, as loaded by this send.
    paid: invoice?.paid_at ? new Date(invoice.paid_at).getTime() : null,
  };
}

// The caller's last check as an email-library provider handoff (see sendReceiptEmail). undefined when there
// is no check, or on the routed path (the billing email authority owns that boundary).
// `facts` is what this send is about to hand the provider ({ channel: 'email', to, amount, paid, optedOut }, the
// recipient and the amount the email prints, plus the opt-out read at the boundary), passed to the check so the caller can bind them to what it approved.
function callerReceiptHandoff(beforeProviderHandoff, authorityInput, facts, invoice) {
  if (authorityInput || typeof beforeProviderHandoff !== 'function') return undefined;
  return async (dispatch) => {
    await dispatch(undefined, async () => {
      if (!(await callerHandoffAllows(beforeProviderHandoff, facts, invoice))) {
        const refusal = new Error('Receipt email handoff aborted by the caller');
        refusal.providerBoundaryBlocked = true;
        throw refusal;
      }
    });
    return { ok: true };
  };
}

// beforeProviderHandoff (optional, async, returns true to proceed): a caller's last check, run through the
// email library's own provider-boundary hook (sendTemplate withProviderHandoff -> dispatch's providerBoundaryCheck,
// awaited inside sendOne right before the SendGrid request, after rendering, the PDF and the queued row). Anything
// but `true` (or a throw) aborts before the request: a definite non-send. Honored on the manual path only (the routed
// receipt rides the billing email authority's own boundary check); every other caller passes nothing.
async function sendReceiptEmail(invoiceId, options = {}) {
  let memo = typeof options.memo === 'string' ? options.memo.trim().slice(0, 400) : '';
  // Optional dedupe key. Auto-send paths (Stripe webhook) pass one so a
  // retried delivery doesn't email the customer twice; manual operator
  // resends from /admin/invoices intentionally omit it so the operator
  // can always force a fresh send.
  const idempotencyKey = typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()
    ? options.idempotencyKey.trim()
    : null;
  const invoice = await db('invoices').where({ id: invoiceId }).first();
  if (!invoice) return { ok: false, error: 'Invoice not found' };
  if (invoice.status !== 'paid') return { ok: false, error: 'Invoice not paid' };

  // An open inspection-credit promise rides the receipt (dark behind the
  // gate). An explicit caller memo always wins — never silently replaced.
  if (!memo) memo = await inspectionCreditMemoForInvoice(invoice);

  const resolved = await resolveReceiptEmailRecipient(invoice, { billingDeliveryCategory: options.billingDeliveryCategory || null });
  if (!resolved.ok) return resolved;
  const { recipient, customer, authorityInput } = resolved;

  const payment = await db('payments')
    .where({ customer_id: invoice.customer_id })
    .whereIn('status', ['paid', 'refunded'])
    .whereRaw(`metadata::jsonb ->> 'invoice_id' = ?`, [invoice.id])
    .orderBy('created_at', 'desc')
    .first()
    .catch(() => null);

  // Receipt amount comes from the PAYMENT row, not invoiceAmountDue(invoice): a
  // full refund zeroes credit_applied, after which invoiceAmountDue would return
  // the gross total and contradict the attached PDF (which is built from this
  // same payment row). When a refund is recorded, show net cash actually kept
  // (payment.amount − refunded) to match the PDF's "Net paid"; otherwise amount
  // due (total − applied credit), which matches the PDF's "Amount due". Fall back
  // to amount due when there is no payment row.
  const refundedAmount = payment ? Number(payment.refund_amount || 0) : 0;
  const amountDue = refundedAmount > 0
    ? Math.max(0, Number(payment.amount || 0) - refundedAmount)
    : invoiceAmountDue(invoice);
  // What this send is about to hand the provider, for a caller's handoff check (see sendReceiptEmail).
  const handoffFacts = receiptHandoffFacts(recipient, amountDue, invoice);

  const domain = publicPortalUrl();
  const longReceiptUrl = `${domain}/receipt/${invoice.token}`;
  const receiptUrl = await shortenOrPassthrough(longReceiptUrl, {
    kind: 'receipt',
    entityType: 'invoices',
    entityId: invoice.id,
    customerId: customer.id,
    codePrefix: invoiceShortCodePrefix(invoice),
    // A receipt has no recipient override: a non-payer receipt always goes to
    // the customer's own (routed or default) billing contact, so only a
    // payer-billed receipt is a third party's.
    ...payerCodeMarker(invoice),
  });
  const invoiceForPdf = { ...invoice, customer, line_items: invoice.line_items || [] };
  let pdfBuffer;
  try {
    pdfBuffer = await buildReceiptPDFBuffer(invoiceForPdf, payment);
  } catch (err) {
    logger.error(`[invoice-email] Receipt PDF build failed for ${invoice.invoice_number}: ${err.message}`);
    return { ok: false, error: 'PDF generation failed' };
  }

  // GATE_BILLING_EMAIL_DETAILS (dark): the service, service date, full street
  // address and the tender behind the payment (cash, check, ACH... not just a
  // card). Gate off, nothing is filled.
  const detailsLive = BillingEmailDetails.billingEmailDetailsLive();
  let detailPayload = {};
  if (detailsLive) {
    try {
      const service = await BillingEmailDetails.invoiceServiceDetails(invoice);
      detailPayload = {
        service_label: service.label,
        service_date: service.date,
        property_full_address: await BillingEmailDetails.invoicePropertyAddress(invoice, customer),
        payment_method: BillingEmailDetails.receiptTenderLabel({ payment, invoice }),
      };
    } catch (err) {
      detailPayload = {};
      logger.warn(`[invoice-email] receipt detail lookup failed for ${invoice.invoice_number}: ${err.message}`);
    }
  }

  const first = recipient.name || customer.first_name || 'there';
  const heading = 'Payment received — thank you';
  const memoEscaped = escapeHtml(memo);
  const memoHtml = memo
    ? `<div class="dm-box" style="margin-top:16px;padding:14px 16px;background:#F8FCFE;border:1px solid #CFE7F5;border-radius:12px;font-family:${colors.FONT};font-size:14px;line-height:1.55;color:${colors.BODY};white-space:pre-wrap;">${memoEscaped}</div>`
    : '';
  const intro = `Hi ${first}, we received your payment of ${currency(amountDue)} for invoice ${invoice.invoice_number}. Keep this email as your record — a printable receipt is attached, and the online copy lives at the link below for whenever you need it.`;
  const introHtml = `Hi ${escapeHtml(first)}, we received your payment of ${escapeHtml(currency(amountDue))} for invoice ${escapeHtml(invoice.invoice_number)}. Keep this email as your record — a printable receipt is attached, and the online copy lives at the link below for whenever you need it.`;
  const introWithMemo = memoHtml ? `${introHtml}${memoHtml}` : introHtml;
  const cardText = (payment?.card_brand && payment?.card_last_four)
    ? `${payment.card_brand.toUpperCase()} ···· ${payment.card_last_four}`
    : (invoice.card_brand && invoice.card_last_four)
      ? `${invoice.card_brand.toUpperCase()} ···· ${invoice.card_last_four}`
      : null;
  const lines = [
    ['Invoice', escapeHtml(invoice.invoice_number)],
    invoice.service_type ? ['Service', escapeHtml(invoice.service_type)] : null,
    ['Paid', escapeHtml(formatDate(invoice.paid_at))],
    cardText ? ['Method', escapeHtml(cardText)] : null,
    ['Amount paid', escapeHtml(currency(amountDue)), true],
  ].filter(Boolean);
  const html = wrapEmail({
    preheader: `Receipt for ${escapeHtml(invoice.invoice_number)} — ${escapeHtml(currency(amountDue))} paid.`,
    heading,
    intro: introWithMemo,
    lines,
    ctaHref: escapeHtml(receiptUrl),
    ctaLabel: 'View receipt online',
    footerNote: `Your PDF receipt is attached for bookkeeping. Keep this email for your records.${stripeFooterLine()}`,
  });
  const text = plainText([
    `Hi ${first},`,
    '',
    intro,
    memo ? '' : null,
    memo ? `Note from Waves: ${memo}` : null,
    '',
    `Invoice: ${invoice.invoice_number}`,
    `Paid: ${formatDate(invoice.paid_at)}`,
    cardText ? `Method: ${cardText}` : null,
    `Amount: ${currency(amountDue)}`,
    '',
    `View receipt online: ${receiptUrl}`,
    '',
    'Thank you,\nThe Waves Team',
  ]);

  // GATE_DOC_CROSS_SELL_EMAIL (owner 2026-11-21): one closing line about the
  // add-a-service and referral cards. It names only the cards this invoice's
  // receipt shows (services/receipt-cards.js), never a price, and it links to
  // the Waves app (owner 2026-11-22): the app's sign-in decides who may act,
  // so the links carry no token. It rides the account holder's own copy only.
  // The line is a pitch inside an operational email, so it follows the
  // customer's marketing choices (email-division's embedded-pitch rule): a
  // customer who turned offers off, takes marketing by text only, or
  // unsubscribed from marketing email gets the receipt without it.
  // Best-effort: no line on any failure.
  let offerLine = null;
  if (require('../config/feature-gates').isEnabled('docCrossSellEmail')) {
    try {
      const toHolder = Boolean(cleanEmail(recipient.email)) && cleanEmail(recipient.email) === cleanEmail(customer.email);
      const cards = toHolder ? await require('./receipt-cards').receiptCardsForInvoiceId(invoice.id) : {};
      if (cards.crossSell || cards.referral) {
        // The customer's choices are read ONCE, AFTER the cards are composed
        // (pricing can take seconds) and right before the send: a customer
        // who turned offers off or unsubscribed in the meantime gets no line.
        // The referral part is a referral ask too, so the same read gives its
        // own answer, apart from the service offer.
        const consent = await require('./email-division/eligibility')
          .embeddedLineConsent({ customerId: invoice.customer_id, email: recipient.email });
        if (consent.pitch) {
          // The same links as the receipt page's cards: each names this
          // customer's profile, so the app opens the right one.
          const links = require('./app-link-cards').appLinksForCustomer(invoice.customer_id);
          offerLine = require('./doc-offer-email-line').docOfferEmailLine({
            crossSell: cards.crossSell,
            referral: consent.referralAsk ? cards.referral : null,
            appUrls: { offer: `${domain}${links.offer}`, referral: `${domain}${links.referral}` },
          });
        }
      }
    } catch (err) {
      logger.warn(`[invoice-email] offer line skipped (code=${err?.code || 'none'})`);
    }
  }

  // Quiet $0-fee bank Auto Pay nudge on paid receipts for active recurring
  // account holders not yet on Auto Pay (fail-closed so a lookup issue never drops a receipt).
  const receiptBodyAppend = await require('./doc-offer-email-line').buildReceiptAppend({
    offerLine, invoice, customer, recipientEmail: recipient.email, domain, database: db, logger,
  });

  if (sendgrid.isConfigured()) {
    const receiptHandoff = { boundaryBlock: null, handoffStarted: false, providerAccepted: false };
    try {
      const result = await EmailTemplateLibrary.sendTemplate({
        templateKey: 'invoice.receipt',
        to: recipient.email,
        payload: {
          first_name: first,
          receipt_url: receiptUrl,
          invoice_number: invoice.invoice_number,
          amount_paid: currency(amountDue),
          paid_at: invoice.paid_at ? formatDate(invoice.paid_at) : '',
          service_label: invoice.service_type || '',
          payment_method: cardText || '',
          memo: memo ? `Note from Waves: ${memo}` : '',
          ...detailPayload,
        },
        recipientType: 'customer',
        recipientId: invoice.customer_id || null,
        ...(receiptBodyAppend ? { bodyAppend: receiptBodyAppend } : {}),
        triggerEventId: `invoice_receipt:${invoice.id}`,
        idempotencyKey,
        categories: ['invoice_receipt'],
        attachments: [pdfAttachment(`receipt-${invoice.invoice_number}.pdf`, pdfBuffer)],
        // (undefined = sendTemplate's default; the authority spread below replaces it on the routed path)
        withProviderHandoff: callerReceiptHandoff(options.beforeProviderHandoff, authorityInput, handoffFacts, invoice),
        ...(authorityInput ? {
          withProviderHandoff: (dispatch) => dispatchUnderBillingEmailAuthority({
            input: authorityInput,
            recipientEmail: recipient.email,
            templateKey: 'invoice.receipt',
            // A receipt is only true of a paid invoice; the authority rechecks
            // the invoice's ownership itself.
            preSendCheck: async ({ database }) => {
              const current = await database('invoices').where({ id: invoice.id }).first('status');
              return current?.status === 'paid'
                ? { ok: true } : { ok: false, code: 'INVOICE_NOT_PAID', reason: 'Invoice is no longer paid' };
            },
            dispatch,
            state: receiptHandoff,
          }),
        } : {}),
      });
      if (receiptHandoff.boundaryBlock) return routedReceiptRefusal(receiptHandoff.boundaryBlock, { atHandoff: true });
      if (result?.blocked) {
        return { ok: false, error: result.reason || 'Email suppressed', blocked: true };
      }
      if (result?.sent === false) {
        return { ok: false, error: result.reason || 'Receipt email handoff aborted', code: 'receipt_handoff_aborted' };
      }
      if (result?.deduped) {
        logger.info(`[invoice-email] Receipt email deduped for ${invoice.invoice_number} (idempotencyKey=${idempotencyKey})`);
        return { ok: true, deduped: true, messageId: result.message?.provider_message_id || null };
      }
      logger.info(`[invoice-email] Template receipt email sent for ${invoice.invoice_number} to ${recipient.role || 'recipient'} ${invoice.customer_id || 'unknown'}`);
      return { ok: true, messageId: result.message?.provider_message_id || null };
    } catch (err) {
      if (!canFallbackFromTemplateEmailError(err)) {
        logger.error(`[invoice-email] Template receipt send failed for ${invoice.invoice_number}: ${err.message}`);
        // deliveryOutcome: uncertain when the request was handed to SendGrid
        // and nothing conclusive came back (callers must not send again).
        return { ok: false, error: err.message, deliveryOutcome: EmailTemplateLibrary.thrownSendDeliveryOutcome(err) };
      }
      logger.warn(`[invoice-email] Template unavailable for receipt ${invoice.invoice_number}; falling back to SMTP: ${err.message}`);
    }
  }

  if (!smtpFallbackAllowed()) {
    logger.error(`[invoice-email] SMTP fallback disabled in production for receipt ${invoice.invoice_number} — SendGrid template send required`);
    return { ok: false, error: 'Email send unavailable: SendGrid template path failed and SMTP fallback is disabled in production' };
  }

  const transporter = getTransporter();
  if (!transporter) return { ok: false, error: 'Email not configured' };

  // The caller's last check guards this handoff too (same fail-closed rule as
  // callerReceiptHandoff): anything but true is a definite non-send.
  if (!(await callerHandoffAllows(options.beforeProviderHandoff, handoffFacts, invoice))) {
    return { ok: false, error: 'Receipt email handoff aborted', code: 'receipt_handoff_aborted' };
  }

  try {
    await transporter.sendMail({
      from: '"Waves Pest Control, LLC" <contact@wavespestcontrol.com>',
      to: recipient.email,
      subject: `Receipt for ${invoice.invoice_number} — ${currency(amountDue)}`,
      html,
      text,
      attachments: [{
        filename: `receipt-${invoice.invoice_number}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf',
      }],
    });
    logger.info(`[invoice-email] Receipt email sent for ${invoice.invoice_number} to ${recipient.role || 'recipient'} ${invoice.customer_id || 'unknown'}`);
    return { ok: true };
  } catch (err) {
    logger.error(`[invoice-email] Receipt send failed for ${invoice.invoice_number}: ${err.message}`);
    // The SMTP fallback (non-production only) has no handoff marker: once sendMail ran, a failure is uncertain.
    return { ok: false, error: err.message, deliveryOutcome: 'uncertain' };
  }
}

module.exports = {
  sendInvoiceEmail,
  sendReceiptEmail,
  resolveReceiptEmailRecipient,
  loadInvoiceEmailContext,
  freshInvoiceEmailAddress,
  invoiceRecipientFor,
  invoiceCcList,
  INVOICE_EMAIL_PAY_LINK_TOKEN,
  inspectionCreditMemoForInvoice,
  _private: {
    invoiceRecipientFor,
    isEmailLike,
  },
};
