'use strict';

/**
 * Concise non-price Scope summary & price-free service summary sanitization
 * for estimate delivery emails (`{{scope_summary}}`, `{{service_summary}}`).
 *
 * Reads ONLY from the authoritative estimate container so a server reprice
 * that replaced `result` cannot resurface a removed treatment from a stale
 * `engineResult`. Never guesses defaults and never outputs dollar amounts.
 */

const deliveryOptions = require('./estimate-delivery-options');
const { normalizeProposal } = require('./estimate-proposal');
const {
  authoritativeEstimateResult,
  storedEstimateContainer,
  storedPreSlabTermiticideRows,
} = require('./estimate-result-container');

function isCommercialData(data) {
  return typeof deliveryOptions?.isCommercialEstimateData === 'function'
    ? deliveryOptions.isCommercialEstimateData(data)
    : data?.isCommercial === true || data?.inputs?.isCommercial === true;
}

function parseEstimateData(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return typeof raw === 'object' ? raw : null;
}

function isPreSlabItem(item = {}) {
  if (!item || typeof item !== 'object') return false;
  const svc = String(item.service || '').toLowerCase();
  if (svc === 'pre_slab_termiticide' || svc === 'pre_slab_termidor') return true;
  if (!svc && String(item.name || '').trim().toLowerCase() === 'pre-slab') return true;
  return false;
}

function resolveContainer(data, estimate) {
  const pricingAuthority = estimate?.pricing_authority ?? estimate?.pricingAuthority ?? null;
  if (!data?.result && !data?.engineResult) return data;
  try {
    return storedEstimateContainer(data, { pricingAuthority }) || data;
  } catch {
    return authoritativeEstimateResult(data, { pricingAuthority });
  }
}

function findPreSlabItems(data, container, estimate) {
  const pricingAuthority = estimate?.pricing_authority ?? estimate?.pricingAuthority ?? null;
  try {
    const rows = storedPreSlabTermiticideRows(data, { pricingAuthority });
    if (Array.isArray(rows) && rows.length) return rows;
  } catch {
    // Partial test mocks of estimate-pricing-audit omit hasPricedLines; fall back to resolved container scan.
  }
  const boxes = [
    container?.oneTime?.specItems,
    container?.oneTime?.items,
    container?.results?.oneTime?.specItems,
    container?.results?.oneTime?.items,
    container?.specItems,
    container?.quoteRequiredItems,
    container?.lineItems,
  ];
  return boxes.filter(Array.isArray).flat().filter(isPreSlabItem);
}

function pickField(rows, selector) {
  for (const row of rows) {
    const value = selector(row);
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

function preSlabScope(data, container, estimate) {
  const items = findPreSlabItems(data, container, estimate);
  if (!items.length) return '';

  const parts = [];
  const footers = pickField(items, (item) => item.footers?.text || null);
  if (footers) parts.push(footers);
  const rawSqft = pickField(items, (item) => {
    const n = Number(item.slabSqFt);
    return Number.isFinite(n) && n > 0 ? n : null;
  });
  if (rawSqft != null) {
    parts.push(`${Math.round(rawSqft).toLocaleString('en-US')} sq ft`);
  }
  const productLabel = String(pickField(items, (item) => String(item.productLabel || '').trim()) || '').trim();
  if (productLabel) parts.push(productLabel);
  const warrantyLabel = String(pickField(items, (item) => {
    const w = String(item.warrantyLabel || '').trim();
    return w && w.toLowerCase() !== 'no warranty' ? w : '';
  }) || '').trim();
  if (warrantyLabel) parts.push(warrantyLabel);
  const commercial = items.some((item) => item.isCommercial === true)
    || String(estimate?.category || '').toUpperCase() === 'COMMERCIAL'
    || isCommercialData(data);
  if (commercial) parts.push('Commercial');
  return parts.join(' · ');
}

function recurringScope(data, container, estimate) {
  const recurring = container?.recurring || container?.results?.recurring || null;
  const services = Array.isArray(recurring?.services) ? recurring.services : [];
  if (!services.length) return '';
  const commercial = String(estimate?.category || '').toUpperCase() === 'COMMERCIAL'
    || isCommercialData(data);

  const explicitVisits = services
    .map((svc) => Number(svc?.visitsPerYear ?? svc?.visits_per_year))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!explicitVisits.length) return '';

  const uniqueVisits = [...new Set(explicitVisits)];
  const allServicesHaveKnownCadence = explicitVisits.length === services.length;
  const cadence = allServicesHaveKnownCadence && uniqueVisits.length === 1
    ? `${uniqueVisits[0]} visit${uniqueVisits[0] === 1 ? '' : 's'}/yr`
    : `${services.length} services · recurring plan`;
  return commercial ? `Commercial · ${cadence}` : cadence;
}

const CURRENCY_TEXT_RE = /\$|\b\d[\d,]*(?:\.\d{1,2})?\s*(?:usd|dollars?)\b|\busd\s*\d/i;

function buildEstimateScopeSummary(estimate = {}) {
  const data = parseEstimateData(estimate.estimateData ?? estimate.estimate_data);
  if (!data) return '';

  let scope = '';
  const proposal = normalizeProposal({ ...estimate, estimate_data: data });
  if (proposal.enabled && !proposal.synthesized) {
    const buildingCount = Array.isArray(proposal.buildings) ? proposal.buildings.length : 0;
    const parts = ['Commercial proposal'];
    if (buildingCount > 0) parts.push(`${buildingCount} building${buildingCount === 1 ? '' : 's'}`);
    scope = parts.join(' · ');
  } else {
    const container = resolveContainer(data, estimate);
    scope = preSlabScope(data, container, estimate) || recurringScope(data, container, estimate);
  }

  // Hard guard: Scope row must never carry dollar figures or currency amounts.
  if (!scope || CURRENCY_TEXT_RE.test(scope)) return '';
  return scope;
}

function sanitizeEmailServiceSummary(summary, estimate = {}) {
  const clean = String(summary || '').trim();
  if (!clean) return '';
  if (!CURRENCY_TEXT_RE.test(clean)) return clean;
  const { inferEstimateServiceInterest } = require('./estimate-service-lines');
  const fallback = inferEstimateServiceInterest({
    estimateData: estimate.estimateData ?? estimate.estimate_data,
    monthlyTotal: estimate.monthlyTotal ?? estimate.monthly_total,
    onetimeTotal: estimate.onetimeTotal ?? estimate.onetime_total,
    notes: estimate.notes,
    pricingAuthority: estimate.pricingAuthority ?? estimate.pricing_authority,
  }, { preferStructured: true });
  const cleanFallback = String(fallback || '').trim();
  return cleanFallback && !CURRENCY_TEXT_RE.test(cleanFallback) ? cleanFallback : '';
}

module.exports = { buildEstimateScopeSummary, sanitizeEmailServiceSummary };
