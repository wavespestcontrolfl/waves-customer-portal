'use strict';

// Exclusion Pricing V2 (behind dark GATE_EXCLUSION_PRICING_V2):
//   - Whole-home minimums by ground-floor footprint: $795 / $1,095 / $1,495 / $1,995
//   - 1.50x two-story and 1.50x tile multipliers on roof/high points ONLY (never $210 tile bird boxes)
//   - Same-day Eastern-time $75 rodent inspection credit on whole-home exclusion (WaveGuard stays $0)
//   - Replaces 7%/10% trap_exclusion and full_remediation bundle cuts with that same-day credit
const EXCLUSION_PRICING_V2_WHOLE_HOME_MINIMUMS = Object.freeze([
  { maxSqFt: 1500, minimum: 795 },
  { maxSqFt: 2500, minimum: 1095 },
  { maxSqFt: 3500, minimum: 1495 },
  { maxSqFt: Infinity, minimum: 1995 },
]);
const EXCLUSION_PRICING_V2_TWO_STORY_MULTIPLIER = 1.5;
const EXCLUSION_PRICING_V2_TILE_MULTIPLIER = 1.5;
const SAME_DAY_CREDIT_EXPIRED_CODE = 'SAME_DAY_CREDIT_EXPIRED';
const SAME_DAY_CREDIT_EXPIRED_ERROR = 'The same-day $75 rodent inspection credit has expired. Please reload the page to review the updated total before accepting.';
const EASTERN_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});

function etDateKey(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return EASTERN_DATE_FMT.format(d);
}
function normalizeStored(estData) {
  if (!estData) return null;
  if (typeof estData === 'string') { try { return JSON.parse(estData); } catch { return null; } }
  return typeof estData === 'object' ? estData : null;
}
function wholeHomeMinimumV2(homeSqFt) {
  const sqFt = Number(homeSqFt) > 0 ? Number(homeSqFt) : 2000;
  return EXCLUSION_PRICING_V2_WHOLE_HOME_MINIMUMS.find((b) => sqFt <= b.maxSqFt).minimum;
}
function resolveExclusionPricingV2(input) {
  if (input && typeof input.exclusionPricingV2Replay === 'boolean') return input.exclusionPricingV2Replay;
  if (input && typeof input.exclusionPricingV2 === 'boolean') return input.exclusionPricingV2;
  if (input && input.legacyRodentAudit1202 === true) return false;
  return require('../../config/feature-gates').exclusionPricingV2Live() === true;
}
function exclusionWaivesEmbeddedInspection(services, input) {
  return Boolean(services?.exclusion?.waiveInspection || (resolveExclusionPricingV2(input) && services?.rodentInspection));
}
function resolveSameDayWholeHomeEligible(input) {
  if (!resolveExclusionPricingV2(input)) return false;
  if (input && typeof input.sameDayWholeHomeEligible === 'boolean') return input.sameDayWholeHomeEligible;
  return true;
}
function resolvedSameDayDateEt(input, now = new Date()) {
  if (input && typeof input.exclusionSameDayCreditDateEt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.exclusionSameDayCreditDateEt)) {
    return input.exclusionSameDayCreditDateEt;
  }
  return etDateKey(now);
}
function wasWaivedSolelyBySameDayCredit(options, workSubtotal, ins) {
  if (!options || options.exclusionPricingV2 !== true || options.sealScope !== 'whole_home' || options.sameDayWholeHomeEligible !== true) return false;
  if (options.waiveInspection || options.hasServiceOptIn || Number(options.approvedTotalForWaiver || 0) >= ins.waiveIfApprovedTotalOver) return false;
  if (options.legacyRodentAudit1202 !== true && (options.waveGuardMember === true || workSubtotal >= ins.waiveIfApprovedTotalOver)) return false;
  return true;
}
function sameDayCreditLineFields(applied) {
  return applied === true ? { sameDayInspectionCreditApplied: true } : {};
}
function exclusionPricingV2MetadataFields(input, now = new Date(), { sameDayCreditApplied = false } = {}) {
  const active = resolveExclusionPricingV2(input);
  if (!active) return { exclusionPricingV2: false };
  return {
    exclusionPricingV2: true,
    exclusionSameDayCreditDateEt: resolvedSameDayDateEt(input, now),
    ...(sameDayCreditApplied === true ? { sameDayInspectionCreditApplied: true } : {}),
  };
}
function readAuthoritativeStamp(root) {
  if (!root || typeof root !== 'object') return null;
  const { storedEstimateContainer, storedRodentExclusionRows } = require('../estimate-result-container');
  const meta = storedEstimateContainer(root)?.pricingMetadata;
  if (meta && typeof meta.exclusionPricingV2 === 'boolean') return meta.exclusionPricingV2;
  const rows = storedRodentExclusionRows(root);
  if (rows.some((r) => r && r.exclusionPricingV2 === true)) return true;
  if (rows.some((r) => r && r.exclusionPricingV2 === false)) return false;
  if (rows.length > 0) return false;
  if (root.pricingMetadata && typeof root.pricingMetadata.exclusionPricingV2 === 'boolean') return root.pricingMetadata.exclusionPricingV2;
  return null;
}
function readDateFromRows(rows) {
  const hit = rows.find((r) => typeof r?.exclusionSameDayCreditDateEt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.exclusionSameDayCreditDateEt));
  return hit ? hit.exclusionSameDayCreditDateEt : null;
}
function savedSameDayCreditDateEt(estData) {
  const root = normalizeStored(estData);
  if (!root) return null;
  const { storedEstimateContainer, storedRodentExclusionRows } = require('../estimate-result-container');
  const meta = storedEstimateContainer(root)?.pricingMetadata;
  if (typeof meta?.exclusionSameDayCreditDateEt === 'string') return meta.exclusionSameDayCreditDateEt;
  const rowDate = readDateFromRows(storedRodentExclusionRows(root));
  if (rowDate) return rowDate;
  if (typeof root.pricingMetadata?.exclusionSameDayCreditDateEt === 'string') return root.pricingMetadata.exclusionSameDayCreditDateEt;
  const ts = root.sendSnapshot?.frozenAt || root.deliveryState?.firstDeliveredAt || root.deliveryState?.lastDeliveredAt || root.calculatedAt;
  return ts ? etDateKey(ts) : null;
}
function hasStoredExclusionInput(root) {
  if (!root || typeof root !== 'object') return false;
  if (root.inputs?.services?.exclusion || root.engineInputs?.services?.exclusion) return true;
  const reqServices = root.engineRequest?.selectedServices;
  if (Array.isArray(reqServices) && reqServices.includes('exclusion')) return true;
  return Boolean(root.form && (root.form.svcExclusion || root.form.services?.exclusion));
}
function savedExclusionPricingV2Signal(estData) {
  const root = normalizeStored(estData);
  if (!root) return undefined;
  const stamped = readAuthoritativeStamp(root);
  if (typeof stamped === 'boolean') return stamped;
  if (hasStoredExclusionInput(root)) return false;
  return undefined;
}
function readExplicitExclusionPricingV2Stamp(estData) {
  const stamped = readAuthoritativeStamp(normalizeStored(estData));
  return typeof stamped === 'boolean' ? stamped : undefined;
}
function savedExclusionPricingV2ReplayObject(estData, { now = new Date(), acceptedAt = null } = {}) {
  const root = normalizeStored(estData);
  const flag = savedExclusionPricingV2Signal(root);
  if (flag !== true) return { exclusionPricingV2Replay: typeof flag === 'boolean' ? flag : undefined, sameDayWholeHomeEligible: undefined, exclusionSameDayCreditDateEt: undefined };
  const quoteDateEt = savedSameDayCreditDateEt(root);
  const refDateEt = etDateKey(acceptedAt || now);
  return {
    exclusionPricingV2Replay: true,
    sameDayWholeHomeEligible: Boolean(quoteDateEt && refDateEt && quoteDateEt === refDateEt),
    exclusionSameDayCreditDateEt: quoteDateEt || undefined,
  };
}
function containerAllRows(container) {
  if (Array.isArray(container?.lineItems)) return container.lineItems;
  return [...(container?.oneTime?.items || []), ...(container?.oneTime?.specItems || [])];
}
function hasSameDayInspectionCreditStamp(estData) {
  const root = normalizeStored(estData);
  if (!root || savedExclusionPricingV2Signal(root) !== true) return false;
  const erc = require('../estimate-result-container');
  const container = erc.storedEstimateContainer(root);
  if (container?.pricingMetadata?.sameDayInspectionCreditApplied === true || root.pricingMetadata?.sameDayInspectionCreditApplied === true) return true;
  const rows = erc.storedRodentExclusionRows(root);
  if (rows.some((r) => r?.sameDayInspectionCreditApplied === true)) return true;
  return containerAllRows(container).some((r) => r?.waiveReason === 'whole_home_exclusion_same_day_credit');
}
// True when a V2 whole-home quote's same-day $75 inspection credit expired before acceptance (or today if unaccepted).
function hasExpiredSameDayWholeHomeCredit(estData, estimate, now = new Date()) {
  const root = normalizeStored(estData);
  if (!hasSameDayInspectionCreditStamp(root)) return false;
  const quoteDateEt = savedSameDayCreditDateEt(root);
  const refDateEt = etDateKey(estimate?.accepted_at || estimate?.price_locked_at || now);
  return Boolean(quoteDateEt && refDateEt && quoteDateEt !== refDateEt);
}
const hasPaidInspectionLine = (items) => Array.isArray(items) && items.some((r) => (r?.component === 'inspect_fee' || r?.service === 'rodent_inspection') && Number(r?.price) > 0);
const isExclusionRow = (r) => r?.service === 'rodent_exclusion' || r?.service === 'exclusion';
function buildExpiredInspectRow(fee) {
  return {
    service: 'rodent_exclusion', component: 'inspect_fee',
    name: 'Rodent Exclusion — Inspection & Assessment', label: 'Rodent Exclusion — Inspection & Assessment',
    price: fee, detail: `$${fee} diagnostic inspection (same-day credit expired)`,
  };
}
function unwaiveSameDayInspectionInArray(items, fee) {
  if (!Array.isArray(items)) return false;
  let changed = false;
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]?.waiveReason !== 'whole_home_exclusion_same_day_credit') continue;
    items[i] = { ...items[i], price: fee, waived: false, waiveReason: undefined, detail: `$${fee} diagnostic inspection (same-day credit expired)` };
    changed = true;
  }
  return changed;
}
function appendExpiredInspectToV1(ot, cloneResult, fee) {
  const row = buildExpiredInspectRow(fee);
  const specHasExcl = (Array.isArray(ot.specItems) && ot.specItems.some(isExclusionRow))
    || (Array.isArray(cloneResult.specItems) && cloneResult.specItems.some(isExclusionRow));
  if (specHasExcl) {
    if (Array.isArray(ot.specItems)) ot.specItems.push({ ...row });
    if (Array.isArray(cloneResult.specItems) && cloneResult.specItems !== ot.specItems) cloneResult.specItems.push({ ...row });
    return true;
  }
  if (Array.isArray(ot.items)) { ot.items.push(row); return true; }
  return false;
}
function adjustV1ResultForExpiredCredit(clone, fee) {
  const ot = clone.result?.oneTime;
  if (!ot) return false;
  const arrays = [ot.items, ot.specItems, clone.result.specItems].filter(Array.isArray);
  if (arrays.some(hasPaidInspectionLine)) return false;
  const unwaived = arrays.reduce((hit, arr) => unwaiveSameDayInspectionInArray(arr, fee) || hit, false);
  const added = unwaived || appendExpiredInspectToV1(ot, clone.result, fee);
  if (!added) return false;
  ot.total = Math.round(((Number(ot.total) || 0) + fee) * 100) / 100;
  if (Number(clone.onetimeTotalBase) > 0) clone.onetimeTotalBase = Math.round((Number(clone.onetimeTotalBase) + fee) * 100) / 100;
  return true;
}
function adjustEngineResultForExpiredCredit(clone, fee) {
  const items = clone.engineResult?.lineItems;
  if (!Array.isArray(items) || hasPaidInspectionLine(items)) return false;
  if (!unwaiveSameDayInspectionInArray(items, fee)) items.push(buildExpiredInspectRow(fee));
  const totals = clone.engineResult.totals;
  if (totals && Number.isFinite(Number(totals.oneTime))) totals.oneTime = Math.round((Number(totals.oneTime) + fee) * 100) / 100;
  return true;
}
function withExpiredSameDayInspectionFee(estData, estimate, now = new Date()) {
  if (!hasExpiredSameDayWholeHomeCredit(estData, estimate, now)) return estData;
  const root = normalizeStored(estData);
  if (!root || root.sameDayInspectionFeeRestored === true || (!root.result?.oneTime && !root.engineResult?.lineItems)) return estData;
  const fee = Number(require('./constants').RODENT?.inspection?.fee || 75);
  const clone = structuredClone(root);
  const adjustedV1 = adjustV1ResultForExpiredCredit(clone, fee);
  const adjustedEngine = adjustEngineResultForExpiredCredit(clone, fee);
  if (!adjustedV1 && !adjustedEngine) return estData;
  clone.sameDayInspectionFeeRestored = true;
  return clone;
}
function sameDayCreditDataFields(estData, estimate, now = new Date()) {
  if (!hasSameDayInspectionCreditStamp(estData)) return {};
  return { sameDayCreditActive: !hasExpiredSameDayWholeHomeCredit(estData, estimate, now) };
}
function sameDayCreditDriftRefusal(estData, estimate, body, now = new Date()) {
  if (!hasExpiredSameDayWholeHomeCredit(estData, estimate, now)) return null;
  if (body?.acceptedSameDayCreditActive === false) return null;
  return { code: SAME_DAY_CREDIT_EXPIRED_CODE, error: SAME_DAY_CREDIT_EXPIRED_ERROR };
}
function assertNoSameDayCreditDrift(estData, estimate, body, now = new Date()) {
  const refusal = sameDayCreditDriftRefusal(estData, estimate, body, now);
  if (refusal) throw Object.assign(new Error(refusal.error), { status: 409, code: refusal.code, isOperational: true });
}
function stampSameDayCreditOnEstimate(pricingMetadata, lineItems, summary) {
  const applied = summary?.sameDayInspectionCreditApplied === true
    || (Array.isArray(lineItems) && lineItems.some((li) => li?.waiveReason === 'whole_home_exclusion_same_day_credit'));
  if (!applied) return;
  if (pricingMetadata && typeof pricingMetadata === 'object') pricingMetadata.sameDayInspectionCreditApplied = true;
  for (const li of (Array.isArray(lineItems) ? lineItems : [])) {
    if (li && (li.service === 'rodent_exclusion' || li.service === 'exclusion')) li.sameDayInspectionCreditApplied = true;
  }
}
function applyExpiredSameDayCreditToAcceptUpdates(estData, estimate, estDataForPricing, oneTimeTotal, acceptedUpdates) {
  if (estDataForPricing === estData) return;
  const targetData = acceptedUpdates.estimate_data ? withExpiredSameDayInspectionFee(acceptedUpdates.estimate_data, estimate) : estDataForPricing;
  acceptedUpdates.estimate_data = typeof targetData === 'string' ? targetData : JSON.stringify(targetData);
  if (Number(oneTimeTotal) > 0 && Number(estimate.onetime_total || 0) !== Number(oneTimeTotal)) {
    acceptedUpdates.onetime_total = Number(oneTimeTotal);
  }
}
function stampExclusionPricingV2OnLine(line, input, now = new Date()) {
  const active = resolveExclusionPricingV2(input);
  if (!active || !line || (line.service !== 'rodent_exclusion' && line.service !== 'exclusion')) return;
  line.exclusionPricingV2 = true;
  const dateEt = resolvedSameDayDateEt(input, now);
  if (dateEt) line.exclusionSameDayCreditDateEt = dateEt;
}
function exclusionPricingV2RowFields(row) {
  if (!row || row.exclusionPricingV2 !== true) return {};
  return {
    exclusionPricingV2: true,
    ...(row.exclusionSameDayCreditDateEt ? { exclusionSameDayCreditDateEt: row.exclusionSameDayCreditDateEt } : {}),
    ...(row.sameDayInspectionCreditApplied === true ? { sameDayInspectionCreditApplied: true } : {}),
  };
}
function twoStoryMultiplierForExclusion(options, cfg) {
  return options && options.exclusionPricingV2 === true
    ? EXCLUSION_PRICING_V2_TWO_STORY_MULTIPLIER
    : Number(cfg && cfg.modifiers && cfg.modifiers.twoStory);
}
function wholeHomeInspectionCreditApplies(exclusionPricingV2, summary, input) {
  return exclusionPricingV2 === true
    && resolveSameDayWholeHomeEligible(input) === true
    && Boolean(summary && summary.sealScope === 'whole_home' && !summary.quoteRequired);
}
function attachFrozenSameDayDate(estData, frozen) {
  const dateEt = savedSameDayCreditDateEt(estData);
  if (dateEt) frozen.exclusionSameDayCreditDateEt = dateEt;
  if (hasSameDayInspectionCreditStamp(estData)) frozen.sameDayInspectionCreditApplied = true;
  return frozen;
}

module.exports = {
  EXCLUSION_PRICING_V2_WHOLE_HOME_MINIMUMS, EXCLUSION_PRICING_V2_TWO_STORY_MULTIPLIER, EXCLUSION_PRICING_V2_TILE_MULTIPLIER,
  SAME_DAY_CREDIT_EXPIRED_CODE, SAME_DAY_CREDIT_EXPIRED_ERROR,
  etDateKey, wholeHomeMinimumV2, resolveExclusionPricingV2, exclusionWaivesEmbeddedInspection,
  resolveSameDayWholeHomeEligible, resolvedSameDayDateEt, wasWaivedSolelyBySameDayCredit, sameDayCreditLineFields,
  exclusionPricingV2MetadataFields, savedExclusionPricingV2Signal, readExplicitExclusionPricingV2Stamp,
  savedSameDayCreditDateEt, savedExclusionPricingV2ReplayObject, hasSameDayInspectionCreditStamp,
  hasExpiredSameDayWholeHomeCredit, withExpiredSameDayInspectionFee, sameDayCreditDataFields, sameDayCreditDriftRefusal,
  assertNoSameDayCreditDrift, stampSameDayCreditOnEstimate, applyExpiredSameDayCreditToAcceptUpdates,
  stampExclusionPricingV2OnLine, exclusionPricingV2RowFields, twoStoryMultiplierForExclusion, wholeHomeInspectionCreditApplies,
  attachFrozenSameDayDate,
};
