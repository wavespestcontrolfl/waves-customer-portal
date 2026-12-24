'use strict';

const { validDateOnly } = require('../../utils/date-only');
// Exclusion Pricing V2 (behind dark GATE_EXCLUSION_PRICING_V2): whole-home minimums, 1.50x roof/high multipliers, same-day $75 credit.
const EXCLUSION_PRICING_V2_WHOLE_HOME_MINIMUMS = Object.freeze([{ maxSqFt: 1500, minimum: 795 }, { maxSqFt: 2500, minimum: 1095 }, { maxSqFt: 3500, minimum: 1495 }, { maxSqFt: Infinity, minimum: 1995 }]);
const EXCLUSION_PRICING_V2_TWO_STORY_MULTIPLIER = 1.5;
const EXCLUSION_PRICING_V2_TILE_MULTIPLIER = 1.5;
const SAME_DAY_CREDIT_EXPIRED_CODE = 'SAME_DAY_CREDIT_EXPIRED';
const SAME_DAY_CREDIT_EXPIRED_ERROR = 'The same-day $75 rodent inspection credit has expired. Please reload the page to review the updated total before accepting.';
const EASTERN_DATE_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const etDateKey = (value = new Date()) => { const d = value instanceof Date ? value : new Date(value); return Number.isNaN(d.getTime()) ? null : EASTERN_DATE_FMT.format(d); };
const normalizeStored = (estData) => (!estData ? null : (typeof estData === 'string' ? (() => { try { return JSON.parse(estData); } catch { return null; } })() : (typeof estData === 'object' ? estData : null)));
const wholeHomeMinimumV2 = (homeSqFt) => EXCLUSION_PRICING_V2_WHOLE_HOME_MINIMUMS.find((b) => (Number(homeSqFt) > 0 ? Number(homeSqFt) : 2000) <= b.maxSqFt).minimum;
function resolveExclusionPricingV2(input) {
  if (input && typeof input.exclusionPricingV2Replay === 'boolean') return input.exclusionPricingV2Replay;
  if (input && typeof input.exclusionPricingV2 === 'boolean') return input.exclusionPricingV2;
  if (input && input.legacyRodentAudit1202 === true) return false;
  return require('../../config/feature-gates').exclusionPricingV2Live() === true;
}
const manualExclusionWaiveAllowed = (services, input) => (
  input?.operatorAdjustmentsAllowed !== false
  && services?.exclusion?.operatorAdjustmentsAllowed !== false
  && Boolean(services?.exclusion?.waiveInspection)
);
const exclusionWaivesEmbeddedInspection = (services, input) => Boolean(
  manualExclusionWaiveAllowed(services, input) || (resolveExclusionPricingV2(input) && services?.rodentInspection),
);
const resolveSameDayWholeHomeEligible = (input) => (resolveExclusionPricingV2(input) ? (typeof input?.sameDayWholeHomeEligible === 'boolean' ? input.sameDayWholeHomeEligible : true) : false);
const resolvedSameDayDateEt = (input, now = new Date()) => (validDateOnly(input?.exclusionSameDayCreditDateEt) ? input.exclusionSameDayCreditDateEt : etDateKey(now));
function wasWaivedSolelyBySameDayCredit(options, workSubtotal, ins) {
  if (!options || options.exclusionPricingV2 !== true || options.sealScope !== 'whole_home' || options.sameDayWholeHomeEligible !== true) return false;
  if (options.waiveInspection || options.hasServiceOptIn || Number(options.approvedTotalForWaiver || 0) >= ins.waiveIfApprovedTotalOver) return false;
  return !(options.legacyRodentAudit1202 !== true && (options.waveGuardMember === true || workSubtotal >= ins.waiveIfApprovedTotalOver));
}
const sameDayCreditLineFields = (applied) => (applied === true ? { sameDayInspectionCreditApplied: true } : {});
const exclusionPricingV2MetadataFields = (input, now = new Date(), { sameDayCreditApplied = false } = {}) => (resolveExclusionPricingV2(input)
  ? { exclusionPricingV2: true, exclusionSameDayCreditDateEt: resolvedSameDayDateEt(input, now), ...(sameDayCreditApplied === true ? { sameDayInspectionCreditApplied: true } : {}) }
  : { exclusionPricingV2: false });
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
const readDateFromRows = (rows) => rows.find((r) => validDateOnly(r?.exclusionSameDayCreditDateEt))?.exclusionSameDayCreditDateEt || null;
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
  if (Array.isArray(root.engineRequest?.selectedServices) && root.engineRequest.selectedServices.some((s) => /^(rodent_)?exclusion$/i.test(String(s || '')))) return true;
  return Boolean(root.form && (root.form.svcExclusion || root.form.services?.exclusion));
}
function savedExclusionPricingV2Signal(estData) {
  const root = normalizeStored(estData);
  if (!root) return undefined;
  const stamped = readAuthoritativeStamp(root);
  return typeof stamped === 'boolean' ? stamped : (hasStoredExclusionInput(root) ? false : undefined);
}
const readExplicitExclusionPricingV2Stamp = (estData) => { const s = readAuthoritativeStamp(normalizeStored(estData)); return typeof s === 'boolean' ? s : undefined; };
function savedExclusionPricingV2ReplayObject(estData, { now = new Date(), acceptedAt = null } = {}) {
  const root = normalizeStored(estData); const flag = savedExclusionPricingV2Signal(root);
  if (flag !== true) return { exclusionPricingV2Replay: typeof flag === 'boolean' ? flag : undefined, sameDayWholeHomeEligible: undefined, exclusionSameDayCreditDateEt: undefined };
  const quoteDateEt = savedSameDayCreditDateEt(root); const refDateEt = etDateKey(acceptedAt || now);
  return { exclusionPricingV2Replay: true, sameDayWholeHomeEligible: Boolean(quoteDateEt && refDateEt && quoteDateEt === refDateEt), exclusionSameDayCreditDateEt: quoteDateEt || undefined };
}
const containerAllRows = (c) => (Array.isArray(c?.lineItems) ? c.lineItems : [...(c?.oneTime?.items || []), ...(c?.oneTime?.specItems || [])]);
function hasSameDayInspectionCreditStamp(estData) {
  const root = normalizeStored(estData);
  if (!root || savedExclusionPricingV2Signal(root) !== true) return false;
  const erc = require('../estimate-result-container'); const container = erc.storedEstimateContainer(root);
  if (container?.pricingMetadata?.sameDayInspectionCreditApplied === true || root.pricingMetadata?.sameDayInspectionCreditApplied === true) return true;
  if (erc.storedRodentExclusionRows(root).some((r) => r?.sameDayInspectionCreditApplied === true)) return true;
  return containerAllRows(container).some((r) => r?.waiveReason === 'whole_home_exclusion_same_day_credit');
}
function hasExpiredSameDayWholeHomeCredit(estData, estimate, now = new Date()) {
  const root = normalizeStored(estData);
  if (!hasSameDayInspectionCreditStamp(root)) return false;
  const quoteDateEt = savedSameDayCreditDateEt(root); const refDateEt = etDateKey(estimate?.accepted_at || estimate?.price_locked_at || now);
  return Boolean(quoteDateEt && refDateEt && quoteDateEt !== refDateEt);
}
const isExclusionRow = (r) => r?.service === 'rodent_exclusion' || r?.service === 'exclusion';
const hasPaidInspectionLine = (items) => Array.isArray(items) && items.some((r) => (r?.component === 'inspect_fee' || r?.service === 'rodent_inspection' || (isExclusionRow(r) && /inspection/i.test(String(r?.name || r?.label || '')))) && Number(r?.price) > 0);
const buildExpiredInspectRow = (fee) => ({ service: 'rodent_exclusion', component: 'inspect_fee', name: 'Rodent Exclusion — Inspection & Assessment', label: 'Rodent Exclusion — Inspection & Assessment', price: fee, detail: `$${fee} diagnostic inspection (same-day credit expired)` });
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
  const specHasExcl = (Array.isArray(ot.specItems) && ot.specItems.some(isExclusionRow)) || (Array.isArray(cloneResult.specItems) && cloneResult.specItems.some(isExclusionRow));
  if (specHasExcl) {
    if (Array.isArray(ot.specItems)) ot.specItems.push({ ...row });
    if (Array.isArray(cloneResult.specItems) && cloneResult.specItems !== ot.specItems) cloneResult.specItems.push({ ...row });
    return true;
  }
  if (Array.isArray(ot.items)) { ot.items.push(row); return true; }
  return false;
}
// The first-year total is the yearly plan plus the one-time total, so it moves with the one-time total. Zero means the
// pricing held it back (a line still needs a quote): it stays held back.
function withYear1Moved(totals, delta, key = 'year1') {
  return Number(totals?.[key]) > 0 && Number.isFinite(delta)
    ? { ...totals, [key]: Math.round((Number(totals[key]) + delta) * 100) / 100 }
    : totals;
}
function adjustV1ResultForExpiredCredit(clone, fee) {
  const ot = clone.result?.oneTime;
  if (!ot) return false;
  const arrays = [ot.items, ot.specItems, clone.result.specItems].filter(Array.isArray);
  if (arrays.some(hasPaidInspectionLine)) return false;
  if (!(arrays.reduce((hit, arr) => unwaiveSameDayInspectionInArray(arr, fee) || hit, false) || appendExpiredInspectToV1(ot, clone.result, fee))) return false;
  ot.total = Math.round(((Number(ot.total) || 0) + fee) * 100) / 100;
  if (clone.result.totals) clone.result.totals = withYear1Moved(clone.result.totals, fee);
  if (Number(clone.onetimeTotalBase) > 0) clone.onetimeTotalBase = Math.round((Number(clone.onetimeTotalBase) + fee) * 100) / 100;
  return true;
}
function adjustEngineResultForExpiredCredit(clone, fee) {
  const items = clone.engineResult?.lineItems;
  if (!Array.isArray(items) || hasPaidInspectionLine(items)) return false;
  if (!unwaiveSameDayInspectionInArray(items, fee)) items.push(buildExpiredInspectRow(fee));
  const summary = clone.engineResult.summary;
  if (summary && Number.isFinite(Number(summary.oneTimeTotal))) summary.oneTimeTotal = Math.round((Number(summary.oneTimeTotal) + fee) * 100) / 100;
  if (summary) clone.engineResult.summary = withYear1Moved(summary, fee, 'year1Total');
  const totals = clone.engineResult.totals;
  if (totals && Number.isFinite(Number(totals.oneTime))) totals.oneTime = Math.round((Number(totals.oneTime) + fee) * 100) / 100;
  return true;
}
const clearStaleSendSnapshotBundle = (clone) => { if (clone?.sendSnapshot && typeof clone.sendSnapshot === 'object') { clone.sendSnapshot = { ...clone.sendSnapshot }; delete clone.sendSnapshot.pricingBundle; delete clone.sendSnapshot.pricingBundleError; } };
const replayDateOpts = (deps = {}) => ({ acceptedAt: deps.storedEstimateRow?.accepted_at || deps.storedEstimateRow?.price_locked_at || null, now: deps.now });
const hasAuthoritativePaidInspection = (root) => [root?.result?.oneTime?.items, root?.result?.oneTime?.specItems, root?.result?.specItems, root?.engineResult?.lineItems].some(hasPaidInspectionLine);
const isAlreadyRestored = (root) => root?.sameDayInspectionFeeRestored === true && hasAuthoritativePaidInspection(root);
function resolvedExpiredOneTimeTotal(estData, fallbackEstimate = null) {
  const root = normalizeStored(estData) || {};
  const candidates = [root.result?.oneTime?.total, root.engineResult?.summary?.oneTimeTotal, root.engineResult?.totals?.oneTime, root.onetimeTotalBase, fallbackEstimate?.onetime_total];
  const hit = candidates.find((v) => Number.isFinite(Number(v)) && Number(v) > 0);
  return hit !== undefined ? Math.round(Number(hit) * 100) / 100 : null;
}
function hasUnreplayableFixedManualDiscount(root) {
  if (root?.operatorPriceAdjustment || root?.engineInputs?.manualDiscount || root?.inputs?.manualDiscount) return false;
  const { storedManualDiscountCandidates, storedManualDiscountForReplay } = require('../estimate-manual-discount-replay');
  const fixed = storedManualDiscountCandidates(root).find((d) => d && typeof d === 'object' && d.type === 'FIXED' && Number(d.value) > 0);
  return Boolean(fixed && !storedManualDiscountForReplay(root));
}
function hasDiscountablePercentModifier(root) {
  if (!root || typeof root !== 'object') return false;
  if (root.result?.isRecurringCustomer === true || root.engineResult?.isRecurringCustomer === true || root.membershipSnapshot?.isExistingCustomer === true) return true;
  if (root.operatorPriceAdjustment?.type === 'PERCENT') return true;
  return require('../estimate-manual-discount-replay').storedManualDiscountForReplay(root)?.type === 'PERCENT';
}
function mergeRecomputedExpiredCredit(root, recomputed) {
  const clone = structuredClone(root);
  const { serverResult, rawEngineResult, serverTotals } = recomputed;
  if (clone.result) clone.result = serverResult;
  if (clone.engineResult) clone.engineResult = rawEngineResult;
  if (clone.summary && serverResult?.manualDiscount) clone.summary = { ...clone.summary, manualDiscount: serverResult.manualDiscount };
  const newOneTime = resolvedExpiredOneTimeTotal({ result: serverResult, engineResult: rawEngineResult }) ?? serverTotals?.onetimeTotal;
  if (Number(clone.onetimeTotalBase) > 0 && Number.isFinite(Number(newOneTime))) clone.onetimeTotalBase = Number(newOneTime);
  const quoteDateEt = savedSameDayCreditDateEt(root);
  clone.pricingMetadata = { ...(clone.pricingMetadata || {}), ...(rawEngineResult?.pricingMetadata || {}), sameDayInspectionCreditApplied: true, ...(quoteDateEt ? { exclusionSameDayCreditDateEt: quoteDateEt } : {}) };
  clearStaleSendSnapshotBundle(clone);
  clone.sameDayInspectionFeeRestored = true;
  return clone;
}
function withExpiredSameDayInspectionFee(estData, estimate, now = new Date()) {
  if (!hasExpiredSameDayWholeHomeCredit(estData, estimate, now)) return estData;
  const root = normalizeStored(estData);
  if (!root || isAlreadyRestored(root) || (!root.result?.oneTime && !root.engineResult?.lineItems)) return estData;
  const fee = Number(require('./constants').RODENT?.inspection?.fee || 75);
  const clone = structuredClone(root);
  const adjustedV1 = adjustV1ResultForExpiredCredit(clone, fee);
  const adjustedEngine = adjustEngineResultForExpiredCredit(clone, fee);
  if (!adjustedV1 && !adjustedEngine) return estData;
  clearStaleSendSnapshotBundle(clone);
  clone.sameDayInspectionFeeRestored = true;
  return clone;
}
const replayRecurringFlag = (root) => (root.membershipSnapshot?.isExistingCustomer === true || (root.noInCartRecurringPerk !== true && (root.result?.isRecurringCustomer === true || root.engineResult?.isRecurringCustomer === true)) ? true : undefined);
const expiredReplaySource = (root) => (root.engineRequest?.profile || root.engineInputs ? root : (root.inputs?.services ? { ...root, engineInputs: root.inputs } : null));
const expiredReplayDeps = (root, estimate, now, opts) => ({
  replaySavedPricingKnobs: true, storedEstimateData: root, storedEstimateRow: estimate, now, database: opts.database,
  priorQualifyingServices: Array.isArray(root.priorQualifyingServices) ? root.priorQualifyingServices : [],
  setupWaiverPriorQualifyingServices: Array.isArray(root.setupWaiverPriorQualifyingServices) ? root.setupWaiverPriorQualifyingServices : [],
  recurringCustomer: replayRecurringFlag(root), ...(opts.recomputeDeps || {}),
});
async function refreshExpiredSameDayCreditWithEngine(estData, estimate, opts = {}) {
  const now = opts.now || new Date();
  const root = hasExpiredSameDayWholeHomeCredit(estData, estimate, now) ? normalizeStored(estData) : null;
  if (!root || isAlreadyRestored(root)) return estData;
  const src = hasUnreplayableFixedManualDiscount(root) ? null : expiredReplaySource(root);
  if (src) {
    try {
      const rec = await require('../admin-estimate-persistence').serverRecomputeFromEstimateData(src, expiredReplayDeps(root, estimate, now, opts));
      if (rec?.recomputed === true) return mergeRecomputedExpiredCredit(root, rec);
    } catch { /* handled below */ }
  }
  if (opts.strictDiscountReplay === true && hasDiscountablePercentModifier(root)) {
    throw Object.assign(new Error('This discounted quote needs a quick refresh before acceptance — please reopen it in the estimate builder.'), { status: 409, statusCode: 409, code: 'SAME_DAY_CREDIT_REPLAY_REQUIRED', isOperational: true });
  }
  return withExpiredSameDayInspectionFee(root, estimate, now);
}
async function resolveExpiredSameDayPricingContext(estData, rawEstData, estimate, opts = {}) {
  const estDataForPricing = await refreshExpiredSameDayCreditWithEngine(estData, estimate, opts);
  const changed = estDataForPricing !== estData;
  const nextOneTime = changed ? resolvedExpiredOneTimeTotal(estDataForPricing, estimate) : null;
  const estimateForPricing = !changed && (rawEstData == null || estDataForPricing === rawEstData)
    ? estimate
    : { ...estimate, estimate_data: estDataForPricing, ...(nextOneTime > 0 ? { onetime_total: nextOneTime } : {}) };
  return { estDataForPricing, estimateForPricing, changed };
}
function mergeExpiredResultPreservingCadence(baseResult, refreshedResult) {
  if (!refreshedResult) return baseResult;
  if (!baseResult || typeof baseResult !== 'object') return refreshedResult;
  return {
    ...baseResult,
    ...(refreshedResult.oneTime ? { oneTime: refreshedResult.oneTime } : {}),
    ...(refreshedResult.oneTime && baseResult.totals
      ? { totals: withYear1Moved(baseResult.totals, Number(refreshedResult.oneTime.total) - Number(baseResult.oneTime?.total)) } : {}),
    ...(refreshedResult.specItems ? { specItems: refreshedResult.specItems } : {}),
    ...(refreshedResult.manualDiscount ? { manualDiscount: refreshedResult.manualDiscount } : {}),
    ...(refreshedResult.pricingMetadata ? { pricingMetadata: refreshedResult.pricingMetadata } : {}),
  };
}
function mergeExpiredPricingIntoAcceptData(base, src) {
  const out = { ...base, sameDayInspectionFeeRestored: true };
  if (src.result) out.result = mergeExpiredResultPreservingCadence(base.result, src.result);
  if (src.engineResult) out.engineResult = src.engineResult;
  if (src.summary?.manualDiscount && base.summary) out.summary = { ...base.summary, manualDiscount: src.summary.manualDiscount };
  if (src.onetimeTotalBase !== undefined) out.onetimeTotalBase = src.onetimeTotalBase;
  if (src.pricingMetadata) out.pricingMetadata = src.pricingMetadata;
  if (src.sendSnapshot) out.sendSnapshot = src.sendSnapshot;
  return out;
}
function applyExpiredSameDayCreditToAcceptUpdates(estData, estimate, estDataForPricing, oneTimeTotal, acceptedUpdates) {
  if (estDataForPricing === estData) return;
  const merged = acceptedUpdates.estimate_data ? mergeExpiredPricingIntoAcceptData(normalizeStored(acceptedUpdates.estimate_data) || {}, estDataForPricing) : estDataForPricing;
  acceptedUpdates.estimate_data = JSON.stringify(merged);
  const finalOneTime = resolvedExpiredOneTimeTotal(estDataForPricing, estimate) || Number(oneTimeTotal || 0);
  if (finalOneTime > 0 && Number(estimate.onetime_total || 0) !== finalOneTime) acceptedUpdates.onetime_total = finalOneTime;
}
async function reconcileExpiredSameDayCreditOnManualRow(locked, database = null, opts = {}) {
  if (!locked || typeof locked !== 'object') return locked;
  const rawData = normalizeStored(locked.estimate_data);
  if (!rawData) return locked;
  const refreshed = await refreshExpiredSameDayCreditWithEngine(rawData, locked, { strictDiscountReplay: true, ...opts, database });
  if (refreshed === rawData) return locked;
  const onetimeTotal = resolvedExpiredOneTimeTotal(refreshed, locked);
  return { ...locked, estimate_data: refreshed, ...(onetimeTotal > 0 ? { onetime_total: onetimeTotal } : {}), _expiredSameDayCreditReconciled: { estimateData: refreshed, onetimeTotal } };
}
function applyExpiredSameDayCreditToManualUpdates(trx, estimate, updates, promoteRateReviewEvidence) {
  const rec = estimate?._expiredSameDayCreditReconciled;
  if (!rec || !updates) return updates;
  const sql = promoteRateReviewEvidence
    ? "jsonb_set(jsonb_set(?::jsonb, '{pricingAuthorityAtLock}', to_jsonb(UPPER(COALESCE(pricing_authority, 'NULL')))), '{rateReviewDisclosedAtAccept}', 'true'::jsonb)"
    : "jsonb_set(?::jsonb, '{pricingAuthorityAtLock}', to_jsonb(UPPER(COALESCE(pricing_authority, 'NULL'))))";
  updates.estimate_data = trx.raw(sql, [JSON.stringify(rec.estimateData)]);
  if (Number(rec.onetimeTotal) > 0) updates.onetime_total = Number(rec.onetimeTotal);
  return updates;
}
const sameDayCreditDataFields = (estData, estimate, now = new Date()) => (hasSameDayInspectionCreditStamp(estData) ? { sameDayCreditActive: !hasExpiredSameDayWholeHomeCredit(estData, estimate, now) } : {});
const sameDayCreditDriftRefusal = (estData, estimate, body, now = new Date()) => (hasExpiredSameDayWholeHomeCredit(estData, estimate, now) && body?.acceptedSameDayCreditActive !== false ? { code: SAME_DAY_CREDIT_EXPIRED_CODE, error: SAME_DAY_CREDIT_EXPIRED_ERROR } : null);
function assertNoSameDayCreditDrift(estData, estimate, body, now = new Date()) {
  const refusal = sameDayCreditDriftRefusal(estData, estimate, body, now);
  if (refusal) throw Object.assign(new Error(refusal.error), { status: 409, code: refusal.code, isOperational: true });
}
function stampSameDayCreditOnEstimate(pricingMetadata, lineItems, summary) {
  if (summary?.sameDayInspectionCreditApplied !== true && !(Array.isArray(lineItems) && lineItems.some((li) => li?.waiveReason === 'whole_home_exclusion_same_day_credit'))) return;
  if (pricingMetadata && typeof pricingMetadata === 'object') pricingMetadata.sameDayInspectionCreditApplied = true;
  for (const li of (Array.isArray(lineItems) ? lineItems : [])) { if (li && isExclusionRow(li)) li.sameDayInspectionCreditApplied = true; }
}
function stampExclusionPricingV2OnLine(line, input, now = new Date()) {
  if (!resolveExclusionPricingV2(input) || !line || !isExclusionRow(line)) return;
  line.exclusionPricingV2 = true;
  const dateEt = resolvedSameDayDateEt(input, now);
  if (dateEt) line.exclusionSameDayCreditDateEt = dateEt;
}
const exclusionPricingV2RowFields = (row) => ({ ...(row?.component === 'inspect_fee' ? { component: 'inspect_fee' } : {}), ...(row?.exclusionPricingV2 === true ? { exclusionPricingV2: true, ...(row.exclusionSameDayCreditDateEt ? { exclusionSameDayCreditDateEt: row.exclusionSameDayCreditDateEt } : {}), ...(row.sameDayInspectionCreditApplied === true ? { sameDayInspectionCreditApplied: true } : {}) } : {}) });
const twoStoryMultiplierForExclusion = (options, cfg) => (options?.exclusionPricingV2 === true ? EXCLUSION_PRICING_V2_TWO_STORY_MULTIPLIER : Number(cfg?.modifiers?.twoStory));
const wholeHomeInspectionCreditApplies = (v2, summary, input) => v2 === true && resolveSameDayWholeHomeEligible(input) === true && Boolean(summary && summary.sealScope === 'whole_home' && !summary.quoteRequired);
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
  hasExpiredSameDayWholeHomeCredit, withExpiredSameDayInspectionFee, refreshExpiredSameDayCreditWithEngine,
  resolveExpiredSameDayPricingContext, replayDateOpts, resolvedExpiredOneTimeTotal,
  reconcileExpiredSameDayCreditOnManualRow, applyExpiredSameDayCreditToManualUpdates,
  sameDayCreditDataFields, sameDayCreditDriftRefusal,
  assertNoSameDayCreditDrift, stampSameDayCreditOnEstimate, applyExpiredSameDayCreditToAcceptUpdates,
  stampExclusionPricingV2OnLine, exclusionPricingV2RowFields, twoStoryMultiplierForExclusion, wholeHomeInspectionCreditApplies,
  attachFrozenSameDayDate,
};
