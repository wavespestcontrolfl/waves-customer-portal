'use strict';

const db = require('../models/db');
const { applyListSearch } = require('./list-search-sql');
const { readTypedSearch, wherePeriod } = require('./typed-search');
const { whereMissed, whereVoicemail } = require('./voicemail-inbox');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const CALLS = '(?:\\s+(?:phone\\s+)?calls?)?';
const word = (words) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})${CALLS}(?![\\p{L}\\p{N}])`, 'iu');
// The words a row of the Calls list shows.
const PHRASES = [
  ['missed', word('missed')],
  ['voicemail', word('voice ?mails?')],
  ['answered', word('answered')],
  ['incoming', word('incoming|inbound')],
  ['outgoing', word('outgoing|outbound')],
];

// The referral partner a row names (call-referral-partner.js).
const PARTNER = "(SELECT CONCAT_WS(' at ', rp.contact_name, rp.business_name) FROM referral_partners rp WHERE rp.active AND rp.phone_e164 IN (cl.from_phone, cl.to_phone, cl.metadata ->> 'leadPhone') LIMIT 1)";

const TEXT = [PARTNER, 'c.first_name', 'c.last_name', 'c.company_name', "CONCAT_WS(' ', c.first_name, c.last_name)",
  'cl.from_phone', 'cl.to_phone', 'c.phone', 'cl.transcription', 'cl.call_summary', 'cl.notes'];

// A test call to the voice agent is never a customer's call.
const missedCalls = () => db('call_log').select('id').where('direction', 'inbound')
  .modify((q) => whereNotSandboxCall(q, 'source')).modify(whereMissed);

function applyStates(query, found) {
  if (found.missed) query.whereIn('cl.id', missedCalls());
  if (found.voicemail) whereVoicemail(query, 'cl.');
  if (found.answered) {
    query.where('cl.direction', 'inbound').whereNotIn('cl.id', missedCalls())
      .whereRaw("COALESCE(cl.answered_by, '') <> 'voicemail' AND COALESCE(cl.call_outcome, '') <> 'voicemail'")
      .whereRaw("(cl.answered_by IN ('human', 'ai_agent') OR cl.duration_seconds > 5 OR COALESCE(cl.transcription, '') <> '')");
  }
  if (found.incoming) query.where('cl.direction', 'inbound');
  if (found.outgoing) query.where('cl.direction', 'outbound');
}

// The Calls search over call_log cl and customers c: "missed last week", "voicemail from pat", "termite outgoing".
function applyCallSearch(query, search) {
  const { found, period, text } = readTypedSearch(search, PHRASES);
  applyStates(query, found);
  wherePeriod(query, 'cl.created_at', period);
  if (!text) return query;
  return applyListSearch(query, text, {
    nameExprs: ['c.first_name', 'c.last_name', 'c.company_name'],
    textExprs: TEXT,
    phoneExprs: ['cl.from_phone', 'cl.to_phone', 'c.phone'],
  });
}

module.exports = { applyCallSearch };
