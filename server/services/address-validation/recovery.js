/**
 * Address recovery — second-chance lookup for a street Google Address
 * Validation could NOT resolve (missing_component / ambiguous / confirm_needed).
 *
 * Call transcription garbles street names phonetically ("Seafoam Trail" →
 * "C. Phone Trail"), and Address Validation only validates what it's given —
 * it never suggests what the caller more plausibly said. This module closes
 * that gap in two phases, both anchored on the house number the caller stated:
 *
 *   1. Places Autocomplete on the raw street as heard — catches mild garbles
 *      Google can fuzzy-match directly.
 *   2. Phonetic re-hearing: ask Gemini for up to MAX_CANDIDATES street names
 *      that SOUND like the garbled one, then run each through Autocomplete.
 *
 * Every Autocomplete prediction is filtered to the caller's house number and
 * then confirmed through the Address Validation API. A recovery is returned
 * ONLY when exactly one distinct premise survives confirmation (status
 * validated_accept/corrected, house number match, and the caller's ZIP —
 * or city when no ZIP was given — corroborates). Anything weaker is returned
 * as `candidates` for the human reviewer, never adopted.
 *
 * Fail-open by design: any provider/model error yields { recovered: null } and
 * the caller keeps the raw address + address_unverified flag exactly as before
 * this module existed. Kill switch: ADDRESS_RECOVERY_ENABLED=false (default on,
 * but the processor only invokes recovery when address validation itself ran,
 * so the ADDRESS_VALIDATION_ENABLED + key preconditions are inherited).
 */

const logger = require('../logger');
const { ledgerFetchJson } = require('../llm/ledger-fetch');
const { ledgerCallRejected } = require('../llm-dispatch-metrics');
const { validateAddress, STATUSES } = require('./index');
const { callRouteSpellingRetryLive, sharedAddressResolverMode, sharedAddressResolverLive } = require('../../config/feature-gates');
const { swflCitiesCorroborate, resolveAddressViaCountyGis } = require('./shared-resolver');

const GOOGLE_KEY = () => process.env.GOOGLE_ADDRESS_VALIDATION_API_KEY
  || process.env.GOOGLE_API_KEY
  || process.env.GOOGLE_MAPS_API_KEY;

const ENABLED = () => process.env.ADDRESS_RECOVERY_ENABLED !== 'false';

// Literal default (NOT chained to GEMINI_EXTRACTION_MODEL): an extraction
// rollback must not silently downgrade street recovery.
const RECOVERY_MODEL = () => process.env.GEMINI_RECOVERY_MODEL
  || 'gemini-3.8-flash';

// Bounded: the call-processing pass awaits these while holding a claim whose
// heartbeat beats on a timer, so an unbounded fetch reads as a hang and
// leaves the call unreclaimable (codex #3677 P1).
//
// ONE AGGREGATE deadline for the whole recovery, not one per fetch. A single
// recovery can fan out to a dozen sequential requests (the initial
// autocomplete, up to MAX_CANDIDATES dictation re-hearings, the phonetic
// model, up to MAX_CANDIDATES more autocompletes, MAX_CONFIRMATIONS
// validations); budgeted per request that is a legitimate hour-long pass and
// the stall watchdog's ceiling — derived from this same env var — would ring
// falsely on a slow Google day (codex #3677 P2). Every request gets whatever
// is LEFT of the budget, and once it is gone recovery stops and hands the
// unresolved candidates to a human instead of adopting from a partial view.
const RECOVERY_BUDGET_MS = Number(process.env.CALL_PROC_EXTRACT_TIMEOUT_MS) > 0
  ? Number(process.env.CALL_PROC_EXTRACT_TIMEOUT_MS)
  : 180000;
const newDeadline = () => Date.now() + RECOVERY_BUDGET_MS;
const remainingMs = (deadline) => Math.max(1, deadline - Date.now());
const budgetSpent = (deadline) => Date.now() >= deadline;

// AV statuses where the input street may simply be a mis-hearing worth a
// second-chance lookup. validated_accept/corrected already resolved;
// out_of_service_area resolved somewhere real (recovery would fabricate an
// in-area address for an out-of-area caller); api_unavailable/not_attempted
// have nothing to recover from.
const RECOVERABLE_STATUSES = new Set([
  STATUSES.MISSING_COMPONENT,
  STATUSES.AMBIGUOUS,
  STATUSES.CONFIRM_NEEDED,
]);

const MAX_CANDIDATES = 5; // phonetic re-hearings per call
const MAX_CONFIRMATIONS = 3; // AV confirmation calls per recovery

const houseNumberOf = (street) => (String(street || '').trim().match(/^\d+/) || [null])[0];
const zip5 = (zip) => (String(zip || '').match(/^\d{5}/) || [null])[0];
const cityKey = (city) => String(city || '').toLowerCase().replace(/[^a-z]/g, '');
// Premise identity keeps DIGITS. cityKey drops them — right for comparing city
// names, catastrophic for a numbered grid: "4th Avenue East" and "40th Avenue
// East" both reduced to "thavenueeast", so two genuinely different houses
// counted as ONE confirmed premise and the first was auto-adopted, sending a
// tech to an address nobody confirmed (codex #4437 r7 P1). The ordinal prompt
// makes multi-ordinal candidate sets the normal case, so this is live rather
// than theoretical.
const premiseKey = (street) => String(street || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// ── Numbered-route respelling (GATE_CALL_ROUTE_SPELLING_RETRY) ─────────
// Callers SAY the direction first ("East State Road 64"); Google's own form
// puts it last ("FL-64 E"). Given the spoken order plus a unit, Address
// Validation can resolve a different premise on the same route (the unit read
// as the house number). That is not a mis-hearing, so the phases below are the
// wrong tool: Autocomplete returns the right route among several numbered
// streets and the uniqueness rule then hands the call to the office.
//
// The county-roll key from the property lookup already canonicalizes every
// spelling of a numbered route to "<house> SR|US|CR <n> [dir]". It is a roll
// key, not an address, so it is used ONLY when it has exactly that shape and
// ONLY for wording that names the route class. A bare "Highway 64" is left
// alone: the key reads it as US 64, which is a guess.
const NUMBERED_ROUTE_KEY_RE = /^(\d+) (SR|US|CR) (\d{1,4}[A-Z]?)(?: (N|S|E|W|NE|NW|SE|SW))?$/;
const SPOKEN_ROUTE_CLASS_RE = /\b(?:state\s+(?:road|rd|route|rte)|s\.?r\.?|florida|fl|u\.?s\.?|county\s+(?:road|rd)|c\.?r\.?)[\s-]*(?:highway\s+|hwy\s+)?\d/i;
const STREET_LINE_UNIT_WORD_RE = /\b(?:apt|apartment|unit|ste|suite|bldg|building|floor|lot|spc|space|rm|room|trailer|trlr|no|number)\b/i;

function numberedRouteKey(street) {
  // Lazy: the lookup module is large and only this gated path needs it.
  const { normalizeCountyStreetLine } = require('../property-lookup/ai-property-lookup');
  const key = normalizeCountyStreetLine(String(street || ''));
  return NUMBERED_ROUTE_KEY_RE.test(key) ? key : null;
}

/** "14360 East State Road 64" → "14360 SR 64 E"; null when not a named numbered route. */
function numberedRouteRespelling(street) {
  const spoken = String(street || '').trim();
  // The roll key is LOSSY: it drops everything after a comma and a trailing
  // five-digit number, so "… Road 64, Unit 4" and "… Road 64 #12345" would
  // both come back as the bare building and the retry would adopt an address
  // without the caller's unit. Judge the SPOKEN line first: no punctuation
  // that can carry a second field, no unit word, and exactly two numbers
  // (the house and the route).
  if (/[,#;/]/.test(spoken) || STREET_LINE_UNIT_WORD_RE.test(spoken)) return null;
  if ((spoken.match(/\d+/g) || []).length !== 2) return null;
  if (!SPOKEN_ROUTE_CLASS_RE.test(spoken)) return null;
  const key = numberedRouteKey(spoken);
  if (!key) return null;
  // Already in canonical order: Google has judged this exact line.
  if (premiseKey(key) === premiseKey(spoken)) return null;
  return key;
}

/** Places Autocomplete (New) → array of prediction descriptions ([] on zero results, null on API failure). */
async function fetchAutocompletePredictions(input, { deadline = newDeadline() } = {}) {
  const key = GOOGLE_KEY();
  if (!key) return null;
  try {
    const res = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'suggestions.placePrediction.text.text',
      },
      body: JSON.stringify({
        input,
        includedPrimaryTypes: ['street_address', 'premise', 'subpremise'],
        includedRegionCodes: ['us'],
      }),
      signal: AbortSignal.timeout(remainingMs(deadline)),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return (data.suggestions || [])
      .map((s) => s.placePrediction?.text?.text)
      .filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Gemini phonetic re-hearing: street names that sound like the garbled one.
 * Returns [] on any model failure — recovery just proceeds with nothing.
 *
 * The prompt names BOTH garble classes on purpose. Asking only for "real words
 * or proper names" made the model structurally blind to numbered grids: on
 * 2026-09-10 a caller's spoken ordinal ("<Nth> Avenue East") transcribed as a
 * similar-sounding word and every re-hearing came back word-shaped, because an
 * ordinal was never in the hypothesis space. A tech drove to a street that
 * does not exist (call c3c27b01). Numbered streets are most of the local grid
 * and callers SPEAK the ordinal, so the transcriber writes whatever word it
 * sounded like.
 */
async function fetchPhoneticStreetCandidates({ streetName, city, state, zip, deadline = newDeadline() }) {
  if (!process.env.GEMINI_API_KEY) return [];
  const prompt = `A phone-call transcription mis-heard a street name. The transcriber wrote the street name as "${streetName}" for an address in ${[city, state, zip].filter(Boolean).join(', ')}.
Transcription errors are PHONETIC — the written words sound like the real street when read aloud. Two kinds are common:
1. A word mis-heard as another word: "C Phone" is how "Seafoam" sounds, "Amber Crick" is "Amber Creek".
2. A NUMBERED street mis-heard as a word. Many towns are laid out as numbered grids ("4th Avenue East", "72nd Street North"). Callers SPEAK the number ("fourth", "seventy-second"), so the transcriber can write a word that merely sounds like it — "Port"/"Fort"/"Ford" for "Fourth", "Sex" for "Sixth", "Tent" for "Tenth". A suffix carrying a compass direction ("Avenue East", "Street North") is a strong hint the town uses a numbered grid.
List up to ${MAX_CANDIDATES} plausible real street names (with their suffix, e.g. "Trail", "Drive", "Avenue East") that "${streetName}" could be a mis-hearing of. Include numbered/ordinal streets among the candidates whenever the mis-heard word could plausibly be a spoken number. Order by phonetic closeness. Do NOT include house numbers, cities, or the garbled name itself.
Return ONLY JSON: {"candidates": ["...", "..."]}`;
  let data;
  try {
    const model = RECOVERY_MODEL();
    data = await ledgerFetchJson('gemini', model, () => fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { response_mime_type: 'application/json', temperature: 0.2 },
        }),
        signal: AbortSignal.timeout(remainingMs(deadline)),
      }
    ), { laneId: 'address_recovery' });
    const text = data?.candidates?.[0]?.content?.parts?.find((p) => p.text)?.text?.trim() || '{}';
    const cleaned = text.replace(/^```json?\n?/i, '').replace(/\n?```$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    return (Array.isArray(parsed.candidates) ? parsed.candidates : [])
      .map((c) => String(c || '').trim())
      .filter(Boolean)
      .slice(0, MAX_CANDIDATES);
  } catch (err) {
    // `data` is set only when the provider answered, so what failed is reading its answer.
    ledgerCallRejected(data, 'invalid_json');
    logger.warn(`[address-recovery] phonetic candidates failed: ${err.message}`);
    return [];
  }
}

/**
 * Confirm one Autocomplete prediction through Address Validation. Accepts only
 * a resolved premise whose house number matches the caller's and whose ZIP
 * (or city, when the caller gave no ZIP) corroborates what the caller stated.
 * Returns the AV-normalized address or null.
 */
function cityCorroboratesPrediction(n, callerCity, callerUnit) {
  if (!callerCity) return false;
  if (cityKey(n.city) === cityKey(callerCity)) return true;
  if (!sharedAddressResolverLive() || !swflCitiesCorroborate(callerCity, n.city, n.postal_code)) return false;
  if (!callerUnit) return true;
  const { premiseUnitKey } = require('../../utils/address-normalizer');
  return premiseUnitKey(n.street_line_1, n.street_line_2) === callerUnit;
}

function callerUnitKey(street, extracted) {
  const { premiseUnitKey } = require('../../utils/address-normalizer');
  return premiseUnitKey(street, extracted?.address_line2 || '');
}

const COUNTY_FALLBACK_BLOCKED_STATUSES = new Set([
  STATUSES.API_UNAVAILABLE, STATUSES.NOT_ATTEMPTED, STATUSES.OUT_OF_SERVICE_AREA, STATUSES.AMBIGUOUS,
]);

function predictionBlocksCountyFallback(av) {
  if (!av || av.inServiceArea === false || COUNTY_FALLBACK_BLOCKED_STATUSES.has(av.status)) return true;
  const missing = Array.isArray(av.missingComponents) ? av.missingComponents : [];
  return missing.some((c) => /subpremise|unit/i.test(String(c)));
}

async function confirmPrediction(prediction, { houseNumber, callerZip, callerCity, callerUnit = '' }, validate, fallbackState = null) {
  const av = await validate({ addressLines: [prediction] });
  if (fallbackState && predictionBlocksCountyFallback(av)) fallbackState.blocked = true;
  if (!av || (av.status !== STATUSES.VALIDATED_ACCEPT && av.status !== STATUSES.CORRECTED)) return null;
  const n = av.normalized || {};
  if (houseNumberOf(n.street_line_1) !== houseNumber) return null;
  const callerZip5 = zip5(callerZip);
  if (callerZip5) {
    if (zip5(n.postal_code) !== callerZip5) return null;
  } else if (!cityCorroboratesPrediction(n, callerCity, callerUnit)) {
    return null;
  }
  // avResult rides along so enforce-mode routing can treat a recovered
  // premise as the validated verdict it is (the winning candidate DID pass
  // Address Validation) instead of re-blocking on the original garble.
  return { ...n, county: av.county || null, avResult: av };
}

function buildCountyGisRecoveredPayload(resolved) {
  const { street_line_1: line1, city, state: st, postal_code: zip, county } = resolved;
  return {
    attempted: true,
    recovered: { address_line1: line1, city, state: st || 'FL', zip },
    candidates: [line1],
    method: 'county_parcel_gis',
    avResult: {
      status: STATUSES.VALIDATED_ACCEPT, inServiceArea: true, county, granularity: 'PREMISE',
      normalized: resolved, hasInferred: false, hasReplaced: false, hasUnconfirmed: false, missingComponents: [], source: 'county_parcel_gis',
    },
  };
}

function formatCountySuggestion(s) {
  return [s.street_line_1, s.city, s.state, s.postal_code].filter(Boolean).join(', ');
}

function handleCountyGisResult(gis, mode, empty) {
  if (gis?.status === 'resolved' && gis.resolved) {
    logger.info('[address-recovery] county GIS exact parcel hit', { mode, county: gis.resolved.county });
    return mode === 'live' ? buildCountyGisRecoveredPayload(gis.resolved) : { ...empty, shadowCountyMatch: true };
  }
  if (gis?.status === 'suggestion_only' && gis.suggestion?.street_line_1) {
    return mode === 'live'
      ? { ...empty, candidates: [formatCountySuggestion(gis.suggestion)] }
      : { ...empty, shadowCountySuggestion: true };
  }
  return empty;
}

async function tryCountyGisRecovery({ street, unit = '', callerCity, state, callerZip, deadline, outOfBudget, deps }) {
  const empty = { attempted: true, recovered: null, candidates: [], method: null, avResult: null };
  const mode = typeof deps.resolverMode === 'string' ? deps.resolverMode : sharedAddressResolverMode();
  if (outOfBudget('county parcel gis') || (mode === 'off' && typeof deps.resolveCountyGis !== 'function')) return empty;
  const resolver = deps.resolveCountyGis || resolveAddressViaCountyGis;
  const gis = await resolver({
    street, unit, city: callerCity, state: state || 'FL', zip: callerZip,
    timeoutMs: Math.min(3500, remainingMs(deadline)),
  });
  return handleCountyGisResult(gis, mode, empty);
}

/**
 * Try to recover a real premise from a garbled street.
 *
 * @param {object} opts.extracted  flat V1-style record: address_line1/city/state/zip
 * @param {string} opts.avStatus   the Address Validation status for that record
 * @param {string[]} [opts.extraStreetCandidates]  street-name re-hearings an
 *   upstream pass already produced (contact-dictation decoder) — tried before
 *   this module spends its own phonetic model call.
 * @param {boolean} [opts.avMissingUnitOnly]  the verdict resolved a PREMISE and
 *   lists only the subpremise as missing — a multi-unit building given without
 *   its unit. NOT a garbled street: Google matched the building exactly as
 *   spoken, so there is no mis-hearing to recover. Searching anyway can only
 *   confirm a DIFFERENT real address and would swap the caller's ambiguous
 *   hold for an accepted wrong-parcel verdict that auto-routes a unit-less
 *   booking. Hard guard, same class as the resolved-status guard below.
 * @param {object} [opts.deps]     injectable { autocomplete, phonetic, validate } for tests
 * @returns {{ attempted: boolean, recovered: object|null, candidates: string[], method: string|null }}
 *   recovered = { address_line1, city, state, zip } — set only on exactly ONE confirmed premise.
 *   candidates = distinct house-number-matching prediction strings (for the review payload).
 */
async function tryCountyGisFallbackAfterUnconfirmed({ street, extracted, callerCity, callerZip, deadline, outOfBudget, deps, predictions }) {
  const gisFallback = await tryCountyGisRecovery({
    street, unit: extracted.address_line2 || '', callerCity, state: extracted.state, callerZip, deadline, outOfBudget, deps,
  });
  if (gisFallback.recovered) return gisFallback;
  const out = {
    attempted: true,
    recovered: null,
    candidates: predictions.slice(0, MAX_CONFIRMATIONS + 2),
    method: null,
    avResult: null,
  };
  if (gisFallback.shadowCountyMatch) out.shadowCountyMatch = true;
  if (gisFallback.shadowCountySuggestion) out.shadowCountySuggestion = true;
  return out;
}

async function resolveUnpredictedOrConfirm({ predictions, street, extracted, houseNumber, callerZip, callerCity, deadline, outOfBudget, deps, validate, method }) {
  if (!predictions.length) {
    return tryCountyGisRecovery({
      street, unit: extracted.address_line2 || '', callerCity, state: extracted.state, callerZip, deadline, outOfBudget, deps,
    });
  }
  let truncated = predictions.length > MAX_CONFIRMATIONS;
  const confirmed = [];
  const fallbackState = { blocked: false };
  const callerUnit = callerUnitKey(street, extracted);
  for (const prediction of predictions.slice(0, MAX_CONFIRMATIONS)) {
    if (outOfBudget('confirmation')) { truncated = true; break; }
    const hit = await confirmPrediction(prediction, { houseNumber, callerZip, callerCity, callerUnit }, validate, fallbackState);
    if (hit) confirmed.push(hit);
  }
  const premiseKeys = new Set(confirmed.map((c) => `${premiseKey(c.street_line_1)}|${zip5(c.postal_code)}`));
  const recovered = !truncated && premiseKeys.size === 1
    ? { address_line1: confirmed[0].street_line_1, city: confirmed[0].city, state: confirmed[0].state, zip: confirmed[0].postal_code }
    : null;
  if (!recovered && !truncated && !fallbackState.blocked && confirmed.length === 0) {
    return tryCountyGisFallbackAfterUnconfirmed({ street, extracted, callerCity, callerZip, deadline, outOfBudget, deps, predictions });
  }
  return {
    attempted: true,
    recovered,
    candidates: predictions.slice(0, MAX_CONFIRMATIONS + 2),
    method: recovered ? method : null,
    avResult: recovered ? confirmed[0].avResult : null,
  };
}

async function recoverStreetAddress({ extracted = {}, avStatus, extraStreetCandidates = [], avMissingUnitOnly = false, deps = {} } = {}) {
  const none = { attempted: false, recovered: null, candidates: [], method: null };
  if (!ENABLED() || !RECOVERABLE_STATUSES.has(avStatus) || avMissingUnitOnly) return none;

  const street = String(extracted.address_line1 || '').trim();
  const houseNumber = houseNumberOf(street);
  const streetName = street.replace(/^\d+\s*/, '').trim();
  const callerCity = String(extracted.city || '').trim();
  const callerZip = String(extracted.zip || '').trim();
  // The house number anchors every match; without it (or any locality context)
  // an Autocomplete hit could be anywhere.
  if (!houseNumber || !streetName || (!callerCity && !zip5(callerZip))) return none;

  const autocomplete = deps.autocomplete || fetchAutocompletePredictions;
  const phonetic = deps.phonetic || fetchPhoneticStreetCandidates;
  const validate = deps.validate || validateAddress;

  const locality = [callerCity, extracted.state || 'FL', callerZip].filter(Boolean).join(' ');
  const deadline = newDeadline();
  const outOfBudget = (phase) => {
    if (!budgetSpent(deadline)) return false;
    logger.warn(`[address-recovery] budget spent before ${phase} — leaving the rest to review`);
    return true;
  };
  const matchesHouse = (p) => houseNumberOf(p) === houseNumber;
  const seen = new Set();
  const distinct = (list) => (list || []).filter((p) => {
    const k = String(p).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  try {
    // Phase 0 (gate): the same route in canonical order. One request, one
    // verdict. Adopted only when Google accepts a premise with the caller's
    // house number, the caller's ZIP or city, AND a street that reduces to
    // the same route key — a verdict on any other street falls through to the
    // phases below unchanged.
    if (callRouteSpellingRetryLive() && !outOfBudget('route respelling')) {
      const respelled = numberedRouteRespelling(street);
      if (respelled) {
        const hit = await confirmPrediction(`${respelled}, ${locality}`, { houseNumber, callerZip, callerCity, callerUnit: callerUnitKey(street, extracted) }, validate);
        if (hit && numberedRouteKey(hit.street_line_1) === respelled) {
          return {
            attempted: true,
            recovered: { address_line1: hit.street_line_1, city: hit.city, state: hit.state, zip: hit.postal_code },
            candidates: [respelled],
            method: 'route_spelling',
            avResult: hit.avResult,
          };
        }
      }
    }

    // Phase 1: the street as heard — Autocomplete's own fuzzy matching.
    let method = 'autocomplete';
    let predictions = distinct((await autocomplete(`${street}, ${locality}`, { deadline }) || []).filter(matchesHouse));

    // Phase 1.5: re-hearings an upstream pass (contact-dictation decoder)
    // already produced — free candidates before spending our own model call.
    if (!predictions.length && extraStreetCandidates.length) {
      method = 'dictation';
      for (const candidate of extraStreetCandidates.slice(0, MAX_CANDIDATES)) {
        if (outOfBudget('dictation re-hearings')) break;
        const preds = await autocomplete(`${houseNumber} ${candidate}, ${locality}`, { deadline });
        predictions.push(...distinct((preds || []).filter(matchesHouse)));
      }
    }

    // Phase 2: our own phonetic re-hearings, anchored to the caller's house number.
    if (!predictions.length && !outOfBudget('phonetic re-hearings')) {
      method = 'phonetic';
      const candidates = await phonetic({ streetName, city: callerCity, state: extracted.state || 'FL', zip: callerZip, deadline });
      for (const candidate of candidates) {
        if (outOfBudget('phonetic autocompletes')) break;
        const preds = await autocomplete(`${houseNumber} ${candidate}, ${locality}`, { deadline });
        predictions.push(...distinct((preds || []).filter(matchesHouse)));
      }
    }
    return await resolveUnpredictedOrConfirm({
      predictions, street, extracted, houseNumber, callerZip, callerCity, deadline, outOfBudget, deps, validate, method,
    });
  } catch (err) {
    logger.warn(`[address-recovery] failed open: ${err.message}`);
    return { attempted: true, recovered: null, candidates: [], method: null };
  }
}

module.exports = {
  premiseKey,
  recoverStreetAddress,
  numberedRouteRespelling,
  fetchAutocompletePredictions,
  fetchPhoneticStreetCandidates,
  confirmPrediction,
  RECOVERABLE_STATUSES,
  houseNumberOf,
};
