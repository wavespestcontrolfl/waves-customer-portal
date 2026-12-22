/**
 * The first text to a new person who sent a website quote form (owner 2026-12-21
 * "build quote text"; GATE_FORM_FIRST_TEXT_SINCE, dark).
 *
 * Today everyone gets "Reply CALL ... or TEXT" at once. With the switch on the
 * form writes one waiting row, and a minute later the job below picks ONE of:
 *   - the quote tool already gave them a quote: no form text;
 *   - our estimate will be sent by itself: wait for it, that text has the price
 *     and the link (autoSendArgs);
 *   - one detail is missing: ask for it;
 *   - staff have to price it: say so.
 * Every text goes through sendLeadAutoReplyOnce: one automated first text per
 * person, ever, and only while nobody has texted, called or booked since.
 */

const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const gates = require('../config/feature-gates');
const { normalizeRecipient } = require('./messaging/send-customer-message');
const { sendLeadAutoReplyOnce, claimLeadFirstTouch, clearServiceMenuIntakeState } = require('./lead-auto-reply');

const TABLE = 'form_first_texts';
const MINUTE = 60 * 1000;
// The form's own property lookup and AI read finish in about this time.
const SETTLE_MS = 75 * 1000;
// A quiz that goes on to the price page: time to finish it there.
const PRICE_PAGE_MS = 10 * MINUTE;
// The auto-send runs every 5 minutes; past this it is not coming.
const AUTO_SEND_GRACE_MS = 10 * MINUTE;
// A text this late would read as a mistake.
const TOO_LATE_MS = 2 * 60 * MINUTE;
const QUOTE_LIFE_MS = 14 * 24 * 60 * MINUTE;

/** Is the minute job, not the CALL or TEXT text, the one that answers forms? */
function formFirstTextOn() {
  return Boolean(gates.formFirstTextSinceDate?.()) && !require('./lead-response-agent').isLeadAgentConfigured();
}

/** The form's hand-over: today's text at once, or (switch on) one waiting row. */
async function sendOrQueueFormText({ customer, phoneFormatted, firstName, location, leadSource, leadReceivedAt, continuesToPrice }) {
  if (!formFirstTextOn()) return sendLeadAutoReplyOnce({ customer, phoneFormatted, firstName, location, leadSource });
  return db(TABLE).insert({
    customer_id: customer.id,
    location_id: location.id,
    lead_source: String(leadSource.source || '').slice(0, 64),
    received_at: leadReceivedAt,
    due_at: new Date(leadReceivedAt.getTime() + (continuesToPrice ? PRICE_PAGE_MS : SETTLE_MS)),
  });
}

// The quote tool's quote for this phone, or its text with an older booking link.
async function hasQuoteToolQuote(conn, phone, now) {
  const since = new Date(now.getTime() - QUOTE_LIFE_MS);
  const quote = await conn('estimates')
    .where({ source: 'quote_wizard' }).whereNull('archived_at').whereNotIn('status', ['draft', 'declined', 'expired'])
    .where('created_at', '>=', since)
    .whereRaw("RIGHT(regexp_replace(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [phone.slice(-10)])
    .first('id');
  if (quote || await conn('quote_wizard_texts').where({ phone_digits: phone.slice(-10) }).where('created_at', '>=', since).whereNull('outcome').first('due_at')) return true;
  const text = await conn('messaging_audit_log')
    .where({ entry_point: 'public_quote_booking_sms', to_hash: crypto.createHash('sha256').update(phone, 'utf8').digest('hex') })
    .where('sent_at', '>=', since)
    .whereRaw("provider_message_id ~ '^(SM|MM)'")
    .first('id');
  return Boolean(text);
}

// Will the auto-send job send this estimate by itself? Asked with its own rule,
// as if its delay were over.
function autoSendIsComing(estimate, now) {
  if (estimate.status === 'sending') return true;
  if (!gates.isEnabled('leadEstimateAutomation') || !gates.isEnabled('leadEstimateAutoSend')) return false;
  const { leadEstimateAutoSendConfigFromEnv, leadEstimateAutoSendEligibility } = require('./lead-estimate-auto-send');
  const config = leadEstimateAutoSendConfigFromEnv();
  const sendAt = new Date(new Date(estimate.created_at).getTime() + config.delayMinutes * MINUTE);
  return now.getTime() < sendAt.getTime() + AUTO_SEND_GRACE_MS
    && leadEstimateAutoSendEligibility(estimate, { ...config, now: sendAt }).eligible;
}

/** What this form gets now: 'wait', a reason for no text, or a text to send. */
async function decide(conn, row, phone, now) {
  if (now.getTime() - new Date(row.received_at).getTime() > TOO_LATE_MS) return 'too_late';
  if (await hasQuoteToolQuote(conn, phone, now)) return 'quote_tool';
  const booked = await conn('scheduled_services').where({ customer_id: row.customer_id })
    .where('created_at', '>=', row.received_at).whereNot({ status: 'cancelled' }).first('id');
  if (booked) return 'booked';
  const estimate = await conn('estimates')
    .where({ customer_id: row.customer_id, source: 'lead_webhook' }).where('created_at', '>=', row.received_at)
    .orderBy('created_at', 'desc').first();
  if (!estimate) return 'text_staff';
  if (estimate.archived_at || !['draft', 'sending'].includes(estimate.status)) return 'estimate_sent';
  if (autoSendIsComing(estimate, now)) return 'wait';
  const missing = estimate.estimate_data?.automation?.leadEstimateAutomation?.missing || [];
  if (missing.includes('specific_service')) return 'text_service';
  return missing.includes('street_address') ? 'text_address' : 'text_staff';
}

// The person's reply goes to the step that reads it: an address, a service, or
// (staff text, or no text) the normal inbox.
async function setReplyStep(conn, row, outcome) {
  if (outcome === 'text_service') return;
  if (outcome !== 'text_address') {
    await clearServiceMenuIntakeState(row.customer_id, conn);
    return;
  }
  const lead = await conn('leads').where({ customer_id: row.customer_id }).whereNull('deleted_at')
    .orderBy('created_at', 'desc').first('service_interest');
  await conn('customers').where({ id: row.customer_id, lead_intake_status: 'awaiting_service' })
    .update({ lead_intake_status: 'awaiting_address', lead_service_interest: String(lead?.service_interest || '').slice(0, 32) });
}

async function settleOne(row, now) {
  const customer = await db('customers').where({ id: row.customer_id }).whereNull('deleted_at').first('id', 'phone', 'first_name');
  const phone = normalizeRecipient(customer?.phone);
  const outcome = phone ? await decide(db, row, phone, now) : 'no_phone';
  if (outcome === 'wait') return outcome;
  // Decided before the send: a crash in between loses a text, never doubles one.
  const won = await db(TABLE).where({ id: row.id }).whereNull('outcome').update({ outcome, decided_at: now });
  if (!won) return 'taken';
  if (customer) await setReplyStep(db, row, outcome);
  // Our estimate was this person's first text: a later form gets no other one.
  if (outcome === 'estimate_sent') await claimLeadFirstTouch(phone, customer.id);
  if (!outcome.startsWith('text_')) return outcome;
  await sendLeadAutoReplyOnce({
    customer, phoneFormatted: phone, firstName: customer.first_name,
    location: { id: row.location_id }, leadSource: { source: row.lead_source },
    revalidateRecipient: true, leadReceivedAt: row.received_at,
    templateKey: outcome.replace('text_', 'form_first_text_'),
  });
  return outcome;
}

/** The minute job (a step of runLeadCallbackTick). Off = no read, no text. */
async function processFormFirstTexts(now = new Date()) {
  const counts = {};
  if (!formFirstTextOn()) return counts;
  const rows = await db(TABLE).whereNull('outcome').where('due_at', '<=', now).orderBy('due_at').limit(50);
  for (const row of rows) {
    const outcome = await settleOne(row, now).catch((err) => {
      logger.error(`[form-first-text] row ${row.id} failed: ${err.code || err.name || 'error'}`);
      return 'failed';
    });
    counts[outcome] = (counts[outcome] || 0) + 1;
  }
  if (rows.length) logger.info(`[form-first-text] ${JSON.stringify(counts)}`);
  return counts;
}

/**
 * The price an auto-sent form estimate's text says, as the quote page this send
 * freezes will show it; null = the plain "your estimate is ready" text.
 */
async function quotePriceText(estimate) {
  try {
    const { textPriceOf, priceWords } = require('./wizard-price-text');
    const { sendSnapshot } = await require('../routes/admin-estimates').buildEstimateSendSnapshot(estimate, undefined, { delivered: false });
    const price = textPriceOf(sendSnapshot.pricingBundle, estimate);
    return price && { service: price.service, price: priceWords(price) };
  } catch (err) {
    logger.warn(`[form-first-text] no price for estimate ${estimate.id}: ${err.code || err.name || 'error'}`);
    return null;
  }
}

/**
 * How the auto-send job sends one claimed form estimate: [method, options].
 * A person who booked, paid or is in touch with us gets no text (the quote
 * tool's own stops, owner 2026-12-21), nor when that check fails; the email goes
 * as it does today. Switch off, or a form from before it: unchanged.
 */
async function autoSendArgs(estimate, method, options) {
  const since = gates.formFirstTextSinceDate?.();
  if (!since || new Date(estimate.created_at) < since || method === 'email') return [method, options];
  const stop = await require('./quote-text-stops').quoteTextStop(db, {
    estimateId: estimate.id, phoneDigits: String(estimate.customer_phone || '').replace(/\D/g, '').slice(-10), openStatuses: ['sending'],
  }).catch(() => 'check_failed');
  if (!stop) return [method, { ...options, priceText: await quotePriceText(estimate) }];
  logger.info(`[form-first-text] estimate ${estimate.id} goes by email only: ${stop}`);
  return ['email', options];
}

module.exports = { formFirstTextOn, sendOrQueueFormText, processFormFirstTexts, autoSendArgs };
