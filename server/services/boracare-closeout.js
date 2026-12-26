/**
 * Shared Bora-Care Fast Complete helpers (owner ruling 2026-12-19).
 *
 * Pure module: no DB, no network, no paid AI calls ($0/mo).
 * - Resolves Bora-Care Fast Complete eligibility without widening pest recap
 *   or AI lane voice-fill.
 * - Extracts Bora-Care attic floor sq ft and exact calculated concentrate
 *   gallons using the estimate's curative/preventative solution parts
 *   (NEVER jug-rounded purchase gallons, NEVER silently adopting unsigned estimates).
 * - Screens free-text treatment fields through shared customer-copy and
 *   access-code guards and validates concentrate agreement against verified
 *   catalog Bora-Care product rows before persisting `service_data.boraCare`.
 */

const { baseQuantityUnit, convertInventoryQuantity } = require('./inventory-units');
const { SPECIALTY } = require('./pricing-engine/constants');
const { customerCopyViolations, containsReportAccessCode } = require('./service-report/technician-report-copy');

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

const ALLOWLISTED_CHIPS = new Set([
  'drywood termites',
  'subterranean termites',
  'wood-boring beetles',
  'wood-decay fungi',
  'attic trusses & rafters',
  'top plates & decking',
  'exposed wall framing',
  'garage framing',
  'subfloor / crawlspace',
  'painted or sealed wood',
  'insulation-covered framing',
  'inaccessible low eaves',
  'drywall-enclosed framing',
  'attic access hatch',
  'garage scuttle',
  'electrical panel',
]);

const CONCENTRATE_TOLERANCE_GAL = 0.02;

function operationalError(message, code) {
  const err = new Error(message);
  err.statusCode = 400;
  err.isOperational = true;
  if (code) err.code = code;
  return err;
}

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

function screenCustomerField(text, fieldLabel) {
  if (!text) return null;
  if (ALLOWLISTED_CHIPS.has(text.toLowerCase())) return text;
  if (containsReportAccessCode(text)) {
    throw operationalError(`Remove gate or access codes from ${fieldLabel}.`, 'BORACARE_COPY_VIOLATION');
  }
  const violations = customerCopyViolations(text);
  if (violations.length > 0) {
    throw operationalError(`Customer-facing wording in ${fieldLabel} is not allowed: ${violations[0]}`, 'BORACARE_COPY_VIOLATION');
  }
  return text;
}

function cleanStringList(items, fieldLabel, limit = 8) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = screenCustomerField(sanitizeText(item, 80), fieldLabel);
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

function hasRawWoodSourceLabel(line) {
  const src = String(line?.atticSqFtSource || line?.measurements?.atticSqFt?.source || '').trim().toLowerCase();
  return src === 'property_alias' || /raw[_-]?wood|wood[_-]?treatment|wood[_-]?surface/.test(src);
}

function hasOnlyRawWoodInput(inp = {}) {
  const hasFloor = positiveNum(inp.atticSqFt) != null || positiveNum(inp.atticAreaSqFt) != null;
  const hasRawWood = positiveNum(inp.rawWoodSqFt) != null || positiveNum(inp.woodTreatmentSqFt) != null;
  return !hasFloor && hasRawWood;
}

function isDirectRawWoodEstimate(line, inp) {
  if (hasRawWoodSourceLabel(line) || hasOnlyRawWoodInput(inp)) return true;
  const attic = positiveNum(line?.atticSqFt);
  const wood = positiveNum(line?.woodSurfaceSqFt);
  return attic != null && wood != null && Math.round(wood) === Math.round(attic);
}

function resolveEstimateAtticSqFt(line, inp) {
  if (isDirectRawWoodEstimate(line, inp)) return null;
  const raw = positiveNum(line?.atticSqFt)
    ?? positiveNum(line?.measurements?.atticSqFt?.value)
    ?? positiveNum(inp?.atticSqFt)
    ?? positiveNum(inp?.atticAreaSqFt);
  return raw != null ? Math.round(raw) : null;
}

function dilutionLabelForParts(parts) {
  const waterParts = Math.round(parts - 1);
  if (waterParts === 1) return '1:1 mix';
  if (waterParts === 2) return '2:1 mix';
  if (waterParts === 3) return '3:1 mix';
  if (waterParts === 5) return '5:1 mix';
  return '1:1 mix';
}

function resolveSolutionParts(line, isPreventative) {
  const knobs = line?.pricingKnobs || {};
  if (isPreventative) return positiveNum(knobs.solutionPartsPreventative) || 6;
  return positiveNum(knobs.solutionPartsCurative) || 2;
}

function resolveRowVolumes(line) {
  const finishedGal = positiveNum(line?.finishedGallons);
  const purchaseGallons = positiveNum(line?.gallons);
  const treatmentType = sanitizeText(line?.treatmentType || line?.pricingKnobs?.treatmentType, 40);
  const isPreventative = (treatmentType || '').toLowerCase() === 'preventative';
  const solutionParts = resolveSolutionParts(line, isPreventative);
  return {
    estimatedFinishedGal: finishedGal != null ? roundTo(finishedGal, 2) : null,
    estimatedConcentrateGal: finishedGal != null ? roundTo(finishedGal / solutionParts, 2) : null,
    estimatedPurchaseGallons: purchaseGallons != null ? roundTo(purchaseGallons, 2) : null,
    treatmentType,
    dilutionLabel: dilutionLabelForParts(solutionParts),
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
      dilutionLabel: '1:1 mix',
    };
  }
  return {
    estimatedConcentrateGal: est.estimatedConcentrateGal,
    estimatedFinishedGal: est.estimatedFinishedGal,
    estimatedPurchaseGallons: est.estimatedPurchaseGallons,
    treatmentType: est.treatmentType,
    dilutionLabel: est.dilutionLabel || '1:1 mix',
  };
}

// Gallons of mix per square foot of attic floor: the accepted estimate's own, else the pricing engine's wood in a standard attic at the
// label's coverage. The sheet plans the gallons with it, so they move when the technician corrects the attic size.
function mixGalPerAtticSqFt({ atticFloorSqFt, atticSource }, { estimatedFinishedGal }) {
  // An accepted estimate sold by its wood, not its attic: its gallons are the job's, whatever attic size is on file.
  if (estimatedFinishedGal) return atticSource === 'accepted_estimate' ? estimatedFinishedGal / atticFloorSqFt : null;
  const { woodMultiplierStandard, finishedSqFtPerGal } = SPECIALTY.boraCare.atticV2;
  return woodMultiplierStandard / finishedSqFtPerGal;
}

function buildBoraCareDosageHints({ profile, svc, scopedEstimateRows = [], lookupDims = {} } = {}) {
  if (!isBoraCareVisitIdentity(profile, svc?.service_type)) return null;
  const est = pickBestBoraCareEstimate(scopedEstimateRows, svc);
  const accepted = est?.estimateStatus === 'accepted';
  const attic = resolveAtticHint(est, accepted, positiveNum(lookupDims?.estimatedAtticSqFt));
  const volumes = acceptedEstimateVolumes(est, accepted);

  return {
    ...attic,
    ...volumes,
    mixGalPerAtticSqFt: mixGalPerAtticSqFt(attic, volumes),
    linkedEstimateId: est ? est.estimateId : null,
    linkedEstimateStatus: est ? est.estimateStatus : null,
    unacceptedEstimateAtticSqFt: !accepted && est?.atticFloorSqFt ? est.atticFloorSqFt : null,
  };
}

function isBoraCareCatalogProduct(catalog) {
  if (!catalog || typeof catalog !== 'object') return false;
  const epa = String(catalog.epa_reg_number || catalog.epa_registration_number || catalog.epa_reg || catalog.epaReg || '').trim();
  if (epa) return epa === BORA_CARE_EPA_REG;
  const name = String(catalog.name || catalog.product_name || '').trim();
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

function sumVerifiedBoraCareGallons(products, catalogById, canonicalProductId) {
  if (!Array.isArray(products) || !(catalogById instanceof Map)) return null;
  const canon = typeof canonicalProductId === 'function' ? canonicalProductId : (id) => String(id || '').trim().toLowerCase();
  let totalFlOz = 0;
  let matchedCount = 0;
  for (const row of products) {
    if (!row || !row.productId) continue;
    const catalog = catalogById.get(canon(row.productId));
    if (!isBoraCareCatalogProduct(catalog)) continue;
    const amt = positiveNum(row.totalAmount);
    if (amt == null) continue;
    const baseUnit = baseQuantityUnit(row.amountUnit || row.rateUnit || '');
    const flOz = convertInventoryQuantity(amt, baseUnit, 'fl_oz');
    if (flOz == null) continue;
    totalFlOz += flOz;
    matchedCount += 1;
  }
  return matchedCount > 0 ? roundTo(totalFlOz / 128, 4) : null;
}

function reconcileConcentrateWithProducts(boraCare, parts, verifiedProductGal, hasCatalog) {
  if (verifiedProductGal == null) {
    if (hasCatalog && boraCare.concentrateAppliedGal != null) {
      throw operationalError(
        'Bora-Care concentrate cannot be recorded without a Bora-Care product application.',
        'BORACARE_CONCENTRATE_MISMATCH',
      );
    }
    return boraCare;
  }
  if (boraCare.concentrateAppliedGal != null) {
    if (Math.abs(boraCare.concentrateAppliedGal - verifiedProductGal) > CONCENTRATE_TOLERANCE_GAL) {
      throw operationalError(
        `Bora-Care concentrate (${boraCare.concentrateAppliedGal} gal) does not match applied product quantity (${roundTo(verifiedProductGal, 2)} gal).`,
        'BORACARE_CONCENTRATE_MISMATCH',
      );
    }
    return boraCare;
  }
  const derived = roundTo(verifiedProductGal, 2);
  return {
    ...boraCare,
    concentrateAppliedGal: derived,
    finishedSolutionGal: roundTo(derived * parts, 2),
  };
}

// The gallons of mix the technician tapped, when the concentrate (kept to a hundredth of a gallon) comes to them; else worked out from it.
function finishedGallonsOf(tapped, conc, parts) {
  const worked = roundTo(conc * parts, 2);
  return Math.abs(Number(tapped) - worked) <= 0.05 ? roundTo(Number(tapped), 2) : worked;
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
    out.finishedSolutionGal = finishedGallonsOf(input.finishedSolutionGal, conc, parts);
  }
  if (VALID_METHODS.has(methodKey)) out.applicationMethod = methodKey;
  const target = screenCustomerField(sanitizeText(input.targetOrganism, 80), 'target organism');
  if (target) out.targetOrganism = target;
  const treated = cleanStringList(input.treatedAreas, 'treated areas', 8);
  if (treated.length > 0) out.treatedAreas = treated;
  const excl = cleanStringList(input.exclusions, 'exclusions', 6);
  if (excl.length > 0) out.exclusions = excl;
  const notice = screenCustomerField(sanitizeText(input.noticeLocation, 120), 'notice location');
  if (notice) out.noticeLocation = notice;
  if (Object.keys(out).length === 0) return null;
  return { boraCare: { ...out, dilutionLabel }, parts };
}

function sanitizeBoraCareSubmission(raw, { products = [], catalogById = null, canonicalProductId = null } = {}) {
  const input = parseJsonObject(raw);
  if (!input) return null;
  const built = buildCleanBoraCareObject(input);
  if (!built) return null;
  const hasCatalog = catalogById instanceof Map;
  const verifiedGal = sumVerifiedBoraCareGallons(products, catalogById, canonicalProductId);
  const boraCare = reconcileConcentrateWithProducts(built.boraCare, built.parts, verifiedGal, hasCatalog);
  return {
    boraCare,
    atticFloorSqFt: boraCare.atticFloorSqFt ?? null,
  };
}

function applyBoraCareCompletionFields({
  serviceData, recordInsert, serviceRecordCols, rawBoraCare, products,
  catalogById, canonicalProductId, profile, serviceType,
}) {
  if (!rawBoraCare || !isBoraCareVisitIdentity(profile, serviceType)) return;
  const clean = sanitizeBoraCareSubmission(rawBoraCare, { products, catalogById, canonicalProductId });
  if (!clean) return;
  serviceData.boraCare = clean.boraCare;
  if (clean.atticFloorSqFt && serviceRecordCols?.area_serviced_sqft && !recordInsert.area_serviced_sqft) {
    recordInsert.area_serviced_sqft = clean.atticFloorSqFt;
  }
}

module.exports = {
  BORA_CARE_EPA_REG,
  isBoraCareVisitIdentity,
  isBoraCareFastCompleteProfile,
  isBoraCareCatalogProduct,
  extractBoraCareRowMetrics,
  buildBoraCareDosageHints,
  sanitizeBoraCareSubmission,
  applyBoraCareCompletionFields,
};
