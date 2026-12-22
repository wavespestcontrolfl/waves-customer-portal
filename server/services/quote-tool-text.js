/**
 * The website quote tool's text (owner 2026-12-21 "build quote text";
 * GATE_QUOTE_TOOL_TEXT_SINCE, dark). Same words as before, no price in it
 * (owner 2026-12-22: "no, the quote tool shiudnt show price").
 *
 * It is for people who saw the price and left (owner 2026-12-21): the run only
 * writes a waiting row, and 10 minutes after the last price the minute job sends
 * the text, unless quote-text-stops.js finds a reason not to.
 */

const db = require('../models/db');
const logger = require('./logger');
const { claimSettlement } = require('./lead-auto-reply');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { gsmSafeName } = require('./messaging/gsm-normalize');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { quoteTextStop } = require('./quote-text-stops');
const { lockCustomerComms, lockSmsPhone } = require('../utils/customer-comms-lock');
const { takeQuoteDeliveryClaim, releaseQuoteDeliveryClaim } = require('./quote-delivery-claim');

const TEMPLATE = 'quote_wizard_booking_invite';
const TEXTS = 'quote_wizard_texts';
const MINUTE = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE;
// Time to book on the page itself (our pick; the owner asked for the checks).
const WAIT_MS = 10 * MINUTE;
// After an outage a text this late would read as a mistake.
const TOO_LATE_MS = 2 * 60 * MINUTE;

const last10 = (phone) => String(phone).replace(/\D/g, '').slice(-10);

function renderWizardText({ firstName, serviceLabel, link, leadId }, opts) {
  const context = { workflow: 'public_quote', entity_type: 'lead', entity_id: leadId };
  return renderSmsTemplate(TEMPLATE, { first_name: firstName, service_label: serviceLabel, booking_url: link }, context, opts);
}

// The wait: one row per phone, so a phone has one quote text pending at most.
// Every new price starts the 10 minutes again. Kept as it is: a quote whose text
// was already decided, either way, and a phone texted in the last 24 hours
// ('sending' = nobody knows whether it went, so it counts as texted; a booking
// start can replace it, so that counts too).
async function queueWizardText({ to, leadId, estimateId, serviceLabel, link, published }, conn = db, now = new Date()) {
  const details = JSON.stringify({ serviceLabel, link, published });
  const dueAt = new Date(now.getTime() + WAIT_MS);
  const { rows } = await conn.raw(
    `INSERT INTO ${TEXTS} AS t (phone_digits, to_phone, lead_id, estimate_id, details, due_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (phone_digits) DO UPDATE SET to_phone = EXCLUDED.to_phone, lead_id = EXCLUDED.lead_id,
       estimate_id = EXCLUDED.estimate_id, details = EXCLUDED.details, due_at = EXCLUDED.due_at,
       outcome = NULL, decided_at = NULL, twilio_sid = NULL
     WHERE t.outcome IS NULL OR (t.estimate_id <> EXCLUDED.estimate_id
       AND (t.outcome NOT IN ('sending', 'sent', 'checkout_started') OR t.decided_at < ?))
     RETURNING phone_digits`,
    [last10(to), to, leadId, estimateId, details, dueAt, new Date(now.getTime() - DAY_MS)],
  );
  if (rows.length) return true;
  // The same quote priced again while its text is on the way out: as in waitAgain.
  await conn(TEXTS).where({ phone_digits: last10(to), estimate_id: estimateId, outcome: 'sending' })
    .update({ lead_id: leadId, details, due_at: dueAt });
  return false;
}

// The price must be from after the switch: a row left from an earlier time it was on
// never goes out and never waits again (no backlog).
const sinceSwitch = (query, since) => query.where('due_at', '>=', new Date(since.getTime() + WAIT_MS));

// A later price with no link of its own (the first quote stands): they are still
// here, so the wait starts again. A row already on its way out ('sending') moves too:
// its last check sees that, stops, and the row waits again (settleOne).
async function waitAgain(to, since, conn = db, now = new Date()) {
  await sinceSwitch(conn(TEXTS).where({ phone_digits: last10(to) }), since)
    .where((q) => q.whereNull('outcome').orWhere({ outcome: 'sending' })).update({ due_at: new Date(now.getTime() + WAIT_MS) });
}

// The run ended with nothing to book online: a price only the office can give, or this
// quote itself lost its link. The waiting text would promise what is no longer there.
async function dropWaiting(to, conn = db) {
  const mine = () => conn(TEXTS).where({ phone_digits: last10(to) });
  await mine().whereNull('outcome').del();
  // On its way out: a time before every switch, so it stops and never comes due.
  await mine().where({ outcome: 'sending' }).update({ due_at: new Date(0) });
}

// They started to book a one-time visit: the booking page keeps no record of that
// itself (booking.js /capture-intent, whose body this takes). This quote's text never goes. Never throws.
async function bookingStarted({ new_customer: contact, phone, pricing_estimate_id: estimateId, estimate_token: estimateToken }) {
  try {
    // Also a row on its way out: the last check sees it is no longer 'sending'.
    // Their quote's text too when they book with another phone (its signed link proves the quote).
    const { verifyEstimateHandoffToken } = require('../utils/estimate-handoff-token');
    const theirs = (q) => (verifyEstimateHandoffToken(estimateId, estimateToken) ? q.orWhere({ estimate_id: estimateId }) : q);
    await db(TEXTS).where((q) => theirs(q.where({ phone_digits: last10(contact?.phone || phone) })))
      .where((q) => q.whereNull('outcome').orWhere({ outcome: 'sending' }))
      .update({ outcome: 'checkout_started', decided_at: new Date() });
  } catch (err) {
    logger.warn(`[quote-tool-text] booking start not recorded: ${err.code || err.name || 'error'}`);
  }
}

// Held through the last check and the provider call, in the shared order
// (customer-comms-lock.js): a STOP or a corrected phone lands before the check, which
// sees it, or after the text. A row someone is changing now = no text (never a wait
// while others are held).
const lockedHandoff = (row) => (dispatch) => db.transaction(async (trx) => {
  // This row first: a new price or a booking start waits for the text, or is seen by the check.
  await trx(TEXTS).where({ phone_digits: row.phone_digits }).forUpdate().noWait().first('phone_digits');
  const { customer_id: customerId } = await trx('estimates').where({ id: row.estimate_id }).first('customer_id') || {};
  if (customerId) await lockCustomerComms(trx, customerId);
  await lockSmsPhone(trx, row.to_phone);
  for (const [table, id] of [['customers', customerId], ['leads', row.lead_id], ['estimates', row.estimate_id]]) {
    if (id) await trx(table).where({ id }).forNoKeyUpdate().noWait().first('id');
  }
  return dispatch(trx);
});

async function deliver({ to, body, leadId, providerPreSendCheck, withSmsHandoff }) {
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
    ...(providerPreSendCheck ? { providerPreSendCheck, withSmsHandoff } : {}),
    metadata: { original_message_type: 'auto_reply' },
  });
}

// null = clear to send. A check that fails is a stop.
const stopFor = (conn, row) => quoteTextStop(conn, {
  estimateId: row.estimate_id, leadId: row.lead_id, phoneDigits: row.phone_digits, openStatuses: row.details.published ? ['sent', 'viewed'] : ['draft'],
}).catch((err) => {
  logger.warn(`[quote-tool-text] stop check failed, no text: ${err.code || err.name || 'error'}`);
  return 'check_failed';
});

// A quote run that ended after this row was claimed moved its time; a booking start decided it.
async function ranAgain(conn, row) {
  const now = await conn(TEXTS).where({ phone_digits: row.phone_digits }).first('due_at', 'outcome');
  if (now && now.outcome !== 'sending') return now.outcome;
  return new Date(now?.due_at || 0).getTime() === new Date(row.due_at).getTime() ? null : 'newer_run';
}

// Sends one claimed row's text. Returns its outcome; 'sending' = not known.
async function sendClaimed(row) {
  const stop = await stopFor(db, row);
  if (stop) return { outcome: stop };
  // Held across the last check and the provider call, as the quote run holds it:
  // the quote cannot be withdrawn while its link is on the way out.
  const token = await takeQuoteDeliveryClaim(row.estimate_id).catch((err) => {
    logger.warn(`[quote-tool-text] delivery claim not taken, no text: ${err.code || err.name || 'error'}`);
    return null;
  });
  if (!token) return { outcome: 'link_unavailable' };
  try {
    return await sendUnderClaim(row);
  } finally {
    await releaseQuoteDeliveryClaim(row.estimate_id, token);
  }
}

async function sendUnderClaim(row) {
  const { serviceLabel, link, published } = row.details;
  const lead = await db('leads').where({ id: row.lead_id }).first('first_name');
  const url = published
    ? await require('./short-url').shortenOrPassthrough(link, { kind: 'estimate', entityType: 'estimates', entityId: row.estimate_id })
    : link;
  const body = await renderWizardText({ firstName: gsmSafeName(lead?.first_name), serviceLabel, link: url, leadId: row.lead_id }, { noVariants: true });
  if (!body) return { outcome: 'template_off' };
  // Asked again by the sender, right before the provider call.
  let late = null;
  const providerPreSendCheck = async ({ dbi } = {}) => {
    late = await ranAgain(dbi || db, row) || await stopFor(dbi || db, row);
    return late ? { ok: false, code: late.toUpperCase(), reason: `Quote text stopped: ${late}` } : { ok: true };
  };
  const result = await deliver({ to: row.to_phone, body, leadId: row.lead_id, providerPreSendCheck, withSmsHandoff: lockedHandoff(row) })
    .catch((err) => err?.providerOutcome || null);
  const settle = claimSettlement(result);
  if (settle.release) logger.warn(`[quote-tool-text] not sent for lead ${row.lead_id}: ${result.code || result.reason || 'unknown'}`);
  if (settle.confirm && published) {
    await require('./website-quote-publication').recordWebsiteLinkTexted(row.estimate_id, { result, url })
      .catch((err) => logger.warn(`[quote-tool-text] link receipt not recorded: ${err.code || err.name || 'error'}`));
  }
  if (settle.confirm) return { outcome: 'sent', twilio_sid: settle.confirm };
  return { outcome: settle.release ? late || 'not_sent' : 'sending' };
}

// Waiting texts whose ten minutes are over.
const dueRows = (now, since) => sinceSwitch(db(TEXTS).whereNull('outcome').where('due_at', '<=', now), since);

async function settleOne({ phone_digits: phoneDigits }, now, since) {
  // Committed before the checks and the send: a crash loses a text, never doubles
  // one. A person who priced again since the read has a later due_at: not taken.
  const [row] = await dueRows(now, since).where({ phone_digits: phoneDigits })
    .update({ outcome: 'sending', decided_at: now }).returning('*');
  if (!row) return 'waiting';
  const tooLate = now.getTime() - new Date(row.due_at).getTime() > TOO_LATE_MS;
  const settled = tooLate ? { outcome: 'too_late' } : await sendClaimed(row);
  // Surely not sent, and a quote run ended meanwhile: that run's time counts, so it waits again.
  const superseded = !['sent', 'sending'].includes(settled.outcome) && await ranAgain(db, row);
  await db(TEXTS).where({ phone_digits: phoneDigits, estimate_id: row.estimate_id, outcome: 'sending' })
    .update(superseded ? { outcome: null, decided_at: null } : settled);
  return settled.outcome;
}

/** The minute job (a step of runLeadCallbackTick). Off = no read, no text. */
async function processWizardTexts(now = new Date()) {
  const counts = {};
  const since = require('../config/feature-gates').quoteToolTextSinceDate?.();
  if (!since) return counts;
  const rows = await dueRows(now, since).orderBy('due_at').limit(50).select('phone_digits');
  for (const row of rows) {
    const outcome = await settleOne(row, now, since).catch((err) => {
      logger.error(`[quote-tool-text] text failed: ${err.code || err.name || 'error'}`);
      return 'failed';
    });
    counts[outcome] = (counts[outcome] || 0) + 1;
  }
  if (rows.length) logger.info(`[quote-tool-text] ${JSON.stringify(counts)}`);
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
 * A quote run ended for this phone. `link` is null when it has no link to give;
 * `estimateId`: the quote this run wrote, null when an earlier one stands;
 * `quoteRequired`: no price, the office gives it; `published`: the link is this run's
 * own quote page. Never throws: a text must not fail the quote.
 */
async function wizardPriceShown(run) {
  try {
    const since = require('../config/feature-gates').quoteToolTextSinceDate?.();
    if (!since) {
      if (run.link) await sendReadyText(run);
    } else if (run.link && run.estimateId) await queueWizardText(run);
    else if (run.quoteRequired || run.estimateId) await dropWaiting(run.to);
    else await waitAgain(run.to, since);
  } catch (err) {
    logger.error(`[public-quote] Quote text failed for lead ${run.leadId}: ${err.code || err.name || 'error'}`);
  }
}

module.exports = { queueWizardText, waitAgain, bookingStarted, processWizardTexts, wizardPriceShown };
