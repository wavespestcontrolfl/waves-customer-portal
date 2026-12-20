'use strict';

// WaveGuard bundle tier-upgrade guard for integrity.visit_base_price_fix:
// requires proven undiscounted Bronze basis, honors saved lawn/pest floors and
// annual rounding, bounds suppression by the accepted Bronze list price so
// overcharges are never dismissed, and retires/reactivates auto-stale rows.

const { loadWaveguardTierDiscounts, tierDiscountRate } = require('../account-integrity-tier-button');
const { LAWN_PRICING_V2, PEST } = require('../pricing-engine/constants');
const {
  estimateLawnFloorArmed,
  estimatePestFloorSignal,
  savedLawnMinimumAfterDiscountSignal,
} = require('../estimate-floor-signal-replay');
const { estimateLawnProgramMinimumSignal } = require('../estimate-converter');
const { upsertProposal, buildIdempotencyKey } = require('./proposal-store');

const PENNY_TOLERANCE_CENTS = 5;
const TIER_RANK = Object.freeze({ bronze: 0, silver: 1, gold: 2, platinum: 3 });
const AUTO_RETIRE_VIA = 'auto';

function money(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return fallback; }
}

function normTierKey(tier) {
  const key = String(tier || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(TIER_RANK, key) ? key : null;
}

async function safeLoadTierDiscounts(conn, opts = {}) {
  try {
    if (typeof conn !== 'function') return { available: false, rates: {} };
    return await loadWaveguardTierDiscounts(conn, opts);
  } catch {
    return { available: false, rates: {} };
  }
}

function estimateTierKeyForUpgrade(est, discountCtx) {
  const known = normTierKey(discountCtx?.estimateTier?.tier) || normTierKey(est?.waveguard_tier);
  if (known) return known;
  const data = parseJson(est?.estimate_data, {}) || {};
  const rec = data.result?.recurring || data.engineResult?.recurring || data.recurring || {};
  return normTierKey(rec.waveGuardTier || rec.tier) || 'bronze';
}

function isLineWaveguardTierEligible(matchLine, visit) {
  const raw = matchLine?.sourceLine || {};
  const { lineFlagsBlockPercentDiscount } = require('../pricing-engine/discount-engine');
  if (lineFlagsBlockPercentDiscount(raw)) return false;
  if (raw.waveGuardDiscountEligible === true) return true;
  const { recurringServiceReceivesTierDiscount } = require('../../routes/estimate-public');
  return recurringServiceReceivesTierDiscount({
    ...raw,
    service: raw.service || matchLine?.serviceKey || visit.service_key_snapshot || visit.service_key || undefined,
  });
}

function hasManualOrLineDiscount(raw) {
  if (money(raw.manualFinalAnnual) !== null || money(raw.manualFinalPerVisit) !== null || money(raw.manualFinalOneTime) !== null) {
    return true;
  }
  return Number(raw.discount?.effectiveDiscount) > 0 || Number(raw.discountPercent) > 0 || Number(raw.discountAmount) > 0;
}

function isV2UndiscountedEngineLine(raw, amount) {
  const basePrice = money(raw.basePrice);
  const visits = Number(raw.visitsPerYear);
  const annual = money(raw.annualAfterDiscount);
  if (basePrice === null || annual === null || !(visits > 0)) return false;
  if (Math.round(basePrice * 100) !== Math.round(amount * 100)) return false;
  return Math.abs(Math.round(annual * 100) - Math.round(basePrice * visits * 100)) <= PENNY_TOLERANCE_CENTS;
}

function isProvenUndiscountedBronzeLine(matchLine, quote, discountCtx) {
  if (!quote || !quote.breakdownAvailable || quote.savings !== 0) return false;
  if (matchLine.parentRecurringDiscounted || (quote.discounts && quote.discounts.length)) return false;
  if (discountCtx && (discountCtx.tierDiscounted || discountCtx.manualName)) return false;
  const raw = matchLine.sourceLine || {};
  if (hasManualOrLineDiscount(raw)) return false;
  return Boolean(quote.provenUndiscounted || isV2UndiscountedEngineLine(raw, quote.amount));
}

function isLawnLine(raw, matchLine, visit) {
  return /lawn/i.test(`${raw.service || ''} ${matchLine?.serviceKey || ''} ${visit.service_key_snapshot || ''} ${visit.service_key || ''}`);
}

function stampedLawnMinAfterDiscount(data) {
  const fromReplay = savedLawnMinimumAfterDiscountSignal(data).lawnMinimumPerVisitAfterDiscount;
  if (Number.isFinite(fromReplay) && fromReplay >= 0) return fromReplay;
  const roots = [data?.result, data?.engineResult, data].filter(Boolean);
  for (const r of roots) {
    for (const meta of [r.pricingMetadata, r.routingMetadata]) {
      const val = meta?.lawnMinimumPerVisitAfterDiscount;
      if (val !== null && val !== undefined && Number.isFinite(Number(val)) && Number(val) >= 0) return Number(val);
    }
  }
  return null;
}

function hasArmedComplexFloor(isLawn, data) {
  if (isLawn) {
    return estimateLawnFloorArmed(data) === true || Number(estimateLawnProgramMinimumSignal(data)) > 0;
  }
  return estimatePestFloorSignal(data)?.armed === true || PEST.enforceFloorPostDiscount === true;
}

function applyLawnPerVisitFloor(rawPerVisit, baseAmount, data) {
  const saved = stampedLawnMinAfterDiscount(data);
  if (saved !== null) return Math.min(baseAmount, Math.max(rawPerVisit, saved));
  const liveMin = Number(LAWN_PRICING_V2.minimumPerVisitAfterDiscount) || 55;
  return rawPerVisit < liveMin ? null : rawPerVisit;
}

function computeEngineTierAdjusted(est, visit, matchLine, baseAmount, liveRate) {
  const raw = matchLine?.sourceLine || {};
  const data = parseJson(est?.estimate_data, {}) || {};
  const lawn = isLawnLine(raw, matchLine, visit);
  if (hasArmedComplexFloor(lawn, data)) return null;
  const visits = Number(raw.visitsPerYear);
  const annualBefore = visits > 0 ? money(raw.annualBeforeDiscount ?? raw.annualAfterDiscount ?? baseAmount * visits) : null;
  const rawPerVisit = annualBefore > 0 ? money(money(annualBefore * (1 - liveRate)) / visits) : money(baseAmount * (1 - liveRate));
  return lawn ? applyLawnPerVisitFloor(rawPerVisit, baseAmount, data) : rawPerVisit;
}

function boundTierAdjustedResult(currentPrice, baseAmount, tierAdjusted) {
  const curCents = currentPrice != null ? Math.round(currentPrice * 100) : null;
  const baseCents = Math.round(baseAmount * 100);
  const overList = curCents != null && curCents > baseCents + PENNY_TOLERANCE_CENTS;
  if (tierAdjusted == null) return overList ? { amount: baseAmount } : { blocked: true };
  if (overList) return { amount: tierAdjusted };
  const tierCents = Math.round(tierAdjusted * 100);
  if (curCents != null && Math.abs(curCents - tierCents) <= PENNY_TOLERANCE_CENTS) return { blocked: true, tierValid: true };
  if (curCents != null && curCents > tierCents + PENNY_TOLERANCE_CENTS) return { blocked: true };
  return { amount: tierAdjusted };
}

function resolveTierUpgradedEstimateAmount(est, visit, matchLine, quote, discountCtx, tierDiscounts) {
  const baseAmount = money(quote.amount);
  const liveTier = visit.is_recurring === true && quote?.unit === 'application' && baseAmount > 0 ? normTierKey(visit.waveguard_tier) : null;
  const estTier = liveTier ? estimateTierKeyForUpgrade(est, discountCtx) : null;
  if (!liveTier || TIER_RANK[liveTier] <= TIER_RANK[estTier] || !isLineWaveguardTierEligible(matchLine, visit)) {
    return { amount: baseAmount };
  }
  const currentPrice = money(visit.estimated_price);
  if (!isProvenUndiscountedBronzeLine(matchLine, quote, discountCtx) || !tierDiscounts?.available || estTier !== 'bronze') {
    return boundTierAdjustedResult(currentPrice, baseAmount, null);
  }
  const liveRate = tierDiscountRate(liveTier, tierDiscounts.rates);
  const tierAdjusted = liveRate > 0 && liveRate < 1 ? computeEngineTierAdjusted(est, visit, matchLine, baseAmount, liveRate) : null;
  return boundTierAdjustedResult(currentPrice, baseAmount, tierAdjusted);
}

function buildLockedVisitForProof(visit, catalog, customer) {
  const svcMatch = visit.service_id ? catalog.find((r) => String(r.id) === String(visit.service_id)) : null;
  return {
    ...visit,
    service_key: visit.service_key_snapshot || svcMatch?.service_key || null,
    waveguard_tier: visit.waveguard_tier ?? customer?.waveguard_tier ?? null,
  };
}

function isAutoRetiredProposal(row) {
  return Boolean(row && row.status === 'stale' && row.reviewed_via === AUTO_RETIRE_VIA && !row.reviewer_id && !row.reviewed_at);
}

async function retireStalePendingPriceFix(database, visitId, opts) {
  if (!opts || opts.when === false || opts.dryRun || !visitId || typeof database !== 'function') return;
  try {
    let q = database('data_hygiene_proposals').where({
      rule_id: opts.ruleId,
      resource_type: 'scheduled_service',
      resource_id: visitId,
      status: 'pending',
    });
    if (opts.keepIdempotencyKey && q.whereNot) q = q.whereNot({ idempotency_key: opts.keepIdempotencyKey });
    if (!q.update) return;
    const res = q.update({ status: 'stale', reviewed_via: AUTO_RETIRE_VIA, updated_at: database.fn ? database.fn.now() : new Date() });
    await (res && res.returning ? res.returning('id') : res);
  } catch { /* read-only/mock clients without update ignore cleanly */ }
}

async function reactivateAutoRetiredProposal(database, idempotencyKey, runId) {
  if (!idempotencyKey || typeof database !== 'function') return false;
  try {
    const q = database('data_hygiene_proposals')
      .where({ idempotency_key: idempotencyKey, status: 'stale', reviewed_via: AUTO_RETIRE_VIA })
      .whereNull('reviewer_id')
      .whereNull('reviewed_at');
    if (!q.update) return false;
    const res = q.update({ status: 'pending', reviewed_via: null, run_id: runId || null, updated_at: database.fn ? database.fn.now() : new Date() });
    const rows = res && res.returning ? await res.returning('id') : await res;
    return Array.isArray(rows) ? rows.length > 0 : Number(rows || 0) > 0;
  } catch {
    return false;
  }
}

async function persistOrCheckPriceFixProposal(database, proposalInput, { visitId, ruleId, runId, dryRun }) {
  const idempotencyKey = buildIdempotencyKey(proposalInput);
  if (dryRun) {
    const existing = await database('data_hygiene_proposals')
      .where({ idempotency_key: idempotencyKey })
      .first('id', 'status', 'reviewed_via', 'reviewer_id', 'reviewed_at');
    return existing && !isAutoRetiredProposal(existing) ? 'duplicate' : 'would_create';
  }
  const res = await upsertProposal(proposalInput, { trx: database, run_id: runId });
  const reactivated = !res.inserted && await reactivateAutoRetiredProposal(database, idempotencyKey, runId);
  await retireStalePendingPriceFix(database, visitId, { ruleId, keepIdempotencyKey: idempotencyKey, dryRun });
  return res.inserted || reactivated ? 'created' : 'duplicate';
}

module.exports = {
  safeLoadTierDiscounts,
  resolveTierUpgradedEstimateAmount,
  buildLockedVisitForProof,
  isAutoRetiredProposal,
  retireStalePendingPriceFix,
  reactivateAutoRetiredProposal,
  persistOrCheckPriceFixProposal,
};
