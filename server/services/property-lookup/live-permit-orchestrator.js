'use strict';

/**
 * Coordinates on-demand live Accela building-permit lookups with lookup-cache,
 * cooldown windows, refresh carry-forward, and non-clobbering pool-permit merges.
 */
const { lookupPermitFactsLive } = require('../../config/feature-gates');
const {
  getStoredLivePermitEvidence,
  attachPermitBuildingFactsToCachedLookup,
  attachPermitLiveStatusToCachedLookup,
  mergePoolPermitsToCachedLookup,
} = require('./lookup-cache');
const {
  lookupLiveAccelaPermits,
  PARSER_VERSION: LIVE_PERMIT_PARSER_VERSION,
  DEFAULT_BUDGET_MS: LIVE_PERMIT_BUDGET_MS,
  isLivePermitLookupDisabled,
} = require('./accela-live-permit-lookup');
const { homeSizeIsSettled } = require('./new-home-size');

const LIVE_PERMIT_NOT_FOUND_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const LIVE_PERMIT_RETRY_TTL_MS = 6 * 60 * 60 * 1000;
const LIVE_PERMIT_TRANSIENT_OUTCOMES = new Set(['unavailable', 'timeout', 'incomplete']);
const hasConditionedSqft = (facts) => Number(facts?.conditionedSqft) > 0;
const hasLiveBuildingFacts = (facts) => hasConditionedSqft(facts) && facts?.source === 'accela_live';
const hasPoolPermitEvidence = (permits) => Boolean(permits && (permits.poolPermit || permits.enclosurePermit));
const isSyncedPoolPermit = (permit) => Boolean(permit && permit.status !== undefined && permit.source !== 'accela_live');

function mergePoolPermitsInMemory(existing, incoming) {
  if (!hasPoolPermitEvidence(incoming)) return existing;
  const base = existing && typeof existing === 'object' ? existing : {};
  return {
    ...base,
    poolPermit: base.poolPermit || incoming.poolPermit || null,
    enclosurePermit: base.enclosurePermit || incoming.enclosurePermit || null,
  };
}

function buildPermitLiveStatus(outcome, agency, nowMs = Date.now()) {
  const ttl = LIVE_PERMIT_TRANSIENT_OUTCOMES.has(outcome) ? LIVE_PERMIT_RETRY_TTL_MS : LIVE_PERMIT_NOT_FOUND_TTL_MS;
  return {
    outcome,
    agency: agency || null,
    checkedAt: new Date(nowMs).toISOString(),
    retryAfter: new Date(nowMs + ttl).toISOString(),
    parserVersion: LIVE_PERMIT_PARSER_VERSION,
  };
}

function livePermitStatusInCooldown(record, nowMs = Date.now()) {
  const st = record?._permitLiveStatus;
  if (!st || st.parserVersion !== LIVE_PERMIT_PARSER_VERSION) return false;
  const retryAt = Date.parse(st.retryAfter);
  return Number.isFinite(retryAt) && retryAt > nowMs;
}

function livePermitRuntimeAllowed(options) {
  if (!lookupPermitFactsLive() || options?.livePermitLookup !== true || options?.cacheOnly) return false;
  if (isLivePermitLookupDisabled()) return false;
  const inTest = process.env.NODE_ENV === 'test' && process.env.LIVE_PERMIT_LOOKUP_IN_TEST !== '1';
  return !inTest || typeof options?._livePermitLookupFn === 'function';
}

function recordEligibleForLivePermit(record, address, options, { isUnitAddress, isCommercialRecord }, nowMs = Date.now()) {
  if (!record || homeSizeIsSettled(record) || hasConditionedSqft(record._permitBuildingFacts)) return false;
  if (record._multiSitusParcel || isUnitAddress(address) || isCommercialRecord(record)) return false;
  return !(options?._fromCache && livePermitStatusInCooldown(record, nowMs));
}

function resolveLivePermitGeo(record, geo) {
  return {
    county: record._parcel?.county || record.county || geo?.county || null,
    zip: geo?.zip || record._geoLocality?.zip || record.zipCode || null,
  };
}

function startLivePermitLookup(record, address, options, ctx) {
  if (!livePermitRuntimeAllowed(options) || !recordEligibleForLivePermit(record, address, options, ctx)) return null;
  if (ctx.budgetMs < 1500) return null;
  const fn = typeof options?._livePermitLookupFn === 'function' ? options._livePermitLookupFn : lookupLiveAccelaPermits;
  const { county, zip } = resolveLivePermitGeo(record, ctx.geo);
  return Promise.resolve()
    .then(() => fn({ address, county, zip, streetMatcher: ctx.streetMatcher, budgetMs: ctx.budgetMs }))
    .catch(() => ({ outcome: 'unavailable', facts: null, poolPermits: null, agency: null }));
}

async function persistLivePermitPatch(address, record, { foundFacts, poolPermits }) {
  if (foundFacts) await attachPermitBuildingFactsToCachedLookup(address, foundFacts);
  if (record._permitLiveStatus) await attachPermitLiveStatusToCachedLookup(address, record._permitLiveStatus);
  if (hasPoolPermitEvidence(poolPermits)) await mergePoolPermitsToCachedLookup(address, poolPermits);
}

async function applyLivePermitLookupResult(record, liveResult, { priorPermitFacts = null, address, persist = false } = {}) {
  if (!record || !liveResult) return;
  const { outcome, facts, poolPermits, agency } = liveResult;
  const foundFacts = hasConditionedSqft(facts) ? facts : null;
  if (foundFacts) {
    record._permitBuildingFacts = foundFacts;
    record._permitLiveStatus = buildPermitLiveStatus('found', agency);
  } else if (hasLiveBuildingFacts(priorPermitFacts) && LIVE_PERMIT_TRANSIENT_OUTCOMES.has(outcome)) {
    record._permitBuildingFacts = priorPermitFacts;
    record._permitLiveStatus = buildPermitLiveStatus(outcome, agency);
  } else if (outcome && outcome !== 'disabled' && outcome !== 'unsupported') {
    record._permitLiveStatus = buildPermitLiveStatus(outcome, agency);
  }
  if (hasPoolPermitEvidence(poolPermits)) {
    record._poolPermits = mergePoolPermitsInMemory(record._poolPermits, poolPermits);
  }
  if (persist) await persistLivePermitPatch(address, record, { foundFacts, poolPermits });
}

async function readPriorLivePermitEvidence(address) {
  return lookupPermitFactsLive() ? getStoredLivePermitEvidence(address) : { facts: null, poolPermits: null };
}

function capLivePermitBudget(remainingMs, responseMarginMs) {
  return Math.min(LIVE_PERMIT_BUDGET_MS, Math.max(0, remainingMs - responseMarginMs));
}

async function backfillCachedLivePermit(record, address, options, ctx) {
  const promise = startLivePermitLookup(record, address, { ...options, _fromCache: true }, ctx);
  if (promise) await applyLivePermitLookupResult(record, await promise, { address, persist: ctx.persist });
}

function launchFreshLivePermitLookup(record, address, options, ctx) {
  return { budgetMs: ctx.budgetMs, promise: startLivePermitLookup(record, address, options, ctx) };
}

async function finishFreshLivePermitLookup(record, run, { address }) {
  if (!record) return;
  const liveOut = run?.promise ? await run.promise : null;
  const needPrior = !liveOut || LIVE_PERMIT_TRANSIENT_OUTCOMES.has(liveOut?.outcome);
  const prior = needPrior ? await readPriorLivePermitEvidence(address) : { facts: null, poolPermits: null };
  const priorFacts = homeSizeIsSettled(record) ? null : prior.facts;
  if (liveOut) {
    await applyLivePermitLookupResult(record, liveOut, { priorPermitFacts: priorFacts, address, persist: false });
  } else if (hasLiveBuildingFacts(priorFacts) && !hasConditionedSqft(record._permitBuildingFacts)) {
    record._permitBuildingFacts = priorFacts;
  }
  if (hasPoolPermitEvidence(prior.poolPermits)) {
    record._poolPermits = mergePoolPermitsInMemory(record._poolPermits, prior.poolPermits);
  }
}

module.exports = {
  isSyncedPoolPermit,
  capLivePermitBudget,
  backfillCachedLivePermit,
  launchFreshLivePermitLookup,
  finishFreshLivePermitLookup,
};
