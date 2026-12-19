'use strict';
// PAYMENT STATUS CONTRACT (owner ruling 2026-10-01, PR #5331).
//
// The AI may state a payment / invoice / refund / balance STATUS only by copying,
// word for word and as a whole sentence, a sentence this module RENDERS from the
// customer's own billing records. Anything else that asserts such a status holds
// the draft for staff. A word-list checker over free text cannot converge (43
// Codex rounds), so the free-text claim binders are gone: this module has
//   1. a RENDERER  - the small, deterministic set of sentences the records
//      support (and none at all for anything truncated, ambiguous or unverifiable);
//   2. a COPY test - a reply (or a send-time body) contains a sentence only as a
//      complete, stand-alone, verbatim copy;
//   3. a DETECTOR  - broad and conservative: after the copied sentences are
//      removed, ANY remaining payment-status vocabulary in a payment-scoped reply
//      is an unauthorized assertion. False holds are fine (staff review); a false
//      pass is not.
// WIDENED (owner 2026-10-01 ~23:58Z, "widen the contract to ALL money content"): in an unedited AI body every sentence that names a
// dollar amount, Zelle, or a payment receipt / status must be a verbatim copy of a rendered sentence - the monthly plan price and
// card charge, and the Zelle offer / unavailability per target invoice are rendered too. The clause grammar that used to classify
// Zelle offers / denials and pool owed amounts is gone. A pay-METHOD answer with no amount and no Zelle ("you can pay by card or bank
// account through your pay link") needs no sentence.
//
// One shape table drives rendering AND parsing (a frozen replay reads its
// sentences back out of its own facts block), so the two cannot drift.

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_REPLY_CHARS = 2000;
const MAX_INBOUND_CHARS = 1000;

const SECTION_HEADER = '- Payment status sentences (the ONLY way to state a payment, invoice, refund or balance status, ANY dollar amount, or anything about Zelle is to copy one of these word for word, as a whole sentence, and only one that answers what the customer asked):';
const SECTION_NONE = '- Payment status sentences: none on file right now - state no payment, invoice, refund or balance status, no dollar amount and nothing about Zelle; promise no confirmation (answer what the facts do cover, or return ABSTAIN)';
const SENTENCE_BULLET = '  - ';

// ---- Rendering -------------------------------------------------------------
const finiteCents = (v) => {
  if (v == null || v === '') return null;
  const n = Math.round(Number(v) * 100);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const dateText = (d) => `${SHORT_MONTHS[d.month - 1]} ${d.day}, ${d.year}`;
// A DATE column arrives as a local-midnight Date (pg) or a 'YYYY-MM-DD' string; anything else is unreadable (no sentence).
function dateParts(value) {
  if (!value) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const s = value instanceof Date
    ? (Number.isNaN(value.getTime()) ? '' : `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`)
    : String(value);
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|T00:00:00(?:\.0+)?Z?$)/.exec(s);
  if (!m) return null;
  const parts = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  return parts.month >= 1 && parts.month <= 12 && parts.day >= 1 && parts.day <= 31 ? parts : null;
}
const dayKey = (d) => d.year * 10000 + d.month * 100 + d.day;
// The ET calendar-day key of a payment row (null = undatable): shared with the aggregator's lookahead.
const paymentDayKey = (p) => { const d = dateParts(p?.payment_date || p?.date); return d ? dayKey(d) : null; };

// The tender word a sentence may carry: only what the row's own Stripe columns prove. A manual tender (Zelle, check, ...) is
// never named, so no rendered sentence ever contains "Zelle" (the Zelle recheck treats every Zelle clause as an offer/denial).
function tenderWord(p) {
  const type = String(p?.payment_method_type || '').toLowerCase();
  if (type === 'card') return 'card';
  if (type.includes('bank') || type === 'us_bank_account' || type === 'ach') return 'ACH';
  const meta = paymentMetadata(p);
  const method = String(meta.payment_method || '').toLowerCase();
  if (method === 'card') return 'card';
  if (method.includes('bank') || method === 'ach') return 'ACH';
  return null;
}

const AMT = '\\$\\d+\\.\\d{2}';
const TENDER = '(?: (?:card|ACH))?';
const DAY = '[A-Z][a-z]{2} \\d{1,2}, \\d{4}';
const INVOICE = '[A-Za-z0-9][A-Za-z0-9-]{0,29}';
// a service name inside an estimate or prepaid-plan sentence (no period or comma, so the sentence cannot split or pose as another one)
const PLAN_LABEL = "[A-Za-z][A-Za-z0-9 &'()/+-]{1,58}";
const FOR_PLAN_LABEL = `(?: for ${PLAN_LABEL})?`;
const DECLINE_DIAGNOSIS_TAILS = [
  'Your bank declined it\\. Banks do not tell us why\\.',
  'The card (?:ending in \\d{4}|on file) was saved through (?:Apple|Google) Pay(?: in [A-Z][a-z]+ \\d{4})?; wallet cards stop working when a phone or card is replaced\\. Re-entering your card on your pay link fixes it\\.',
  'The card (?:ending in \\d{4}|on file) is expired\\. Updating it on your pay link will take care of it\\.',
  "The security code on the card didn't match\\. Re-entering it on your pay link should go through\\.",
  "The card number didn't match\\. Re-entering it on your pay link should go through\\.",
  "The billing ZIP code didn't match what your bank has on file\\. Re-entering your card with the matching ZIP should go through\\.",
  'Your bank asked for extra card verification before approving it\\. Completing it through your pay link will let it go through\\.',
].join('|');
const SHAPES = Object.freeze({
  payment_received: new RegExp(`^We received your ${AMT}${TENDER} payment on ${DAY}\\.$`),
  payment_partly_refunded: new RegExp(`^We received your ${AMT}${TENDER} payment on ${DAY}, and ${AMT} of it was refunded\\.$`),
  payment_refunded: new RegExp(`^Your ${AMT}${TENDER} payment on ${DAY} was refunded in full\\.$`),
  payment_processing: new RegExp(`^Your ${AMT}${TENDER} payment from ${DAY} is still processing\\.$`),
  payment_failed: new RegExp(`^A ${AMT}${TENDER} payment attempt on ${DAY} did not go through\\.$`),
  payment_failed_diagnosed: new RegExp(`^A ${AMT}${TENDER} payment attempt on ${DAY} did not go through\\. (?:${DECLINE_DIAGNOSIS_TAILS})$`),
  invoice_paid: new RegExp(`^Invoice ${INVOICE} for ${AMT} is paid\\.$`),
  invoice_refunded: new RegExp(`^Invoice ${INVOICE} for ${AMT} was refunded\\.$`),
  invoice_due: new RegExp(`^Invoice ${INVOICE} has ${AMT} due(?: by ${DAY})?\\.$`),
  invoice_processing: new RegExp(`^Invoice ${INVOICE} for ${AMT} is still processing\\.$`),
  balance: new RegExp(`^Your account balance is ${AMT}\\.$`),
  no_balance: /^Your account has no balance due\.$/,
  no_payment_since: new RegExp(`^We don't see a payment on your account since ${DAY}\\.$`),
  no_payments: /^We don't see any payments on your account\.$/,
  // the money every reply may need to state (owner 2026-10-01 ~23:58Z): the plan price, the card charge, and Zelle per target invoice
  dues_monthly: new RegExp(`^Your monthly plan price is ${AMT}\\.$`),
  dues_card_charge: new RegExp(`^When your dues are charged to the credit card on file, the monthly charge is ${AMT}: ${AMT} dues plus a ${AMT} credit-card fee\\.$`),
  // prepaid recurring plans (owner 2026-11-25, texting AI fix step 2): rendered from the plan rollup (sms-staff-facts.js), copied the same
  // way. A prepaid plan sentence states visits, never money.
  // the open estimate (owner 2026-11-25): the price LISTED per application and the applications a year, from the estimate's own per-application
  // average (sms-staff-facts.js).
  estimate_application_price: new RegExp(`^Your estimate lists ${PLAN_LABEL} at ${AMT} per application, \\d{1,2} applications? a year\\.$`),
  // ...and (owner 2026-11-26, "let the AI answer everything") its setup fee, a waiver of it, and the pay-for-the-year total of the plan the
  // estimate page shows by default: each read from that page's own answer (sms-staff-facts.js estimateFacts.terms). Still never a first-visit
  // total or a deposit: those stay with staff. A setup sentence names the service when the estimate is for one service only.
  estimate_setup_fee: new RegExp(`^Your estimate${FOR_PLAN_LABEL} lists a one-time setup fee of ${AMT}\\.$`),
  estimate_setup_fee_prepay_waived: new RegExp(`^Your estimate${FOR_PLAN_LABEL} lists a one-time setup fee of ${AMT}, waived when you pay for the year up front\\.$`),
  estimate_setup_fee_waived: new RegExp(`^The setup fee is waived on your estimate${FOR_PLAN_LABEL}\\.$`),
  estimate_no_setup_fee: new RegExp(`^Your estimate${FOR_PLAN_LABEL} has no setup fee\\.$`),
  estimate_prepay_total: new RegExp(`^Paid up front for the year, the total on your estimate for ${PLAN_LABEL} is ${AMT}, \\d{1,2} applications? a year\\.$`),
  prepaid_visits_left: new RegExp(`^Your prepaid ${PLAN_LABEL} plan has \\d{1,3} of \\d{1,3} prepaid visits? left\\.$`),
  zelle_offer: new RegExp(`^You can pay invoice ${INVOICE} by Zelle to [^,\\n]{3,80}, with your name or the invoice number in the Zelle memo\\.$`),
  zelle_invoice_unavailable: new RegExp(`^Zelle isn't available for invoice ${INVOICE} right now\\.$`),
  zelle_not_offered: /^We don't take Zelle right now\.$/,
});
const kindOf = (text) => Object.keys(SHAPES).find((k) => SHAPES[k].test(text)) || null;

const billingIsReadable = (billing) => !!billing && typeof billing === 'object' && !billing.unavailable;

// The invoice statuses the renderer positively models. A status in this set is either settled / void (nothing owed), counted by the
// balance (sent / viewed / overdue, net of credit) or in flight (processing, covered by hasProcessingPayment). ANY other status of an
// own, non-draft invoice (a legacy 'unpaid', 'partially_paid', ...) is a debt the renderer cannot describe: it suppresses every
// "nothing owed" / "no payments" sentence. A whitelist, never a blacklist of the statuses somebody remembered.
const MODELED_INVOICE_STATUSES = new Set(['paid', 'prepaid', 'refunded', 'void', 'voided', 'canceled', 'cancelled', 'processing', 'sent', 'viewed', 'overdue']);
const unmodeledStatus = (inv) => {
  const status = String(inv?.status || '').toLowerCase();
  return status !== 'draft' && !MODELED_INVOICE_STATUSES.has(status);
};
// `hasUnmodeledInvoice` is the aggregator's verdict over ALL the customer's own invoice rows (the status list below is cut at 8).
const hasUnmodeledInvoice = (billing) => billing?.hasUnmodeledInvoice === true
  || (Array.isArray(billing?.invoiceStatuses) && billing.invoiceStatuses.some(unmodeledStatus));
// An active payment plan changes what is due NOW (installments), and the invoice balance does not reflect installments: no sentence
// states a balance, a due amount or "nothing owed" for such a customer (the aggregator reads true on an unreadable lookup).
const onActivePaymentPlan = (billing) => billing?.hasActivePaymentPlan === true;

// An obligation exists (or money is in flight / unknown): settlement is then neither stated nor implied.
// Codex round-64 P2: a retained payment in any state other than these (disputed, requires_action, an unknown status) is unresolved money.
const RESOLVED_PAYMENT_STATUSES = new Set(['paid', 'succeeded', 'refunded', 'failed', 'canceled', 'cancelled', 'void', 'voided']);
function hasOutstandingObligation(billing) {
  const b = billing || {};
  const inFlight = b.hasProcessingPayment !== false
    || (b.recentPayments || []).some((p) => !RESOLVED_PAYMENT_STATUSES.has(String(p?.status || '').toLowerCase()));
  return Number(b.outstandingBalance) > 0 || Number(b.openInvoice?.amountDue) > 0 || inFlight || b.hasUncountedPartialDue === true
    || hasUnmodeledInvoice(b) || onActivePaymentPlan(b);
}

// Which payments rows may be stated as money RECEIVED? Mirrors sms-commitment-fulfillment's `paymentEvidenceRow`: a row that only
// APPLIES earlier money is not a payment that arrived on its date. `scheduled_service_prepaid` is the row written when cash / Zelle
// recorded on a visit is applied to its invoice later (payment_date = the application date, not the receipt date); a no-show / card
// hold fee is not the customer's payment for an invoice; a combined-balance charge is split across several rows (no row's amount is
// what the customer paid); a refund still in flight leaves the row's state unknown. Such a row renders nothing - and, because
// money exists that no sentence describes, no "we don't see a payment" sentence either.
const NON_RECEIPT_SOURCES = new Set(['scheduled_service_prepaid']);
const NON_RECEIPT_PURPOSES = new Set(['card_hold_no_show_fee', 'appointment_card_no_show_fee']);
function paymentMetadata(p) {
  try { return p?.metadata && typeof p.metadata === 'object' ? p.metadata : JSON.parse(p?.metadata || 'null') || {}; } catch { return {}; }
}
function isReceiptRow(p) {
  const meta = paymentMetadata(p);
  return !NON_RECEIPT_SOURCES.has(String(meta.source || '').toLowerCase())
    && !NON_RECEIPT_PURPOSES.has(String(meta.purpose || '').toLowerCase())
    && String(meta.combined_payment ?? '').toLowerCase() !== 'true'
    && !meta.pending_refund_key
    && !(meta.deferred_reason && !p?.stripe_payment_intent_id) // a never-attempted deferral (lock contention, dispute hold) is no payment attempt
    // a Stripe timeout recorded as failed with ambiguous_outcome may have succeeded: unknown, never "did not go through" (local review P1)
    && String(meta.ambiguous_outcome ?? '').toLowerCase() !== 'true'
    && !meta.payer_id && !p?.payer_id;
}

// One small renderer per payment status (`f` = the facts paymentSentence derives once). Each returns { kind, text } or null.
function paidPaymentSentence(f) {
  const { total, date, what, refundStatus, refunded } = f;
  if (refunded > 0 && refunded < total && ['partial', 'succeeded'].includes(refundStatus)) {
    return { kind: 'payment_partly_refunded', text: `We received your ${what} on ${dateText(date)}, and ${money(refunded)} of it was refunded.` };
  }
  // any other refund trace on a "paid" row (pending / failed / unreadable refund) is an unknown state: no sentence
  if (refunded > 0 || !['', 'none'].includes(refundStatus)) return null;
  return { kind: 'payment_received', text: `We received your ${what} on ${dateText(date)}.` };
}
function refundedPaymentSentence(f) {
  const { total, date, what, refundStatus, refunded } = f;
  if (!['', 'full', 'succeeded'].includes(refundStatus) || (refunded > 0 && refunded < total)) return null;
  return { kind: 'payment_refunded', text: `Your ${what} on ${dateText(date)} was refunded in full.` };
}
function inFlightPaymentSentence(f) {
  const { date, what, today } = f;
  if (today && dayKey(date) > dayKey(today)) return null; // a future-dated scheduled charge is not "processing" yet
  return { kind: 'payment_processing', text: `Your ${what} from ${dateText(date)} is still processing.` };
}
function failedPaymentSentence(f) {
  const { p, total, date, tender } = f;
  if (p?.superseded_by_payment_id != null) return null; // a retry collected it
  const baseText = `A ${money(total)}${tender ? ` ${tender}` : ''} payment attempt on ${dateText(date)} did not go through.`;
  if (!require('../config/feature-gates').paymentDeclineDiagnosisLive()) {
    return { kind: 'payment_failed', text: baseText };
  }
  const meta = paymentMetadata(p);
  if (!meta.stripe_decline) return { kind: 'payment_failed', text: baseText };
  const { classifyStripeDecline } = require('./payment-decline-diagnosis');
  const diag = classifyStripeDecline(meta.stripe_decline, { channel: 'auto_notice', payerVerified: true, customerAskedWhy: false });
  return { kind: 'payment_failed_diagnosed', text: `${baseText} ${diag.customerCopy}` };
}
// disputed, requires_action, canceled, void, unknown, ...: no entry here - a person answers
const PAYMENT_STATUS_RENDERERS = new Map([
  ['paid', paidPaymentSentence],
  ['refunded', refundedPaymentSentence],
  ['pending', inFlightPaymentSentence],
  ['processing', inFlightPaymentSentence],
  ['failed', failedPaymentSentence],
]);

function paymentSentence(p, today) {
  const status = String(p?.status || '').toLowerCase();
  const total = finiteCents(p?.amount);
  const date = dateParts(p?.payment_date || p?.date);
  if (total == null || total === 0 || !date) return null;
  const tender = tenderWord(p);
  const what = `${money(total)}${tender ? ` ${tender}` : ''} payment`;
  const refundStatus = String(p?.refund_status || '').toLowerCase();
  const refunded = finiteCents(p?.refund_amount) || 0;
  const render = PAYMENT_STATUS_RENDERERS.get(status);
  return render ? render({ p, total, date, tender, what, refundStatus, refunded, today }) : null;
}

// Invoice statuses that state the total: { kind, verb } -> `Invoice N for $T <verb>.` (null when the total is zero / unreadable).
const INVOICE_TOTAL_SENTENCES = new Map([
  ['paid', { kind: 'invoice_paid', verb: 'is paid' }],
  ['prepaid', { kind: 'invoice_paid', verb: 'is paid' }],
  ['refunded', { kind: 'invoice_refunded', verb: 'was refunded' }],
  ['processing', { kind: 'invoice_processing', verb: 'is still processing' }],
]);
function invoiceDueSentence(inv, number, status, due, onPlan) {
  // partially_paid renders NOTHING: its paid portions live in payments, not in the invoice row (matches the balance path's UNCOUNTED treatment)
  if (onPlan || !['sent', 'viewed', 'overdue'].includes(status) || !due) return null;
  const by = dateParts(inv?.dueDate);
  return { kind: 'invoice_due', text: `Invoice ${number} has ${money(due)} due${by ? ` by ${dateText(by)}` : ''}.` };
}
function invoiceSentence(inv, { onPlan = false } = {}) {
  const number = String(inv?.invoiceNumber || '');
  if (!new RegExp(`^${INVOICE}$`).test(number)) return null;
  const status = String(inv?.status || '').toLowerCase();
  const total = finiteCents(inv?.total);
  const due = finiteCents(inv?.amountDue);
  const stated = INVOICE_TOTAL_SENTENCES.get(status);
  if (stated) return total ? { kind: stated.kind, text: `Invoice ${number} for ${money(total)} ${stated.verb}.` } : null;
  return invoiceDueSentence(inv, number, status, due, onPlan);
}

/**
 * [{ kind, text }] - every status sentence the customer's records fully support. Billing unreadable (unavailable, ownership
 * unverifiable) renders NOTHING. `today` (a {year,month,day}) only gates future-dated pending rows.
 */
function renderPaymentStatusSentences(context, { today = null } = {}) {
  const billing = context?.billing;
  if (!billingIsReadable(billing)) return [];
  const todayParts = (typeof today === 'string' ? dateParts(today) : today) || dateParts(require('../utils/datetime-et').etDateString());
  const onPlan = onActivePaymentPlan(billing);
  const allRows = (Array.isArray(billing.recentPayments) ? billing.recentPayments : []).filter(Boolean);
  const rows = allRows.filter(isReceiptRow);
  const out = [
    ...balanceSentences(billing, onPlan),
    ...(Array.isArray(billing.invoiceStatuses) ? billing.invoiceStatuses : []).map((inv) => invoiceSentence(inv, { onPlan })).filter(Boolean),
    ...paymentRowSentences(billing, rows, todayParts),
  ];
  // money the sentences do not describe (a non-receipt row, an own invoice the renderer cannot model) may carry payments this window
  // does not show: no absence sentence either
  // money the payments table never holds (an estimate deposit has no payments row) makes an absence claim unknowable unless the
  // deposit ledger was read and is empty (local review P1)
  const depositUnknown = billing.hasDepositActivity !== false;
  const absence = (hasUnmodeledInvoice(billing) || allRows.length !== rows.length || depositUnknown || !everyRowRenders(billing, rows, todayParts))
    ? null : absenceSentence(billing, rows, todayParts);
  return [...out, ...(absence ? [absence] : []), ...duesSentences(context), ...estimateSentences(context), ...estimateTermsSentences(context), ...prepaidSentences(context), ...zelleSentences(billing.zelleFacts)];
}

const labelOk = (label) => new RegExp(`^${PLAN_LABEL}$`).test(String(label || ''));

// The open estimate (context.estimateFacts, sms-staff-facts.loadEstimateFacts): what each priced line costs per application (customer copy never
// says "per visit", AGENTS.md) and how many applications a year. A label outside the shape's own character set renders no sentence; so does a
// label two lines share.
function estimateSentences(context) {
  const lines = Array.isArray(context?.estimateFacts?.perApplication) ? context.estimateFacts.perApplication : [];
  const labelCount = new Map();
  for (const line of lines) labelCount.set(String(line?.label).toLowerCase(), (labelCount.get(String(line?.label).toLowerCase()) || 0) + 1);
  const out = [];
  for (const line of lines.slice(0, 4)) {
    const applications = Number(line?.applications);
    if (labelCount.get(String(line?.label).toLowerCase()) === 1 && labelOk(line?.label) && finiteCents(line?.cents / 100) && Number.isInteger(applications) && applications > 0 && applications < 100) {
      out.push({ kind: 'estimate_application_price', text: `Your estimate lists ${line.label} at ${money(Math.round(line.cents))} per application, ${applications} application${applications === 1 ? '' : 's'} a year.` });
    }
  }
  return out;
}

// The open estimate's setup fee and pay-for-the-year total (estimateFacts.terms, sms-staff-facts.loadEstimateFacts: the estimate page's own
// answer; null or absent renders nothing). One setup sentence at most: the fee, the fee with the prepay waiver the page shows beside it, a
// waiver on the estimate's own record, or no fee at all. These are the ONLY wordings in which a waiver or a prepay total may be stated.
// It names the service when the estimate is for one service only (fee.label), so it answers only a question about that service.
function estimateTermsSentences(context) {
  const out = [];
  const terms = context?.estimateFacts?.terms || {};
  const fee = terms.setupFee || {};
  const prepay = terms.prepayTotal || {};
  const feeCents = Number.isInteger(fee.cents) ? fee.cents : null;
  const estimate = labelOk(fee.label) ? `estimate for ${fee.label}` : 'estimate';
  if (feeCents > 0) {
    out.push(fee.prepayWaives === true
      ? { kind: 'estimate_setup_fee_prepay_waived', text: `Your ${estimate} lists a one-time setup fee of ${money(feeCents)}, waived when you pay for the year up front.` }
      : { kind: 'estimate_setup_fee', text: `Your ${estimate} lists a one-time setup fee of ${money(feeCents)}.` });
  } else if (feeCents === 0) {
    out.push(fee.waived === true
      ? { kind: 'estimate_setup_fee_waived', text: `The setup fee is waived on your ${estimate}.` }
      : { kind: 'estimate_no_setup_fee', text: `Your ${estimate} has no setup fee.` });
  }
  const applications = Number(prepay.applications);
  if (labelOk(prepay.label) && Number.isInteger(prepay.cents) && prepay.cents > 0 && Number.isInteger(applications) && applications > 0 && applications < 100) {
    out.push({ kind: 'estimate_prepay_total', text: `Paid up front for the year, the total on your estimate for ${prepay.label} is ${money(prepay.cents)}, ${applications} application${applications === 1 ? '' : 's'} a year.` });
  }
  return out;
}

// Prepaid recurring plans (context.prepaidPlans, sms-staff-facts.loadPrepaidPlanFacts): visits left of the visits paid for.
function prepaidSentences(context) {
  const out = [];
  const plans = Array.isArray(context?.prepaidPlans) ? context.prepaidPlans : [];
  // Two series of one service (an exhausted one beside its renewal) read the same label with different counts: a label cannot tell the
  // customer's plans apart, so a repeated label renders none of them and a person answers.
  const labelCount = new Map();
  for (const plan of plans) labelCount.set(String(plan?.label).toLowerCase(), (labelCount.get(String(plan?.label).toLowerCase()) || 0) + 1);
  for (const plan of plans.slice(0, 3)) {
    const { remaining, paid } = plan || {};
    if (labelCount.get(String(plan?.label).toLowerCase()) === 1 && labelOk(plan?.label) && Number.isInteger(remaining) && Number.isInteger(paid) && paid > 0 && paid < 1000 && remaining >= 0 && remaining <= paid) {
      out.push({ kind: 'prepaid_visits_left', text: `Your prepaid ${plan.label} plan has ${remaining} of ${paid} prepaid visit${paid === 1 ? '' : 's'} left.` });
    }
  }
  return out;
}

// The monthly plan price, and the card charge only when the lane resolved it exactly (context.customer.billingLane, the same facts the
// dues line and authorizedDuesCents read). Any other dues state renders no charge figure.
function duesSentences(context) {
  const lane = context?.customer?.billingLane;
  const dues = lane?.monthlyBilled ? lane.monthlyDues : null;
  const base = finiteCents(dues?.base);
  if (!base) return [];
  const out = [{ kind: 'dues_monthly', text: `Your monthly plan price is ${money(base)}.` }];
  const total = finiteCents(dues.total);
  const fee = finiteCents(dues.surcharge);
  if (dues.surcharged && total && fee) {
    out.push({ kind: 'dues_card_charge', text: `When your dues are charged to the credit card on file, the monthly charge is ${money(total)}: ${money(base)} dues plus a ${money(fee)} credit-card fee.` });
  }
  return out;
}

// Zelle, per the target invoice the caller resolved and checked live (zelleFacts = { state, invoiceNumber, recipient }):
//   offer               - the invoice is Zelle-eligible right now and a recipient is configured
//   invoice_unavailable - the invoice is CONFIRMED not Zelle-eligible (never for an unverifiable state)
//   not_offered         - no Zelle recipient is configured at all
// Anything else (no target, several open invoices, an unverifiable state) renders nothing, so Zelle cannot be mentioned at all.
function zelleSentences(zelleFacts) {
  const f = zelleFacts || {};
  const number = String(f.invoiceNumber || '');
  const numberOk = new RegExp(`^${INVOICE}$`).test(number);
  const recipient = String(f.recipient || '').trim();
  if (f.state === 'offer' && numberOk && /^[^,\n]{3,80}$/.test(recipient)) {
    return [{ kind: 'zelle_offer', text: `You can pay invoice ${number} by Zelle to ${recipient}, with your name or the invoice number in the Zelle memo.` }];
  }
  if (f.state === 'invoice_unavailable' && numberOk) return [{ kind: 'zelle_invoice_unavailable', text: `Zelle isn't available for invoice ${number} right now.` }];
  if (f.state === 'not_offered') return [{ kind: 'zelle_not_offered', text: "We don't take Zelle right now." }];
  return [];
}

function balanceSentences(billing, onPlan) {
  if (onPlan) return [];
  const owed = finiteCents(billing.outstandingBalance);
  // a cut invoice history (or an own invoice the renderer cannot model) may hide more owed: no balance figure either (Codex round-54 P2)
  if (owed > 0 && billing.hasUncountedPartialDue !== true && !hasUnmodeledInvoice(billing)) return [{ kind: 'balance', text: `Your account balance is ${money(owed)}.` }];
  if (owed === 0 && !hasOutstandingObligation(billing)) return [{ kind: 'no_balance', text: 'Your account has no balance due.' }];
  return [];
}

// Two rows with the same amount and day but a different status are ONE ambiguous payment: neither is stated.
// Codex round-48 P1: the window is cut at 3 rows, so the twin can sit just past it. Rows come newest first, so a twin shares a
// VISIBLE day: the aggregator ships those same-day rows past the window (recentPaymentsLookahead) and the ambiguity is judged
// over both. When the window is cut and that lookahead is not known complete, the oldest visible day states nothing.
function paymentRowSentences(billing, rows, todayParts) {
  const identityOf = (p) => { const d = dateParts(p.payment_date || p.date); return d ? `${finiteCents(p.amount)}|${dayKey(d)}` : null; };
  const lookahead = (Array.isArray(billing.recentPaymentsLookahead) ? billing.recentPaymentsLookahead : []).filter(Boolean).filter(isReceiptRow);
  const statuses = new Map();
  for (const p of [...rows, ...lookahead]) statuses.set(identityOf(p), new Set([...(statuses.get(identityOf(p)) || []), String(p.status || '').toLowerCase()]));
  const days = rows.map(paymentDayKey).filter((k) => k != null);
  const unknownDay = billing.recentPaymentsTruncated === true && billing.recentPaymentsLookaheadComplete !== true && days.length
    ? Math.min(...days) : null;
  return rows
    .filter((p) => statuses.get(identityOf(p)).size === 1 && (unknownDay == null || paymentDayKey(p) !== unknownDay))
    .map((p) => paymentSentence(p, todayParts))
    .filter(Boolean);
}
// Every retained row states its own status (none dropped as ambiguous, on an unknown boundary day, or in an unmodeled status such as
// disputed) - only then can the window say what is ABSENT (Codex round-58 P2).
const everyRowRenders = (billing, rows, todayParts) => paymentRowSentences(billing, rows, todayParts).length === rows.length;

// The newest row is always inside the window (newest first): nothing is dated after it. No rows at all is only "none" when the
// window cannot be hiding more and no money is in flight. Codex round-46 P2: a future-dated row (a scheduled charge) would put the
// cutoff in the future - no absence sentence at all.
function absenceSentence(billing, rows, todayParts) {
  const days = rows.map((p) => dateParts(p.payment_date || p.date));
  if (todayParts && days.some((d) => d && dayKey(d) > dayKey(todayParts))) return null;
  if (rows.length && days.every(Boolean)) {
    const newest = days.reduce((a, b) => (dayKey(b) > dayKey(a) ? b : a));
    return { kind: 'no_payment_since', text: `We don't see a payment on your account since ${dateText(newest)}.` };
  }
  if (!rows.length && billing.recentPaymentsTruncated !== true && billing.hasProcessingPayment === false) {
    return { kind: 'no_payments', text: "We don't see any payments on your account." };
  }
  return null;
}

/** The BILLING-section lines for these sentences (always at least one line, so the contract is visible gate-on). */
function renderPaymentStatusLines(sentences) {
  return sentences.length ? [SECTION_HEADER, ...sentences.map((s) => `${SENTENCE_BULLET}${s.text}`)] : [SECTION_NONE];
}

/** The rendered sentences of a facts block (BILLING section only, exact shapes only; [] when absent). */
function sentencesFromFactsBlock(factsBlock) {
  const facts = String(factsBlock || '');
  const start = facts.indexOf('\nBILLING:\n');
  if (start < 0) return [];
  const rest = facts.slice(start + '\nBILLING:\n'.length);
  const end = rest.indexOf('\nPENDING ESTIMATE:');
  const lines = (end < 0 ? rest : rest.slice(0, end)).split('\n');
  const from = lines.indexOf(SECTION_HEADER);
  if (from < 0) return [];
  const out = [];
  for (const line of lines.slice(from + 1)) {
    if (!line.startsWith(SENTENCE_BULLET)) break;
    const text = line.slice(SENTENCE_BULLET.length);
    const kind = kindOf(text);
    if (kind) out.push({ kind, text });
  }
  return out;
}

// ---- Copying ---------------------------------------------------------------
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Typography folded so a reply can neither dodge nor forge a verbatim match with it.
function canonText(text) {
  return String(text ?? '').normalize('NFKC')
    .replace(/[‘’‛′`´]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[​-‍⁠﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
// A copy is COMPLETE (the whole sentence incl. its period, on a word boundary), STANDS ALONE (starts the text, follows a sentence
// end or a plain "Hi Jane," greeting - never a colon or other lead-in) and is not reopened by a modifier ("... Or sooner.") or
// framed by meta/negation talk in the sentences beside it ("Ignore this.", "That is outdated.").
const MODIFIER_FRAGMENT_RE = /^(?:or|unless|at\s+(?:the\s+)?(?:most|least|latest|earliest)|max|maybe|perhaps|roughly|approx\w*|give\s+or\s+take|sooner|earlier|though|but|however|usually|typically|sometimes|depending|weather)\b/i;
const META_FRAME_RE = /\b(?:false|untrue|not\s+(?:true|correct|accurate|right|apply|valid)|isn'?t\s+(?:true|correct|accurate|right)|ignore|disregard|do(?:n'?t|\s+not)\s+follow|does(?:n'?t|\s+not)\s+apply|outdated|out\s+of\s+date|old\s+info|wrong|incorrect|kidding|joking|not\s+anymore|no\s+longer|actually|scratch\s+that|correction|used\s+to|mistake|never\s*mind|forget\s+(?:that|this|it)|however|but|although|except|unless)\b/i;
const OWN_SENTENCE_START_RE = /(?:^|[.!?]|\s;)\s*$|(?:^|[.!?]\s*)(?:hi|hello|hey|thanks|thank\s+you)\b[^.!?:;]{0,30},\s*$/i;
const SENTENCE_GAP_RE = /(?<=[.!?])\s+/;
function copyRanges(canon, sentence) {
  const out = [];
  for (const m of canon.matchAll(new RegExp(escapeRegex(canonText(sentence)), 'gi'))) {
    const end = m.index + m[0].length;
    const before = canon.slice(0, m.index);
    const after = canon.slice(end);
    if (m.index > 0 && /[\p{L}\p{N}]/u.test(canon[m.index - 1])) continue;
    if (!(after === '' || (/^\s+(?![a-z])/.test(after) && !MODIFIER_FRAGMENT_RE.test(after.trim())))) continue;
    if (!OWN_SENTENCE_START_RE.test(before)) continue;
    const near = [...before.split(SENTENCE_GAP_RE).slice(-2), ...after.split(SENTENCE_GAP_RE).slice(0, 2)];
    if (near.some((s) => META_FRAME_RE.test(s))) continue;
    out.push({ start: m.index, end });
  }
  return out;
}
const copiesSentence = (text, sentence) => copyRanges(canonText(text), sentence).length > 0;
/** The sentences (texts) of `candidates` that `text` copies completely and verbatim. */
const copiedSentences = (text, candidates) => (candidates || []).filter((s) => typeof s === 'string' && copiesSentence(text, s));
/** `text` (canonical form) with each complete copy of one of `candidates` replaced by a clause break. */
function withoutCopies(text, candidates) {
  let out = canonText(text);
  if (String(text ?? '').length > MAX_REPLY_CHARS) return out;
  for (const s of candidates || []) {
    if (typeof s !== 'string') continue;
    for (const { start, end } of copyRanges(out, s).reverse()) {
      const sep = out.slice(0, start).trim() ? ' ; ' : '';
      out = `${out.slice(0, start)}${sep}${out.slice(end)}`;
    }
  }
  return out;
}

// ---- Detecting -------------------------------------------------------------
// A reply is PAYMENT-SCOPED when it (or the customer's message) is about money. Only a scoped reply is judged: "We received your
// photos" in a scheduling thread is not a payment status.
const TOPIC_RE = /\b(?:payments?|pay(?:s|ing)?|paid|unpaid|invoices?|bills?|billed|billing|balance|charg\w*|refund\w*|funds?|money|transactions?|deposit\w*|transfers?|zelle\w*|ach|venmo|paypal|cash|che(?:ck|que)s?|cards?|autopay|auto-pay|credits?|owe[sd]?|owing|due|overdue|dues|statements?|receipts?|accounts?)\b/i;
// Every word a payment / invoice / refund / balance STATUS can be said with, deliberately wide: one more synonym is one more
// alternative here, never a new checker.
const PAYMENT_NOUN = '(?:payments?(?!\\s+(?:links?|page|portal|options?|methods?|instructions?|plan|reminders?))|funds|money|transfers?|deposits?|transactions?|refunds?|invoices?|bills?)';
// Codex round-61 P2: "accepted" is a status ("your payment was accepted") but NOT when a payment METHOD is its subject ("Checks are
// accepted", "Credit cards and bank accounts are accepted") - that is a pay-method answer.
const ACCEPTED_STATUS = "(?<!\\b(?:cards?|checks?|cheques?|cash|ach|bank\\s+accounts?|bank\\s+transfers?|apple\\s+pay|google\\s+pay|venmo|paypal|e-?checks?|methods?|forms?\\s+of\\s+payment)\\s+(?:are|is)\\s+(?:also\\s+|all\\s+|gladly\\s+)?)accepted";
const STATUS_ALTERNATIVES = [
  '(?:un|over|under|pre|re)?paid', 'received', 'receipts?', 'process\\w*', 'pending', 'post(?:ed|s|ing)?', 'clear(?:ed|s|ing)?', 'arriv\\w*', 'appear\\w*',
  'settle[sd]?', 'settling', 'settlement', 'completed?', 'successful(?:ly)?', 'approved', ACCEPTED_STATUS, 'declined', 'denied', 'rejected',
  'fail(?:ed|s|ure)?', 'bounced?', 'returned', 'revers\\w*', 'refund\\w*', 'credit(?:s|ed)?(?!\\s+cards?)', 'debit(?:s|ed)?(?!\\s+cards?)', 'charged', 'charges', 'deducted',
  'withdrawn', 'collected', 'captured', 'applied', 'land(?:ed|s)?', 'cashed', 'deposited', 'submitted',
  '(?:went|go(?:es)?|gone|going|came|come(?:s)?|coming) (?:through|thru|in)', 'made it', 'hit your',
  'owe[sd]?', 'owing', 'due', 'overdue', 'outstanding', 'balance', 'delinquent', 'arrears', 'late fees?', 'past due',
  'all set', 'all good', 'squared(?: away| up)?', 'taken care of', 'good to go', 'up to date', 'caught up', 'current', 'in good standing',
  'nothing (?:more |else |further )?(?:owed|due|to pay|needed)', 'no (?:balance|charges?|payments?|record)', 'zero',
  // (Codex round-53/56 P2: a tender SUBJECT - cash, check, Zelle, ACH, ... - in a state - "Your cash is here", "The check came in", "that check cleared")
  '(?:your|the|that|this)\\s+(?:cash|che(?:ck|que)s?|zelle|ach|venmo|paypal|wire|bank\\s+transfer|e-?check)\\b(?:\\s+[\\w$.,-]+){0,2}?\\s+(?:is|was|were|are|has|have|came|arrived|got|went|cleared|bounced|posted|landed|showed)\\b',
  // (Codex round-52 P2: cash, and a received / collected / picked-up cash or check, are receipts too)
  '(?:have|has|had|got|gotten|received|collected|picked up)\\s+(?:your|the)\\s+(?:payments?|funds|money|transfer|deposit|che(?:ck|que)s?|zelle|ach|cash)', '(?:got|have|has)\\s+(?:it|that|this|them)',
  // (Codex round-58 P2: a receipt verb aimed at a pronoun - "We banked it", "we processed that", "it's been deposited")
  '(?:banked|deposited|cashed|processed|posted|applied|recorded|logged|collected|received|ran|run|cleared|settled)\\s+(?:it|that|this|them|(?:your|the|that|this)\\s+(?:cash|che(?:ck|que)s?|zelle|ach|venmo|paypal|wire|e-?check|money|funds))\\b',
  "(?:it|that|this|they)(?:'s|’s|\\s+(?:is|was|were|are|has|have))\\s+(?:been\\s+)?(?:banked|deposited|cashed|processed|posted|applied|recorded|logged|collected|received|cleared|settled)\\b",
  "(?:don'?t|do not|can'?t|cannot|haven'?t|have not|hasn'?t|has not|didn'?t|did not|not)\\s+(?:\\w+\\s+){0,2}?(?:see|seen|find|found|show|showing|reflect\\w*|there)",
  'no record', 'missing', 'showing', 'shows?', 'reflect(?:ed|s|ing)?', 'recorded', 'logged', 'visible',
  'sorted', 'handled', 'resolved', 'dealt with', 'wrapped up', 'in the clear', 'all done', 'covered',
  // a verb of having / seeing aimed at a payment noun a few words later ("we got your $120.00 card payment", "I see the transfer");
  // "payment link / page / options" is how-to-pay vocabulary, not a payment
  `(?:got|gotten|have|has|had|see|saw|seen|find|found|take|took|taken|show|shows)\\b(?:\\s+\\S+){0,6}?\\s+${PAYMENT_NOUN}`,
  // a payment noun as the SUBJECT of a clause ("your payment is on its way", "the transfer will post", "invoice 1234 looks right")
  `${PAYMENT_NOUN}\\b(?:\\s+[#\\w-]+){0,2}?\\s+(?:is|are|was|were|has|have|had|will|would|did|didn't|hasn't|haven't|isn't|wasn't|went|came|got|looks?|appears?|seems?|shows?|should|must)\\b(?!\\s+(?:attached|enclosed|ready|below|above|linked|included|available|here|coming|on\\s+its\\s+way))`,
  // a negation aimed at a payment noun ("we don't a payment", "no payment yet", "haven't gotten the transfer")
  `(?:don'?t|do not|didn'?t|did not|haven'?t|have not|hasn'?t|has not|can'?t|cannot|won'?t|no|not|never|nothing)\\b(?:\\s+\\S+){0,4}?\\s+${PAYMENT_NOUN}`,
  // a card / wallet that "didn't work" is a failure said without any failure word ("your card on file didn't work", "Apple Pay isn't working")
  "(?:cards?|wallets?|apple pay|google pay)\\b(?:\\s+[\\w#-]+){0,3}?\\s+(?:didn'?t|did not|doesn'?t|does not|isn'?t|is not|wasn'?t|was not|not)\\s+work(?:ed|ing)?",
  // "you're good", "it's fine", "everything is set", "that looks sorted", "the invoice is done" - a completion word said of the account
  "(?:you|it|they|everything|that|this|things|account|invoice|payment)(?:'s|'re|'ve|\\s+(?:is|are|was|were|has|have|been|looks?|seems?))?\\s+(?:all\\s+)?(?:good|fine|ok|okay|set|clear|cleared|done|fixed|complete|completed|finished)",
  // A receipt said with pronouns only ("I see it on our end", "it came in Tuesday", "it's in our system", "it's here", "it's on your
  // account now", "your Zelle came in", "and the one from Sep 30 too"): no payment noun for the patterns above to key on.
  "(?:i|we|you|they)\\s+(?:do\\s+|did\\s+|can\\s+|just\\s+|now\\s+)?(?:see|saw|seen|spot(?:ted)?|find|found|got|gotten|have|has|had|receive[ds]?)\\s+(?:it|that|this|them|mine|yours|one|those|these)",
  '(?:on|in)\\s+(?:our|your|the)\\s+(?:end|system|records?|account|books|file|portal)',
  "(?:it|that|this)(?:'s|\\s+is|\\s+was)\\s+(?:here|there|in|on)",
  '(?:zelle|ach|che(?:ck|que)|transfer|deposit|wire|venmo|paypal|payments?)\\w*\\s+(?:came|come|comes|got|arrived|landed|hit|posted|cleared|went)',
  '(?:the|that|this|another|other|your)\\s+(?:(?:other|earlier|previous|first|second|last|older|newer)\\s+)?ones?',
];
const STATUS_WORDS_RE = new RegExp(`\\b(?:${STATUS_ALTERNATIVES.join('|')})\\b`, 'i');
const STATUS_RE = new RegExp(`${STATUS_WORDS_RE.source}|\\$\\s?0(?:\\.0+)?(?![\\d.,])`, 'i');
// Punctuation read as a space: the same alternatives, matched where the text glues a word to punctuation ("see,payment").
const PUNCT_RE = /[^\w\s$'’]+/g;
const statusHit = (sentence) => STATUS_RE.test(sentence) || STATUS_WORDS_RE.test(sentence.replace(PUNCT_RE, ' '));
// Belt and braces: a sentence that still NAMES a payment thing after the how-to-pay vocabulary is taken out is not a pay-method
// answer, and whatever it says about that thing is held - so a status said in words no list knows ("we banked it", "your
// payment is in the books") cannot pass just because it avoided the status words above.
const PAYMENT_THING_RE = /\b(?:payments?|invoices?|bills?|refunds?|transfers?|deposits?|charges?|funds|money|transactions?|balance|receipts?|statements?)\b/i;
const HOW_TO_PAY_RE = new RegExp([
  '\\bpay(?:ment)?\\s+(?:links?|page|portal|online|options?|methods?|instructions?)\\b',
  '\\b(?:invoice|bill)\\s+(?:number|link|page|portal|copy|pdf)\\b',
  '\\bpay(?:ing)?\\s+(?:for\\s+)?(?:your|the|this|that|an?|it)\\s+(?:\\$[\\d,.]+\\s+)?(?:invoice|bill|balance)\\b',
  '\\b(?:make|submit|send)\\s+(?:a\\s+)?payment\\b',
  '\\b(?:check|confirm|look(?:ing)?\\s+into|verify|review|follow\\s+up)\\s+(?:on\\s+|with\\s+|about\\s+)?(?:your|the|that|this)\\s+(?:payment|invoice|balance|refund|account|charge|bill|transfer)\\b',
  '\\b(?:your|the)\\s+(?:invoice|bill)\\s+(?:is\\s+|was\\s+)?(?:attached|enclosed|ready|below|above|linked|here)\\b',
  '\\bauto-?pay\\b(?:\\s+(?:is|are|will\\s+be|was)\\s+(?:not\\s+)?(?:on|off|active|paused|set|scheduled|enabled|disabled|running))?',
  '\\b(?:next|upcoming|scheduled)\\s+(?:auto-?pay\\s+)?(?:charge|payment)(?:\\s+date)?\\b',
  '\\b(?:the\\s+)?(?:invoice|bill)\\s+(?:number|#)\\s*[\\w-]+',
].join('|'), 'gi');
const INTERROGATIVE_START_RE = /^(?:and\s+|so\s+|also\s+)?(?:did|do|does|is|are|was|were|has|have|had|can|could|will|would|should|may|what|when|why|how|where|which|who)\b/i;
const GREETING_RE = /^(?:hi|hello|hey|thanks|thank\s+you)\b[^,.!?]{0,30},\s*/i;
// (breaks carry no surrounding \s*: a whitespace run next to a bare `;` made the split quadratic; every consumer trims)
const CLAUSE_BREAK_RE = /(?<=[.!?])\s+|;/;

// A message that talks about a receipt without a payment noun ("did it go through?", "did you get it?", "yes, I see it on our end") is
// payment-scoped too: the customer's pronoun refers to the payment the thread is about.
const RECEIPT_SCOPE_RE = /\b(?:(?:went|go|goes|gone|going|came|come|comes|coming)\s+(?:through|thru)|came\s+in|made\s+it|(?:get|gotten|getting|receive[ds]?|receiving|see|saw|seen|spot(?:ted)?)\s+(?:it|that|this|them|mine|yours)|(?:on|in)\s+(?:our|your)\s+(?:end|system|records?|account|books))\b/i;
/** Is this one message about money (a payment word, or a pronoun-only receipt phrase)? A message too long to judge counts as yes. */
// Codex round-62 P2: the status vocabulary is English. Money words of the languages the drafter answers in (es / pt / fr) scope a
// message too, and inside a payment-scoped exchange a reply carrying them - or one the English rules cannot read at all
// (sms-label-facts.looksNonEnglish, the shared detector) - is held: it may confirm a payment in words no list knows.
const FOREIGN_MONEY_RE = /(?<![\p{L}])(?:pag(?:o|os|ar|ue|u[eé]|ó|amos|aron|ado|ada|amento|amentos|ou|uei)|paiements?|pay[ée]e?s?|factura|facturas|fatura|faturas|facture|factures|saldo|saldos|solde|dinero|dinheiro|argent|cobr(?:o|os|ar|amos|aron|ado|ada|anza|é|ó)|recib\p{L}*|receb\p{L}*|reçu|transferencia|transfer[eê]ncia|virement|tarjeta|cart[aã]o|carte|cuenta|conta|compte|deuda|d[ií]vida|dette|reembols\p{L}*|rembours\p{L}*)(?![\p{L}])/iu;
const notReadableEnglish = (text) => { try { return !!require('./sms-label-facts').looksNonEnglish(text); } catch { return true; } };
// "We still owe you a callback" (the VISIT STATUS & OPEN LOOPS facts, PR #5499) is a promise, not money. An ALLOW-list of non-money
// things owed is masked before the payment vocabulary is read; "we owe you a refund / credit / $20" stays payment status.
const NON_MONEY_OWE_RE = /\b(?:we|you|they)(?:'re|\s+are)?\s+(?:still\s+|also\s+|really\s+)?ow(?:e|ing)\s+(?:you|me|us)\s+(?:a|an|the|that|this|one|your|my|our)\s+(?:quick\s+|proper\s+|real\s+)?(?:call[\s-]?backs?|calls?|phone\s+calls?|answers?|repl(?:y|ies)|responses?|updates?|visits?|follow[\s-]?ups?|texts?|emails?|apolog(?:y|ies)|explanations?|quotes?|estimates?|confirmations?|check[\s-]?ins?)\b/gi;
const maskNonMoneyOwe = (text) => String(text ?? '').replace(NON_MONEY_OWE_RE, ' we will follow up ');
function isPaymentScopedText(text) {
  const t = String(text ?? '').replace(/[’‘]/g, "'");
  if (t.length > MAX_INBOUND_CHARS) return true;
  if (FOREIGN_MONEY_RE.test(t)) return true;
  const body = maskNonMoneyOwe(t.replace(GREETING_RE, '')); // "Hi Bill," is a name, not a bill
  return TOPIC_RE.test(body) || RECEIPT_SCOPE_RE.test(body);
}
const asTexts = (list) => (Array.isArray(list) ? list : []).filter((t) => t != null).map(String);
/**
 * Is a draft PAYMENT-SCOPED? Yes when the reply, the customer's message, any recent thread message the draft was written from
 * (`scopeTexts`), or an explicit `scoped` flag (the facts block put a status sentence in play, or the draft was already judged
 * scoped) touches money. A missing customer message is unknown, and unknown is scoped.
 */
function isPaymentScoped({ reply = '', inboundText = null, scopeTexts = [], scoped = false } = {}) {
  if (scoped === true || inboundText == null) return true;
  return [reply, inboundText, ...asTexts(scopeTexts)].some(isPaymentScopedText);
}

/**
 * Does `text` (a reply with the copied sentences already removed) assert any payment status? `inboundText` null = unknown
 * (judged as scoped). A question the reply asks the customer is not an assertion, unless it carries status / receipt content itself
 * ("Would you like a receipt for the payment we received Tuesday?").
 */
function assertsPaymentStatus(text, { inboundText = null, scopeTexts = [], scoped = false } = {}) {
  const raw = String(text ?? '').replace(/[’‘]/g, "'");
  if (raw.length > MAX_REPLY_CHARS) return true; // never truncated and passed
  const body = maskNonMoneyOwe(raw);
  const inbound = inboundText == null ? null : String(inboundText);
  if (!isPaymentScoped({ reply: body, inboundText: inbound, scopeTexts, scoped })) return false;
  if (body.trim() && (FOREIGN_MONEY_RE.test(body) || notReadableEnglish(body))) return true;
  return body.split(CLAUSE_BREAK_RE).some((raw) => {
    const sentence = raw.trim();
    if (!sentence) return false;
    const status = statusHit(sentence);
    if (/\?$/.test(sentence) && INTERROGATIVE_START_RE.test(sentence.replace(GREETING_RE, ''))) return status;
    return status || PAYMENT_THING_RE.test(sentence.replace(HOW_TO_PAY_RE, ' '));
  });
}

/**
 * The contract for one reply against the sentences it may copy: { ok, copied (texts), remainder }.
 * ok = after the complete verbatim copies are removed, nothing left asserts a payment status.
 */
// Codex round-59 P2: a copied sentence must ANSWER the record the customer named. When the inbound names an invoice (full number or
// tail), every copied invoice sentence must be about one of those invoices; when it names a dollar amount, every copied payment sentence
// must carry one of those amounts. A true sentence about a DIFFERENT record is off target (held), never an answer.
const INBOUND_AMOUNT_RE = /\$\s?\d[\d,]*(?:\.\d{1,2})?/g;
const amountCentsOf = (raw) => Math.round(Number(String(raw).replace(/[^\d.]/g, '')) * 100);
// Codex round-66 P2: the customer's own figure also comes as "100 dollars" / "50 bucks" / "75 USD" (the money detector's forms)
const INBOUND_NAMED_AMOUNT_RE = /\$\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*(?:\.\d{1,2})?(?=\s*(?:dollars?|bucks|usd)\b)/gi;
// Codex round-69 P2: every brand in the shared table (services/card-brands.js), plus funding types
const CARD_SUBTYPE_RE = new RegExp(`\\b(?:${require('./card-brands').CARD_BRAND_WORD_ALT}|debit|credit\\s+card|prepaid\\s+card)\\b`, 'i');
const INBOUND_TENDER_RES = [
  ['card', /\b(?:card|credit|debit|visa|mastercard|amex|discover|apple\s*pay|google\s*pay)\b/i],
  // (Codex round-69 P2: "just checking if ..." is no tender - only a checking ACCOUNT is)
  ['ach', /\b(?:ach|bank(?:\s+(?:account|transfer|draft))?|e-?check|checking\s+account)\b/i],
  ['zelle', /\bzelle\b/i],
  ['cash', /\bcash\b/i],
  ['check', /\b(?:paper\s+)?che(?:ck|que)s?\b(?!\s+(?:on|in|with|if|whether|that|to\s+see))/i],
];
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const INBOUND_NAMED_DATE_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/gi;
const INBOUND_NUMERIC_DATE_RE = /(?<![\d/$.])(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?![\d/])/g;
// Codex round-63 P2: RELATIVE days the customer named resolve against the Eastern calendar ("yesterday's payment", "the one I
// sent Monday", "3 days ago"). A weekday is its most recent occurrence (today included).
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const RELATIVE_DAY_RES = [
  [/\b(?:the\s+)?day\s+before\s+yesterday\b/i, () => 2],
  [/\b(?:yesterday|yday|last\s+night)\b/i, () => 1],
  [/\b(?:today|tonight|this\s+(?:morning|afternoon|evening))\b/i, () => 0],
  [/\b(\d{1,2}|one|two|three|four|five|six)\s+days?\s+ago\b/i, (m) => ({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 }[m[1].toLowerCase()] ?? Number(m[1]))],
];
const WEEKDAY_RE = /\b(sun|mon|tues|wednes|thurs|fri|satur)day\b/gi;
function relativeDates(text, today) {
  const t = String(text || '');
  const base = Date.UTC(today.year, today.month - 1, today.day);
  const at = (back) => { const d = new Date(base - back * 86400000); return { month: d.getUTCMonth() + 1, day: d.getUTCDate(), year: d.getUTCFullYear() }; };
  const out = [];
  let rest = t;
  for (const [re, back] of RELATIVE_DAY_RES) {
    const m = re.exec(rest);
    if (m) { out.push(at(back(m))); rest = rest.replace(re, ' '); }
  }
  const dow = new Date(base).getUTCDay();
  for (const m of rest.matchAll(WEEKDAY_RE)) {
    const idx = WEEKDAYS.findIndex((w) => w.startsWith(m[1].toLowerCase().slice(0, 3)));
    if (idx >= 0) out.push(at((dow - idx + 7) % 7));
  }
  return out;
}
// The calendar dates an inbound names ({month, day, year|null}): a month name, an m/d[/yy] form, or a relative day.
function inboundDates(text, today = null) {
  const out = today ? relativeDates(text, today) : [];
  for (const m of String(text || '').matchAll(INBOUND_NAMED_DATE_RE)) {
    const month = MONTH_NAMES.indexOf(m[1].slice(0, 3).toLowerCase()) + 1;
    const day = Number(m[2]);
    if (month && day >= 1 && day <= 31) out.push({ month, day, year: m[3] ? Number(m[3]) : null });
  }
  for (const m of String(text || '').matchAll(INBOUND_NUMERIC_DATE_RE)) {
    const month = Number(m[1]); const day = Number(m[2]);
    const year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : null;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) out.push({ month, day, year });
  }
  return out;
}
// the {month, day, year} a rendered payment sentence is dated, or null
function sentenceDate(t) {
  const m = new RegExp(`(${SHORT_MONTHS.join('|')}) (\\d{1,2}), (\\d{4})`).exec(t);
  return m ? { month: SHORT_MONTHS.indexOf(m[1]) + 1, day: Number(m[2]), year: Number(m[3]) } : null;
}
// the tender a rendered payment sentence names ('card' / 'ach'), or null when it names none
const sentenceTender = (t) => (/ card payment\b/.test(t) ? 'card' : / ACH payment\b/.test(t) ? 'ach' : null);
// Codex round-75 P1: a Zelle offer / unavailability line answers HOW to pay, never WHETHER a payment arrived - copied in answer to a
// receipt-status question ("Did you receive my Zelle payment?") it would solicit a second transfer. A status question is a generic one
// from the allow-list, a receipt-scope phrase ("go through", "get it", "on your end"), or a receipt verb about a payment / transfer.
const RECEIPT_STATUS_ASK_RE = /\b(?:receiv\w*|got|get|gotten|post(?:ed)?|clear(?:ed)?|process(?:ed)?|land(?:ed)?|arriv\w*|show(?:s|ed|ing)? up)\b[^.?!]{0,40}\b(?:payments?|transfers?|zelle|money|funds?|it|that)\b|\b(?:payments?|transfers?|zelle|money|funds?)\b[^.?!]{0,40}\b(?:receiv\w*|post(?:ed)?|clear(?:ed)?|process(?:ed)?|land(?:ed)?|arriv\w*|show(?:s|ed|ing)? up|go(?:ne)? through|went through)\b/i;
const inboundAsksPaymentStatus = (inbound) => inboundIsGenericStatusQuestion(inbound) || RECEIPT_SCOPE_RE.test(inbound) || RECEIPT_STATUS_ASK_RE.test(inbound);
const isZelleTenderLine = (t) => ZELLE_WORD_RE.test(t) && sentenceFamily(t) == null;
// A prepaid-plan sentence answers the service the customer named: when the message names a service ("pest", "lawn", ...) and the plan's own
// label names none of them, it is another plan's count, and a person answers.
const PLAN_SERVICES = [/\bpest/i, /\blawn/i, /\bmosquito/i, /\btermite/i, /\b(?:rodents?|rats?|mice|mouse)\b/i, /\b(?:trees?|shrubs?)\b/i, /\bbed ?bugs?/i, /\bflea/i, /\b(?:cock)?roach|\bpalmetto/i];
// "how many ant treatments": a word before the visit noun that is no generic count word names a service the table may not know.
const NAMED_SERVICE_ASK_RE = /\bhow many\s+(?!(?:prepaid|more|total|remaining|visits?|appointments?|applications?|treatments?|services?|times|do|did|are|is|have|has|i|we|of|my|our|the|plan|any|still)\b)[a-z-]+\s+(?:visits?|appointments?|applications?|treatments?|services?)\b/i;
const NAMED_PLAN_ASK_RE = /\b(?:my|our|the)\s+(?!(?:prepaid|current|whole|entire|annual|yearly|monthly|quarterly|regular|same|new|old|existing|service|payment|waveguard|wave|pay|own|last|next|other|first)\b)[a-z-]+\s+plan\b/i;
// "ant control", "what does ant control cost": a word before a service noun that is no generic word names a service the table may not know.
const NAMED_SERVICE_NOUN_RE = /\b(?!(?:the|my|our|your|this|that|each|every|a|an|any|one|both|all|regular|ongoing|recurring|same|whole|full|pest|lawn|per|of|for|and|or|is|does|do|it|what|how|much|cost|price|monthly|quarterly|annual|weekly)\b)[a-z-]+\s+(?:control|treatments?|services?|spray(?:ing)?|removal|prevention|application)\b/i;
const FOR_SERVICE_ASK_RE = /\b(?:visits?|appointments?|applications?|treatments?|services?)\s+(?:for|of|on)\s+(?!(?:my|our|the|this|next|that|me|us|you|a|an|any|each|every|plan)\b)[a-z-]+/i;
// A cadence the customer named ("monthly", "quarterly") must be in the plan's own label too: a quarterly plan's count never answers a monthly one.
// (paired with the applications a year it means: an estimate sentence carries its cadence as that count, a prepaid plan's label names it)
const PLAN_CADENCES = [[/(?<!bi-)\bmonthly\b/i, 12], [/\bquarterly\b/i, 4], [/\bbi-?monthly\b/i, 6], [/\bweekly\b/i, 52], [/\bannual(?:ly)?\b/i, 1]];
// The service a copied estimate or prepaid sentence is about: its own label.
// (a setup, waiver or pay-for-the-year sentence names it after "your estimate for"; a setup sentence of an estimate for several services names none)
const sentenceServiceLabel = (sentence) => String((/^Your prepaid (.+) plan has /.exec(sentence) || /^Your estimate lists (.+) at \$/.exec(sentence)
  || /\byour estimate for (.+?)(?: is \$| lists a one-time setup fee of \$| has no setup fee\.$|\.$)/i.exec(sentence))?.[1] || '');
const FOR_PRICE_ASK_RE = /\bhow much\b[^.?!]{0,20}\bfor\s+(?!(?:my|our|the|this|it|that|a|an|each|every|one|everything|all|both|me|us)\b)[a-z-]+/i;
function planServiceOffTarget(sentence, inbound, cadences = PLAN_CADENCES) {
  const label = sentenceServiceLabel(sentence);
  const applications = /, (\d{1,2}) applications? a year\.$/.exec(sentence)?.[1];
  if (cadences.some(([cadence, perYear]) => cadence.test(inbound) && !(applications ? Number(applications) === perYear : cadence.test(label)))) return true;
  const asked = PLAN_SERVICES.filter((service) => service.test(inbound));
  if (asked.length === 0) return NAMED_SERVICE_ASK_RE.test(inbound) || FOR_SERVICE_ASK_RE.test(inbound) || NAMED_PLAN_ASK_RE.test(inbound) || FOR_PRICE_ASK_RE.test(inbound) || NAMED_SERVICE_NOUN_RE.test(inbound); // an unrecognized service name needs a person
  return !asked.every((service) => service.test(label)); // naming two services ("Lawn Pest Control") needs a plan that names both
}
// An estimate's listed price answers a question about the price, cost or estimate, never a payment, receipt or count question.
// ...nor a question about what is owed, an invoice or a past charge, unless it also names the estimate.
const OWED_ASK_RE = /\b(?:owe|owed|balance|invoices?|bills?|billed|paid|payments?|refunds?|charged|past due|overdue)\b/i;
const NAMES_ESTIMATE_RE = /\b(?:estimate|quote|quoted|proposal)\b/i;
// ...nor a question about a charge the application line does not carry, unless the reply also copies the sentence that answers it: the setup
// fee and the pay-for-the-year total each have a rendered sentence of their own (owner 2026-11-26). A first-visit or yearly total outside a
// prepay question and a deposit have none: those amounts stay with staff.
const SETUP_FEE_ASK_RE = /\b(?:set[-\s]?up|start[-\s]?up|initial|one[-\s]?time|enrollment|activation|initiation|sign[-\s]?up)\s+fees?\b/i;
// Paying the whole YEAR at once: "prepay", "pay for the year", "pay annually", "an annual payment", or "up front" / "in full" / "all at once"
// beside the year it means. "Up front" or "in full" with no year is not one: "how much is due up front?" asks what the first visit bills.
const YEAR_WORD = '(?:year|annual(?:ly)?|yearly|(?:12|twelve)\\s+months)';
const LUMP_WORD = '(?:up-?\\s?front|in\\s+full|all\\s+at\\s+once|in\\s+advance)';
const PREPAY_ASK = '\\bpre-?pa(?:y|id|yment|ying)\\w*\\b'
  + '|\\b(?:pay|paid|paying)\\b[^.?!]{0,30}\\b(?:(?:for|by)\\s+(?:the|a|one)\\s+(?:whole\\s+|full\\s+|entire\\s+)?year|(?:the\\s+)?(?:whole|full|entire)\\s+year|annually|yearly|once\\s+a\\s+year|(?:12|twelve)\\s+months)\\b'
  + `|\\b${YEAR_WORD}\\b[^.?!]{0,30}\\b${LUMP_WORD}\\b|\\b${LUMP_WORD}\\b[^.?!]{0,30}\\b${YEAR_WORD}\\b`
  + '|\\b(?:annual|yearly)\\s+payment\\b';
const PREPAY_ASK_RE = new RegExp(PREPAY_ASK, 'i');
const PREPAY_ASK_ALL_RE = new RegExp(PREPAY_ASK, 'gi');
// The customer's own paid status is no question about paying for the year: a statement that they paid ("I prepaid for the year, when is
// my next visit?", "we are paid up for the year"), set aside up to the end of its clause or the next pay verb ("we paid monthly last
// year, can we pay for the year now?"), and their own prepaid plan or visit ("my prepaid plan", "reschedule the prepaid visit").
// A hypothetical keeps its question ("if I paid for the year up front, how much?").
const PAID_STATUS = "(?<!\\bif\\s)\\b(?:i|we|he|she|they)(?:['\u2019](?:ve|d|m|re)|\\s+(?:have|has|had|am|are|was|were))?\\s+(?:(?:already|just|also|all)\\s+)?(?:pre-?paid|paid)\\b"
  + '(?:(?!\\b(?:pay|paying|pre-?pay\\w*)\\b)[^.?!;,]){0,40}'
  + '|\\b(?:my|our)\\s+(?:\\w+\\s+)?pre-?paid\\b|\\bpre-?paid\\s+(?:visits?|appointments?|services?|treatments?|applications?)\\b';
const PAID_STATUS_RE = new RegExp(PAID_STATUS, 'i');
const PAID_STATUS_ALL_RE = new RegExp(PAID_STATUS, 'gi');
const withoutPaidStatus = (inbound) => inbound.replace(PAID_STATUS_ALL_RE, ' ');
const asksPrepay = (inbound) => PREPAY_ASK_RE.test(withoutPaidStatus(inbound));
// The pay words of the prepay question itself ("paid up front for the year", "an annual payment") are no question about what is owed. Only
// those words are set aside: a service, an invoice or a balance named inside the same phrase still counts.
const PREPAY_PAY_WORDS_RE = /\b(?:pre-?pa\w*|pay|paid|paying|payments?)\b/gi;
const withoutPrepayPayWords = (inbound) => inbound.replace(PREPAY_ASK_ALL_RE, (phrase) => phrase.replace(PREPAY_PAY_WORDS_RE, ' '));
const TOTAL_ASK_RE = /\b(?:annual|yearly|monthly|total|full)\s+(?:total|price|cost|amount)\b|\btotal\b/i;
const DEPOSIT_ASK_RE = /\bdeposit\b|\bdown payment\b/i;
const ESTIMATE_SETUP_KINDS = ['estimate_setup_fee', 'estimate_setup_fee_prepay_waived', 'estimate_setup_fee_waived', 'estimate_no_setup_fee'];
const isSetupFeeSentence = (t) => ESTIMATE_SETUP_KINDS.some((kind) => SHAPES[kind].test(t));
const isPrepayTotalSentence = (t) => SHAPES.estimate_prepay_total.test(t);
const isEstimateTermsSentence = (t) => isSetupFeeSentence(t) || isPrepayTotalSentence(t);
const owedNotEstimate = (inbound) => OWED_ASK_RE.test(inbound) && !NAMES_ESTIMATE_RE.test(inbound);
// How the customer pays changes what is charged: a credit card adds the surcharge (stripe-pricing computeChargeAmount), and no rendered
// estimate sentence carries a funding-aware quote. So an estimate sentence (a price, a setup fee, the pay-for-the-year total) never answers
// a question that names a way to pay, or a charge on top of the price by any other name (a surcharge, a processing fee, "any other fees",
// "anything extra"): a person answers. "Check" counts only as the thing paid with ("by check", "mail a check", "checks"), never as the
// verb ("can you check the price?").
const CHECK_TENDER_RE = /\b(?:a|the|my|by|via|with|using|paper|personal|business|company|certified|electronic|mail|send|write|takes?|accepts?|bring|drop)\s+che(?:ck|que)\b|\bchecks\b|\bcheques?\b/i;
const OTHER_TENDER_RE = /\bcards\b|\bcc\b|\beft\b|\bauto-?\s?pay\b|\b(?:venmo|paypal|cash\s?app|crypto\w*|bitcoin)\b|\b(?:samsung|amazon|shop)\s*pay\b|\bwire[ds]?\b|\bmoney\s+orders?\b|\bfinanc\w*\b/i;
// ...and a way to pay those lists do not know, by its grammar: a pay word, then "with", "using", "via" or "by" and the thing paid with
// ("pay for the year with my HSA", "prepay by plastic"), or that thing put to use ("put it on my Chase", "use my points", "charge my
// account"). "Pay by the year" is the year itself.
const PAY_WITH_RE = /\b(?:pay|pays|paying|paid|pre-?pa(?:y|id|ying)\w*|payments?)\b[^.?!,;]{0,40}\b(?:with|using|via|by(?!\s+(?:the\s+|a\s+|one\s+)?(?:whole\s+|full\s+|entire\s+)?year\b))\s/i;
const PAY_ON_RE = /\bput\s+(?:it|that|this|them|the\s+\w+(?:\s+\w+)?)\s+on\s+(?:my|our|a|the)\b|\b(?:use|using|used|charge|bill|run|swipe)\s+(?:my|our)\b|\b(?:charge|bill)\s+(?:it|that|this|them)\s+(?:to|on)\b/i;
const OTHER_FEE_RE = /\bsurcharg\w*|\bextra\b|\badditional\b|\b(?:added|other|hidden|any|more|processing|convenience|transaction|handling|late|cancell?ation)\s+(?:fees?|charges?)\b|\b(?:added|other|hidden)\s+costs?\b/i;
const namesPayMethod = (inbound) => CARD_SUBTYPE_RE.test(inbound) || CHECK_TENDER_RE.test(inbound) || OTHER_TENDER_RE.test(inbound) || PAY_WITH_RE.test(inbound)
  || PAY_ON_RE.test(inbound) || OTHER_FEE_RE.test(inbound) || INBOUND_TENDER_RES.some(([tender, re]) => tender !== 'check' && re.test(inbound));
// The total and the prepay waiver are for ONE YEAR paid at once. A question that names another span or a split of the payment ("prepay for
// six months", "prepay the next visit", "two years up front", "through March", "half now", "in two payments") is answered by neither.
// Twelve months is the year. Broad on purpose: a false hold goes to a person.
const YEAR_AS_MONTHS_RE = /\b(?:12|twelve)[-\s]*(?:months?|mos?)\b/gi;
const SPAN_SELECT = '\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|couple(?:\\s+of)?|few|several|next|each|every|per|first|single';
const MONTH_WORD = '(?:jan\\w*|feb\\w*|mar(?:ch)?|apr\\w*|may|june?|july?|aug\\w*|sep\\w*|oct\\w*|nov\\w*|dec\\w*)';
const OTHER_SPAN_RE = new RegExp('\\b(?:months?|weeks?|days|quarters?|qtrs?|seasons?|years|summer|winter|spring|autumn)\\b'
  + '|\\b\\d{1,3}\\s?(?:mos?|wks?)\\b|\\b(?:[2-9]|\\d{2})\\s?yrs?\\b'
  + '|\\b(?:semi|bi)-?\\s?annual\\w*\\b|\\bhalf\\b|\\bpartial\\w*\\b|\\bpart\\s+of\\s+the\\s+year\\b|\\bend\\s+of\\s+(?:the|this)\\s+year\\b|\\b(?:rest|remainder|remaining)\\b'
  + `|\\b(?:until|till)\\b|\\b(?:through|thru)\\s+(?:the\\s+)?(?:end|${MONTH_WORD})\\b`
  + '|\\bsplit\\w*\\b|\\binstall?ments?\\b|\\bpayment\\s+plans?\\b|\\b(?:\\d{1,2}|two|three|four|five|six|multiple|several|few)\\s+payments\\b'
  + `|\\b(?:a|an|this|${SPAN_SELECT})\\s+(?:(?:more|extra|additional|other)\\s+)?(?:visits?|applications?|treatments?|appointments?)\\b`
  + `|\\b(?:${SPAN_SELECT})\\s+(?:services?|sprays?|ones?)\\b|\\b(?:first|next|just|only)\\s+(?:\\d{1,2}|one|two|three|four|five|six|couple|few)\\b`
  + '|\\b(?:another|next|following|second|extra|additional)\\s+year\\b', 'i');
const namesOtherSpan = (inbound) => OTHER_SPAN_RE.test(inbound.replace(YEAR_AS_MONTHS_RE, ' '));
// The setup fee and the pay-for-the-year total belong to the recurring plan: the estimate page shows neither for a one-time service. So no
// terms sentence answers a question that names a one-time service ("a setup fee for one-time pest control?", "if I only want one
// treatment", "if you come once", "without a contract"). "One-time" or "once" said of the fee itself ("a one-time fee", "is the setup fee
// one-time?", "do I pay the fee once?") is the fee's own word, set aside first; paying once for the year is the prepay question, and
// "once I sign up" is no count.
const ONE_TIME_FEE_WORDS_RE = /\bone[-\s]?time\s+(?:only\s+)?(?:(?:set[-\s]?up|start[-\s]?up|initial|enrollment|activation|initiation|sign[-\s]?up)\s+)?(?:fees?|charges?|costs?|payments?|things?|deals?)\b|\b(?:fees?|charges?)\s+(?:(?:is|are|was|a|an|just|only|charged|paid|billed|due)\s+){0,3}(?:one[-\s]?time|once)\b/gi;
const ONCE_FOR_THE_YEAR = '(?!\\s+(?:for\\s+(?:the|a)\\s+(?:whole\\s+|full\\s+|entire\\s+)?year|(?:a|per|each|every)\\s+year|annually|yearly)\\b)';
const ONE_TIME_SERVICE_RE = new RegExp(`\\bone[-\\s]?time\\b${ONCE_FOR_THE_YEAR}|\\bone[-\\s]?off\\b|(?<!\\bat\\s)\\bonce\\b(?!\\s+(?:i|we|you|it|the|my|our|they)\\b)${ONCE_FOR_THE_YEAR}`
  + '|\\b(?:one|1|single)\\s+(?:(?:more|extra|quick)\\s+)?(?:visits?|treatments?|services?|applications?|sprays?|appointments?|jobs?)\\b'
  + '|\\bnon-?\\s?recurring\\b|\\bnot\\s+recurring\\b|\\b(?:no|without)\\s+(?:a\\s+|the\\s+|any\\s+)?(?:plan|contract|subscription|commitment)\\b', 'i');
const namesOneTimeService = (inbound) => ONE_TIME_SERVICE_RE.test(inbound.replace(ONE_TIME_FEE_WORDS_RE, ' '));
// A terms sentence states what the estimate lists: a setup fee and its amount, a waiver, or the pay-for-the-year total. A question that
// names the fee or the prepayment but asks something else is answered by none: a refund, when it is due, why it exists or what it covers,
// a request to change it ("can you waive the setup fee?"), or whether a payment arrived or a charge was made ("did my prepayment go
// through?", "did you charge the setup fee?"). A past-tense question that names a waiver in any words ("did you take off the setup fee?")
// or the estimate itself is still about the estimate.
const TERMS_OTHER_ASK_RE = new RegExp('\\brefund\\w*|\\breimburs\\w*|\\b(?:money|fee|it|that)\\s+back\\b'
  + '|\\bwhen\\s+(?:do|does|did|is|are|was|will|would|should|can|could|must)\\b|\\bdue\\s+(?:date|by|on|at|before|after)\\b'
  + '|\\bwhy\\b|\\bhow\\s+come\\b|\\bwhat\\b[^.?!]{0,40}\\bfor\\s*(?:[?.!]|$)|\\bwhat\\s+(?:does|do|is|are)\\b[^.?!]{0,40}\\b(?:covers?|includes?)\\b'
  + "|\\b(?:can|could|would|will|won't|can't)\\s+(?:you|u|we|y'?all|someone|they)\\b[^.?!]{0,40}\\b(?:waive|remove|skip|drop|lower|reduce|discount|match|comp|(?:take|knock)\\s+(?:it\\s+|that\\s+)?off)\\b", 'i');
const TERMS_PAST_ASK_RE = /\b(?:did|didn't|has|hasn't|have|haven't|was|wasn't|were|weren't)\s+(?:you|u|it|that|this|the|my|our|we|i|they|waves|y'?all)\b/i;
const FEE_REMOVED_RE = /\bwaiv\w*|\bremov\w*|\b(?:take|took|taken)\s+(?:it\s+|that\s+)?off\b|\bdropped\b|\bskipped\b/i;
const asksBeyondTerms = (inbound) => TERMS_OTHER_ASK_RE.test(inbound) || inboundAsksPaymentStatus(inbound.replace(/\bpre-?pa(y|id)/gi, 'pa$1'))
  || (TERMS_PAST_ASK_RE.test(inbound) && !FEE_REMOVED_RE.test(inbound) && !NAMES_ESTIMATE_RE.test(inbound));
// The application line beside a question about another charge: held unless the copies carry the sentence that answers that charge.
function otherChargeUnanswered(inbound, copied) {
  if (DEPOSIT_ASK_RE.test(inbound)) return true;
  // (any words about paying for the year, the customer's own paid status included: the application price is never read as that total)
  const prepayNamed = PREPAY_ASK_RE.test(inbound);
  const prepayAnswered = prepayNamed && copied.some((t) => isPrepayTotalSentence(String(t)));
  if (prepayNamed && !prepayAnswered) return true;
  if (SETUP_FEE_ASK_RE.test(inbound) && !copied.some((t) => isSetupFeeSentence(String(t)))) return true;
  return TOTAL_ASK_RE.test(inbound) && !prepayAnswered; // a prepay question's "total" is the pay-for-the-year total
}
// A setup sentence answers a setup-fee question (the one that names the prepay waiver also answers a prepay question); the pay-for-the-year
// total answers a prepay question. Each answers for the service it names: a sentence that names none answers only a question that names none.
// The fee is the estimate's whatever cadence the customer names; the prepay waiver and the total are the default plan's alone, so a cadence
// they cannot confirm holds them (in a prepay question "annual" means the payment, never one application a year). None answers what is owed,
// an invoice or a past charge (unless the estimate is named), a deposit, a one-time service (namesOneTimeService) or anything but the terms
// themselves (asksBeyondTerms). And the total and the
// prepay waiver answer a question about paying for the YEAR: one that names another span or a split (namesOtherSpan) is held.
// A prepay question that names neither the setup fee nor a waiver asks an amount: the waiver sentence answers it only beside the
// pay-for-the-year total (`copied`), never alone, where its own figure would read as that amount.
function estimateTermsOffTarget(t, inbound, copied) {
  if (DEPOSIT_ASK_RE.test(inbound) || namesOneTimeService(inbound) || asksBeyondTerms(inbound)) return true;
  const prepayAsked = asksPrepay(inbound);
  const total = isPrepayTotalSentence(t);
  const prepayWaiver = SHAPES.estimate_setup_fee_prepay_waived.test(t);
  const waiverAnswersPrepay = prepayWaiver && prepayAsked && (WAIVE_WORD_RE.test(inbound) || copied.some((c) => isPrepayTotalSentence(String(c))));
  const asked = total ? prepayAsked : SETUP_FEE_ASK_RE.test(inbound) || waiverAnswersPrepay;
  const rest = withoutPrepayPayWords(inbound);
  const yearly = total || prepayWaiver;
  if (yearly && prepayAsked && namesOtherSpan(inbound)) return true;
  const cadences = yearly ? PLAN_CADENCES.filter(([, perYear]) => !(prepayAsked && perYear === 1)) : [];
  return !asked || owedNotEstimate(rest) || planServiceOffTarget(t, rest, cadences);
}
const ESTIMATE_ASK_RE = /\b(?:price|prices|pricing|priced|cost|costs|how much|estimate|quote|quoted|charge|charged|rate|per (?:visit|application|treatment))\b/i;
// Two rules for the copies as a set, before each is judged on its own:
// - a question that names the setup fee or paying for the year (the customer's own paid status aside) is answered by a setup-fee or
//   pay-for-the-year sentence, so the copies must carry one: another true billing sentence alone ("Invoice 123 for $90.00 is paid.") would
//   be read as that answer. (The prepaid count alone is a count question's own answer: the count rules above already require that question.)
// - no estimate sentence answers a question that names a way to pay or a charge on top of the price (namesPayMethod).
function estimateCopiesOffTarget(copied, inbound) {
  const terms = copied.some((t) => isEstimateTermsSentence(String(t)));
  const countsOnly = copied.every((t) => SHAPES.prepaid_visits_left.test(String(t)));
  if (!terms && !countsOnly && namesEstimateTerms(withoutPaidStatus(inbound))) return true;
  return namesPayMethod(inbound) && (terms || copied.some((t) => SHAPES.estimate_application_price.test(String(t))));
}
function copiesOffTarget(copied, inboundText, { today = null } = {}) {
  const inbound = String(inboundText || '');
  if (!inbound || !copied.length) return false;
  // a question about the customer's own remaining count is answered only by a prepaid-count copy, never by another true billing sentence
  if (asksCount(inbound) && !copied.some((t) => SHAPES.prepaid_visits_left.test(t))) return true;
  // ...and a prepaid count answers only a question about the plan's count or visit coverage, never a payment, receipt or invoice question (even one that says "prepaid")
  if (copied.some((t) => SHAPES.prepaid_visits_left.test(t)) && !asksCount(inbound)) return true;
  if (estimateCopiesOffTarget(copied, inbound)) return true;
  const { invoiceNumbersNamed } = require('./zelle-target-invoice');
  const named = invoiceNumbersNamed(inbound);
  const stripZeros = (v) => String(v).replace(/^0+/, '') || '0';
  // Codex round-66 P2: a FULL reference (WPC-2025-0001) matches only that number - tails repeat across years; a tail matches shorthand only
  const namedTails = new Set(named.tail.map(stripZeros));
  const amounts = new Set((inbound.match(INBOUND_NAMED_AMOUNT_RE) || []).map(amountCentsOf));
  // Codex round-60 P2: a payment method the customer named. A rendered payment sentence names a tender only when the row proves it (card
  // / ACH from Stripe columns; a manual tender - Zelle, cash, check - is never named), so a copied payment sentence answers a tender
  // question only when it names THAT tender: a Zelle / cash / check question is never answered by a copied receipt.
  const namedTenders = INBOUND_TENDER_RES.filter(([, re]) => re.test(inbound)).map(([tender]) => tender);
  // Codex round-67 P2: a card BRAND or funding type the customer named (Visa, debit ...) is narrower than any rendered sentence (which
  // says "card" at most) - so no copied receipt is proven to be that payment
  if (CARD_SUBTYPE_RE.test(inbound)) namedTenders.push('card_subtype');
  // Codex round-62 P2: a payment DATE the customer named ("the payment I sent on Sep 1", "9/1") - a copied payment sentence must be
  // dated that day (month + day; the year too when the customer gave one)
  const todayParts = (typeof today === 'string' ? dateParts(today) : today) || dateParts(require('../utils/datetime-et').etDateString());
  const namedDates = inboundDates(inbound, todayParts);
  const invoiceNamed = named.full.length > 0 || named.tail.length > 0;
  const statusAsked = inboundAsksPaymentStatus(inbound);
  return copied.some((sentence) => {
    const t = String(sentence);
    if (SHAPES.prepaid_visits_left.test(t)) return planServiceOffTarget(t, inbound);
    if (SHAPES.estimate_application_price.test(t)) return !ESTIMATE_ASK_RE.test(inbound) || owedNotEstimate(inbound) || otherChargeUnanswered(inbound, copied) || planServiceOffTarget(t, inbound);
    if (isEstimateTermsSentence(t)) return estimateTermsOffTarget(t, inbound, copied);
    // a Zelle offer / unavailability line answers a question about Zelle, or a GENERIC how-to-pay question - never a receipt question
    // (round 75) or a question about another way to pay ("Can I pay by check?", round 78)
    if (isZelleTenderLine(t) && (statusAsked || !(ZELLE_WORD_RE.test(inbound) || inboundIsGenericHowToPay(inbound)))) return true;
    const inv = /\binvoice\s+([A-Za-z0-9][A-Za-z0-9-]{0,29})\b/i.exec(t);
    if (inv && invoiceNamed) return !(named.full.includes(inv[1].toUpperCase()) || namedTails.has(stripZeros(inv[1].toUpperCase().split('-').pop())));
    // Codex round-65 P2: no invoice named - an invoice sentence must match the amount / date / tender the customer did name, like a receipt
    // (status lines only - "Invoice N for $T is paid." / "Invoice N has $D due..."; a Zelle offer names the tender it is about)
    if (inv) return /^Invoice\s/.test(t) && attributesOffTarget(t, { namedDates, namedTenders, amounts });
    return /\bpayment\b/i.test(t) && (invoiceNamed || attributesOffTarget(t, { namedDates, namedTenders, amounts }));
  });
}
// A copied sentence against the payment attributes the customer named: its date, its tender (an invoice sentence names none, so a named
// tender never matches one), its amount. (Codex round-64 P2: a receipt that names no invoice never answers a NAMED invoice - above.)
function attributesOffTarget(t, { namedDates, namedTenders, amounts }) {
  if (namedDates.length) {
    const d = sentenceDate(t);
    if (!d || !namedDates.some((n) => n.month === d.month && n.day === d.day && (n.year == null || n.year === d.year))) return true;
  }
  if (namedTenders.includes('card_subtype')) return true;
  if (namedTenders.length && !namedTenders.some((tender) => sentenceTender(t) === tender)) return true;
  // Codex round-69 P2: a payment sentence is matched on its PRIMARY figure (the payment), never a refund figure that follows it
  const figures = (t.match(INBOUND_AMOUNT_RE) || []).map(amountCentsOf);
  const candidates = sentenceFamily(t) === 'payment' ? figures.slice(0, 1) : figures;
  return amounts.size > 0 && !candidates.some((c) => amounts.has(c));
}

// MONEY CONTENT (owner 2026-10-01 ~23:58Z): once the verbatim copies are removed, an unedited AI reply carries no dollar figure, no price
// grammar ("fifty dollars", "45/mo") and no mention of Zelle - whatever the wording, in any scope. (An unparseable check fails closed.)
const MONEY_FIGURE_RE = /\$\s?\d|\b\d[\d,]*(?:\.\d+)?\s*(?:dollars?|bucks|usd)\b/i;
const ZELLE_WORD_RE = /\bzelle\b/i;
// The visit COUNT of a prepaid plan ("3 visits left", "seven prepaid visits") is a plan status like an amount: only the rendered
// prepaid sentence may state it. Broad on purpose; a false hold goes to staff, a missed count would state a plan status unchecked.
const COUNT_NUM = '(?:\\d{1,3}|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|couple|few|several|once|twice)';
const PREPAID_COUNT_RE = new RegExp(`\\b(?:visits?|appointments?|applications?|treatments?|services?)\\s+(?:are\\s+|is\\s+)?(?:still\\s+)?(?:left|remaining|remain)\\b|\\b(?:left|remaining)\\s+(?:prepaid\\s+)?(?:visits?|appointments?|applications?|treatments?|services?)\\b|\\b${COUNT_NUM}\\s+prepaid\\s+(?:\\w+\\s+)?(?:visits?|appointments?|applications?|treatments?|services?)\\b|\\b${COUNT_NUM}\\s+(?:\\w+\\s+)?(?:visits?|appointments?|applications?|treatments?|services?)\\s+(?:on|in|with|under)\\s+(?:your|the|our)\\s+(?:plan|account)\\b|\\bplan\\b[^.?!]{0,25}\\b(?:covers?|covered|covering|has|have)\\s+(?:\\w+\\s+){0,2}${COUNT_NUM}\\s+(?:\\w+\\s+)?(?:visits?|appointments?|applications?|treatments?|services?)\\b|\\b${COUNT_NUM}\\s+more\\s+(?:visits?|appointments?|applications?|treatments?|services?)\\b`, 'i');
// ...and a short answer to a question that ASKS for the count ("Three more.", "Three.", "3.", "None left.") carries no
// count word in its own words either. The question decides: an unknown customer message counts as asking (unknown is scoped).
const COUNT_ASK_RE = /\b(?:how many|number of)\b[^.?!]{0,30}\b(?:prepaid|visits?|appointments?|applications?|treatments?|services?|times)\b[^.?!]{0,40}\b(?:left|remaining|remain|prepaid|paid|used|covered|more|on (?:my|our|the) (?:plan|account)|(?:do|did) (?:i|we) have\b|(?:i|we) (?:have|get|got)\b)|\b(?:visits?|appointments?|applications?|treatments?)\s+(?:(?:are|is|do i have|do we have)\s+)?(?:still\s+)?(?:left|remaining|remain|covered)\b|\b(?:left|remaining)\s+(?:prepaid\s+)?(?:visits?|appointments?|applications?|treatments?)\b|\bprepaid\b[^.?!]{0,40}\b(?:left|remaining|remain)\b|\b(?:left|remaining)\b[^.?!]{0,40}\bprepaid\b|\b(?:how many|number of)\b[^.?!]{0,20}\bprepaid\b|\b(?:do|does|did|have|has|are there|is there)\b[^.?!]{0,20}\b(?:any|still|more)\b[^.?!]{0,20}\b(?:visits?|appointments?|applications?|treatments?)\b[^.?!]{0,30}\b(?:left|remaining|remain|covered|on (?:my|our|the) (?:plan|account)|prepaid)\b|\bhow many\b[^.?!]{0,30}\b(?:left|remaining|remain)\b[^.?!]{0,30}\b(?:plan|account|prepaid)\b|\bhow many\b[^.?!]{0,20}\b(?:on|in|with) (?:my|our|the) (?:plan|account)\b/i;
const COUNT_ANSWER_RE = new RegExp(`\\b${COUNT_NUM}\\s+(?:more|left|remaining|total|(?:\\w+\\s+)?(?:visits?|appointments?|applications?|treatments?|services?|times))\\b|\\b(?:no|none|nothing)\\s+(?:more|left|remaining)\\b|(?:^|[.!?]\\s+)(?:(?:about|just|only)\\s+)?${COUNT_NUM}\\s*(?:[.!?]|$)`, 'i');
// A question that asks for the count is answered by the rendered sentence ALONE: once the copies are removed only inert text (a greeting,
// thanks) may remain, whatever words an invented count would use ("You have three.", "Three.", "a couple left"). With the question unknown,
// the count words themselves are the detector.
// "Do you have any appointments left on Friday?" asks for an open slot, not for the visits left on the plan, unless it also names the plan.
const SLOT_ASK_RE = /\b(?:do|does|will|can|could) (?:you|waves|the company|your team)\b[^.?!]{0,20}\b(?:have|got|offer)\b[^.?!]{0,20}\b(?:appointments?|visits?|openings?|slots?)\b|\b(?:appointments?|visits?|openings?|slots?)\b[^.?!]{0,20}\b(?:do|does|will|can|could) (?:you|waves|the company|your team)\b[^.?!]{0,10}\b(?:have|got|offer)\b|\b(?:openings?|slots?|available|availability|open)\b[^.?!]{0,30}\b(?:appointments?|visits?)\b|\b(?:appointments?|visits?)\b[^.?!]{0,30}\b(?:available|open|(?:on |this |next )?(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|this week|next week)\b/i;
const PLAN_WORD_RE = /\b(?:prepaid|my plan|my account|paid for|covered)\b/i;
// ...nor is a question about money, or about time as the thing counted ("How much money is left on my prepaid plan?", "How many hours are left?";
// but "How many visits do I have left this year?" counts visits).
const MONEY_OR_TIME_ASK_RE = /\bhow much\b|\b(?:money|dollars?|credit|funds?|cash)\s+(?:is\s+|are\s+)?(?:left|remaining)\b|\$|\bhow many\s+(?:more\s+)?(?:hours?|minutes?|days?|weeks?|months?|years?)\b/i;
const asksCountClause = (clause) => COUNT_ASK_RE.test(clause) && !MONEY_OR_TIME_ASK_RE.test(clause) && !(SLOT_ASK_RE.test(clause) && !PLAN_WORD_RE.test(clause));
// (each clause on its own: "How many visits do I have left, and how much is renewal?" still asks the count)
const asksCount = (inbound) => String(inbound ?? '').split(/[?.!;,]|\band\b|\bbut\b|\balso\b/i).some(asksCountClause);
// A reply that answers an availability question with an open slot ("We have two appointments left on Friday.") is not a plan count: the same
// exception the question side makes, and only when the reply carries a day or opening cue and names no plan.
const SLOT_REPLY_CUE_RE = /\b(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|openings?|slots?|available|this week|next week)\b/i;
const isSlotAnswer = (body, inbound) => inbound != null && SLOT_ASK_RE.test(String(inbound)) && !PLAN_WORD_RE.test(String(inbound)) && !PLAN_WORD_RE.test(body) && SLOT_REPLY_CUE_RE.test(body);
// The estimate's applications a year ("4 applications a year", "six visits per year", "four treatments annually") and a setup / enrollment fee
// waived (alone or "when you prepay") are terms of the estimate: only a rendered sentence may state either (the copies are removed before this
// runs), so a claim in any other wording is held, whatever the question. A waiver is a money promise in any grammar ("we will waive it",
// "the setup is waived", "setup is on us", "no fee to get started"), so the verb alone, a fee denied and a free setup are held too. So is a
// saving or a discount for paying the year up front ("prepaying saves you ten percent"): the pay-for-the-year sentence states a total, never
// what it saves.
const ESTIMATE_COUNT_RE = new RegExp(`\\b${COUNT_NUM}\\s+(?:\\w+\\s+)?(?:visits?|applications?|treatments?|services?|times)\\s+(?:a|per|each|every)\\s+year\\b|\\b${COUNT_NUM}\\s+(?:\\w+\\s+)?(?:visits?|applications?|treatments?)\\s+(?:annually|yearly)\\b|\\b(?:visits?|applications?|treatments?)\\s+(?:a|per|each|every)\\s+year\\b|\\b(?:annually|yearly)\\s+(?:${COUNT_NUM}\\s+)?(?:visits?|applications?|treatments?)\\b`, 'i');
const SETUP_WORD = '(?:set[-\\s]?up|start[-\\s]?up|initial|one[-\\s]?time|enrollment|activation|initiation|sign[-\\s]?up)';
const FEE_WORD = `(?:${SETUP_WORD}\\s+){1,2}(?:service\\s+)?fees?`;
const FEE_WAIVER_RE = new RegExp(`\\b${FEE_WORD}\\b[^.?!]{0,60}\\b(?:waive[ds]?|waiver|free|no charge|no cost|comp(?:ed)?|skipped|removed|dropped|forgiven|covered)\\b|\\b(?:waive[ds]?|waiving|waiver|no|without|skip(?:s|ped|ping)?|drop(?:s|ped|ping)?|remove[ds]?)\\s+(?:of\\s+)?(?:the\\s+|your\\s+|a\\s+)?${FEE_WORD}\\b`, 'i');
const WAIVE_WORD_RE = /\bwaiv(?:e[ds]?|ing|ers?)\b/i;
// "no fee", "no extra fees", "without any fee": a fee of no named kind, denied. (Never "no charge": a free re-service is a company fact.)
const NO_FEE_RE = /\b(?:no|without|zero)\s+(?:(?:extra|additional|added|other|hidden|more|any)\s+)?fees?\b/i;
// The setup itself (the noun, with no "fee") beside a word for free, in one sentence: "setup is on us", "no charge for setup", "no setup".
const SETUP_NOUN = '(?:setup|set-up|startup|start-up|enrollment|activation|initiation|signup|sign-up)';
const SETUP_NOUN_RE = new RegExp(`\\b${SETUP_NOUN}\\b`, 'i');
const SETUP_FREE_RE = new RegExp(`(?<!\\bfeel\\s)\\bfree\\b|\\bno\\s+(?:charge|cost)\\b|\\bon\\s+(?:us|the\\s+house)\\b|\\bcomplimentary\\b|\\bcomp(?:ed|ing)\\b|\\b(?:won't|will\\s+not|don't|do\\s+not|not|never)\\s+(?:be\\s+)?charg\\w*\\b|\\b(?:no|without)\\s+(?:a\\s+|any\\s+)?${SETUP_NOUN}\\b`, 'i');
// A saving or a discount beside any talk of paying up front, in full, in advance or by the year.
const PREPAY_TALK_RE = new RegExp(`${PREPAY_ASK}|\\b${LUMP_WORD}\\b|\\b(?:annual(?:ly)?|yearly)\\b`, 'i');
const PREPAY_SAVING_RE = /\b(?:sav(?:e|es|ed|ing|ings)|discount\w*|percent|cheaper|less|off)\b|%/i;
const claimsInOneSentence = (text, one, other) => text.split(SENTENCE_GAP_RE).some((sentence) => one.test(sentence) && other.test(sentence));
// A question about the setup fee or about paying for the year is answered by copies alone, like a count question: the customer's own words
// supply the subject, so an answer needs none of the words above ("No.", "It is free.", "Yes, 5% off.", "That saves you a little.").
// Only inert text (a greeting, thanks) may sit beside the copies; with no sentence to copy, a person answers.
// The customer's own paid status (PAID_STATUS) is no such question, so a visit question beside it is still answered, unless the text
// also talks price ("I paid for the year last time, is it cheaper to do that again?").
// Known limit: a question that names paying for the year only as that status and carries no price word ("I prepaid last year. Can I
// do that again?", "Can I get prepaid service?") is not read as one, so only the word detectors above judge its reply.
const namesEstimateTerms = (text) => SETUP_FEE_ASK_RE.test(text) || PREPAY_ASK_RE.test(text);
const asksEstimateTerms = (inbound) => namesEstimateTerms(withoutPaidStatus(inbound))
  || (namesEstimateTerms(inbound) && (ESTIMATE_ASK_RE.test(inbound) || PREPAY_SAVING_RE.test(inbound) || WAIVE_WORD_RE.test(inbound) || MONEY_FIGURE_RE.test(inbound)));
const claimsEstimateTerms = (text, inboundText = null) => {
  const body = String(text ?? '');
  if (ESTIMATE_COUNT_RE.test(body) || FEE_WAIVER_RE.test(body) || WAIVE_WORD_RE.test(body) || NO_FEE_RE.test(body)
    || claimsInOneSentence(body, SETUP_NOUN_RE, SETUP_FREE_RE) || claimsInOneSentence(body, PREPAY_TALK_RE, PREPAY_SAVING_RE)) return true;
  // (a digit-only clause reads as inert, so any digit counts as text here)
  return inboundText != null && asksEstimateTerms(String(inboundText)) && (!remainderIsInert(body) || /\d/.test(body));
};
// A setup-fee, waiver or pay-for-the-year copy answers ALONE (like the count question): once the copies are removed only inert text (a greeting,
// thanks) may remain. A pronoun reaches where no word list can ("It is waived if you prepay.", "That is before tax."), and the copied sentence
// beside it would lend such a claim its subject and its figure.
const estimateTermsCopyNotAlone = (copied, remainder) => (copied || []).some((t) => isEstimateTermsSentence(String(t))) && !remainderIsInert(remainder);
const claimsPrepaidCount = (text, inboundText = null) => {
  const body = String(text ?? '');
  if (PREPAID_COUNT_RE.test(body)) return !isSlotAnswer(body, inboundText);
  if (inboundText == null) return COUNT_ANSWER_RE.test(body);
  // (a digit-only clause reads as inert, so any digit counts as text here)
  return asksCount(inboundText) && (!remainderIsInert(body) || /\d/.test(body));
};
// Unverified card-surcharge / percentage-fee claims (owner 2026-12-19, Card #3):
// any surcharge word, percentage paired with card/fee/processing/convenience, or
// any non-inert/numeric answer to a card-fee question must come verbatim from
// livePaymentPolicyLines(), never paraphrased or drifted from CONFIGURED_COST_BPS.
const BARE_PERCENT_RE = /\b\d+(?:\.\d+)?\s*(?:%|percent\b)/i;
const hasPercentFigure = (text) => BARE_PERCENT_RE.test(String(text ?? ''));
const CARD_FEE_CLAIM_RE = /\bsurcharg\w*|\b\d+(?:\.\d+)?\s*(?:%|percent\b)[^.?!]{0,45}\b(?:fee|fees|card|cards|credit|debit|charge|charges|processing|convenience|transaction|add|added|extra)\b|\b(?:card|cards|credit|debit|processing|convenience|transaction)\b[^.?!]{0,45}\b\d+(?:\.\d+)?\s*(?:%|percent\b)/i;
function claimsCardFee(text, inboundText = null, { allowPriorPayLinkReminder = false } = {}) {
  const body = String(text ?? '');
  if (BARE_PERCENT_RE.test(body) || CARD_FEE_CLAIM_RE.test(body)) return true;
  if (inboundText != null && CARD_FEE_QUESTION_RE.test(String(inboundText))) {
    return !remainderIsInertOrPayLinkReminder(body, allowPriorPayLinkReminder) || /\d/.test(body);
  }
  return false;
}
function remainderHasMoney(remainder, inboundText = null, { allowPriorPayLinkReminder = false } = {}) {
  const text = String(remainder ?? '');
  if (MONEY_FIGURE_RE.test(text) || ZELLE_WORD_RE.test(text) || claimsCardFee(text, inboundText, { allowPriorPayLinkReminder }) || claimsPrepaidCount(text, inboundText) || claimsEstimateTerms(text, inboundText)) return true;
  try { return !!require('./sms-suggest-mode').hasPriceQuote(text); } catch { return true; }
}

// COMPANY FACTS money policy (owner 2026-10-22, Codex #6447 r1/r2/r9): the paying and prepay-refund lines (an explicit list,
// sms-company-facts.moneyPolicyFacts) are fixed policy for every
// customer, not an account status. A complete, stand-alone copy of one of their sentences (a lead label such as "Paying:" may be
// dropped) is allowed ONLY with inert text around it (a greeting, thanks, a sign-off) and verbatim status copies: anything else
// could apply the rule to this customer ("That includes your cancellation."), so that reply is judged as if no policy was copied.
// A paraphrase is never removed, so it is still held.
// Each policy sentence answers one kind of question (Codex #6447 r10): a Paying sentence only a how-to-pay question, a refund
// sentence only a refund / cancel question. With no customer message, or one that asks something else ("Did my payment go
// through?"), nothing is removed and the detectors judge the whole reply.
const PAYING_QUESTION_RE = /\b(?:how\s+(?:do|can|should|would)\s+(?:i|we)\s+pay|ways?\s+to\s+pay|pay(?:ment)?\s+(?:options?|methods?)|pay\s+(?:the\s+|your\s+)?(?:tech|technician)|(?:pay|paying)\s+(?:with|by|in|via)\s+(?:cash|checks?|cheques?|cards?|credit|debit|ach|bank(?:\s+account)?)|(?:take|takes|accept|accepts)\s+(?:cash|checks?|cheques?|cards?|credit|debit|ach|bank(?:\s+account)?)|(?:send|mail)\s+(?:you\s+)?(?:a\s+)?(?:check|cheque|payment)|(?:use|using|do(?:ing)?|try(?:ing)?|tried(?:\s+doing)?|set(?:ting)?\s+up)\s+(?:the\s+)?(?:ach|bank\s+account)|ach\s+option|bank\s+(?:sign-?in|log-?in|details)|routing(?:\s+(?:and|&|\/)\s+account)?\s+number|manual(?:ly)?\s+(?:enter|add|pay|bank|ach)|micro-?deposits?|sm\s+code|verify(?:\s+(?:my|our|the))?\s+bank)\b/i;
// only an explicit refund question ("refund", "money back", "reimburse"). Cancel wording is never read as one: "cancel my plan"
// and "cancel my service for tomorrow's visit" cannot be told apart by a pattern (Codex #6447 r11-r15), and a miss only holds
// the reply for a person.
const REFUND_QUESTION_RE = /\b(?:refund\w*|money\s+back|reimburs\w*)\b/i;
// Card-fee and Zelle-with-card-on-file questions (owner 2026-12-19, Card #3).
// Scoped to questions/requests about fees or paying by Zelle — never status questions ("Did you get my Zelle?").
const CARD_FEE_QUESTION_RE = /\b(?:surcharg\w*|(?:credit\s+|debit\s+|card\s+|processing\s+|convenience\s+|transaction\s+|extra\s+|added\s+|additional\s+)fees?|fee[-\s]?free|(?:avoid|skip|without|no)\s+(?:the\s+|a\s+|any\s+)?(?:credit\s+|card\s+)?fees?|(?:credit|debit|prepaid)\s+cards?\b[^.?!]{0,30}\b(?:fees?|surcharg\w*)|fees?\b[^.?!]{0,30}\b(?:credit|debit|prepaid|cards?|apple\s+pay|google\s+pay|ach|bank))\b|\b(?:2\.9|3)\s*%/i;
const FEE_FREE_METHODS_QUESTION_RE = new RegExp(`${CARD_FEE_QUESTION_RE.source}|${PAYING_QUESTION_RE.source}`, 'i');
const ZELLE_STATUS_QUESTION_RE = /\b(?:did\s+(?:you\s+(?:get|receive)|my\s+zelle|the\s+zelle|it)|was\s+(?:my\s+|the\s+)?zelle\b|got\s+my\s+zelle|receiv(?:e|ed)\s+(?:my\s+|the\s+)?zelle|go\s+through|went\s+through|come\s+through|came\s+through|clear(?:ed)?|post(?:ed)?|land(?:ed)?|arriv(?:e|ed)|my\s+zelle\s+work)\b/i;
const ZELLE_POLICY_INTENT_RE = /\b(?:(?:can|could|may|do|how\s+(?:do|can|would))\s+(?:i|we|you)\b[^.?!]{0,35}\b(?:pay|paying|use|using|send|switch|take|accept|offer)\b[^.?!]{0,30}\bzelle\b|(?:want|prefer|rather|like|switch|change|hoping|looking)\b[^.?!]{0,30}\b(?:pay|paying|use|using|switch|change|send)?\b[^.?!]{0,20}\bzelle\b|\bzelle\b[^.?!]{0,35}\b(?:instead|rather\s+than|card\s+on\s+file|saved\s+card|autopay|auto-pay|auto\s+pay|automatic|avoid\s+(?:the\s+)?(?:card\s+)?fee|skip\s+(?:the\s+)?(?:card\s+)?fee)|(?:turn\s+off|pause|stop|hold|skip)\b[^.?!]{0,35}\b(?:autopay|auto-pay|auto\s+pay|automatic\s+card|saved\s+card|card\s+on\s+file)\b[^.?!]{0,35}\bzelle\b)/i;
function matchesZellePolicyQuestion(inbound) {
  const text = String(inbound ?? '');
  if (!text) return false;
  if (ZELLE_STATUS_QUESTION_RE.test(text) || inboundAsksPaymentStatus(text)) return false;
  if (require('./zelle-target-invoice').explicitInvoiceReference(text)) return false;
  return ZELLE_POLICY_INTENT_RE.test(text);
}
const GENERIC_PORTAL_REMINDER_CLAUSE_RE = /^(?:(?:you\s+can\s+|please\s+|feel\s+free\s+to\s+|or\s+|and\s+)*(?:visit|go\s+to|log\s+in\s+(?:at|to)|sign\s+in\s+(?:at|to))\s+portal\.wavespestcontrol\.com|a\s+teammate\s+will\s+text\s+your\s+pay(?:ment)?\s+links?)$/i;
const PRIOR_LINK_REMINDER_CLAUSE_RE = /^(?:(?:you\s+can\s+|please\s+|feel\s+free\s+to\s+|or\s+|and\s+)*(?:use|open|click|tap|follow|try|check)\s+(?:the\s+|your\s+)?(?:personal\s+)?pay(?:ment)?\s+links?(?:\s+(?:we\s+sent(?:\s+earlier)?|that\s+(?:we\s+)?sent(?:\s+earlier)?|already\s+(?:sent|texted|delivered|in\s+this\s+(?:text\s+)?thread)|(?:from|in)\s+(?:earlier|above|our\s+(?:last|earlier|previous)\s+(?:text|message|sms)|this\s+(?:text\s+)?thread)|above|earlier(?:\s+in\s+this\s+(?:text\s+)?thread)?))?(?:\s+(?:from|in)\s+(?:earlier|above|our\s+(?:last|earlier|previous)\s+(?:text|message|sms)|this\s+(?:text\s+)?thread))?|(?:we|waves)\s+(?:already\s+)?(?:sent|texted|delivered)\s+(?:you\s+)?(?:a\s+|the\s+|your\s+)?pay(?:ment)?\s+links?(?:\s+(?:earlier|above|in\s+(?:this\s+(?:text\s+)?thread|our\s+(?:last|earlier|previous)\s+(?:text|message|sms))))?|(?:the\s+|your\s+)pay(?:ment)?\s+links?\s+(?:is|are|was|were)\s+(?:already\s+)?(?:sent|texted|delivered|above|earlier|in\s+(?:this\s+(?:text\s+)?thread|our\s+(?:last|earlier|previous)\s+(?:text|message|sms)))(?:\s+(?:earlier|above|in\s+this\s+(?:text\s+)?thread))?)$/i;
const PRIOR_LINK_CLAIM_RE = /\b(?:pay(?:ment)?\s+links?\s+(?:(?:is|are|was|were)\s+)?(?:(?:already\s+)?(?:sent|texted|delivered|in\s+this)|we\s+(?:already\s+)?(?:sent|texted)|that\s+(?:we\s+)?(?:already\s+)?(?:sent|texted)|(?:from|in)\s+(?:earlier|above|our\s+(?:last|earlier|previous)\s+(?:text|message|sms)|this\s+(?:text\s+)?thread)|above|earlier)|(?:earlier|previous|above|existing)\s+pay(?:ment)?\s+links?|(?:we|waves)\s+(?:already\s+)?(?:sent|texted|delivered)\s+(?:you\s+)?(?:a\s+|the\s+|your\s+)?pay(?:ment)?\s+links?)\b/i;
function hasPriorPayLinkClaim(text) {
  return PRIOR_LINK_CLAIM_RE.test(String(text || '').replace(/[’‘]/g, "'"));
}
function isPayLinkReminderClause(raw, allowPriorPayLinkReminder = false) {
  const clause = String(raw || '').replace(/[’‘]/g, "'").replace(/^[.!?;,\s]+|[.!?;,\s]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!clause || MONEY_FIGURE_RE.test(clause) || ZELLE_WORD_RE.test(clause) || statusHit(clause)) return false;
  if (GENERIC_PORTAL_REMINDER_CLAUSE_RE.test(clause)) return true;
  return Boolean(allowPriorPayLinkReminder) && PRIOR_LINK_REMINDER_CLAUSE_RE.test(clause);
}
function remainderIsInertOrPayLinkReminder(text, allowPriorPayLinkReminder = false) {
  const cleaned = String(text ?? '').replace(/[’‘]/g, "'").trim();
  if (!cleaned) return true;
  const clauses = cleaned.split(INERT_CLAUSE_BREAK_RE).map((c) => c.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every((c) => isInertClause(c) || isPayLinkReminderClause(c, allowPriorPayLinkReminder));
}
function factsBlockHasVerifiedRecentPayLink(factsBlock) {
  const raw = String(factsBlock || '');
  const billingIdx = raw.indexOf('\nBILLING:\n');
  if (billingIdx < 0) return false;
  const afterBilling = raw.slice(billingIdx + '\nBILLING:\n'.length);
  const nextSection = afterBilling.search(/\n[A-Z][A-Z0-9 &/()-]*:\n/);
  const billingBody = nextSection < 0 ? afterBilling : afterBilling.slice(0, nextSection);
  return billingBody.split('\n').some((line) => line.startsWith('- Recent pay link: '));
}
let companyPolicySentenceCache = null;
function companyPolicySentences() {
  if (!companyPolicySentenceCache) {
    const out = new Map();
    for (const fact of require('./sms-company-facts').moneyPolicyFacts()) {
      const isPaying = fact.startsWith('Paying:') || fact.startsWith('Bank account (ACH) payments:');
      const question = isPaying ? PAYING_QUESTION_RE : REFUND_QUESTION_RE;
      for (const sentence of fact.split(/(?<=[.!?])\s+/)) {
        if (MONEY_FIGURE_RE.test(sentence) || ZELLE_WORD_RE.test(sentence)) continue;
        out.set(sentence, { question, isPaying });
        const text = /^[A-Z][^:.]{0,40}:\s+(.+)$/.exec(sentence);
        if (text) out.set(text[1], { question, isPaying });
      }
    }
    companyPolicySentenceCache = [...out].sort((a, b) => b[0].length - a[0].length);
  }
  return companyPolicySentenceCache;
}
// Live payment policy entries (owner 2026-12-19, Card #3): computed LIVE on every call
// from sms-company-facts.livePaymentPolicyLines() (never cached), so env changes to
// ZELLE_RECIPIENT or CONFIGURED_COST_BPS invalidate stale drafts immediately at send time.
function livePaymentPolicySentences() {
  const { livePaymentPolicyLines } = require('./sms-company-facts');
  const out = new Map();
  for (const fact of livePaymentPolicyLines()) {
    const isZelleCardPolicy = fact.startsWith('Paying by Zelle with a card on file:');
    const isCardFees = fact.startsWith('Card fees:');
    if (!isZelleCardPolicy && !isCardFees) continue;
    const question = isZelleCardPolicy ? matchesZellePolicyQuestion : CARD_FEE_QUESTION_RE;
    const put = (text, q) => { if (text && !out.has(text)) out.set(text, { question: q, isPaying: true }); };
    put(fact, question);
    const fullBody = /^[A-Z][^:.]{0,45}:\s+(.+)$/.exec(fact);
    if (fullBody) put(fullBody[1], question);
    for (const sentence of fact.split(/(?<=[.!?])\s+/)) {
      const q = isCardFees && /have no added fee\.$/.test(sentence) ? FEE_FREE_METHODS_QUESTION_RE : question;
      put(sentence, q);
      const body = /^[A-Z][^:.]{0,45}:\s+(.+)$/.exec(sentence);
      if (body) put(body[1], q);
    }
  }
  return [...out];
}
// `remainder` (copies already removed) with the policy copies that answer `inboundText` removed too, when what is left is inert
// (or, for paying / ACH how-to-pay copies only, inert plus a plain pay-link / portal reminder with zero status/money claims); else unchanged.
function withoutCompanyPolicyCopies(remainder, inboundText = null, { allowPriorPayLinkReminder = false } = {}) {
  const inbound = String(inboundText ?? '');
  const allEntries = inbound
    ? [...companyPolicySentences(), ...livePaymentPolicySentences()].sort((a, b) => b[0].length - a[0].length)
    : [];
  const matched = allEntries.filter(([, meta]) => (
    typeof meta.question === 'function' ? meta.question(inbound) : meta.question.test(inbound)
  ));
  if (!matched.length) return remainder;
  const answering = matched.map(([text]) => text);
  const stripped = withoutCopies(remainder, answering);
  if (stripped === canonText(remainder)) return remainder;
  if (remainderIsInert(stripped)) return stripped;
  const copiedEntries = matched.filter(([text]) => copiesSentence(remainder, text));
  const payingOnly = copiedEntries.length > 0 && copiedEntries.every(([, meta]) => meta.isPaying);
  return payingOnly && remainderIsInertOrPayLinkReminder(stripped, allowPriorPayLinkReminder) ? stripped : remainder;
}

function checkPaymentStatusReply({ reply, sentences, inboundText = null, scopeTexts = [], scoped = false, allowPriorPayLinkReminder = false }) {
  const texts = (sentences || []).map((s) => (typeof s === 'string' ? s : s.text));
  const text = String(reply ?? '');
  if (text.length > MAX_REPLY_CHARS) return { ok: false, copied: [], remainder: canonText(text) };
  if (require('./sms-grounded-facts-guard').solicitsSensitivePaymentDetails(text)) {
    return { ok: false, copied: [], remainder: canonText(text) };
  }
  const copied = copiedSentences(text, texts);
  const remainder = withoutCompanyPolicyCopies(withoutCopies(text, copied), inboundText, { allowPriorPayLinkReminder });
  if (hasPriorPayLinkClaim(remainder) && !allowPriorPayLinkReminder) {
    return { ok: false, copied, remainder };
  }
  const ok = !copiesOffTarget(copied, inboundText) && !estimateTermsCopyNotAlone(copied, remainder) && !remainderHasMoney(remainder, inboundText, { allowPriorPayLinkReminder })
    && !assertsPaymentStatus(remainder, { inboundText, scopeTexts, scoped });
  return { ok, copied, remainder };
}

// ---- Auto-send: a payment-scoped reply may carry nothing but verbatim copies and inert text ---------------------------------------
// The detector above is a net; it misses a status said in words nobody listed (it missed pronoun-only receipts for 44 rounds). So
// the autonomous rung does not rely on it: a payment-scoped v12 reply may AUTO-send only when, once its verbatim copies are
// removed, every clause left is on this tiny allowlist (a greeting, thanks, "let us know if you have questions"). Anything else goes
// to Agent Review, where a person reads it.
const INERT_CLAUSE_RES = [
  /^(?:hi|hello|hey)(?: [a-z][a-z'.-]*){0,2}$/,
  /^(?:thanks|thank you)(?: so much| very much| again)?(?: for (?:reaching out|your message|texting us|texting|getting in touch|letting us know|your patience))?$/,
  /^(?:(?:please )?(?:let us know|reach out|text us|call us)|(?:feel free|don't hesitate) to (?:reach out|text us|call us|let us know))(?: anytime)?(?: if (?:you (?:have|need) (?:any |more |other )?(?:questions?|anything(?: else)?)|there's anything else|anything else comes up))?$/,
  /^have a (?:great|good|wonderful|nice) (?:day|week|one|afternoon|evening|weekend)$/,
];
const INERT_CLAUSE_BREAK_RE = /(?<=[.!?])\s+|[;,\u2014\u2013]|(?<=\s)-(?=\s)/;
function isInertClause(raw) {
  const clause = raw.toLowerCase().replace(/[^a-z' ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clause) return true;
  if (statusHit(clause) || RECEIPT_SCOPE_RE.test(clause)) return false;
  if (INERT_CLAUSE_RES[0].test(clause)) return true; // a greeting may carry a name that is also a payment word ("Bill")
  if (TOPIC_RE.test(clause)) return false;
  return INERT_CLAUSE_RES.some((re) => re.test(clause));
}
/** Is `remainder` (a reply with its verbatim copies removed) only inert text? */
function remainderIsInert(remainder) {
  const text = canonText(remainder);
  if (text.length > MAX_REPLY_CHARS || /\d|%/.test(text)) return false;
  return text.split(INERT_CLAUSE_BREAK_RE).every(isInertClause);
}
/**
 * null when `reply` may auto-send; 'payment_status_not_auto_sendable' when it is payment-scoped and says anything beyond verbatim
 * copies of `snapshot.sentences` and inert text. A reply that is not payment-scoped is not this check's business.
 */
// The reply with every verbatim copy of a snapshotted rendered sentence removed (Codex round-72 P2): a copied receipt / invoice / Zelle
// line carries a record's own figure, so the auto-send price-quote rung reads only what the model wrote itself. The copies are gated by
// autoSendScopeBlock below and re-rendered at dispatch.
// Codex round-74 P2: ONLY the receipt / invoice-status families (the case the owner's hold-when-ambiguous ruling opened, gated by the
// family count + generic-question allow-list in autoSendScopeBlock); a balance, plan-price or Zelle line with a figure stays a quote.
function withoutSnapshotCopies(reply, snapshot) {
  const text = String(reply ?? '');
  return withoutCopies(text, copiedSentences(text, asTexts(snapshot?.sentences)).filter((t) => sentenceFamily(t) != null));
}
function autoSendScopeBlock({ reply, inboundText = null, snapshot = null }) {
  if (require('./sms-grounded-facts-guard').solicitsSensitivePaymentDetails(reply)) return 'sensitive_payment_solicitation';
  const sentences = asTexts(snapshot?.sentences);
  const scoped = isPaymentScoped({ reply, inboundText, scoped: snapshot?.scoped === true || sentences.length > 0 });
  if (!scoped) return null;
  const copied = copiedSentences(reply, sentences);
  if (copiesAmbiguousFamily(copied, snapshot) || copiesAnswerNamedSpecifics(copied, inboundText)) return 'payment_status_ambiguous';
  // a setup fee, a waiver or a pay-for-the-year total is a price term (with or without a figure): like any amount, it goes out only when a person sends it
  if (copied.some((t) => isEstimateTermsSentence(String(t)))) return 'payment_status_not_auto_sendable';
  // a COMPANY FACTS policy copy is never removed here: a policy answer goes to Agent Review, where a person reads it (Codex #6447 r11)
  return remainderIsInert(withoutCopies(reply, copied)) ? null : 'payment_status_not_auto_sendable';
}
// HOLD WHEN AMBIGUOUS (owner 2026-10-02, after round 66): code does not guess which record the customer means. A copied receipt or invoice
// status line auto-sends only when the draft rendered exactly ONE line of that family; with 2+ candidates (or a snapshot that never
// counted them) the draft goes to Agent Review and a person picks. copiesOffTarget stays a filter, not the gate.
// (Codex round-67 P2: an absence summary - "We don't see a payment ..." - is no record, so it is no candidate)
const sentenceFamily = (t) => (/^Invoice\s/.test(t) ? 'invoice'
  : /\bpayment\b/i.test(t) && !/\binvoice\b/i.test(t) && !/^We don't see\b/.test(t) ? 'payment' : null);
function familyCounts(texts) {
  const counts = {};
  for (const t of texts) { const f = sentenceFamily(String(t)); if (f) counts[f] = (counts[f] || 0) + 1; }
  return counts;
}
// The same ruling applied to a customer who NAMES which payment they mean (an invoice number, an amount, a date, a tender or card brand):
// matching that to a record is the guess the ruling stops making, so a copied receipt / invoice / balance line auto-sends only for a
// generic question ("did my payment go through?"); otherwise a person picks (Codex round-69 P2s: worded amounts, brands, refund figures,
// a balance summary answering a named receipt).
const ACCOUNT_SUMMARY_RE = /^(?:Your account (?:balance is|has no balance due)|We don't see)\b/;
function inboundNamesSpecifics(inboundText) {
  const inbound = String(inboundText || '');
  if (!inbound.trim()) return false;
  const { invoiceNumbersNamed } = require('./zelle-target-invoice');
  const named = invoiceNumbersNamed(inbound);
  const today = dateParts(require('../utils/datetime-et').etDateString());
  return named.full.length > 0 || named.tail.length > 0 || (inbound.match(INBOUND_NAMED_AMOUNT_RE) || []).length > 0
    || inboundDates(inbound, today).length > 0 || INBOUND_TENDER_RES.some(([, re]) => re.test(inbound)) || CARD_SUBTYPE_RE.test(inbound);
}
// STRUCTURAL form of the same ruling (Codex round-73, after rounds 66-73 kept finding one more tender / brand / amount / date word):
// instead of listing what makes a question SPECIFIC, an ALLOW-list says what a GENERIC one is. A copied receipt / invoice / balance line
// auto-sends only when every clause of the customer's message is a generic status question or inert (greeting, thanks); anything
// else - Venmo, "the one from last week", a wire, a card nickname - goes to Agent Review, where a person picks the record.
const GENERIC_STATUS_QUESTION_RES = [
  /^(?:(?:i'?m |i am |just )?(?:checking|wondering|wanted to (?:check|see|make sure|confirm)|wanted to know|can you (?:check|confirm|tell me|let me know)|could you (?:check|confirm|tell me|let me know)|please (?:check|confirm|let me know))\s+)?(?:if |whether |that )?(?:you (?:guys )?|y'?all )?(?:did |have |got |received |get |receive )?(?:you (?:guys )?)?(?:get|got|receive|received)\s+(?:my|the|our)\s+payment$/,
  /^(?:(?:i'?m |just )?(?:checking|wondering)\s+)?(?:if |whether )?(?:did\s+)?(?:my|the|our)\s+payment\s+(?:go|went|gone)\s+through$/,
  /^(?:did|has|have)\s+(?:my|the|our)\s+payment\s+(?:go through|gone through|been (?:received|processed|posted|applied)|(?:get|got) (?:received|processed|posted|applied))$/,
  /^(?:was|is)\s+(?:my|the|our)\s+payment\s+(?:received|processed|posted|applied|through)$/,
  /^did\s+(?:it|that)\s+go\s+through$/,
  /^did\s+(?:you|y'?all)\s+(?:guys\s+)?(?:get|receive)\s+it$/,
  /^(?:is|was)\s+(?:my|the|our)\s+(?:invoice|bill|account|balance)\s+(?:paid(?: up| off| in full)?|settled|current|up to date|cleared)$/,
  /^(?:am i|are we)\s+(?:all\s+)?(?:paid up|caught up|current|up to date|all set|good|square)(?: on (?:my|our) (?:bill|account|invoice|balance))?$/,
  /^do\s+(?:i|we)\s+(?:still\s+)?owe\s+(?:you\s+)?(?:anything|any money|anything else)$/,
  /^(?:is there|do i have|do we have)\s+(?:a|any)\s+balance(?: (?:due|on (?:my|our) account|left))?$/,
  /^what(?:'s| is)\s+(?:my|our)\s+balance$/,
];
const GENERIC_INERT_RES = [...INERT_CLAUSE_RES, /^(?:ok(?:ay)?|hi there|good (?:morning|afternoon|evening)|quick question)$/];
function inboundIsGenericStatusQuestion(inboundText) {
  return inboundIsOnly(inboundText, GENERIC_STATUS_QUESTION_RES);
}
// Codex round-78 P2: the GENERIC how-to-pay questions a copied Zelle offer may answer (any other tender named - check, Venmo, a card -
// is a different question). Allow-list, like the status questions above.
const GENERIC_HOW_TO_PAY_RES = [
  /^(?:how|what's the best way|what is the best way)\s+(?:can|do|should|would|could)?\s*(?:i|we)\s+(?:pay|make (?:a |my |the )?payment)(?: (?:you|this|it|that|my (?:bill|invoice|balance)|the (?:bill|invoice|balance)|online|you guys))?(?: then)?$/,
  /^(?:what|which)\s+(?:payment\s+)?(?:methods?|options?|ways?(?: to pay)?)\s+(?:do you (?:take|accept|have)|can i use|are there|are available)$/,
  /^(?:what|which)\s+(?:forms? of )?payments?\s+(?:do you (?:take|accept)|can i use)$/,
  /^(?:what do you (?:take|accept)|do you take other (?:payment|forms of payment|ways to pay)|can i pay (?:another|a different|some other) way|is there (?:another|a different|any other) way to pay|other ways to pay|ways to pay|payment (?:options|methods))$/,
];
function inboundIsGenericHowToPay(inboundText) {
  return inboundIsOnly(inboundText, GENERIC_HOW_TO_PAY_RES);
}
// every clause of the message is one of `questionRes` or inert (greeting, thanks), and at least one is a question
function inboundIsOnly(inboundText, questionRes) {
  const clauses = String(inboundText || '').replace(/[’‘]/g, "'").toLowerCase().split(/[.?!;\n]+|,\s*(?=(?:thanks|thank you)\b)/)
    .map((c) => c.replace(/^\s*(?:hi|hello|hey)(?: [a-z'.-]+){0,2}\s*,\s*/, '').replace(/[,\s]+$/g, '').replace(/^[,\s]+/, '').replace(/\s+/g, ' '))
    .filter(Boolean);
  if (!clauses.length) return false;
  let asked = false;
  for (const c of clauses) {
    if (questionRes.some((re) => re.test(c))) { asked = true; continue; }
    if (!GENERIC_INERT_RES.some((re) => re.test(c))) return false;
  }
  return asked;
}
function copiesAnswerNamedSpecifics(copied, inboundText) {
  const answers = copied.some((t) => sentenceFamily(String(t)) || ACCOUNT_SUMMARY_RE.test(String(t)));
  return answers && (inboundNamesSpecifics(inboundText) || !inboundIsGenericStatusQuestion(inboundText));
}
// Codex round-74 P2: the candidates are the RECORDS, not only the lines that rendered - a disputed / unknown-status row in the window
// renders nothing yet may be the payment the customer means, and money still in flight (or unknown) or a cut window may be too. Each
// family's count is the larger of its rendered lines and its records; no billing => rendered lines only.
function recordFamilyCounts(billing) {
  if (!billing || typeof billing !== 'object') return {};
  const rows = Array.isArray(billing.recentPayments) ? billing.recentPayments.length : 0;
  const unseen = billing.recentPaymentsTruncated === true || billing.hasProcessingPayment !== false ? 1 : 0;
  return { payment: rows + unseen, invoice: Array.isArray(billing.invoiceStatuses) ? billing.invoiceStatuses.length : 0 };
}
function candidateFamilyCounts(texts, billing = null) {
  const rendered = familyCounts(texts);
  const records = recordFamilyCounts(billing);
  const out = {};
  for (const f of new Set([...Object.keys(rendered), ...Object.keys(records)])) {
    const n = Math.max(rendered[f] || 0, records[f] || 0);
    if (n) out[f] = n;
  }
  return out;
}
function copiesAmbiguousFamily(copied, snapshot) {
  const counts = snapshot?.family_counts && typeof snapshot.family_counts === 'object' ? snapshot.family_counts : {};
  return copied.some((t) => { const f = sentenceFamily(String(t)); return f != null && counts[f] !== 1; });
}

/**
 * What a decision persists (input_snapshot.payment_status_snapshot): the sentences its final reply copies, and whether the draft was
 * payment-scoped (the reply, the customer's message or the thread it was written from touches money). null when it is neither.
 */
const recentPayLinkField = (recentPayLink) => (recentPayLink?.verified === true ? { recent_pay_link: recentPayLink } : {});
function paymentStatusSnapshotFor({ customerId = null, sentences, reply, inboundText = null, scopeTexts = [], zelleInvoiceId = null, billing = null, recentPayLink }) {
  const copied = copiedSentences(reply, (sentences || []).map((s) => (typeof s === 'string' ? s : s.text)));
  // (a snapshot that copied a sentence is payment-scoped by that alone; `scoped` marks the draft that copied none)
  const scoped = !copied.length && isPaymentScoped({ reply, inboundText, scopeTexts });
  if (!copied.length && !scoped) return null;
  // a copied Zelle sentence is re-rendered at send for the SAME invoice (its live eligibility and the current recipient)
  const zelle = copied.some((t) => ZELLE_WORD_RE.test(t)) && zelleInvoiceId ? { invoice_id: String(zelleInvoiceId) } : null;
  // how many lines of each family the draft could have copied (the auto-send ambiguity hold reads it)
  const counts = copied.some((t) => sentenceFamily(t)) ? candidateFamilyCounts((sentences || []).map((s) => (typeof s === 'string' ? s : s.text)), billing) : null;
  return {
    customer_id: customerId ?? null, sentences: copied, ...(scoped ? { scoped: true } : {}), ...(zelle ? { zelle } : {}), ...(counts ? { family_counts: counts } : {}),
    ...recentPayLinkField(recentPayLink),
  };
}

module.exports = {
  isReceiptRow,
  withoutCompanyPolicyCopies,
  factsBlockHasVerifiedRecentPayLink,
  hasPriorPayLinkClaim,
  sentenceFamily,
  familyCounts,
  copiesOffTarget,
  remainderHasMoney,
  zelleSentences,
  paymentDayKey,
  isUnmodeledInvoice: unmodeledStatus,
  SECTION_HEADER,
  SECTION_NONE,
  SENTENCE_BULLET,
  SHAPES,
  MAX_REPLY_CHARS,
  renderPaymentStatusSentences,
  renderPaymentStatusLines,
  sentencesFromFactsBlock,
  hasOutstandingObligation,
  RESOLVED_PAYMENT_STATUSES,
  withoutSnapshotCopies,
  inboundIsGenericStatusQuestion,
  inboundIsGenericHowToPay,
  candidateFamilyCounts,
  canonText,
  copiedSentences,
  withoutCopies,
  assertsPaymentStatus,
  checkPaymentStatusReply,
  paymentStatusSnapshotFor,
  isPaymentScopedText,
  isPaymentScoped,
  autoSendScopeBlock,
  remainderIsInert,
  claimsPrepaidCount,
  claimsEstimateTerms,
  claimsCardFee,
  hasPercentFigure,
  estimateTermsCopyNotAlone,
  // every module regex, for the adversarial-input timing test
  REGEXES: { SETUP_FEE_ASK_RE, PREPAY_ASK_RE, PAID_STATUS_RE, CHECK_TENDER_RE, OTHER_TENDER_RE, PAY_WITH_RE, PAY_ON_RE, OTHER_FEE_RE, YEAR_AS_MONTHS_RE, OTHER_SPAN_RE, ONE_TIME_FEE_WORDS_RE, ONE_TIME_SERVICE_RE, TERMS_OTHER_ASK_RE, TERMS_PAST_ASK_RE, FEE_REMOVED_RE, TOTAL_ASK_RE, DEPOSIT_ASK_RE, WAIVE_WORD_RE, NO_FEE_RE, SETUP_NOUN_RE, SETUP_FREE_RE, PREPAY_TALK_RE, PREPAY_SAVING_RE, ESTIMATE_COUNT_RE, FEE_WAIVER_RE, PREPAID_COUNT_RE, COUNT_ASK_RE, COUNT_ANSWER_RE, BARE_PERCENT_RE, CARD_FEE_CLAIM_RE, CARD_FEE_QUESTION_RE, FEE_FREE_METHODS_QUESTION_RE, ZELLE_STATUS_QUESTION_RE, ZELLE_POLICY_INTENT_RE, TOPIC_RE, RECEIPT_SCOPE_RE, STATUS_RE, STATUS_WORDS_RE, PAYMENT_THING_RE, HOW_TO_PAY_RE, INTERROGATIVE_START_RE, GREETING_RE, CLAUSE_BREAK_RE, MODIFIER_FRAGMENT_RE, META_FRAME_RE, OWN_SENTENCE_START_RE, SENTENCE_GAP_RE, INERT_CLAUSE_BREAK_RE, ...SHAPES },
};
