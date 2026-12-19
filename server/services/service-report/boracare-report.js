/**
 * Shared Bora-Care Wood Treatment report summary builder (owner ruling 2026-12-19).
 *
 * Pure module: no DB, no env reads, no mutable estimate lookups. Consumes ONLY
 * persisted service-record fields (`service_data.boraCare`, `area_serviced_sqft`,
 * applied `service_products`, and recorded areas) so live web reports, cached PDFs,
 * and static renders stay consistent and never state an estimate as completed work.
 */

const { customerCopyViolations } = require('./technician-report-copy');
const { detectServiceLine } = require('./service-line-configs');

const BORA_CARE_EPA_REG = '64405-1';
const BORA_CARE_NAME_RE = /\bbora[\s_-]*care\b/i;
const EXCLUDED_SERVICE_RE = /\b(?:wdo[\s_-]*inspection|pre[\s_-]*treatment|pre[\s_-]*slab|slab[\s_-]*pre[\s_-]*treat|bait[\s_-]*station|termite[\s_-]*monitoring|termite[\s_-]*bait|cartridge)\b/i;
const GENERIC_AREA_RE = /^(?:treated area recorded|n\/?a|none)$/i;

const METHOD_LABELS = Object.freeze({
  wood_spray: 'Wood spray',
  spray: 'Wood spray',
  brush: 'Brush / roller',
  brush_roller: 'Brush / roller',
  roller: 'Brush / roller',
  inject: 'Wood injection',
  wood_injection: 'Wood injection',
  foam: 'Foam application',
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

function isBoraCareProduct(product = {}) {
  const epa = String(product?.epa_reg || product?.epa_reg_number || product?.epaReg || '').trim();
  if (epa === BORA_CARE_EPA_REG) return true;
  const name = String(product?.name || product?.product_name || product?.productName || '').trim();
  return BORA_CARE_NAME_RE.test(name);
}

function findBoraCareApplications(applications = []) {
  if (!Array.isArray(applications)) return [];
  return applications.filter((app) => isBoraCareProduct(app?.product || app));
}

function findBoraCareApplication(applications = []) {
  return findBoraCareApplications(applications)[0] || null;
}

function readServiceData(data, service) {
  return parseJsonObject(service?.service_data) || parseJsonObject(data?.serviceData) || {};
}

function firstNonEmpty(values) {
  for (const val of values) {
    if (val != null && String(val).trim()) return String(val).trim();
  }
  return '';
}

function readVisitIdentifiers(data = {}, service = {}, serviceData = {}) {
  const s = service || {};
  const d = data || {};
  const sd = serviceData || {};
  return {
    serviceKey: firstNonEmpty([d.serviceKey, sd.completedServiceKey, s.service_key, s.service_key_snapshot]).toLowerCase(),
    serviceType: firstNonEmpty([d.serviceType, d.serviceDisplayName, s.service_type]),
    projectType: firstNonEmpty([d.projectType, s.project_type]).toLowerCase(),
    serviceLine: firstNonEmpty([d.serviceLine, s.service_line]).toLowerCase(),
  };
}

function isBoraCareReportVisit({ data = {}, service = null } = {}) {
  const serviceData = readServiceData(data, service);
  const { serviceKey, serviceType, projectType, serviceLine } = readVisitIdentifiers(data, service, serviceData);

  if (EXCLUDED_SERVICE_RE.test(`${serviceKey} ${serviceType} ${projectType}`)) return false;
  if (data?.termiteReportV2 && data.termiteReportV2.source !== 'companion') return false;
  if (serviceKey === 'bora_care' || BORA_CARE_NAME_RE.test(serviceType) || Boolean(parseJsonObject(serviceData?.boraCare))) {
    return true;
  }
  return serviceLine === 'termite' && Boolean(findBoraCareApplication(data?.applications));
}

function positiveNum(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function roundTo(val, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function quantityToGallons(amount, unit) {
  const n = positiveNum(amount);
  if (n == null) return null;
  const u = String(unit || '').trim().toLowerCase().replace(/\s+/g, '_');
  if (u === 'gal' || u === 'gallon' || u === 'gallons') return roundTo(n, 2);
  if (u === 'fl_oz' || u === 'floz' || u === 'oz') return roundTo(n / 128, 2);
  if (u === 'qt' || u === 'quart' || u === 'quarts') return roundTo(n / 4, 2);
  if (u === 'pt' || u === 'pint' || u === 'pints') return roundTo(n / 8, 2);
  return null;
}

function sanitizeText(val, fallback = '') {
  const text = String(val == null ? '' : val).replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  if (customerCopyViolations(text).length > 0) return fallback;
  return text;
}

function cleanList(items, limit = 8) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = sanitizeText(item);
    if (!text || GENERIC_AREA_RE.test(text)) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function resolveDilutionLabel(bcData, boraCareApp) {
  const explicit = sanitizeText(bcData?.dilutionLabel || bcData?.dilution);
  if (explicit) return explicit;
  const water = positiveNum(bcData?.waterParts);
  const conc = positiveNum(bcData?.concentrateParts);
  if (water != null && conc != null) return `${water}:${conc} mix`;
  const rate = positiveNum(boraCareApp?.rate);
  const rateUnit = String(boraCareApp?.rateUnit || '').trim().toLowerCase();
  if (rate === 1 && (rateUnit === 'gal/gal' || rateUnit === 'gal per gal')) {
    return '1:1 mix';
  }
  return null;
}

function resolveFinishedGallons(bcData, concentrateGal, dilutionLabel) {
  const explicit = positiveNum(bcData?.finishedSolutionGal ?? bcData?.finishedSolutionAppliedGal);
  if (explicit != null) return roundTo(explicit, 2);
  if (concentrateGal == null) return null;
  if (dilutionLabel && /^1\s*:\s*1\b/.test(dilutionLabel)) {
    return roundTo(concentrateGal * 2, 2);
  }
  const water = positiveNum(bcData?.waterParts);
  const conc = positiveNum(bcData?.concentrateParts);
  if (water != null && conc != null) {
    return roundTo(concentrateGal * ((water + conc) / conc), 2);
  }
  return null;
}

function resolveMethodLabel(bcData, boraCareApp) {
  const explicit = sanitizeText(bcData?.applicationMethodLabel);
  if (explicit) return explicit;
  const rawKey = String(bcData?.applicationMethod || boraCareApp?.method || '').trim().toLowerCase();
  if (METHOD_LABELS[rawKey]) return METHOD_LABELS[rawKey];
  return null;
}

function resolveTargetOrganism(bcData, boraCareApp) {
  const explicit = sanitizeText(bcData?.targetOrganism);
  if (explicit) return explicit;
  const targets = cleanList(boraCareApp?.targets, 5);
  return targets.length === 1 ? targets[0] : null;
}

function resolveTreatedAreas(bcData, data, boraCareApps = []) {
  const fromBc = cleanList(bcData?.treatedAreas, 8);
  if (fromBc.length) return fromBc;
  const fromVisit = cleanList(data?.areasServiced || data?.serviceAreas, 8);
  if (fromVisit.length) return fromVisit;
  const appAreas = Array.isArray(boraCareApps)
    ? boraCareApps.map((app) => app?.applicationArea).filter(Boolean)
    : (boraCareApps?.applicationArea ? [boraCareApps.applicationArea] : []);
  return cleanList(appAreas, 4);
}

function isInspectionOnlyVisit(data) {
  const hasApplications = Array.isArray(data?.applications) && data.applications.length > 0;
  return data?.treatmentPerformed === false || (!hasApplications && data?.treatmentPerformed !== true);
}

function resolveConfirmedAtticSqFt(bcData, service, data) {
  const rawAttic = positiveNum(
    bcData?.atticFloorSqFt
      ?? service?.area_serviced_sqft
      ?? data?.serviceRecord?.area_serviced_sqft,
  );
  return rawAttic != null ? Math.round(rawAttic) : null;
}

function aggregateBoraCareApplicationGallons(apps = []) {
  let total = 0;
  let count = 0;
  for (const app of apps) {
    const gal = quantityToGallons(app?.totalAmount, app?.amountUnit);
    if (gal != null) {
      total += gal;
      count += 1;
    }
  }
  return count > 0 ? roundTo(total, 2) : null;
}

function resolveConcentrateGallons(bcData, boraCareApps) {
  const fromBc = positiveNum(bcData?.concentrateAppliedGal);
  if (fromBc != null) return roundTo(fromBc, 2);
  return aggregateBoraCareApplicationGallons(boraCareApps);
}

function resolveBoraCareBlock(serviceData, data) {
  return parseJsonObject(serviceData.boraCare) || parseJsonObject(data.boraCare) || {};
}

function resolveTreatmentDetails(bcData, boraCareApps, inspectionOnly) {
  if (inspectionOnly) {
    return {
      concentrateGal: null,
      dilutionLabel: null,
      finishedSolutionGal: null,
      applicationMethodLabel: null,
      noticeLocation: null,
    };
  }
  const primaryApp = boraCareApps[0] || null;
  const concentrateGal = resolveConcentrateGallons(bcData, boraCareApps);
  const dilutionLabel = resolveDilutionLabel(bcData, primaryApp);
  return {
    concentrateGal,
    dilutionLabel,
    finishedSolutionGal: resolveFinishedGallons(bcData, concentrateGal, dilutionLabel),
    applicationMethodLabel: resolveMethodLabel(bcData, primaryApp),
    noticeLocation: sanitizeText(bcData.noticeLocation) || null,
  };
}

function buildBoraCareSummary({ data = {}, service = null } = {}) {
  if (!isBoraCareReportVisit({ data, service })) return null;

  const serviceData = readServiceData(data, service);
  const bcData = resolveBoraCareBlock(serviceData, data);
  const boraCareApps = findBoraCareApplications(data.applications);
  const inspectionOnly = isInspectionOnlyVisit(data);
  const treatment = resolveTreatmentDetails(bcData, boraCareApps, inspectionOnly);

  return {
    eyebrow: inspectionOnly ? 'Wood Treatment Assessment' : 'Borate Wood Treatment',
    title: inspectionOnly ? 'Bora-Care Wood Assessment' : 'Bora-Care Wood Treatment',
    inspectionOnly,
    subtitle: inspectionOnly
      ? 'Visual review of accessible framing documented without borate application on this visit.'
      : 'Applied Bora-Care (EPA 64405-1, 40% borate) to accessible bare wood framing so borate can penetrate raw wood.',
    confirmedAtticSqFt: resolveConfirmedAtticSqFt(bcData, service, data),
    ...treatment,
    targetOrganism: resolveTargetOrganism(bcData, boraCareApps[0] || null),
    treatedAreas: resolveTreatedAreas(bcData, data, boraCareApps),
    exclusions: cleanList(bcData.exclusions || bcData.excludedAreas, 6),
    scopeNote: 'Painted, sealed, or inaccessible wood cannot absorb borate and is outside the treated scope.',
  };
}

async function serviceRecordHasBoraCareProduct(serviceId, knex) {
  try {
    const rows = await knex('service_products')
      .leftJoin('products_catalog', 'service_products.product_id', 'products_catalog.id')
      .where('service_products.service_record_id', serviceId)
      .select('service_products.product_name', 'products_catalog.name', 'products_catalog.epa_reg_number');
    return Array.isArray(rows) && rows.some((row) => isBoraCareProduct(row));
  } catch {
    return false;
  }
}

async function boraCareSummaryPdfSignature(service, knex = null) {
  if (isBoraCareReportVisit({ service })) return '-bc1';
  if (!service?.id || !knex) return '';
  const { serviceKey, serviceType, projectType, serviceLine } = readVisitIdentifiers({}, service, readServiceData({}, service));
  if (EXCLUDED_SERVICE_RE.test(`${serviceKey} ${serviceType} ${projectType}`)) return '';
  const effectiveLine = serviceLine || detectServiceLine(serviceType);
  if (effectiveLine !== 'termite') return '';
  return (await serviceRecordHasBoraCareProduct(service.id, knex)) ? '-bc1' : '';
}

module.exports = {
  BORA_CARE_EPA_REG,
  isBoraCareProduct,
  isBoraCareReportVisit,
  buildBoraCareSummary,
  boraCareSummaryPdfSignature,
};
