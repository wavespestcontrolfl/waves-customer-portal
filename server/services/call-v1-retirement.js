'use strict';

/**
 * Call V1 Extraction Retirement & Parallel Post-Commit Helpers (PR B3).
 *
 * Behind `GATE_CALL_RETIRE_V1_EXTRACTION` (strict 'true', dark by default,
 * named instant kill switch). When ON alongside V2 primary adoption, runs V2
 * first and synthesizes the canonical legacy-flat `extracted` object directly
 * from `flatView(v2.extraction)` (explicitly stripping `_v2` so legacy
 * `ai_extraction` never duplicates the enriched V2 payload), skipping the
 * redundant paid V1 extraction LLM call (~$15-$25/mo saved).
 *
 * If V2 fails or returns invalid schema, returns `{ v2Result, extracted: null,
 * elapsedMs }` so V1 fallback runs seamlessly while the downstream shadow stage
 * reuses that exact failed `v2Result` (attempting V2 at most ONCE per call) and
 * preserves real V2 provider latency in `stageTimings.extraction_v2_ms`.
 */

const { referrerNameFromExtracted } = require('../utils/call-lead-source');
const { mapSentimentToLegacy } = require('../utils/extraction-compat');
const { concreteServiceText } = require('../utils/workable-lead-signal');
const { heardAboutFromCallReferral } = require('./heard-about');

// Only populate legacy `referred_by` from explicit personal-referral evidence
// (e.g. "Neighbor Dave", "friend Sarah", "word of mouth", "son is a customer").
// General discovery channels ("Google", "ChatGPT", "Facebook", "Yelp",
// "website", "online reviews") stay in the existing `heard_about` path so they
// never steal marketing attribution from the dialed tracking line (Codex #8820 P2).
// "neighbor" alone says who was mentioned, not who sent the caller: it is no referral.
const PERSON_ONLY = /^(?:(?:an?|the|my|our|their|his|her|caller's)\s+)?(?:next[\s-]?door\s+)?(?:friend|neighbou?r|family|family member|relative|co-?worker)s?$/i;

function personalReferralNameFromV2(v2Extraction) {
  const raw = v2Extraction?.customer_history?.referral_source;
  const cleaned = referrerNameFromExtracted({ referred_by: raw });
  if (!cleaned || PERSON_ONLY.test(cleaned)) return null;
  return heardAboutFromCallReferral(cleaned) === 'friend_neighbor' ? cleaned : null;
}

function v2CategoryPrimaryLabel(v2Extraction) {
  const v2Category = v2Extraction && v2Extraction.service_request
    ? v2Extraction.service_request.primary_service_category
    : null;
  try {
    return require('../utils/lead-service-interest').v2PrimaryLabelForCategory(v2Category) || null;
  } catch {
    return null;
  }
}

function resolveV2ConcreteRequestedService(v2Extraction, normalized, v2CategoryLabel = null) {
  const existing = concreteServiceText(normalized.requested_service);
  if (existing) return existing;
  return concreteServiceText(normalized.specific_service_name)
    || concreteServiceText(v2CategoryLabel)
    || concreteServiceText(normalized.matched_service)
    || null;
}

function preferConcreteSpecificService(normalized, v2CategoryLabel = null) {
  const concreteSpecific = concreteServiceText(normalized.specific_service_name);
  if (concreteSpecific && !/^waves\s+assessment$/i.test(concreteSpecific)) {
    normalized.matched_service = concreteSpecific;
    return;
  }
  const familyLabel = concreteServiceText(v2CategoryLabel);
  if (familyLabel) {
    normalized.matched_service = familyLabel;
  }
}

function synthesizeExtractedFromV2(v2Extraction, {
  flatView,
  normalizeCallExtraction,
  etWallClock,
  knownCallerAudit = null,
} = {}) {
  if (!v2Extraction || typeof v2Extraction !== 'object') return null;
  const rawFlat = typeof flatView === 'function' ? flatView(v2Extraction) : {};
  // Strip `_v2` so legacy `ai_extraction` never duplicates the full enriched payload.
  const { _v2: _omitEnriched, ...legacyFlat } = rawFlat && typeof rawFlat === 'object' ? rawFlat : {};
  const normalized = typeof normalizeCallExtraction === 'function'
    ? normalizeCallExtraction(legacyFlat)
    : { ...legacyFlat };
  delete normalized._v2;
  const v2CategoryLabel = v2CategoryPrimaryLabel(v2Extraction);
  // flatView copies V2 `primary_service_category` verbatim into `requested_service`
  // (e.g. "other" when no service was discussed). Match pre-retirement V1/adopt
  // behavior by clearing non-service placeholders unless a concrete service label exists.
  normalized.requested_service = resolveV2ConcreteRequestedService(v2Extraction, normalized, v2CategoryLabel);
  // Prefer a concrete non-assessment catalog pick (or per-family primary label)
  // over the coarse category fallback (e.g. "Cockroach Treatment Service" instead
  // of "General Pest Control" for pest_general).
  preferConcreteSpecificService(normalized, v2CategoryLabel);
  // Map V2 superset sentiments (`angry`, `urgent_distress`, `confused`) into the
  // 4-value legacy enum expected by call_log.sentiment and CallRecordingsPanel.jsx.
  const mappedSentiment = mapSentimentToLegacy(v2Extraction.sentiment_and_lead?.sentiment ?? normalized.sentiment);
  if (mappedSentiment !== null || normalized.sentiment) {
    normalized.sentiment = mappedSentiment;
  }
  if (!referrerNameFromExtracted(normalized)) {
    const v2Referral = personalReferralNameFromV2(v2Extraction);
    if (v2Referral) normalized.referred_by = v2Referral;
  }
  if (typeof etWallClock === 'function') {
    const wallStart = etWallClock(legacyFlat.preferred_date_time);
    if (wallStart) normalized.preferred_date_time = wallStart;
    const wallFollowUp = etWallClock(legacyFlat.follow_up_date_time);
    if (wallFollowUp) normalized.follow_up_date_time = wallFollowUp;
  }
  return {
    ...normalized,
    ...(knownCallerAudit ? { known_caller: knownCallerAudit } : {}),
    v2_primary_adopted: true,
    v1_retired: true,
  };
}

async function maybePreRunV2ToRetireV1({
  enabled = false,
  runV2,
  isV2Extraction,
  synthesize,
  stageTimings = null,
  logger = null,
  maskedCallSid = '',
} = {}) {
  if (!enabled || typeof runV2 !== 'function') return null;
  const startedAt = Date.now();
  try {
    const v2Result = await runV2();
    const elapsedMs = Date.now() - startedAt;
    if (v2Result?.status === 'valid' && isV2Extraction(v2Result.extraction)) {
      const extracted = synthesize(v2Result.extraction);
      if (extracted) {
        if (stageTimings) {
          stageTimings.extraction_v2_ms = elapsedMs;
          stageTimings.extraction_v1_skipped = true;
        }
        return { v2Result, extracted, elapsedMs };
      }
    }
    if (logger) {
      logger.warn(`[call-proc] V2-first extraction did not validate (${v2Result?.status || 'unknown'}) for ${maskedCallSid} — falling back to V1 without retrying V2`);
    }
    // Carry the failed v2Result forward so downstream persists it without a second paid V2 call.
    return { v2Result: v2Result || { status: 'parse_failed', extraction: null, errors: null }, extracted: null, elapsedMs };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    if (logger) {
      logger.warn(`[call-proc] V2-first extraction threw for ${maskedCallSid} (${err.message}) — falling back to V1 without retrying V2`);
    }
    return {
      v2Result: { status: 'parse_failed', extraction: null, errors: [{ message: err.message }] },
      extracted: null,
      elapsedMs,
    };
  }
}

async function resolveV1OrPreRun(preRun, runV1Fn) {
  if (preRun && preRun.extracted) return preRun.extracted;
  return runV1Fn();
}

function preRunV2ElapsedMs(preRun, fallbackMs) {
  if (preRun && typeof preRun.elapsedMs === 'number' && Number.isFinite(preRun.elapsedMs)) {
    return preRun.elapsedMs;
  }
  return fallbackMs;
}

// Safely attach a non-throwing wrapper when launching an independent background
// promise (e.g. Lead Synopsis in parallel with CSR Coach scoring) so an early
// abandon on the sibling task never triggers an unhandled rejection.
function startGuardedParallelTask(fn, onError = null) {
  let promise;
  try {
    promise = Promise.resolve().then(() => fn());
  } catch (err) {
    if (typeof onError === 'function') onError(err);
    return Promise.resolve(null);
  }
  return promise.catch((err) => {
    if (typeof onError === 'function') onError(err);
    return null;
  });
}

module.exports = {
  synthesizeExtractedFromV2,
  maybePreRunV2ToRetireV1,
  resolveV1OrPreRun,
  preRunV2ElapsedMs,
  startGuardedParallelTask,
};
