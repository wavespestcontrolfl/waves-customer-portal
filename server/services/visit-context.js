/**
 * Why we are here, and what is still open with the customer, for the technician's stop brief (owner 2026-12-23: a short
 * call summary may show, with no prices and no codes; no transcript and no quote).
 *
 * Read-only, no model call: every word is already stored.
 *   why      the summary of the call that booked this visit, else of the newest call since the last completed service, else
 *            what the customer's lead asked for. At most two sentences.
 *   waiting  what the customer asked for by text or email that is still open (visit-loops-facts.js, each channel under its own gate).
 *   do_on_site  what the visit needs before or during the work (visit-do-on-site.js).
 *   emails   the inbox's own one-line summary of the customer's newest emails since the last completed service (owner
 *            2026-12-23), at most two and one per thread, without an email `waiting` already lists.
 *
 * A sentence about money, a complaint or a claim, a link, a run of 3+ digits or a stored access code is left out. Every
 * source fails on its own and logs an error code, never the customer's words.
 */
const logger = require('./logger');
const { noteMiss } = require('./read-misses');
const { etDateString } = require('../utils/datetime-et');

const MAX_WHY_CHARS = 280;
const MAX_WHY_SENTENCES = 2;
const MAX_EMAILS = 2;
const EMAIL_DAYS = 60;
// Mail a customer writes about service. A complaint is the office's; billing words are screened out sentence by sentence.
const EMAIL_KINDS = ['customer_request', 'scheduling', 'lead_inquiry'];
const CALL_COLUMNS = ['direction', 'call_outcome', 'call_summary', 'created_at', 'ai_extraction', 'processing_status', 'ai_extraction_enriched', 'v2_extraction_status'];

async function safely(name, fallback, read) {
  try {
    return await read();
  } catch (err) {
    noteMiss();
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

async function onSiteRows(svc, dbh, codes, why) {
  const [booked] = await safely('booking call', [], () => bookingCall(svc, dbh));
  const extraction = booked?.v2_extraction_status === 'valid' ? booked.ai_extraction_enriched : null;
  return require('./visit-do-on-site').doOnSiteRows(svc, { extraction, why, mayShow: (text) => mayShow(text, codes) });
}

async function waitingItems(svc, dbh, codes) {
  const { customerWaiting } = await require('./visit-loops-facts').loadCommitments({ conn: dbh, customerId: svc.customer_id, now: new Date() });
  return customerWaiting.filter((row) => row.description && mayShow(row.description, codes))
    .map(({ id, description, since, source }) => ({ id, text: description, since, source }));
}

// The inbox links a customer only to mail they sent. A summary the front-door router wrote is the subject line, the
// customer's own words, so it is left out.
async function recentEmails(svc, dbh, codes, waiting) {
  const lastDay = await require('./tech-visit-texts').lastServiceDay(dbh, svc);
  const listed = dbh('call_commitments').whereIn('id', waiting.map((row) => row.id).filter(Boolean)).whereNotNull('email_id').select('email_id');
  const rows = await dbh('emails').where({ customer_id: svc.customer_id }).whereIn('classification', EMAIL_KINDS)
    .whereNull('quarantined_at').where('received_at', '>', new Date(Date.now() - EMAIL_DAYS * 86400000))
    .whereRaw("extracted_data::jsonb->>'router' IS NULL").whereNotIn('id', listed)
    .orderBy('received_at', 'desc').limit(20)
    .select('gmail_thread_id', 'received_at', dbh.raw("extracted_data::jsonb->>'summary' AS summary"));
  const threads = new Set();
  const shown = [];
  for (const row of rows) {
    const since = etDateString(new Date(row.received_at));
    if (threads.has(row.gmail_thread_id) || (lastDay && since < lastDay)) continue;
    threads.add(row.gmail_thread_id);
    const text = shortSummary(row.summary || '', codes);
    if (text) shown.push({ text, since });
  }
  return shown.slice(0, MAX_EMAILS);
}

/**
 * @param {object} svc the visit's scheduled_services row
 * @returns {Promise<{ why: object|null, waiting: object[], emails: object[], account_wide: boolean } | null>}
 */
async function visitContextFacts(svc, dbh) {
  if (!svc?.customer_id) return null;
  // Codes that cannot be read cannot be screened for: nothing shows.
  const codes = await require('./tech-visit-texts').readStoredCodes(dbh, svc.customer_id);
  if (codes === false) { noteMiss(); return null; }
  const [why, waiting, single] = await Promise.all([
    safely('why', null, () => whyHere(svc, dbh, codes)),
    safely('waiting', [], () => waitingItems(svc, dbh, codes)),
    safely('premises proof', false, () => require('./reservice-property-scope').accountProvesSinglePremises(dbh, svc.customer_id)),
  ]);
  const emails = await safely('emails', [], () => recentEmails(svc, dbh, codes, waiting));
  const doOnSite = await safely('do on site', [], () => onSiteRows(svc, dbh, codes, why?.text));
  if (!why && !waiting.length && !emails.length && !doOnSite.length) return null;
  // A call, text or email names no home: with several, it may be about another one, and the screen says so.
  return { why, waiting: waiting.map(({ text, since, source }) => ({ text, since, source })), emails, account_wide: !single, ...(doOnSite.length && { do_on_site: doOnSite }) };
}

// Both blocks of customer words the Visit Brief route shows; a failed or empty one leaves its key out.
async function customerWordsFacts(svc, dbh) {
  const [asked, context] = await Promise.all([
    require('./visit-customer-asked').customerAskedFacts(svc, dbh).catch(noteMiss),
    visitContextFacts(svc, dbh).catch(noteMiss),
  ]);
  return { ...(asked && { customer_asked: asked }), ...(context && { visit_context: context }) };
}

module.exports = { visitContextFacts, customerWordsFacts };
