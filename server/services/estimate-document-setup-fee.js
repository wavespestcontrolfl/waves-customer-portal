'use strict';

// Single source of truth for the one-time WaveGuard setup fee and first-visit
// total printed on BOTH customer document renderers:
//   - browser EstimateProposalDocument (via /data proposal.setupFeeDisplay)
//   - pdfkit estimate-pdf.js (via billing.setupFeeDisplay)
//
// Reads the exact served fee the web page and accept use (pricingBundle
// firstVisitFees / setupFee + converter shouldIncludeWaveGuardSetupFeeForRecurring).
// Never hardcodes 99; never invents a fee on an accepted estimate that did not
// carry one; fails closed whenever prepay or pricing status is unknown.

const logger = require('./logger');
const { isCommercialAutoAcceptEstimate } = require('./estimate-commercial-identity');
const { estimateIsPriceLocked, estimateSoldAsAnnualPrepay } = require('./estimate-proposal-billing');
const { returningSetupFeeWaiverOf } = require('./returning-setup-fee-waiver');

const CLOSED_EXCLUDED_STATUSES = new Set(['declined', 'expired', 'quote_required', 'void', 'cancelled']);

const num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const roundMoney = (value) => Math.round(num(value) * 100) / 100;
const cents = (value) => Math.round(num(value) * 100);
const arr = (value) => (Array.isArray(value) ? value : []);

function parseData(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch { return {}; }
  }
  return typeof value === 'object' ? value : {};
}

function isTerminalExcluded(estimate, terminalState, isLocked) {
  if (terminalState && terminalState !== 'accepted') return true;
  const status = String(estimate.status || '').trim().toLowerCase();
  if (CLOSED_EXCLUDED_STATUSES.has(status)) return true;
  if (!isLocked && terminalState === undefined && estimate.expires_at) {
    const exp = Date.parse(estimate.expires_at);
    return Number.isFinite(exp) && exp < Date.now();
  }
  return false;
}

function isCommercialOrAuthored(estimate, estData, proposal, ep) {
  const hasAuthored = proposal.enabled === true
    || arr(proposal.programs).length > 0
    || arr(proposal.correctiveWork).length > 0;
  if (hasAuthored) return true;
  const isCommercial = String(estimate.category || '').trim().toUpperCase() === 'COMMERCIAL'
    || isCommercialAutoAcceptEstimate(estimate);
  if (isCommercial) return true;
  return Boolean(ep.isCommercialOneTimePricedEstimate(estimate) || ep.estimateHasCommercialScope(estData));
}

function candidateHasLowConfidenceRange(bundle, candidate) {
  const candPct = candidate ? num(candidate.lowConfidenceRangePct) : 0;
  const combPct = bundle && bundle.combinedRecurring ? num(bundle.combinedRecurring.lowConfidenceRangePct) : 0;
  if (candPct > 0 || combPct > 0) return true;
  const key = candidate ? (candidate.key || candidate.billingFrequencyKey) : null;
  return arr(bundle && bundle.services).some((sec) => arr(sec && sec.frequencies).some((f) => (
    f && (!key || f.key === key) && num(f.lowConfidenceRangePct) > 0
  )));
}

function deliveryOptionsBlock(estData) {
  try {
    const opts = require('./estimate-delivery-options');
    return opts.estimateDataHasQuoteRequirement(estData) === true
      || Boolean(opts.commercialLowConfidenceRange(estData)?.hasLowConfidence);
  } catch {
    return false;
  }
}

function hasQuoteFlag(estimate, estData, bundle, candidate) {
  const flags = [
    estimate.quote_required,
    estimate.quoteRequired,
    estData.quoteRequired,
    bundle && bundle.quoteRequired,
    bundle && bundle.oneTimeBreakdown && bundle.oneTimeBreakdown.quoteRequired,
    candidate && candidate.quoteRequired,
  ];
  return flags.some((flag) => flag === true);
}

function isQuoteRequiredOrRange(estimate, estData, bundle, candidate, ep) {
  if (hasQuoteFlag(estimate, estData, bundle, candidate)) return true;
  if (deliveryOptionsBlock(estData)) return true;
  if (ep.resolveEstimateQuoteRequirement(bundle)?.quoteRequired === true) return true;
  return candidateHasLowConfidenceRange(bundle, candidate);
}

function servedWaveGuardFee(bundle) {
  if (!bundle) return null;
  const fromList = arr(bundle.firstVisitFees).find((fee) => fee && fee.service === 'waveguard_setup' && num(fee.amount) > 0);
  if (fromList) return { amount: roundMoney(fromList.amount), waivedWithPrepay: fromList.waivedWithPrepay === true };
  const sf = bundle.setupFee;
  if (sf && (!sf.service || sf.service === 'waveguard_setup') && num(sf.amount) > 0) {
    return { amount: roundMoney(sf.amount), waivedWithPrepay: sf.waivedWithPrepay === true };
  }
  return null;
}

function agreedFeeForEstimate(estData, bundle, isLocked) {
  const fromBundle = servedWaveGuardFee(bundle);
  if (fromBundle) return fromBundle;
  if (isLocked && num(estData.acceptedSetupFeeAmount) > 0) {
    return { amount: roundMoney(estData.acceptedSetupFeeAmount), waivedWithPrepay: false };
  }
  return null;
}

function resolveWaivedWithPrepay({ estimate, estData, bundle, candidate, fee, isLocked, ep, EstimateConverter }) {
  if (isLocked || fee.waivedWithPrepay !== true) return false;
  if (candidate && typeof candidate.annualPrepayEligible === 'boolean' && !candidate.annualPrepayEligible) return false;
  if (bundle && bundle.annualPrepayEligible === false) return false;
  const holds = ep.estimateAcceptanceHolds(estimate, estData, bundle);
  if (holds && holds.recurringMultiHourOfficeSchedule
    && !EstimateConverter.isTermiteAnnualSignBeforePayAccept(estimate, estData, 'prepay_annual')) {
    return false;
  }
  return true;
}

function hasExtraTopLevelFees(estData, bundle, EstimateConverter) {
  const bundleFees = bundle ? [bundle.rodentBaitSetupFee, bundle.mistingInstallFee, bundle.palmLabTestFee] : [];
  if (bundleFees.some((val) => num(val) > 0)) return true;
  return EstimateConverter.frozenRodentBaitSetupAmount(estData) > 0
    || Boolean(EstimateConverter.frozenMistingInstall(estData))
    || Boolean(EstimateConverter.frozenPalmLabTestFee(estData));
}

function isWaveGuardOrAlternateChoice(item, { choiceCategory, ep }) {
  if (!item || item.service === 'waveguard_setup') return true;
  if (ep.isWaveGuardSetupOneTimeItem(item)) return true;
  return Boolean(choiceCategory && ep.isOneTimeChoiceItemForCategory(item, choiceCategory));
}

function hasProposalOneTimeExtras({ estimate, estData, bundle, proposal, ep }) {
  const choiceCategory = estimate.show_one_time_option === true
    ? ep.serviceCategoryForOneTimeChoice(estData, bundle)
    : null;
  const lines = arr(proposal.buildings).flatMap((b) => arr(b.lineItems));
  const extraLine = lines.some((line) => line.frequency === 'one_time' && num(line.amount) > 0
    && !isWaveGuardOrAlternateChoice({ description: line.description, name: line.description, label: line.description, service: line.service }, { choiceCategory, ep }));
  if (extraLine) return true;
  const bundleItems = bundle && bundle.oneTimeBreakdown && Array.isArray(bundle.oneTimeBreakdown.items)
    ? bundle.oneTimeBreakdown.items
    : arr(ep.normalizeOneTimeBreakdown(estData)?.items);
  return bundleItems.some((item) => item && item.kind === 'charge' && num(item.amount) > 0
    && !isWaveGuardOrAlternateChoice(item, { choiceCategory, ep }));
}

function hasCreditsOrHolds({ estimate, estData, bundle, pendingDeposit, promoCode, ep }) {
  const blocked = [
    pendingDeposit !== 0,
    Boolean(promoCode && (promoCode.applied || promoCode.lookupFailed)),
    estimate.bill_by_invoice === true,
    Boolean(bundle && bundle.firstVisitDiscount && num(bundle.firstVisitDiscount.amount) > 0),
    Boolean((bundle && bundle.depositPolicy && bundle.depositPolicy.required === true) || estData.depositRequired === true),
  ];
  if (blocked.some(Boolean)) return true;
  const holds = ep.estimateAcceptanceHolds(estimate, estData, bundle);
  return Boolean(holds && (holds.guaranteeOnlyAccept || holds.siteConfirmationHold || holds.quoteRequirement?.quoteRequired));
}

function singlePerApplicationLine(recurringLines) {
  if (recurringLines.length !== 1) return null;
  const line = recurringLines[0];
  const valid = line.frequency === 'per_application' && num(line.visitsPerYear) > 0 && num(line.amount) > 0 && line.taxable !== true;
  return valid ? line : null;
}

function computeFirstVisitTotal({
  estimate, estData, proposal, bundle, candidate, recurringLines, recurringMode, pendingDeposit, promoCode, feeAmount, ep, EstimateConverter,
}) {
  const line = recurringMode === 'per_application' && candidate ? singlePerApplicationLine(recurringLines) : null;
  if (!line) return null;
  if (hasCreditsOrHolds({ estimate, estData, bundle, pendingDeposit, promoCode, ep })) return null;
  if (hasExtraTopLevelFees(estData, bundle, EstimateConverter)) return null;
  if (hasProposalOneTimeExtras({ estimate, estData, bundle, proposal, ep })) return null;

  const services = ep.whatYouPayServices(estimate, estData);
  const prefs = ep.normalizePrefs(estData.preferences);
  const rowAmounts = services.length ? ep.sameDayVisitRowAmounts(candidate, { preferences: prefs, services }) : null;
  if (!rowAmounts || rowAmounts.length !== 1) return null;
  if (!ep.whatYouPayFirstBillIsPlain({ estimate, estData, pricingBundle: bundle, frequency: candidate, services, prefs, rowAmounts })) return null;

  const sameDayTotal = ep.sameDayVisitTotalForPricingFrequency(candidate, { preferences: prefs, services });
  if (!(sameDayTotal > 0) || cents(sameDayTotal) !== cents(line.amount)) return null;
  if (!ep.whatYouPayTierBillsPerApplication({ estData, frequency: candidate, lines: [{ perApplication: line.amount }] })) return null;
  return roundMoney(line.amount + feeAmount);
}

function recurringLinesEligible({ estimate, estData, proposal, isLocked, ep, EstimateConverter }) {
  if (isCommercialOrAuthored(estimate, estData, proposal, ep)) return null;
  if (isLocked && String(estimate.accepted_service_mode || '').trim().toLowerCase() === 'one_time') return null;
  if (ep.isStructuralOneTimeOnlyEstimate(estData)) return null;
  const lines = arr(proposal.buildings).flatMap((b) => arr(b.lineItems));
  const recurringLines = lines.filter((line) => line.frequency !== 'one_time');
  if (recurringLines.length === 0) return null;
  const recurringServices = EstimateConverter.recurringServicesFromEstimateData(estData);
  if (!EstimateConverter.shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices, estimateData: estData })) return null;
  return returningSetupFeeWaiverOf(estData) ? null : recurringLines;
}

function resolveBundleAndCandidate(estimate, estData, bundle, livePricing) {
  const { perApplicationRecurringResolution } = require('./estimate-proposal');
  const snapBundle = estData.sendSnapshot ? estData.sendSnapshot.pricingBundle : null;
  const effectiveBundle = bundle || (livePricing ? livePricing.bundle : null) || snapBundle || null;
  const resolution = perApplicationRecurringResolution(estimate, estData, livePricing);
  return { effectiveBundle, candidate: resolution ? resolution.candidate : null };
}

function inputsReady(estimate, proposal, prepaid, livePricing) {
  return Boolean(estimate && proposal && prepaid === false && !(livePricing && livePricing.unresolved === true));
}

/**
 * Pure decision for setup fee + first-visit total on customer documents.
 * Returns null or `{ amount, waivedWithPrepay, firstVisitTotal }`.
 */
function documentSetupFeeFor(opts = {}) {
  const { estimate, proposal, bundle = null, livePricing = null, recurringMode = 'legacy', prepaid = null, pendingDeposit = null, promoCode = null, terminalState } = opts;
  if (!inputsReady(estimate, proposal, prepaid, livePricing)) return null;
  const isLocked = estimateIsPriceLocked(estimate);
  if (isTerminalExcluded(estimate, terminalState, isLocked)) return null;

  const ep = require('../routes/estimate-public');
  const EstimateConverter = require('./estimate-converter');
  const estData = parseData(estimate.estimate_data || estimate.estimateData);
  const recurringLines = recurringLinesEligible({ estimate, estData, proposal, isLocked, ep, EstimateConverter });
  if (!recurringLines) return null;

  const { effectiveBundle, candidate } = resolveBundleAndCandidate(estimate, estData, bundle, livePricing);
  if (isQuoteRequiredOrRange(estimate, estData, effectiveBundle, candidate, ep)) return null;

  const fee = agreedFeeForEstimate(estData, effectiveBundle, isLocked);
  if (!fee) return null;

  return {
    amount: fee.amount,
    waivedWithPrepay: resolveWaivedWithPrepay({ estimate, estData, bundle: effectiveBundle, candidate, fee, isLocked, ep, EstimateConverter }),
    firstVisitTotal: computeFirstVisitTotal({
      estimate, estData, proposal, bundle: effectiveBundle, candidate, recurringLines,
      recurringMode, pendingDeposit, promoCode, feeAmount: fee.amount, ep, EstimateConverter,
    }),
  };
}

function isFallbackSetupTotalLine(item, { setupCents, estimate, estData, bundle }) {
  if (item.description !== 'One-time service') return false;
  if (cents(estimate && estimate.onetime_total) !== setupCents) return false;
  const rawOneTime = (estData.result && estData.result.oneTime) || (estData.engineResult && estData.engineResult.oneTime);
  if (rawOneTime && cents(rawOneTime.membershipFee) === setupCents) return true;
  const items = arr(bundle && bundle.oneTimeBreakdown && bundle.oneTimeBreakdown.items);
  return items.length === 1 && items[0].service === 'waveguard_setup' && cents(items[0].amount) === setupCents;
}

function isDuplicateSetupLineItem(item, ctx) {
  if (!item || item.frequency !== 'one_time' || cents(item.amount) !== ctx.setupCents) return false;
  if (ctx.ep.isWaveGuardSetupOneTimeItem({ description: item.description, name: item.description, label: item.description })) {
    return true;
  }
  return isFallbackSetupTotalLine(item, ctx);
}

/**
 * Removes a duplicate WaveGuard setup line from synthesized fallback proposals
 * when setupFeeDisplay renders the dedicated setup-fee block instead.
 * Authored proposals and documents without setupFeeDisplay stay untouched.
 */
function withoutDuplicateWaveGuardSetupRow(proposal, { estimate, estimateData, bundle = null, setupFeeDisplay = null } = {}) {
  if (!setupFeeDisplay || !(num(setupFeeDisplay.amount) > 0)) return proposal;
  if (!proposal || proposal.enabled === true || proposal.synthesized !== true) return proposal;
  const ep = require('../routes/estimate-public');
  const estData = parseData(estimateData || (estimate && estimate.estimate_data));
  const ctx = { setupCents: cents(setupFeeDisplay.amount), estimate, estData, bundle, ep };
  let removed = false;
  const buildings = arr(proposal.buildings).map((building) => {
    const nextItems = arr(building.lineItems).filter((item) => {
      const dup = isDuplicateSetupLineItem(item, ctx);
      if (dup) removed = true;
      return !dup;
    });
    return { ...building, lineItems: nextItems };
  });
  return removed ? { ...proposal, buildings } : proposal;
}

function proposalQuotesPerApplication(proposal) {
  return arr(proposal && proposal.buildings).some((b) => arr(b.lineItems).some((l) => l && l.frequency === 'per_application'));
}

/**
 * Picks which proposal feeds computeProposalTotals so per-application documents
 * omit the duplicate setup-fee "One-time services" row while legacy documents
 * that still print FIRST-YEAR TOTAL preserve the setup fee in that total.
 */
function totalsProposalForDocument(proposal, displayProposal) {
  return proposalQuotesPerApplication(proposal) ? displayProposal : proposal;
}

async function safePromoCodeForSetupFee(estimate, ep) {
  try {
    return await ep.estimatePromoCodeViewFor(estimate, { strict: true });
  } catch (err) {
    logger.warn(`[estimate-doc-setup-fee] promo lookup failed for estimate ${estimate.id}: ${err.message}`);
    return { lookupFailed: true };
  }
}

function resolvePdfBundle(estimate, livePricing) {
  const estData = parseData(estimate.estimate_data);
  const snapBundle = estData.sendSnapshot ? estData.sendSnapshot.pricingBundle : null;
  if (estimateIsPriceLocked(estimate)) return snapBundle;
  return (livePricing && livePricing.bundle) || snapBundle || null;
}

/**
 * Async resolver for pdfkit routes (/:token/pdf, /:id/proposal.pdf, email buffer).
 * Resolves prepay, pending deposit, and promo code fail-closed.
 */
async function resolveDocumentSetupFeeForPdf(estimate, billing = {}) {
  if (!estimate) return null;
  if (billing && Object.prototype.hasOwnProperty.call(billing, 'setupFeeDisplay')) {
    return billing.setupFeeDisplay || null;
  }
  try {
    const ep = require('../routes/estimate-public');
    const { normalizeProposal } = require('./estimate-proposal');
    const [prepaid, pendingDeposit, promoCode] = await Promise.all([
      estimateSoldAsAnnualPrepay(estimate),
      ep.whatYouPayPendingDeposit(estimate),
      safePromoCodeForSetupFee(estimate, ep),
    ]);
    const recurringMode = billing.recurringMode || (billing.billsPerApplication === true ? 'per_application' : 'legacy');
    const livePricing = billing.livePricing || null;
    const proposal = normalizeProposal(estimate, { recurringMode, livePricing });
    const bundle = resolvePdfBundle(estimate, livePricing);
    return documentSetupFeeFor({
      estimate, proposal, bundle, livePricing, recurringMode, prepaid, pendingDeposit, promoCode,
    });
  } catch (err) {
    logger.warn(`[estimate-doc-setup-fee] PDF setup fee resolution failed for estimate ${estimate.id}: ${err.message}`);
    return null;
  }
}

module.exports = {
  documentSetupFeeFor,
  withoutDuplicateWaveGuardSetupRow,
  totalsProposalForDocument,
  resolveDocumentSetupFeeForPdf,
};
