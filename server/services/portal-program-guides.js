'use strict';

const { buildOutline, estimateHasLawnService } = require('./lawn-service-outline');
const { buildPestOutline, estimateHasPestService } = require('./pest-service-outline');
const { buildTreeShrubOutline, estimateHasTreeShrubService } = require('./tree-shrub-service-outline');
const { buildMosquitoOutline, mosquitoProgramRow } = require('./mosquito-service-outline');
const { normalizePropertyType } = require('./pricing-engine/commercial-helpers');
const { isCommercialServiceRow } = require('./self-booking-plan-sync');
const { ownershipKeysForRow } = require('./waveguard-existing-services');

const SUPPORTED_PROGRAM_GUIDE_LINES = Object.freeze([
  'lawn_care',
  'pest_control',
  'tree_shrub',
  'mosquito',
]);

const PORTAL_GUIDE_INTROS = Object.freeze({
  lawn_care: 'Your seasonal Southwest Florida lawn care guide. What each visit applies is decided on site from turf conditions, weather, product labels, and local rules.',
  pest_control: 'Your seasonal Southwest Florida pest control guide. What each visit applies is decided on site from what we find, the weather, and product labels.',
  tree_shrub: 'Your seasonal tree, shrub, and palm care guide. What each visit applies is decided on site from what the plants show, the weather, product labels, and local rules.',
  mosquito: 'Your seasonal mosquito program guide. What each visit treats is decided on site from yard conditions, weather, and product labels.',
});

const ACTIVE_VISIT_STATUSES = ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'];

function unsupportedServiceLineError(serviceLine) {
  const err = new Error(`Unsupported program guide service line: ${serviceLine || 'unknown'}`);
  err.statusCode = 400;
  err.isOperational = true;
  return err;
}

function parseEstimateData(row) {
  const raw = row?.estimate_data || row?.estimateData;
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function resolveGuideProperty(db, customer, propertyId) {
  if (!customer?.id) return { property: null, notFound: true };
  if (propertyId) {
    const row = await db('customer_properties')
      .where({ id: propertyId, customer_id: customer.id, active: true })
      .first();
    return { property: row || null, notFound: !row };
  }
  const row = await db('customer_properties')
    .where({ customer_id: customer.id, active: true })
    .orderBy([{ column: 'is_primary', order: 'desc' }, { column: 'created_at', order: 'asc' }])
    .first()
    .catch(() => null);
  return { property: row || null, notFound: false };
}

async function hasCommercialServiceForLine(db, customerId, serviceLine, propertyId) {
  let query = db('scheduled_services')
    .leftJoin('services as catalog_svc', 'scheduled_services.service_id', 'catalog_svc.id')
    .where({ 'scheduled_services.customer_id': customerId })
    .whereIn('scheduled_services.status', ACTIVE_VISIT_STATUSES)
    .select(
      'scheduled_services.service_type',
      'scheduled_services.property_id',
      'catalog_svc.service_key as catalog_service_key',
      'catalog_svc.name as catalog_service_name',
    );
  if (propertyId) {
    query = query.where(function scopeProperty() {
      this.where('scheduled_services.property_id', propertyId)
        .orWhereNull('scheduled_services.property_id');
    });
  }
  const rows = await query.catch(() => []);
  return (rows || []).some((row) => {
    const normalizedRow = {
      service_type: row.service_type,
      service_key: row.catalog_service_key,
      service_name: row.catalog_service_name,
    };
    if (!isCommercialServiceRow(normalizedRow)) return false;
    return ownershipKeysForRow(normalizedRow).includes(serviceLine);
  });
}

function normalizeAddrPart(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function estimateAddressMatchesProperty(estimate, property) {
  if (!property) return true;
  const propStreet = normalizeAddrPart(property.address_line1);
  if (!propStreet) return false;
  const data = parseEstimateData(estimate);
  const estAddress = normalizeAddrPart(
    estimate.address || data.proposal?.propertyAddress || data.property?.formattedAddress,
  );
  if (!estAddress || !estAddress.includes(propStreet)) return false;
  const propCity = normalizeAddrPart(property.city);
  return !propCity || estAddress.includes(propCity);
}

function estimateMatchesProperty(estimate, property) {
  if (!property) return true;
  if (estimate.property_id) return String(estimate.property_id) === String(property.id);
  return estimateAddressMatchesProperty(estimate, property);
}

async function loadCustomerEstimateHints(db, customerId, property) {
  let query = db('estimates').where({ customer_id: customerId });
  if (property?.id) {
    query = query.where(function scopeEstimateProp() {
      this.where('property_id', property.id).orWhereNull('property_id');
    });
  }
  const rows = await query
    .orderBy('accepted_at', 'desc')
    .orderBy('created_at', 'desc')
    .limit(25)
    .catch(() => []);
  const list = (Array.isArray(rows) ? rows : []).filter((e) => estimateMatchesProperty(e, property));
  return [
    ...list.filter((e) => e.status === 'accepted'),
    ...list.filter((e) => e.status !== 'accepted'),
  ];
}

const ESTIMATE_MATCHERS = {
  lawn_care: (e, data) => estimateHasLawnService(e, data),
  tree_shrub: (e, data) => estimateHasTreeShrubService(e, data),
  pest_control: (e, data) => estimateHasPestService(e, data),
  mosquito: (e, data) => Boolean(mosquitoProgramRow(data, { pricingAuthority: e.pricing_authority || null })),
};

function findMatchingEstimate(estimates, serviceLine) {
  const matches = ESTIMATE_MATCHERS[serviceLine];
  if (!matches) return { estimate: null, data: {} };
  for (const estimate of estimates) {
    const data = parseEstimateData(estimate);
    if (matches(estimate, data)) return { estimate, data };
  }
  return { estimate: null, data: {} };
}

function firstValue(sources, key, fallback = null) {
  for (const src of sources) {
    const val = src?.[key];
    if (val !== undefined && val !== null && String(val).trim() !== '') return val;
  }
  return fallback;
}

function sameAddress(a, b) {
  if (!a || !b) return false;
  const streetA = normalizeAddrPart(a.address_line1);
  const streetB = normalizeAddrPart(b.address_line1);
  if (!streetA || streetA !== streetB) return false;
  const cityA = normalizeAddrPart(a.city);
  const cityB = normalizeAddrPart(b.city);
  return !cityA || !cityB || cityA === cityB;
}

function buildPropertyEstimateBase(customer, property) {
  const sources = property ? [property] : [customer];
  const reuseCustomerCounty = !property || sameAddress(property, customer);
  const addressLine = firstValue(sources, 'address_line1', '');
  const city = firstValue(sources, 'city');
  const state = firstValue(sources, 'state', 'FL');
  const zip = firstValue(sources, 'zip');
  const county = firstValue([property, ...(reuseCustomerCounty ? [customer] : [])], 'county');
  const formattedAddress = [addressLine, city, state, zip].filter(Boolean).join(', ');
  const propertyFields = { municipality: city, city, county, state, zip, formattedAddress };

  return {
    estimateBase: {
      id: null,
      customer_id: customer?.id || null,
      address: formattedAddress,
      service_address_city: city,
      service_address_state: state,
      service_address_zip: zip,
      municipality: city,
      city,
      county,
      state,
      zip,
      monthly_total: 1,
      token: null,
    },
    propertyFields,
  };
}

function sanitizeGuideContent(content, serviceLine) {
  const introBase = PORTAL_GUIDE_INTROS[serviceLine];
  const planLabel = String(content?.property?.planLabel || '');
  const isRoundsPlan = serviceLine === 'lawn_care' && /nine visits a year/i.test(planLabel);
  const intro = isRoundsPlan
    ? `${introBase} Your plan is nine visits a year, one in each round.`
    : introBase;

  const prop = content?.property || {};
  const property = {
    addressSummary: prop.addressSummary || 'Service property',
    turfType: prop.turfType ?? null,
    programLabel: prop.programLabel || null,
    ...(prop.planLabel ? { planLabel: prop.planLabel } : {}),
  };

  return {
    ...content,
    serviceLine,
    intro,
    property,
    sections: (content?.sections || []).filter((s) => s.key !== 'property_summary'),
    cta: null,
  };
}

function propertyLawnType(customer, property) {
  if (property?.lawn_type) return property.lawn_type;
  if (!property || sameAddress(property, customer)) return customer?.lawn_type || null;
  return null;
}

const GUIDE_BUILDERS = {
  lawn_care: ({ db, customer, property, matchedEstimate, cleanData, estimateBase, propertyFields, now }) => {
    const lawnType = propertyLawnType(customer, property);
    const lawnTurfHint = matchedEstimate ? null : lawnType;
    return buildOutline({
      db,
      estimate: {
        ...estimateBase,
        turf_type: lawnType || matchedEstimate?.turf_type || null,
        estimate_data: { ...cleanData, property: { ...(cleanData.property || {}), ...propertyFields } },
      },
      input: { includeProductCards: false, ...(lawnTurfHint ? { turfType: lawnTurfHint } : {}) },
      now,
    });
  },
  pest_control: ({ db, estimates, matchedEstimate, cleanData, estimateBase, propertyFields, now }) => {
    const preferences = cleanData.preferences
      || estimates.map((e) => parseEstimateData(e).preferences).find(Boolean)
      || {};
    return buildPestOutline({
      db,
      estimate: {
        ...estimateBase,
        service_interest: matchedEstimate?.service_interest || 'Pest Control',
        estimate_data: { property: propertyFields, preferences },
      },
      now,
    });
  },
  tree_shrub: ({ db, estimateBase, propertyFields, now }) => buildTreeShrubOutline({
    db,
    estimate: {
      ...estimateBase,
      service_interest: 'Tree & Shrub',
      estimate_data: { property: propertyFields, inputs: { svcTs: true } },
    },
    now,
  }),
  mosquito: ({ db, matchedEstimate, cleanData, estimateBase, propertyFields, now }) => {
    const estimateData = matchedEstimate
      ? { ...cleanData, property: { ...(cleanData.property || {}), ...propertyFields } }
      : {
          property: propertyFields,
          result: { recurring: { services: [{ service: 'mosquito', addOns: { dunkCount: 0, stationCount: 0 } }] } },
        };
    return buildMosquitoOutline({
      db,
      estimate: { ...estimateBase, pricing_authority: matchedEstimate?.pricing_authority || null, estimate_data: estimateData },
      now,
    });
  },
};

function isBlockedCommercialAccount(customer, property) {
  return normalizePropertyType(customer?.property_type) === 'commercial'
    || normalizePropertyType(property?.property_type || property?.occupancy_type) === 'commercial';
}

async function buildPortalProgramGuide({ db, customer, serviceLine, propertyId = null, now = new Date() }) {
  const buildGuide = GUIDE_BUILDERS[serviceLine];
  if (!buildGuide) throw unsupportedServiceLineError(serviceLine);

  const { property, notFound } = await resolveGuideProperty(db, customer, propertyId);
  if (notFound) return { available: false, reason: 'property_not_found' };

  const commercial = isBlockedCommercialAccount(customer, property)
    || await hasCommercialServiceForLine(db, customer.id, serviceLine, property?.id || null);
  if (commercial) return { available: false, reason: 'commercial_account' };

  const estimates = await loadCustomerEstimateHints(db, customer.id, property);
  const { estimate: matchedEstimate, data: matchedData } = findMatchingEstimate(estimates, serviceLine);
  const { proposal: _ignoredProposal, ...cleanData } = matchedData;
  const { estimateBase, propertyFields } = buildPropertyEstimateBase(customer, property);

  const packet = await buildGuide({
    db,
    customer,
    property,
    estimates,
    matchedEstimate,
    cleanData,
    estimateBase,
    propertyFields,
    now,
  });
  if (serviceLine === 'lawn_care' && packet?.validation?.status === 'blocked') {
    return { available: false, reason: 'unavailable_for_property' };
  }

  return {
    available: true,
    serviceLine,
    content: sanitizeGuideContent(packet.content, serviceLine),
  };
}

module.exports = {
  PORTAL_GUIDE_INTROS,
  SUPPORTED_PROGRAM_GUIDE_LINES,
  buildPortalProgramGuide,
};
