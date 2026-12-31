'use strict';

// What a promised quote still needs, for the Promises list: the draft to finish, or the lead to start one for.
// Read only: it makes, prices and sends nothing.

const logger = require('./logger');
const { isCommercialProposalData } = require('./estimate-proposal');
const { priceOf } = require('./between-stops');
const { ASK_CALL_COLUMNS, askedRequiredLinesForPromise, estimatesCoverAskedLines } = require('./call-estimate-service-match');

const UNSENT = ['draft', 'send_failed'];
const isQuotePromise = (row) => row.party === 'waves' && row.kind === 'send_estimate' && row.status === 'open' && Boolean(row.call_log_id);
const unique = (values) => [...new Set(values.filter(Boolean).map(String))];
const same = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);

// A returning caller's lead keeps its first call's SID; the later call names it in its own metadata.
const leadIdsOf = (call) => require('./call-commitments').leadIdsOf(call);

function readLeads(conn, calls) {
  return conn('leads').whereNull('deleted_at')
    .where((q) => q.whereIn('twilio_call_sid', unique(calls.map((c) => c.twilio_call_sid))).orWhereIn('id', unique(calls.flatMap(leadIdsOf))))
    .orderBy('created_at', 'desc')
    .select('id', 'twilio_call_sid', 'customer_id', 'estimate_id', 'first_name', 'last_name', 'phone', 'email', 'address', 'city', 'zip', 'service_interest');
}

// Unsent quotes for these calls, their leads or their customers, newest first. One the engine took back is not offered.
function readDrafts(conn, calls, leads) {
  const text = (sql, ids) => [`${sql} = ANY(?::text[])`, [ids]];
  return conn('estimates').whereIn('status', UNSENT).whereNull('archived_at').whereNull('sent_at').whereNull('price_locked_at')
    .whereRaw("COALESCE(source, '') <> 'one_tap_purchase'")
    .whereRaw("COALESCE(estimate_data #>> '{estimatorEngine,linkage_invalidated_at}', '') = ''")
    .where((q) => q.whereRaw(...text("estimate_data #>> '{estimatorEngine,callLogId}'", unique(calls.map((c) => c.id))))
      .orWhereRaw(...text("estimate_data ->> 'lead_id'", unique(leads.map((l) => l.id))))
      .orWhereIn('id', unique(leads.map((l) => l.estimate_id)))
      .orWhereIn('customer_id', unique(calls.map((c) => c.customer_id))))
    .orderBy('created_at', 'desc')
    .select('id', 'customer_id', 'service_interest', 'monthly_total', 'onetime_total', 'pricing_authority', 'estimate_data');
}

// The lead the call names, else the one it made. One that is now another customer's is not this call's.
function leadFor(call, leads) {
  const theirs = leads.filter((l) => !l.customer_id || !call.customer_id || same(l.customer_id, call.customer_id));
  const named = leadIdsOf(call);
  return theirs.find((l) => named.includes(String(l.id))) || theirs.find((l) => same(l.twilio_call_sid, call.twilio_call_sid)) || null;
}

// The draft made from the call itself, else the newest one for its lead or customer that has what they asked for.
function draftFor(row, call, lead, drafts) {
  // A call moved to another customer leaves its first draft behind.
  const theirs = drafts.filter((d) => !d.customer_id || !call.customer_id || same(d.customer_id, call.customer_id));
  const fromCall = theirs.find((d) => same(d.estimate_data?.estimatorEngine?.callLogId, call.id));
  if (fromCall) return fromCall;
  const asked = askedRequiredLinesForPromise(row, call);
  return theirs.find((d) => (same(d.customer_id, call.customer_id) || same(d.estimate_data?.lead_id, lead?.id) || same(d.id, lead?.estimate_id))
    && estimatesCoverAskedLines(asked, [d]));
}

const shownDraft = (draft) => draft && { id: draft.id, price: priceOf(draft), proposal: isCommercialProposalData(draft.estimate_data) };

/** Each open quote promise with `quote: { draft, lead }`. A failed read leaves the list as it was. */
async function withPromiseQuotes(conn, rows) {
  const ids = unique(rows.filter(isQuotePromise).map((r) => r.call_log_id));
  if (!ids.length) return rows;
  try {
    const calls = await conn('call_log').whereIn('id', ids).select(...ASK_CALL_COLUMNS, 'twilio_call_sid', 'customer_id', 'metadata');
    const leads = await readLeads(conn, calls);
    const drafts = await readDrafts(conn, calls, leads);
    const byId = new Map(calls.map((call) => [String(call.id), call]));
    return rows.map((row) => {
      const call = isQuotePromise(row) && byId.get(String(row.call_log_id));
      if (!call) return row;
      const lead = leadFor(call, leads);
      return { ...row, quote: { draft: shownDraft(draftFor(row, call, lead, drafts)) || null, lead } };
    });
  } catch (err) {
    logger.error(`[promise-quotes] read failed: ${err.message}`);
    return rows;
  }
}

module.exports = { withPromiseQuotes };
