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

/**
 * The homes and the visits booked after each call of a page, read together, by call id. A call with no customer has neither.
 * The 7 days are counted by the database from the call's own time, to the millisecond the page shows.
 */
async function onFile(conn, calls) {
  const known = calls.filter((call) => call.customer_id);
  const homes = known.length ? await conn('customer_properties').whereIn('customer_id', known.map((call) => call.customer_id))
    .select('customer_id', 'id', 'address_line1', 'address_line2', 'city', 'zip', 'is_primary', 'active', 'created_at', 'updated_at') : [];
  const heardAt = "date_trunc('milliseconds', call.created_at)";
  const visits = known.length ? await conn('scheduled_services as visit')
    .join('call_log as call', 'call.customer_id', 'visit.customer_id')
    .whereIn('call.id', known.map((call) => call.id))
    .whereRaw(`visit.created_at >= ${heardAt} AND visit.created_at < ${heardAt} + interval '${BOOKED_WITHIN}'`)
    .select('call.id as call_id', 'visit.property_id', 'visit.service_address_line1', 'visit.service_address_line2', 'visit.status', 'visit.created_at')
    .orderBy('visit.created_at') : [];
  const homesOf = Map.groupBy(homes, (home) => home.customer_id);
  const visitsOf = Map.groupBy(visits, (visit) => visit.call_id);
  return new Map(calls.map((call) => [call.id, {
    homes_today: (homesOf.get(call.customer_id) || []).map(({ customer_id: _owner, ...home }) => ({ ...home, known_at_call: knownAtCall(home, call) })),
    visits: (visitsOf.get(call.id) || []).map(({ call_id: _call, ...visit }) => visit),
  }]));
}

function readOne(call, file) {
  const extraction = call.ai_extraction_enriched;
  const property = extraction.property || {};
  const google = call.ai_address_validation || {};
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
  const files = await onFile(conn, calls);
  return { offset, page_size: PAGE_SIZE, reads: calls.map((call) => readOne(call, files.get(call.id))) };
}

module.exports = { listCallAddressReads };
