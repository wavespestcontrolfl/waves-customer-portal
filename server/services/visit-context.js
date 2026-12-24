/**
 * Why we are here, and what is still open with the customer, for the technician's stop brief (owner 2026-12-23: a short
 * call summary may show, with no prices and no codes; no transcript and no quote).
 *
 * Read-only, no model call: every word is already stored.
 *   why      the summary of the call that booked this visit, else of the newest call since the last completed service, else
 *            what the customer's lead asked for. At most two sentences.
 *   we_owe   open promises Waves made on a call, text or email (visit-loops-facts.js, each channel under its own gate).
 *   waiting  what the customer asked for by text or email that is still open.
 *
 * A sentence about money, a complaint or a claim, a link, a run of 3+ digits or a stored access code is left out. Emails give
 * only their open promises and requests. Every source fails on its own and logs an error code, never the customer's words.
 */
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');

const MAX_WHY_CHARS = 280;
const MAX_WHY_SENTENCES = 2;
const CALL_COLUMNS = ['direction', 'call_outcome', 'call_summary', 'created_at', 'ai_extraction', 'processing_status', 'ai_extraction_enriched', 'v2_extraction_status'];

async function safely(name, fallback, read) {
  try {
    return await read();
  } catch (err) {
    logger.warn(`[visit-context] ${name} unreadable: ${err?.code || err?.name || 'Error'}`);
    return fallback;
  }
}

// The same screens as "Customer asked". `[redacted]` marks a code the call reader already masked.
function mayShow(text, codes) {
  return !text.includes('[redacted]')
    && require('./visit-customer-asked').moneyFree(text)
    && require('./tech-visit-texts').screenBodyForTechnician(text, { codes }) === 'ok'
    && !require('./reservice-office-only').officeOnlyReason(text);
}

// The first sentences that may show, whole. What is kept is screened again as one text.
function shortSummary(value, codes) {
  const { redactAccessCodes } = require('./context-aggregator');
  const sentences = redactAccessCodes(value).replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/);
  let out = '';
  for (const sentence of sentences.filter((s) => s && mayShow(s, codes)).slice(0, MAX_WHY_SENTENCES)) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (next.length > MAX_WHY_CHARS) break;
    out = next;
  }
  return out && mayShow(out, codes) ? out : null;
}

async function bookingCall(svc, dbh) {
  if (!svc.source_call_log_id) return [];
  const row = await dbh('call_log').where({ id: svc.source_call_log_id, customer_id: svc.customer_id }).first(...CALL_COLUMNS);
  const wrong = !row || ['wrong_number', 'spam'].includes(row.call_outcome) || require('./context-aggregator').isExcludedCall(row);
  return wrong ? [] : [row];
}

const recentCalls = (svc) => require('./context-aggregator').getRecentCalls(svc.customer_id, { transcriptLimit: 0 });

function newestLead(svc, dbh) {
  return dbh('leads').where({ customer_id: svc.customer_id }).whereNull('deleted_at')
    .orderBy('created_at', 'desc').first('service_interest', 'transcript_summary', 'created_at');
}

// A recent call or a lead from before the day of the last completed service is left out: that service answered it. The call
// that booked this visit is about this visit, whatever was serviced in between (a repeat visit does not carry the link).
async function whyHere(svc, dbh, codes) {
  const say = (source, at, words) => {
    const text = at && shortSummary(words, codes);
    return text ? { source, at: new Date(at).toISOString(), text } : null;
  };
  const [booked] = await safely('booking call', [], () => bookingCall(svc, dbh));
  const booking = booked && say('call', booked.created_at, booked.call_summary);
  if (booking) return booking;
  const lastDay = await require('./tech-visit-texts').lastServiceDay(dbh, svc);
  const pick = (source, at, words) => (at && (!lastDay || etDateString(new Date(at)) >= lastDay) ? say(source, at, words) : null);
  const calls = await safely('calls', [], () => recentCalls(svc));
  const recent = calls.map((call) => pick('call', call.created_at, call.call_summary)).find(Boolean);
  if (recent) return recent;
  const lead = await safely('lead', null, () => newestLead(svc, dbh));
  return lead ? pick('lead', lead.created_at, lead.transcript_summary) || pick('lead', lead.created_at, lead.service_interest) : null;
}

async function openItems(svc, dbh, codes) {
  const { weOwe, customerWaiting } = await require('./visit-loops-facts').loadCommitments({ conn: dbh, customerId: svc.customer_id, now: new Date() });
  const shown = (rows) => rows.filter((row) => row.description && mayShow(row.description, codes))
    .map(({ description, since, source }) => ({ text: description, since, source }));
  return { we_owe: shown(weOwe), waiting: shown(customerWaiting) };
}

/**
 * @param {object} svc the visit's scheduled_services row
 * @returns {Promise<{ why: object|null, we_owe: object[], waiting: object[], account_wide: boolean } | null>}
 */
async function visitContextFacts(svc, dbh) {
  if (!svc?.customer_id) return null;
  // Codes that cannot be read cannot be screened for: nothing shows.
  const codes = await require('./tech-visit-texts').readStoredCodes(dbh, svc.customer_id);
  if (codes === false) return null;
  const [why, open, single] = await Promise.all([
    safely('why', null, () => whyHere(svc, dbh, codes)),
    safely('open items', { we_owe: [], waiting: [] }, () => openItems(svc, dbh, codes)),
    safely('premises proof', false, () => require('./reservice-property-scope').accountProvesSinglePremises(dbh, svc.customer_id)),
  ]);
  if (!why && !open.we_owe.length && !open.waiting.length) return null;
  // A call, text or email names no home: with several, it may be about another one, and the screen says so.
  return { why, ...open, account_wide: !single };
}

// Both blocks of customer words the Visit Brief route shows; a failed or empty one leaves its key out.
async function customerWordsFacts(svc, dbh) {
  const [asked, context] = await Promise.all([
    require('./visit-customer-asked').customerAskedFacts(svc, dbh).catch(() => null),
    visitContextFacts(svc, dbh).catch(() => null),
  ]);
  return { ...(asked && { customer_asked: asked }), ...(context && { visit_context: context }) };
}

module.exports = { visitContextFacts, customerWordsFacts };
