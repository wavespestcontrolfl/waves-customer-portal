// Recurring-plan classification for a lead's `service_interest` string.
// Scope doc: lead-inspection-link-scope.md §2, §7 ("Form leads classify from
// the form"). Deterministic, cheap, no DB or LLM call — reads only the
// pre-computed label the intake paths already wrote.
//
// A lead is "recurring" when service_interest either:
//   (a) starts with the "Recurring " label lead-webhook.js's
//       formatServiceInterestForFrequency() writes for form leads whose
//       posted `frequency` is `ongoing` (FREQUENCY_LABELS.ongoing ===
//       'Recurring'), e.g. "Recurring Pest Control"; or
//   (b) names a recurring pest program from the call path — the same
//       RECURRING_PEST_PROGRAMS set call-recording-processor.js resolves
//       into service_interest for call leads, e.g. "Quarterly Pest Control
//       Service" — so this classifier can never drift from what the call
//       processor already decided.
//
// NOTE: lead-webhook.js also maps a `not-sure` frequency to the "Consultation"
// label, but the live website form has no such option (only `ongoing` |
// `one-time` are ever posted) — that mapping is dead code. 'Consultation' is
// deliberately NOT treated as recurring here; blank/unknown/One-Time all
// resolve to false, the safe default ("never promise an owner visit we
// didn't mean to").
const { RECURRING_PEST_PROGRAMS, normalizeServiceKey } = require('../config/recurring-pest-programs');
const { generalPestFirstVisitTreatsLive } = require('../config/feature-gates');
const { isCommercialEstimateData } = require('./estimate-delivery-options');
const { storedEstimateContainer } = require('./estimate-result-container');

function leadWantsRecurringPlan(lead) {
  const raw = lead?.service_interest;
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^recurring\b/i.test(trimmed)) return true;
  // Call leads with more than one service persist a composed label
  // ("Quarterly Pest Control Service + Lawn Care Service", recurring match
  // first — composeServiceInterest in call-recording-processor.js). Classify
  // the primary segment (GH Codex #4702 r1 P2).
  const primary = trimmed.split(/\s+\+\s+/)[0];
  return RECURRING_PEST_PROGRAMS.has(normalizeServiceKey(primary));
}

const GENERAL_PEST_POSITIVE_LABELS = new Set([
  ...RECURRING_PEST_PROGRAMS,
  'recurring pest control',
  'recurring general pest control',
  'general pest control',
  'pest control',
]);

// Complex, specialty, multi-trade, or inspection-request cues that MUST keep
// the free Waves Assessment consultation offer available (Fable 5.2 + Astra 6.3).
const CONSULTATION_KEEP_CUE_RE = /\b(lawns?|turf|grass|weeds?|chinch|fungus|sod|trees?|shrubs?|ornamentals?|palms?|termites?|wdo|wood[\s-]?destroying|swarm(?:ers?|s|ing)?|wings?|flying\s+ants?|wood|mud\s+tubes?|tenting|fumigat\w*|rodents?|rats?|mice|mouse|attics?|exclus\w*|squirrels?|wildlife|mosquitoe?s?|mist(?:ing)?|german\s+(?:cock)?roach\w*|bed\s*bugs?|fleas?|ticks?|fire\s+ants?|bees?|wasps?|hornets?|yellow\s*jackets?|commercial|restaurants?|warehouses?|offices?|business(?:es)?|hoa|condo\s+associations?|multi[\s-]?family|inspect(?:ions?|ors?|ing)?|assess(?:ments?|ing)?|consult(?:ations?|ing)?|come\s+look|not\s+sure|unsure|uncertain|unknown|infestat\w*)\b/i;

function parseEstimateDataObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const STANDARD_PEST_KEYS = new Set(['pest', 'pest_control', 'one_time_pest', 'onetime_pest', 'onetimepest']);

function isStandardPestLineItem(item) {
  const svc = String(item.service || item.serviceKey || item.key || '').trim().toLowerCase();
  if (!STANDARD_PEST_KEYS.has(svc)) return false;
  const roach = String(item.roachType || item.roach_type || '').trim().toLowerCase();
  if (roach && roach !== 'none') return false;
  return !CONSULTATION_KEEP_CUE_RE.test(String(item.name || item.label || ''));
}

function isStandardPestServiceEntry([key, val]) {
  const svc = String(key || '').trim().toLowerCase();
  if (!STANDARD_PEST_KEYS.has(svc)) return false;
  const roach = String(val?.roachType || val?.roach_type || '').trim().toLowerCase();
  return !roach || roach === 'none';
}

function authoritativeItemsOf(data, pricingAuthority) {
  const container = storedEstimateContainer(data, { pricingAuthority }) || data;
  if (!container || typeof container !== 'object') return [];
  const res = Object(container.results);
  const rec = Object(container.recurring);
  const resRec = Object(res.recurring);
  const one = Object(container.oneTime);
  const resOne = Object(res.oneTime);
  const lists = [
    container.lineItems, container.specItems, container.quoteRequiredItems,
    rec.services, rec.items, resRec.services, resRec.items,
    one.services, one.items, one.specItems, resOne.services, resOne.items, resOne.specItems,
  ];
  return lists.filter(Array.isArray).flat().filter((item) => item && typeof item === 'object');
}

function servicesMapOf(data) {
  const inputs = data.engineInputs || data.inputs;
  return (inputs && inputs.services) || null;
}

function structuredServicesGeneralPestOnly(estimateData, { pricingAuthority = null } = {}) {
  if (!estimateData) return null;
  const items = authoritativeItemsOf(estimateData, pricingAuthority);
  if (items.length > 0) {
    return items.every(isStandardPestLineItem);
  }
  const servicesObj = servicesMapOf(estimateData);
  if (servicesObj && typeof servicesObj === 'object') {
    const enabled = Object.entries(servicesObj).filter(([, val]) => Boolean(val));
    return enabled.length > 0 && enabled.every(isStandardPestServiceEntry);
  }
  return null;
}

function textIndicatesStandardGeneralPestOnly(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /[+,&]/.test(trimmed) || CONSULTATION_KEEP_CUE_RE.test(trimmed)) return false;
  return GENERAL_PEST_POSITIVE_LABELS.has(normalizeServiceKey(trimmed));
}

function hasCommercialOrProposalFlag(lead, estimate, data) {
  if (lead?.is_commercial === true || lead?.is_residential === false) return true;
  const category = String(estimate && estimate.category ? estimate.category : '').trim().toUpperCase();
  if (category && category !== 'RESIDENTIAL') return true;
  if (!data) return false;
  return Boolean(isCommercialEstimateData(data) || (data.proposal && typeof data.proposal === 'object'));
}

const EXTRACTED_DATA_TEXT_KEYS = ['quiz', 'service', 'service_key', 'service_interest', 'pestType', 'propertyType', 'pain_points', 'pest_types', 'pests', 'issues', 'notes', 'summary', 'service_requested', 'property_type'];

function flattenExtractedValues(val) {
  if (typeof val === 'string') return [val];
  if (Array.isArray(val)) return val.flatMap(flattenExtractedValues);
  if (val && typeof val === 'object') return Object.values(val).flatMap(flattenExtractedValues);
  return [];
}

function extractedLeadTextSnippets(lead) {
  const data = parseEstimateDataObject(lead && lead.extracted_data);
  if (!data) return [];
  return EXTRACTED_DATA_TEXT_KEYS.flatMap((k) => flattenExtractedValues(data[k]));
}

const GENERAL_PEST_SERVICE_KEYS = new Set([
  'pest',
  'pest_control',
  'general_pest',
  'general_pest_control',
  'quarterly_pest',
  'pest_quarterly',
  'pest_general_quarterly',
  'pest_general_bimonthly',
  'pest_general_monthly',
  'recurring_pest',
  'recurring_pest_control',
  'one_time_pest',
  'one_time_pest_control',
  'onetime_pest',
  'onetimepest',
]);

function hasNonGeneralPestServiceKey(lead) {
  if (!lead) return false;
  const extracted = parseEstimateDataObject(lead.extracted_data) || {};
  const keys = [lead.service_key, extracted.service_key, extracted.service];
  return keys.some((raw) => {
    if (typeof raw !== 'string') return false;
    const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    return Boolean(norm) && !GENERAL_PEST_SERVICE_KEYS.has(norm);
  });
}

function hasKeepCueInTexts(texts) {
  return texts.some((v) => typeof v === 'string' && CONSULTATION_KEEP_CUE_RE.test(v.replace(/[_/-]+/g, ' ')));
}

function hasKeepCue(lead, estimate) {
  if (hasNonGeneralPestServiceKey(lead)) return true;
  const l = lead || {};
  const e = estimate || {};
  // Note: leads table has no `notes` column (manual intake notes persist in
  // lead_activities.metadata.notes and are checked in shouldSuppressGeneralPestConsultationWithNotes);
  // estimates.notes is a real text column and is checked directly below.
  const texts = [
    l.service_interest, l.service_key, l.transcript_summary, l.lost_notes,
    e.service_interest, e.notes,
    ...extractedLeadTextSnippets(l),
  ];
  return hasKeepCueInTexts(texts);
}

function hasCompoundInterest(lead, estimate) {
  const l = lead || {};
  const e = estimate || {};
  return [l.service_interest, e.service_interest].some((v) => typeof v === 'string' && v.includes('+'));
}

function textInterestsMatchGeneralPest(lead, estimate) {
  const leadSvc = lead ? lead.service_interest : null;
  const estSvc = estimate ? estimate.service_interest : null;
  const primary = estSvc || leadSvc || '';
  if (!textIndicatesStandardGeneralPestOnly(primary)) return false;
  return !leadSvc || !estSvc || textIndicatesStandardGeneralPestOnly(leadSvc);
}

/**
 * Single-sourced "First Visit Treats" consultation suppression predicate
 * (owner 2026-12-18 "ok do tehse", dark behind GATE_GENERAL_PEST_FIRST_VISIT_TREATS).
 *
 * Returns true ONLY when positive evidence confirms standard residential
 * general pest with zero specialty, commercial, or complex/inspection cues.
 * Missing, compound, or ambiguous inputs fail safe to false (keep free Waves Assessment).
 */
function shouldSuppressGeneralPestConsultation({ lead = null, estimate = null, estimateData = null } = {}) {
  if (!generalPestFirstVisitTreatsLive()) return false;
  const rawData = estimateData || (estimate ? estimate.estimate_data : null);
  const data = parseEstimateDataObject(rawData);
  if (hasCommercialOrProposalFlag(lead, estimate, data) || hasKeepCue(lead, estimate)) return false;
  const structuredVerdict = structuredServicesGeneralPestOnly(data, {
    pricingAuthority: estimate ? estimate.pricing_authority : null,
  });
  if (structuredVerdict !== null) return structuredVerdict && !hasCompoundInterest(lead, estimate);
  return textInterestsMatchGeneralPest(lead, estimate);
}

function leadEligibleForConsultation(lead, { estimate = null, estimateData = null } = {}) {
  return leadWantsRecurringPlan(lead) && !shouldSuppressGeneralPestConsultation({ lead, estimate, estimateData });
}

function extractActivityNoteTexts(rows) {
  return (Array.isArray(rows) ? rows : []).flatMap((row) => {
    const meta = parseEstimateDataObject(row?.metadata);
    const out = [];
    if (typeof meta?.notes === 'string') out.push(meta.notes);
    if (row?.activity_type === 'note' && typeof row?.description === 'string') out.push(row.description);
    return out;
  });
}

async function shouldSuppressGeneralPestConsultationWithNotes(conn, { lead = null, estimate = null, estimateData = null } = {}) {
  if (!shouldSuppressGeneralPestConsultation({ lead, estimate, estimateData })) return false;
  if (!lead?.id) return true;
  if (!conn) return false;
  try {
    const rows = await conn('lead_activities')
      .where({ lead_id: lead.id })
      .whereIn('activity_type', ['created', 'note'])
      .select('activity_type', 'description', 'metadata');
    return !hasKeepCueInTexts(extractActivityNoteTexts(rows));
  } catch {
    return false;
  }
}

async function leadEligibleForConsultationWithNotes(conn, lead, { estimate = null, estimateData = null } = {}) {
  if (!leadWantsRecurringPlan(lead)) return false;
  return !(await shouldSuppressGeneralPestConsultationWithNotes(conn, { lead, estimate, estimateData }));
}

module.exports = {
  leadWantsRecurringPlan,
  shouldSuppressGeneralPestConsultation,
  shouldSuppressGeneralPestConsultationWithNotes,
  leadEligibleForConsultation,
  leadEligibleForConsultationWithNotes,
  CONSULTATION_KEEP_CUE_RE,
};
