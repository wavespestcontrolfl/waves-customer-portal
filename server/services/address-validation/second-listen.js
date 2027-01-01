'use strict';

/**
 * Practice mode for misheard addresses (GATE_CALL_SECOND_LISTEN_ADDRESS=shadow, owner 2026-12-31: "you can do practice
 * mode"). When Google cannot confirm the address a call was read as, look for the same address in the second listen
 * (the contact pass transcript) and ask Google about that version. The answer is only returned to be written down:
 * nothing here books, holds, files a card, or changes an address. No live mode is built; real bookings need a new yes.
 */

const { validateAddress, STATUSES } = require('./index');
const { validateWithOnFileAssist } = require('./onfile-assist');
const { RECOVERABLE_STATUSES } = require('./recovery');
const { isMissingUnitNumber } = require('../call-triage-flags');
const { callSecondListenAddressMode } = require('../../config/feature-gates');
const logger = require('../logger');
const { STREET_SPLIT_SUFFIXES, normalizeStreetLine, parseRawAddress } = require('../../utils/address-normalizer');

const TIMEOUT_MS = 10000;
const DIRECTIONS = 'northeast|northwest|southeast|southwest|north|south|east|west|ne|nw|se|sw|n|s|e|w';
const TYPES = [...STREET_SPLIT_SUFFIXES].sort((a, b) => b.length - a.length).join('|');
// Words that link two things the caller said, so the name does not run through them.
const LINKS = "(?:and|or|is|it|its|it['’]s|that['’]s)";
// A house number, then a name on the same line ("Coconut Bay", "289th", or the bare "58" of "58 Terrace"), then the
// street type, and a direction.
const NAME = `(?:[ \\t]+(?!\\d+\\b|${LINKS}\\b)[a-z0-9'’-]+){1,5}?|[ \\t]+\\d{1,3}(?=[ \\t]+(?:${TYPES})\\b)`;
const ADDRESS_RE = new RegExp(`(?<![\\d-])(\\d{1,6})(${NAME})[ \\t]+((?:${TYPES})(?:[ \\t]+(?:${TYPES}))*)\\b(?:,?[ \\t]+(${DIRECTIONS})\\b)?`, 'gi');
// "Cobb, C-O-B-B, Trail": the letters repeat the word before them.
const SPELLED_RE = /,?[ \t]+[a-z](?:-[a-z]){2,}\b[.,]?/gi;
// "State Road 64": the number that names the road comes after the type, so the match would lose it.
const NUMBERED_ROUTE_RE = /\b(?:state|county|us)$/i;

const letters = (words) => String(words || '').toLowerCase().match(/[a-z0-9]+/g) || [];
const notName = new Set([...STREET_SPLIT_SUFFIXES, ...DIRECTIONS.split('|'), 'the', 'of', 'and']);
const nameWords = (street) => letters(street).slice(1).filter((word) => !notName.has(word));
// The same word twice in a row, as a caller says it again after spelling it.
const REPEAT_RE = /\b([a-z]+)(?:[ \t]+\1\b)+/gi;
const houseOf = (street) => /^\s*(\d+)\b/.exec(String(street || ''))?.[1] || null;
const streetKey = (street) => normalizeStreetLine(street).toLowerCase().replace(/[^a-z0-9]/g, '');

// Every digit of the shorter number appears, in order, in the longer one: 26 in 2610, 4315 in 43315.
function digitsDropped(a, b) {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  let at = 0;
  for (const digit of long) if (digit === short[at]) at += 1;
  return short.length !== long.length && at === short.length;
}

// The same place heard twice: one house number, or one street whose house number lost or gained digits. A different
// number on the same street is a neighbor, so it never counts.
function samePlace(heard, other) {
  const [a, b] = [houseOf(heard), houseOf(other)];
  if (a === b) return true;
  // "566 38 Nutmeg": one house number read as two.
  const split = /^\s*(\d+) (\d+) /.exec(heard);
  const words = new Set(nameWords(heard));
  return (digitsDropped(a, b) || (split && digitsDropped(split[1] + split[2], b))) && nameWords(other).some((word) => words.has(word));
}

/** The second listen's version of the street: { street } or { reason } when there is none to try. */
function secondListenStreet({ text, heardStreet }) {
  if (!houseOf(heardStreet)) return { reason: 'no_house_number' };
  const found = new Map();
  for (const [, house, name, type, direction] of String(text || '').replace(SPELLED_RE, '').replace(REPEAT_RE, '$1').matchAll(ADDRESS_RE)) {
    const street = [house, name.trim(), type, direction].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    if (!NUMBERED_ROUTE_RE.test(name.trim()) && samePlace(heardStreet, street)) found.set(streetKey(street), street);
  }
  if (!found.size) return { reason: 'not_in_second_listen' };
  found.delete(streetKey(heardStreet));
  if (!found.size) return { reason: 'heard_the_same' };
  if (found.size > 1) return { reason: 'more_than_one_version' };
  return { street: [...found.values()][0] };
}

/**
 * What the second listen would have done for one call, or null when Google confirmed the address, only the unit is
 * missing, or there was no second listen. `verdict` is the one the call's routing used.
 */
async function practiceSecondListen({ verdict, serviceAddress, secondTranscript, findKnownCaller, outOfServiceFlagged, validate = validateAddress }) {
  if (!RECOVERABLE_STATUSES.has(verdict?.status) || isMissingUnitNumber(verdict) || !secondTranscript) return null;
  const { street, reason } = secondListenStreet({ text: secondTranscript, heardStreet: serviceAddress?.street_line_1 });
  if (!street) return { outcome: reason };
  const google = await validateWithOnFileAssist({
    // raw_text is the first listen's wording, so it does not go with this street. Only a state it names is kept.
    serviceAddress: { ...serviceAddress, street_line_1: street, raw_text: null, state: parseRawAddress(serviceAddress.raw_text).state || serviceAddress.state },
    knownCaller: await findKnownCaller(),
    outOfServiceFlagged,
    validate: (request) => validate({ ...request, signal: AbortSignal.timeout(TIMEOUT_MS) }),
  });
  const accepted = [STATUSES.VALIDATED_ACCEPT, STATUSES.CORRECTED].includes(google.status);
  return {
    outcome: accepted ? 'would_use' : 'google_not_sure',
    street,
    google: { status: google.status, address: google.normalized, missing: google.missingComponents },
  };
}

/**
 * The call pipeline's one step: gate, look, and write the answer beside Google's own on the call row, only while this
 * pass still owns the call. Returns nothing and never throws, so routing cannot read it or wait on a failure.
 */
async function practiceSecondListenOnCall({ conn, call, procToken, v2Result, secondTranscript, ...input }) {
  if (callSecondListenAddressMode() !== 'shadow') return;
  try {
    const answer = await practiceSecondListen({
      ...input,
      outOfServiceFlagged: !!v2Result?.extraction?.triage_flags?.includes('out_of_service_area'),
      // A call processed again reuses its stored transcript, and the second listen stored with it.
      secondTranscript: secondTranscript || call.transcript_structured?.contact_pass_transcript,
    });
    if (!answer) return;
    await conn('call_log').where({ id: call.id, processing_token: procToken }).update({
      ai_address_validation: conn.raw("COALESCE(ai_address_validation, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ second_listen_practice: answer })]),
    });
  } catch (err) {
    logger.warn(`[second-listen] practice skipped: ${err.code || err.name || 'error'}`);
  }
}

module.exports = { secondListenStreet, practiceSecondListen, practiceSecondListenOnCall };
