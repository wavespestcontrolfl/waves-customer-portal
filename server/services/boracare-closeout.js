/**
 * Shared Bora-Care Fast Complete helpers (owner ruling 2026-12-19).
 *
 * Pure module: no DB, no network, no paid AI calls ($0/mo).
 * - Resolves Bora-Care Fast Complete eligibility without widening pest recap
 *   or AI lane voice-fill.
 * - Extracts Bora-Care attic floor sq ft and exact calculated concentrate
 *   gallons (finishedGallons / solutionParts, NEVER jug-rounded purchase
 *   gallons and NEVER silently adopting unsigned estimates).
 * - Sanitizes structured Bora-Care completion data for `service_records.service_data.boraCare`
 *   and enforces concentrate-gallon (`gal`, never `gal/gal`) product accounting.
 */

const BORA_CARE_EPA_REG = '64405-1';
const BORA_CARE_NAME_RE = /\bbora[\s_-]*care\b/i;
const EXCLUDED_BORA_RE = /\b(?:wdo[\s_-]*inspection|pre[\s_-]*treatment|pre[\s_-]*slab|slab[\s_-]*pre[\s_-]*treat|bait[\s_-]*station|termite[\s_-]*monitoring|termite[\s_-]*bait|cartridge)\b/i;

const VALID_METHODS = new Set(['wood_spray', 'brush_roller', 'wood_injection', 'foam']);
const DILUTION_PARTS = Object.freeze({
  '1:1 mix': 2,
  '1:1': 2,
  '2:1 mix': 3,
  '2:1': 3,
  '3:1 mix': 4,
  '3:1': 4,
  '5:1 mix': 6,
  '5:1': 6,
});

function parseJsonObject(raw) {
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

function positiveNum(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function roundTo(val, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function sanitizeText(val, maxLen = 160) {
  const clean = String(val == null ? '' : val).replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, maxLen) : null;
}

function cleanStringList(items, limit = 8) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = sanitizeText(item, 80);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function isBoraCareVisitIdentity(profile, serviceType = '') {
  const key = String(profile?.serviceKey || '').trim().toLowerCase();
  const type = String(serviceType || '').trim();
  const findingsType = String(profile?.findingsType || '').trim().toLowerCase();
  if (EXCLUDED_BORA_RE.test(`${key} ${type} ${findingsType}`)) return false;
  return key === 'bora_care' || BORA_CARE_NAME_RE.test(type);
}

function isBoraCareFastCompleteProfile(profile, serviceType = '') {
  if (!profile || profile.projectBacked || profile.requiresProject) return false;
  if (profile.findingsType) return false;
  if ((profile.companions || []).length > 0) return false;
  return isBoraCareVisitIdentity(profile, serviceType);
}

function findBoraCareLineItem(data) {
  const candidates = [
    data?.engineResult?.lineItems,
    data?.result?.lineItems,
    data?.pricing?.lineItems,
    data?.lineItems,
  ];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    const hit = list.find((item) => {
      const svc = String(item?.service || item?.serviceKey || item?.key || '').trim().toLowerCase();
      return svc === 'bora_care' || svc === 'boracare';
    });
    if (hit) return hit;
  }
  return null;
}

function resolveEstimateAtticSqFt(line, inp) {
  const raw = positiveNum(line?.atticSqFt)
    ?? positiveNum(line?.measurements?.atticSqFt?.value)
    ?? positiveNum(inp?.atticSqFt)
    ?? positiveNum(inp?.atticAreaSqFt);
  return raw != null ? Math.round(raw) : null;
}

function resolveRowVolumes(line) {
  const finishedGal = positiveNum(line?.finishedGallons);
  const purchaseGallons = positiveNum(line?.gallons);
  const solutionParts = positiveNum(line?.pricingKnobs?.solutionPartsCurative) || 2;
  return {
    estimatedFinishedGal: finishedGal != null ? roundTo(finishedGal, 2) : null,
    estimatedConcentrateGal: finishedGal != null ? roundTo(finishedGal / solutionParts, 2) : null,
    estimatedPurchaseGallons: purchaseGallons != null ? roundTo(purchaseGallons, 2) : null,
    treatmentType: sanitizeText(line?.treatmentType, 40),
  };
}

function extractBoraCareRowMetrics(row) {
  const data = parseJsonObject(row?.estimate_data);
  if (!data) return null;
  const line = findBoraCareLineItem(data);
  const inp = data.engineInputs || data.inputs || data.engineInput || {};
  const atticFloorSqFt = resolveEstimateAtticSqFt(line, inp);
  if (!line && atticFloorSqFt == null) return null;
  return {
    estimateId: String(row.id),
    estimateStatus: String(row.status || '').trim().toLowerCase() || null,
    atticFloorSqFt,
    ...resolveRowVolumes(line),
  };
}

function pickBestBoraCareEstimate(rows, svc) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const linkedId = svc?.source_estimate_id ? String(svc.source_estimate_id) : null;
  const parsed = rows.map((row) => extractBoraCareRowMetrics(row)).filter(Boolean);
  if (parsed.length === 0) return null;
  const linkedAccepted = linkedId ? parsed.find((r) => r.estimateId === linkedId && r.estimateStatus === 'accepted') : null;
  if (linkedAccepted) return linkedAccepted;
  const anyAccepted = parsed.find((r) => r.estimateStatus === 'accepted');
  if (anyAccepted) return anyAccepted;
  const linkedOther = linkedId ? parsed.find((r) => r.estimateId === linkedId) : null;
  return linkedOther || parsed[0];
}

function resolveAtticHint(est, accepted, lookupAttic) {
  if (accepted && est?.atticFloorSqFt) {
    return { atticFloorSqFt: est.atticFloorSqFt, atticSource: 'accepted_estimate' };
  }
  if (lookupAttic) {
    return { atticFloorSqFt: Math.round(lookupAttic), atticSource: 'property_lookup' };
  }
  return { atticFloorSqFt: null, atticSource: null };
}

function acceptedEstimateVolumes(est, accepted) {
  if (!accepted || !est) {
    return {
      estimatedConcentrateGal: null,
      estimatedFinishedGal: null,
      estimatedPurchaseGallons: null,
      treatmentType: null,
    };
  }
  return {
    estimatedConcentrateGal: est.estimatedConcentrateGal,
    estimatedFinishedGal: est.estimatedFinishedGal,
    estimatedPurchaseGallons: est.estimatedPurchaseGallons,
    treatmentType: est.treatmentType,
  };
}

function buildBoraCareDosageHints({ profile, svc, scopedEstimateRows = [], lookupDims = {} } = {}) {
  if (!isBoraCareVisitIdentity(profile, svc?.service_type)) return null;
  const est = pickBestBoraCareEstimate(scopedEstimateRows, svc);
  const accepted = est?.estimateStatus === 'accepted';
  const attic = resolveAtticHint(est, accepted, positiveNum(lookupDims?.estimatedAtticSqFt));

  return {
    ...attic,
    ...acceptedEstimateVolumes(est, accepted),
    dilutionLabel: '1:1 mix',
    linkedEstimateId: est ? est.estimateId : null,
    linkedEstimateStatus: est ? est.estimateStatus : null,
    unacceptedEstimateAtticSqFt: !accepted && est?.atticFloorSqFt ? est.atticFloorSqFt : null,
  };
}

function isBoraCareProductEntry(product = {}) {
  const epa = String(product?.epa_reg || product?.epa_reg_number || product?.epaReg || '').trim();
  if (epa === BORA_CARE_EPA_REG) return true;
  const name = String(product?.name || product?.productName || product?.product_name || '').trim();
  return BORA_CARE_NAME_RE.test(name);
}

function normalizeDilution(raw) {
  const text = sanitizeText(raw, 24);
  if (!text) return { label: '1:1 mix', parts: 2 };
  const key = text.toLowerCase();
  if (DILUTION_PARTS[key]) {
    const canonical = key.endsWith('mix') ? key : `${key} mix`;
    return { label: canonical, parts: DILUTION_PARTS[key] };
  }
  return { label: '1:1 mix', parts: 2 };
}

function normalizeBoraCareProductRows(products, concentrateAppliedGal) {
  if (!Array.isArray(products)) return products;
  return products.map((row) => {
    if (!row || !isBoraCareProductEntry(row)) return row;
    const rawUnit = String(row.amountUnit || '').trim().toLowerCase();
    const needsUnitFix = rawUnit === 'gal/gal' || rawUnit === 'gal per gal' || !rawUnit;
    const amount = positiveNum(row.totalAmount) ?? concentrateAppliedGal;
    return {
      ...row,
      ...(amount != null ? { totalAmount: roundTo(amount, 2) } : {}),
      ...(needsUnitFix ? { amountUnit: 'gal' } : {}),
    };
  });
}

function buildCleanBoraCareObject(input) {
  const attic = positiveNum(input.atticFloorSqFt);
  const conc = positiveNum(input.concentrateAppliedGal);
  const { label: dilutionLabel, parts } = normalizeDilution(input.dilutionLabel || input.dilution);
  const methodKey = String(input.applicationMethod || '').trim().toLowerCase();
  const out = {};
  if (attic != null) out.atticFloorSqFt = Math.round(attic);
  if (conc != null) {
    out.concentrateAppliedGal = roundTo(conc, 2);
    out.finishedSolutionGal = roundTo(conc * parts, 2);
  }
  if (VALID_METHODS.has(methodKey)) out.applicationMethod = methodKey;
  const target = sanitizeText(input.targetOrganism, 80);
  if (target) out.targetOrganism = target;
  const treated = cleanStringList(input.treatedAreas, 8);
  if (treated.length > 0) out.treatedAreas = treated;
  const excl = cleanStringList(input.exclusions, 6);
  if (excl.length > 0) out.exclusions = excl;
  const notice = sanitizeText(input.noticeLocation, 120);
  if (notice) out.noticeLocation = notice;
  if (Object.keys(out).length === 0) return null;
  return { ...out, dilutionLabel };
}

function sanitizeBoraCareSubmission(raw, products = []) {
  const input = parseJsonObject(raw);
  if (!input) return null;
  const boraCare = buildCleanBoraCareObject(input);
  if (!boraCare) return null;
  return {
    boraCare,
    atticFloorSqFt: boraCare.atticFloorSqFt ?? null,
    normalizedProducts: normalizeBoraCareProductRows(products, boraCare.concentrateAppliedGal ?? null),
  };
}

function normalizeBoraCareSubmittedProducts(products, rawBoraCare) {
  if (!rawBoraCare || !Array.isArray(products)) return products;
  const input = parseJsonObject(rawBoraCare);
  const conc = positiveNum(input?.concentrateAppliedGal);
  return normalizeBoraCareProductRows(products, conc);
}

function applyBoraCareCompletionFields({ serviceData, recordInsert, serviceRecordCols, rawBoraCare, products, profile, serviceType }) {
  if (!rawBoraCare || !isBoraCareVisitIdentity(profile, serviceType)) return products;
  const clean = sanitizeBoraCareSubmission(rawBoraCare, products);
  if (!clean) return products;
  serviceData.boraCare = clean.boraCare;
  if (clean.atticFloorSqFt && serviceRecordCols?.area_serviced_sqft && !recordInsert.area_serviced_sqft) {
    recordInsert.area_serviced_sqft = clean.atticFloorSqFt;
  }
  return clean.normalizedProducts;
}

module.exports = {
  BORA_CARE_EPA_REG,
  isBoraCareVisitIdentity,
  isBoraCareFastCompleteProfile,
  extractBoraCareRowMetrics,
  buildBoraCareDosageHints,
  normalizeBoraCareSubmittedProducts,
  sanitizeBoraCareSubmission,
  applyBoraCareCompletionFields,
};
