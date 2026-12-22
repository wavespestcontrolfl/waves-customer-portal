'use strict';

// Owner rulings:
// - 2026-11-23 (estimate-pest-options-ruling): a one-time general pest ask gets recurring + one-time.
// - 2026-12-21 (estimate-page-five-fixes-ruling): NEW residential lead_webhook one-time general pest
//   quotes carry recurring `pest` + show_one_time_option = true with one-time preselected, exact to
//   the cent, served by #10233's 3-plan ladder on the recurring side. Never widens auto-send.

const { generateEstimate } = require('./pricing-engine');
const { withTrustedCatalogPricing } = require('./pricing-engine/trusted-catalog-pricing');
const { commercialTextSignal } = require('./estimator-engine/unit-scope-model');
const { planCanShowOneTimeChoice } = require('./estimator-engine/one-time-pest-both-options');
const { CUSTOMER_STAGES } = require('./customer-stages');

const ELIGIBLE_ONE_TIME_PEST_KEYS = new Set(['one_time_pest_control', 'pest_initial_cleanout']);

const EXCLUDED_SPECIALTY_PATTERNS = [
  /\bcockroach(?:es)?\b|\broach(?:es)?\b/,
  /\bbed\s*bugs?\b|\bbedbugs?\b/,
  /\bfleas?\b|\bticks?\b/,
  /\bwasps?\b|\byellow\s*jackets?\b|\bstinging\b|\b(?:carpenter\s+bees?|honey\s*bees?|bees?|hornets?)\b/,
  /\brodents?\b|\brats?\b|\bmouse\b|\bmice\b/,
  /\btermites?\b/,
  /\bmosquitoe?s?\b/,
  /\blawn\s+(?:care|service|program|treatment|plan|maintenance|pest)\b|\bweeds?\b|\btree and shrub\b/,
];

function isExistingLeadCustomer(customer = {}, readiness = {}) {
  if (readiness?.existingCustomer === true) return true;
  if (CUSTOMER_STAGES.includes(String(customer?.pipeline_stage || '').trim().toLowerCase())) return true;
  if (Number(customer?.monthly_rate || 0) > 0) return true;
  const tier = String(customer?.waveguard_tier || '').trim().toLowerCase();
  return Boolean(tier && tier !== 'none');
}

function collectIntakeText({ serviceInterest, intake = {}, body = {} }) {
  return [
    serviceInterest,
    intake.serviceInterest,
    intake.message,
    intake.notes,
    body.serviceInterest,
    body.service_interest,
    body.message,
    body.Message,
    body.notes,
    body.Notes,
  ].filter(Boolean).join(' . ');
}

function hasDisqualifyingIntentOrCommercial({ serviceInterest, intake, body, helpers }) {
  if (helpers.structuredCommercialSignal(body) || helpers.structuredCommercialSignal(intake)) return true;
  const raw = collectIntakeText({ serviceInterest, intake, body });
  if (!raw) return false;
  if (/\bcommercial\b/i.test(raw) || commercialTextSignal(raw)) return true;
  const clauses = helpers.normalizedServiceClauses(raw);
  return EXCLUDED_SPECIALTY_PATTERNS.some((re) => helpers.hasUnnegatedMention(clauses, re));
}

function isEligibleStandaloneLine(line) {
  if (!line || line.service !== 'one_time_pest') return false;
  if (line.isCommercial === true || line.quoteRequired === true || line.requiresManualReview === true) return false;
  return line.pricingBasis !== 'caller_stated_bedroom_count' && line.baseSource !== 'unit_band_row';
}

function standaloneOneTimePestCents(estimate) {
  const items = Array.isArray(estimate?.lineItems) ? estimate.lineItems : [];
  if (items.length !== 1 || !isEligibleStandaloneLine(items[0])) return null;
  const total = Number(estimate?.summary?.oneTimeTotal || 0) + Number(estimate?.summary?.specialtyTotal || 0);
  return Number.isFinite(total) && total > 0 ? Math.round(total * 100) : null;
}

function hasEligibleStandaloneReadiness(ctx) {
  if (ctx.leadSource !== 'lead_webhook' || ctx.parked || ctx.quoteRequired) return false;
  if (!ctx.readiness?.ready || ctx.readiness.serviceKeyUnverified) return false;
  return !ctx.readiness.serviceKey || ELIGIBLE_ONE_TIME_PEST_KEYS.has(ctx.readiness.serviceKey);
}

function hasEligibleStandaloneInputs(ctx) {
  const keys = Object.keys(ctx.mapped?.services || {});
  const input = ctx.engineInput?.input;
  if (keys.length !== 1 || keys[0] !== 'oneTimePest') return false;
  if (!input || input.isCommercial === true || input.unitBandPricing) return false;
  return !(ctx.engineInput?.review || []).includes('property_type_unresolved');
}

function eligibleStandaloneDraft(ctx) {
  if (!hasEligibleStandaloneReadiness(ctx) || !hasEligibleStandaloneInputs(ctx)) return null;
  if (isExistingLeadCustomer(ctx.customer, ctx.readiness) || hasDisqualifyingIntentOrCommercial(ctx)) return null;
  return standaloneOneTimePestCents(ctx.estimate);
}

function recurringEstimateClear(estimate, lineRequiresReview) {
  const items = Array.isArray(estimate?.lineItems) ? estimate.lineItems : [];
  if (items.length !== 1 || items[0]?.service !== 'pest_control') return false;
  if (items.some(lineRequiresReview)) return false;
  const flags = (Array.isArray(estimate?.fieldVerify) ? estimate.fieldVerify : [])
    .filter((flag) => flag !== 'TURF_CAPPED_TO_PARCEL');
  return flags.length === 0;
}

function persistedOneTimeParityMatches(candidateEstimateData, totals, expectedCents) {
  const { oneTimeChoiceAmountForEstimate } = require('../routes/estimate-public');
  const serialized = JSON.parse(JSON.stringify(candidateEstimateData));
  const estRow = {
    show_one_time_option: true,
    monthly_total: totals.monthly,
    annual_total: totals.annual,
    onetime_total: null,
    estimate_data: serialized,
  };
  const derived = oneTimeChoiceAmountForEstimate(estRow, serialized, null);
  return Number.isFinite(derived) && derived > 0 && Math.round(derived * 100) === expectedCents;
}

function buildDualOptionResult(ctx, recurringEstimate, ladderInputs, recurringData, totals) {
  const nextAutomation = {
    ...ctx.automation,
    services: { pest: { frequency: 'quarterly' } },
    requestedServices: ctx.mapped.services,
    engineInput: { ...ctx.engineInput.input, services: { pest: { frequency: 'quarterly' } } },
    showOneTimeOption: true,
    initialServiceMode: 'one_time',
  };
  const estimateData = {
    ...recurringData,
    engineInputs: ladderInputs,
    initialServiceMode: 'one_time',
    requestedServices: ctx.mapped.services,
    automation: {
      leadEstimateAutomation: ctx.gateRecord,
      draftEstimateAutomation: nextAutomation,
    },
  };
  return {
    automation: nextAutomation,
    monthly: totals.monthly,
    annual: totals.annual,
    oneTimeTotal: 0,
    quoteRequired: false,
    showOneTimeOption: true,
    estimateData,
  };
}

// Upgrade a NEW residential lead_webhook one-time general pest draft into a
// single-basis recurring pest quote with showOneTimeOption=true and one-time
// preselected. Returns the original standalone result on any guard miss,
// pricing error, or cent mismatch (never widens auto-send).
async function maybeUpgradeLeadOneTimePestDraft(standaloneResult, ctx) {
  const expectedCents = eligibleStandaloneDraft(ctx);
  if (!expectedCents) return standaloneResult;
  try {
    const recurringServices = { pest: { frequency: 'quarterly' } };
    const recurringInput = { ...ctx.engineInput.input, services: recurringServices };
    const trusted = await withTrustedCatalogPricing(recurringInput);
    const recurringEstimate = generateEstimate(trusted);
    if (!recurringEstimateClear(recurringEstimate, ctx.helpers.lineRequiresReview)) return standaloneResult;

    const monthly = Number(recurringEstimate?.summary?.recurringMonthlyAfterDiscount || 0);
    const annual = Number(recurringEstimate?.summary?.recurringAnnualAfterDiscount || 0);
    if (!(monthly > 0) || !(annual > 0)) return standaloneResult;

    const ladderInputs = ctx.helpers.soloResidentialPestLadderInputs({
      engineInput: { input: recurringInput },
      mappedServices: recurringServices,
      estimate: recurringEstimate,
      parked: false,
      quoteRequired: false,
      leadSource: ctx.leadSource,
    });
    if (!ladderInputs) return standaloneResult;

    const totals = { monthly, annual, oneTime: 0 };
    if (!planCanShowOneTimeChoice({ engineInputs: ladderInputs, engineResult: recurringEstimate, totals })) {
      return standaloneResult;
    }

    const recurringData = ctx.helpers.buildEstimateDataBody({
      services: recurringServices,
      estimate: recurringEstimate,
      monthly,
      annual,
      oneTimeTotal: 0,
      quoteRequired: false,
      manualQuoteLines: [],
    });
    const probeData = { ...recurringData, engineInputs: ladderInputs };
    if (!persistedOneTimeParityMatches(probeData, totals, expectedCents)) return standaloneResult;

    return buildDualOptionResult(ctx, recurringEstimate, ladderInputs, recurringData, totals);
  } catch {
    return standaloneResult;
  }
}

module.exports = {
  ELIGIBLE_ONE_TIME_PEST_KEYS,
  isExistingLeadCustomer,
  hasDisqualifyingIntentOrCommercial,
  maybeUpgradeLeadOneTimePestDraft,
};
