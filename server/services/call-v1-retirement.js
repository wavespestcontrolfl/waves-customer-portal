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

function referralNameFromV2(v2Extraction) {
  const raw = v2Extraction?.customer_history?.referral_source;
  return referrerNameFromExtracted({ referred_by: raw }) || null;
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
  if (!referrerNameFromExtracted(normalized)) {
    const v2Referral = referralNameFromV2(v2Extraction);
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
