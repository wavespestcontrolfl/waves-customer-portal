/**
 * The website quote tool's text, with the price in it (owner 2026-12-21
 * "build quote text"; GATE_WIZARD_PRICE_TEXT_SINCE, dark).
 *
 * The number is the one the quote page leads with: read from the snapshot this
 * run just froze for the page, by the page's own per-visit function, never
 * worked out again here. Any doubt gives no number, and the person gets the
 * existing "your quote is ready" text (quote_wizard_booking_invite).
 *
 * It is for people who saw the price and left (owner 2026-12-21): the run only
 * writes a waiting row, and 10 minutes after the last price the minute job sends
 * the text, unless quote-text-stops.js finds a reason not to.
 */

const { isDeepStrictEqual } = require('node:util');
const db = require('../models/db');
const logger = require('./logger');
const { openingEntryForService, displayedPerApplication, moneyCents } = require('./estimate-pricing-bundle-utils');
const { claimSettlement } = require('./lead-auto-reply');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { gsmSafeName } = require('./messaging/gsm-normalize');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { quoteTextStop } = require('./quote-text-stops');

const PRICE_TEMPLATE = 'quote_wizard_price_link';
const READY_TEMPLATE = 'quote_wizard_booking_invite';
const TEXTS = 'quote_wizard_texts';
const MINUTE = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE;
// Time to book on the page itself (our pick; the owner asked for the checks).
const WAIT_MS = 10 * MINUTE;
// After an outage a text this late would read as a mistake.
const TOO_LATE_MS = 2 * 60 * MINUTE;
// Home services the page sells by the visit, as the text names them.
const SERVICE_WORDS = {
  pest_control: 'pest control',
  lawn_care: 'lawn care',
  mosquito: 'mosquito control',
  tree_shrub: 'tree and shrub care',
};

const last10 = (phone) => String(phone).replace(/\D/g, '').slice(-10);
const dollars = (amount) => (Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`);

// A one-time pest request priced both ways opens on its one-time price.
function opensOnOneTime(row) {
  const data = typeof row.estimate_data === 'string' ? JSON.parse(row.estimate_data) : row.estimate_data;
  return data?.initialServiceMode === 'one_time';
}

/**
 * { service, amount, setupFee } as the quote page shows them, or null for no
 * number: several services, a one-time or commercial quote, a range, a page that
 * opens on the one-time price or on another plan than the one quoted, or a first-visit cost the text
 * could not name (anything but the setup fee).
 */
function textPriceOf(bundle, row) {
  const services = Array.isArray(bundle?.services) ? bundle.services : [];
  const service = services.length === 1 ? SERVICE_WORDS[services[0].key] : null;
  if (!service || bundle.quoteRequired || Number(row.onetime_total) > 0 || opensOnOneTime(row)) return null;
  const entry = openingEntryForService(bundle, services[0].key);
  const perVisit = displayedPerApplication(entry);
  if (!perVisit || moneyCents(entry.annual) !== moneyCents(row.annual_total)) return null;
  const setupFee = bundle.setupFee ? Number(bundle.setupFee.amount) : 0;
  const otherFees = (bundle.firstVisitFees || []).filter((fee) => fee.service !== 'waveguard_setup');
  if (!Number.isFinite(setupFee) || otherFees.length) return null;
  return { service, amount: perVisit.amount, setupFee };
}

function priceWords({ amount, setupFee }) {
  return `${dollars(amount)} per application${setupFee > 0 ? ` plus a one-time ${dollars(setupFee)} setup fee` : ''}`;
}

async function renderWizardText({ firstName, serviceLabel, price, link, leadId }, opts) {
  const context = { workflow: 'public_quote', entity_type: 'lead', entity_id: leadId };
  const render = (key, vars) => renderSmsTemplate(key, { first_name: firstName, ...vars }, context, opts);
  const priced = price && await render(PRICE_TEMPLATE, { service: price.service, price: priceWords(price), quote_url: link });
  return priced || render(READY_TEMPLATE, { service_label: serviceLabel, booking_url: link });
}

// The wait: one row per phone, so a phone has one quote text pending at most.
// Every new price starts the 10 minutes again. Kept as it is: a quote whose text
// was already decided, either way, and a phone texted in the last 24 hours
// ('sending' = nobody knows whether it went, so it counts as texted).
async function queueWizardText({ to, leadId, estimateId, serviceLabel, price, link, published }, conn = db, now = new Date()) {
  const { rows } = await conn.raw(
    `INSERT INTO ${TEXTS} AS t (phone_digits, to_phone, lead_id, estimate_id, details, due_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (phone_digits) DO UPDATE SET to_phone = EXCLUDED.to_phone, lead_id = EXCLUDED.lead_id,
       estimate_id = EXCLUDED.estimate_id, details = EXCLUDED.details, due_at = EXCLUDED.due_at,
       outcome = NULL, decided_at = NULL, twilio_sid = NULL
     WHERE t.outcome IS NULL OR (t.estimate_id <> EXCLUDED.estimate_id
       AND (t.outcome NOT IN ('sending', 'sent') OR t.decided_at < ?))
     RETURNING phone_digits`,
    [last10(to), to, leadId, estimateId, JSON.stringify({ serviceLabel, price, link, published }),
      new Date(now.getTime() + WAIT_MS), new Date(now.getTime() - DAY_MS)],
  );
  return rows.length > 0;
}

// A later price with no link of its own (the first quote stands): they are still
// here, so the wait starts again, and the text no longer names the first price.
async function waitAgain(to, conn = db, now = new Date()) {
  await conn(TEXTS).where({ phone_digits: last10(to) }).whereNull('outcome').update({
    due_at: new Date(now.getTime() + WAIT_MS), details: conn.raw("jsonb_set(details, '{price}', 'null'::jsonb)"),
  });
}

async function deliver({ to, body, leadId, providerPreSendCheck }) {
  // No quiet-hours requeue: public_quote_booking_sms is a customer-action entry
  // point (owner rulings 2026-08-29, 2026-11-02: a quote request is answered at
  // any hour), so QUIET_HOURS_HOLD cannot surface here.
  return sendCustomerMessage({
    to,
    body,
    channel: 'sms',
    audience: 'lead',
    purpose: 'conversational',
    leadId,
    identityTrustLevel: 'phone_provided_unverified',
    entryPoint: 'public_quote_booking_sms',
    ...(providerPreSendCheck ? { providerPreSendCheck } : {}),
    metadata: { original_message_type: 'auto_reply' },
  });
}

// The customer can change the quote on its page while the text waits. The number
// goes only while the page still leads with it.
async function stillThePrice(conn, { estimate_id: id, details: { price } }) {
  const quote = await conn('estimates').where({ id }).first('annual_total', 'onetime_total', 'estimate_data');
  return isDeepStrictEqual(textPriceOf(quote?.estimate_data?.sendSnapshot?.pricingBundle, quote), price);
}

// null = clear to send. A check that fails is a stop.
const stopFor = (conn, row) => quoteTextStop(conn, {
  estimateId: row.estimate_id, phoneDigits: row.phone_digits, openStatuses: row.details.published ? ['sent', 'viewed'] : ['draft'],
}).catch((err) => {
  logger.warn(`[wizard-price-text] stop check failed, no text: ${err.code || err.name || 'error'}`);
  return 'check_failed';
});

// Sends one claimed row's text. Returns its outcome; 'sending' = not known.
async function sendClaimed(row) {
  const { serviceLabel, link, published } = row.details;
  const stop = await stopFor(db, row);
  if (stop) return { outcome: stop };
  const price = row.details.price && await stillThePrice(db, row) ? row.details.price : null;
  const lead = await db('leads').where({ id: row.lead_id }).first('first_name');
  const url = published
    ? await require('./short-url').shortenOrPassthrough(link, { kind: 'estimate', entityType: 'estimates', entityId: row.estimate_id })
    : link;
  const body = await renderWizardText({ firstName: gsmSafeName(lead?.first_name), serviceLabel, price, link: url, leadId: row.lead_id }, { noVariants: true });
  if (!body) return { outcome: 'template_off' };
  // Asked again by the sender, right before the provider call.
  const providerPreSendCheck = async ({ dbi } = {}) => {
    const late = await stopFor(dbi || db, row)
      || (price && !(await stillThePrice(dbi || db, row)) ? 'price_changed' : null);
    return late ? { ok: false, code: late.toUpperCase(), reason: `Quote text stopped: ${late}` } : { ok: true };
  };
  const result = await deliver({ to: row.to_phone, body, leadId: row.lead_id, providerPreSendCheck })
    .catch((err) => err?.providerOutcome || null);
  const settle = claimSettlement(result);
  if (settle.release) logger.warn(`[wizard-price-text] not sent for lead ${row.lead_id}: ${result.code || result.reason || 'unknown'}`);
  if (settle.confirm && published) {
    await require('./website-quote-publication').recordWebsiteLinkTexted(row.estimate_id, { result, url })
      .catch((err) => logger.warn(`[wizard-price-text] link receipt not recorded: ${err.code || err.name || 'error'}`));
  }
  if (settle.confirm) return { outcome: 'sent', twilio_sid: settle.confirm };
  return { outcome: settle.release ? 'not_sent' : 'sending' };
}

async function settleOne({ phone_digits: phoneDigits }, now) {
  // Committed before the checks and the send: a crash loses a text, never doubles
  // one. A person who priced again since the read has a later due_at: not taken.
  const [row] = await db(TEXTS).where({ phone_digits: phoneDigits }).whereNull('outcome').where('due_at', '<=', now)
    .update({ outcome: 'sending', decided_at: now }).returning('*');
  if (!row) return 'waiting';
  const tooLate = now.getTime() - new Date(row.due_at).getTime() > TOO_LATE_MS;
  const settled = tooLate ? { outcome: 'too_late' } : await sendClaimed(row);
  await db(TEXTS).where({ phone_digits: phoneDigits, estimate_id: row.estimate_id, outcome: 'sending' }).update(settled);
  return settled.outcome;
}

/** The minute job (a step of runLeadCallbackTick). Off = no read, no text. */
async function processWizardTexts(now = new Date()) {
  const counts = {};
  if (!require('../config/feature-gates').wizardPriceTextSinceDate?.()) return counts;
  const rows = await db(TEXTS).whereNull('outcome').where('due_at', '<=', now).orderBy('due_at').limit(50).select('phone_digits');
  for (const row of rows) {
    const outcome = await settleOne(row, now).catch((err) => {
      logger.error(`[wizard-price-text] text failed: ${err.code || err.name || 'error'}`);
      return 'failed';
    });
    counts[outcome] = (counts[outcome] || 0) + 1;
  }
  if (rows.length) logger.info(`[wizard-price-text] ${JSON.stringify(counts)}`);
  return counts;
}

// The text with the switch off, at once, as before 2026-12-21.
async function sendReadyText({ to, link, leadId, estimateId, firstName, serviceLabel, published }) {
  const body = await renderWizardText({ firstName, serviceLabel, link, leadId });
  const result = body ? await deliver({ to, body, leadId }) : { sent: false, code: 'TEMPLATE_OFF' };
  if (!result.sent) {
    logger.warn(`[public-quote] Quote text not sent for lead ${leadId}: ${result.code || result.reason || 'unknown'}`);
    return;
  }
  logger.info(`[public-quote] Quote text sent for lead ${leadId}`);
  if (published) await require('./website-quote-publication').recordWebsiteLinkTexted(estimateId, { result, url: link });
}

/**
 * The quote tool showed this person a price. `link` is null when this run has no
 * link to give; `published`: the link is this run's own quote page. Never throws:
 * a text must not fail the quote.
 */
async function wizardPriceShown(run) {
  try {
    if (!require('../config/feature-gates').wizardPriceTextSinceDate?.()) {
      if (run.link) await sendReadyText(run);
    } else if (run.link && run.estimateId) await queueWizardText(run);
    else await waitAgain(run.to);
  } catch (err) {
    logger.error(`[public-quote] Quote text failed for lead ${run.leadId}: ${err.code || err.name || 'error'}`);
  }
}

module.exports = { textPriceOf, priceWords, queueWizardText, waitAgain, processWizardTexts, wizardPriceShown };
