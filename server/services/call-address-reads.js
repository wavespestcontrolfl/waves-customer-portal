'use strict';

/**
 * Every call that named a house number, beside what we had on file (owner 2026-12-30, "Yeah," to testing the
 * misheard-address rules on past calls). Read only: it books nothing, writes nothing and asks no outside service.
 * The rules are judged outside the portal, so a rule under test never sits near the booking path.
 */

const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const PAGE_SIZE = 50;
const BOOKED_WITHIN = '7 days';
const WORDS_AROUND = 90;
const MOST_SNIPPETS = 4;
const LONG_NUMBER_RE = /(?:\d[ .-]?){12,}/g;
const STREET_TYPE_RE = /^(st|street|ave|avenue|dr|drive|rd|road|ln|lane|ct|court|blvd|boulevard|cir|circle|pl|place|trl|trail|way|pkwy|parkway|ter|terrace|loop|run|cove|north|south|east|west|nw|ne|sw|se|the|of|and)$/;

/** The words around each place a transcript says the street, or a home we have on file for this caller. */
function wordsAround(text, streets) {
  const words = new Set(streets.flatMap((street) => String(street || '').toLowerCase().match(/\b(?:[a-z]{2,}|\d+(?:st|nd|rd|th))\b/g) || [])
    .filter((word) => !STREET_TYPE_RE.test(word)));
  if (!text || !words.size) return [];
  const said = text.replace(LONG_NUMBER_RE, '[long number] ');
  const found = [];
  let shownTo = -1;
  for (const hit of said.matchAll(new RegExp(`\\b(?:${[...words].join('|')})\\b`, 'gi'))) {
    if (found.length === MOST_SNIPPETS) break;
    if (hit.index < shownTo) continue;
    shownTo = hit.index + WORDS_AROUND;
    found.push(said.slice(Math.max(0, hit.index - WORDS_AROUND), shownTo));
  }
  return found;
}

// The homes are read as they stand today. A call can itself add or change one, so a home counts as known at the time
// of the call only when nothing touched it since; one that was changed since cannot be read back.
function knownAtCall(home, call) {
  if (home.created_at >= call.created_at) return 'no';
  return home.updated_at < call.created_at ? 'yes' : 'changed_since';
}

async function onFile(conn, call) {
  if (!call.customer_id) return { homes_today: [], visits: [] };
  const [homes, visits] = await Promise.all([
    conn('customer_properties').where({ customer_id: call.customer_id })
      .select('id', 'address_line1', 'address_line2', 'city', 'zip', 'is_primary', 'active', 'created_at', 'updated_at'),
    conn('scheduled_services').where({ customer_id: call.customer_id }).where('created_at', '>=', call.created_at)
      .whereRaw(`created_at < ?::timestamptz + interval '${BOOKED_WITHIN}'`, [call.created_at])
      .select('property_id', 'service_address_line1', 'service_address_line2', 'status', 'created_at').orderBy('created_at'),
  ]);
  return { homes_today: homes.map((home) => ({ ...home, known_at_call: knownAtCall(home, call) })), visits };
}

async function readOne(conn, call) {
  const extraction = call.ai_extraction_enriched;
  const property = extraction.property || {};
  const google = call.ai_address_validation || {};
  const file = await onFile(conn, call);
  const address = property.service_address || {};
  const streets = [address.street_line_1, ...file.homes_today.map((home) => home.address_line1)];
  return {
    call_id: call.id,
    at: call.created_at,
    customer_id: call.customer_id,
    caller_words: address.raw_text || null,
    // Google's own spelling once it accepted, corrected or recovered the address, so not proof of what was heard.
    saved_address: address,
    more_homes_named: (property.additional_properties || []).length,
    caller_role: extraction.caller?.relationship_to_property || null,
    visit_status: extraction.scheduling?.status || null,
    flags: extraction.triage_flags || [],
    google: { status: google.status || null, address: google.normalized || null },
    // What the second listen would have done (address-validation/second-listen.js). Practice only.
    practice: google.second_listen_practice || null,
    first_listen: wordsAround(call.transcription, streets),
    second_listen: wordsAround(call.transcript_structured?.contact_pass_transcript, streets),
    ...file,
  };
}

async function listCallAddressReads(conn, { offset = 0, practiceOnly = false } = {}) {
  const calls = await conn('call_log')
    .where({ v2_extraction_status: 'valid' })
    .whereRaw("ai_extraction_enriched #>> '{property,service_address,street_line_1}' ~ '^\\s*[0-9]'")
    .modify((query) => whereNotSandboxCall(query))
    .modify((query) => { if (practiceOnly) query.whereRaw("ai_address_validation -> 'second_listen_practice' IS NOT NULL"); })
    .orderBy('created_at', 'desc').orderBy('id').offset(offset).limit(PAGE_SIZE)
    .select('id', 'created_at', 'customer_id', 'ai_extraction_enriched', 'ai_address_validation', 'transcription', 'transcript_structured');
  const reads = [];
  for (const call of calls) reads.push(await readOne(conn, call));
  return { offset, page_size: PAGE_SIZE, reads };
}

module.exports = { listCallAddressReads };
