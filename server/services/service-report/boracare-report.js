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
const { convertInventoryQuantity } = require('../inventory-units');

const BORA_CARE_EPA_REG = '64405-1';
const BORA_CARE_NAME_RE = /\bbora[\s_-]*care\b/i;
const EXCLUDED_SERVICE_RE = /\b(?:wdo\s+inspection|pre\s+treatment|pretreatment|pre\s+slab|slab\s+pre\s+treat|slab\s+pretreat|pretreat|bait\s+station|termite\s+monitoring|termite\s+bait|cartridge)\b/i;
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
  if (epa) return epa === BORA_CARE_EPA_REG;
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

function isExcludedBoraCareVisit(identifiers, serviceData, data) {
  const normalized = `${identifiers.serviceKey} ${identifiers.serviceType} ${identifiers.projectType}`
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ');
  if (EXCLUDED_SERVICE_RE.test(normalized)) return true;
  if (serviceData?.typedReportSnapshot?.type === 'termite_bait_station') return true;
  return Boolean(data?.termiteReportV2 && data.termiteReportV2.source !== 'companion');
}

function isBoraCareReportVisit({ data = {}, service = null } = {}) {
  const serviceData = readServiceData(data, service);
  const identifiers = readVisitIdentifiers(data, service, serviceData);

  if (isExcludedBoraCareVisit(identifiers, serviceData, data)) return false;
  if (identifiers.serviceKey === 'bora_care' || BORA_CARE_NAME_RE.test(identifiers.serviceType) || Boolean(parseJsonObject(serviceData?.boraCare))) {
    return true;
  }
  return identifiers.serviceLine === 'termite' && Boolean(findBoraCareApplication(data?.applications));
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
  const flOz = convertInventoryQuantity(n, unit, 'fl_oz');
  return flOz != null ? roundTo(flOz / 128, 4) : null;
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

function isOneToOneAppRate(app) {
  const rate = positiveNum(app?.rate);
  const rateUnit = String(app?.rateUnit || '').trim().toLowerCase();
  return rate === 1 && (rateUnit === 'gal/gal' || rateUnit === 'gal per gal');
}

function resolveDilutionLabel(bcData, boraCareApps = []) {
  const explicit = sanitizeText(bcData?.dilutionLabel || bcData?.dilution);
  if (explicit) return explicit;
  const water = positiveNum(bcData?.waterParts);
  const conc = positiveNum(bcData?.concentrateParts);
  if (water != null && conc != null) return `${water}:${conc} mix`;
  const apps = Array.isArray(boraCareApps) ? boraCareApps : (boraCareApps ? [boraCareApps] : []);
  return apps.length > 0 && apps.every(isOneToOneAppRate) ? '1:1 mix' : null;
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
  const appAreas = Array.isArray(boraCareApps)
    ? boraCareApps.map((app) => app?.applicationArea).filter(Boolean)
    : [];
  const fromApps = cleanList(appAreas, 4);
  if (fromApps.length) return fromApps;
  // The visit's own areas, unless another product was used on it: they can be that product's.
  if ((data?.applications?.length || 0) > boraCareApps.length) return [];
  return cleanList(data?.areasServiced || data?.serviceAreas, 8);
}

function classifyVisitTreatmentState(data, bcData, boraCareApps) {
  if (data?.treatmentPerformed === null) return 'unknown';
  if (data?.treatmentPerformed === false) return 'inspection';
  const hasBoraCareEvidence = boraCareApps.length > 0 || positiveNum(bcData?.concentrateAppliedGal) != null;
  if (hasBoraCareEvidence) return 'treated';
  if (data?.treatmentPerformed === true) return 'unknown';
  const hasAnyApp = Array.isArray(data?.applications) && data.applications.length > 0;
  return hasAnyApp ? 'unknown' : 'inspection';
}

// Only the attic the technician measured: the visit's general "area serviced" can be bare wood anywhere.
function resolveConfirmedAtticSqFt(bcData) {
  const rawAttic = positiveNum(bcData?.atticFloorSqFt);
  return rawAttic != null ? Math.round(rawAttic) : null;
}

function aggregateBoraCareApplicationGallons(apps = []) {
  if (!Array.isArray(apps) || apps.length === 0) return null;
  let total = 0;
  for (const app of apps) {
    if (positiveNum(app?.totalAmount) == null) return null;
    const gal = quantityToGallons(app.totalAmount, app.amountUnit);
    if (gal == null) return null;
    total += gal;
  }
  return roundTo(total, 2);
}

function resolveConcentrateGallons(bcData, boraCareApps) {
  const fromBc = positiveNum(bcData?.concentrateAppliedGal);
  if (fromBc != null) return roundTo(fromBc, 2);
  return aggregateBoraCareApplicationGallons(boraCareApps);
}

function resolveBoraCareBlock(serviceData, data) {
  return parseJsonObject(serviceData.boraCare) || parseJsonObject(data.boraCare) || {};
}

function resolveTreatmentDetails(bcData, boraCareApps, state) {
  if (state !== 'treated') {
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
  const dilutionLabel = resolveDilutionLabel(bcData, boraCareApps);
  return {
    concentrateGal,
    dilutionLabel,
    finishedSolutionGal: resolveFinishedGallons(bcData, concentrateGal, dilutionLabel),
    applicationMethodLabel: resolveMethodLabel(bcData, primaryApp),
    noticeLocation: sanitizeText(bcData.noticeLocation) || null,
  };
}

const SUMMARY_COPY_BY_STATE = Object.freeze({
  treated: {
    eyebrow: 'Borate Wood Treatment',
    title: 'Bora-Care Wood Treatment',
    subtitle: 'Applied Bora-Care (EPA 64405-1, 40% borate) to accessible bare wood framing so borate can penetrate raw wood.',
  },
  inspection: {
    eyebrow: 'Wood Treatment Assessment',
    title: 'Bora-Care Wood Assessment',
    subtitle: 'Visual review of accessible framing documented without borate application on this visit.',
  },
  unknown: {
    eyebrow: 'Borate Wood Service',
    title: 'Bora-Care Wood Treatment',
    subtitle: 'Service details recorded for accessible wood framing on this visit.',
  },
});

function buildBoraCareSummary({ data = {}, service = null } = {}) {
  if (!isBoraCareReportVisit({ data, service })) return null;

  const serviceData = readServiceData(data, service);
  const bcData = resolveBoraCareBlock(serviceData, data);
  const boraCareApps = findBoraCareApplications(data.applications);
  const state = classifyVisitTreatmentState(data, bcData, boraCareApps);
  const copy = SUMMARY_COPY_BY_STATE[state];

  return {
    ...copy,
    inspectionOnly: state === 'inspection',
    treatmentState: state,
    confirmedAtticSqFt: resolveConfirmedAtticSqFt(bcData),
    ...resolveTreatmentDetails(bcData, boraCareApps, state),
    targetOrganism: resolveTargetOrganism(bcData, boraCareApps[0] || null),
    treatedAreas: state === 'unknown' ? [] : resolveTreatedAreas(bcData, data, boraCareApps),
    exclusions: cleanList(bcData.exclusions || bcData.excludedAreas, 6),
    scopeNote: 'Painted, sealed, or inaccessible wood cannot absorb borate and is outside the treated scope.',
  };
}

function isPersistedBoraCareRow(row = {}) {
  const persistedEpa = String(row.sp_epa_reg_number || row.epa_reg_number || '').trim();
  if (persistedEpa) return persistedEpa === BORA_CARE_EPA_REG;
  return isBoraCareProduct({ name: row.product_name || row.name });
}

async function serviceRecordHasBoraCareProduct(serviceId, knex) {
  try {
    const rows = await knex('service_products')
      .leftJoin('products_catalog', 'service_products.product_id', 'products_catalog.id')
      .where('service_products.service_record_id', serviceId)
      .select(
        'service_products.product_name',
        'service_products.epa_reg_number as sp_epa_reg_number',
        'products_catalog.name',
        'products_catalog.epa_reg_number',
      );
    return Array.isArray(rows) && rows.some(isPersistedBoraCareRow);
  } catch {
    return false;
  }
}

async function boraCareSummaryPdfSignature(service, knex = null) {
  if (isBoraCareReportVisit({ service })) return '-bc2';
  if (!service?.id || !knex) return '';
  const serviceData = readServiceData({}, service);
  const identifiers = readVisitIdentifiers({}, service, serviceData);
  if (isExcludedBoraCareVisit(identifiers, serviceData, {})) return '';
  const effectiveLine = identifiers.serviceLine || detectServiceLine(identifiers.serviceType);
  if (effectiveLine !== 'termite') return '';
  return (await serviceRecordHasBoraCareProduct(service.id, knex)) ? '-bc2' : '';
}

module.exports = {
  BORA_CARE_EPA_REG,
  isBoraCareProduct,
  isBoraCareReportVisit,
  buildBoraCareSummary,
  boraCareSummaryPdfSignature,
};
