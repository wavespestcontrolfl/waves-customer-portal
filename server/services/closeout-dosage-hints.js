const { isCommercialProperty, normalizePropertyType } = require('./pricing-engine/commercial-helpers');
const { reviewedAreas, savedEstimateSizing, propertyServiceAreasEnabled } = require('./property-service-areas');
const { normalizedEstimateStreet, normalizedStampedStreet } = require('./estimate-property-linkage');
const { resolveVisitPropertyScope, sameResolvedProperty, customerHasOnlyPrimaryPremises } = require('./service-report/visit-property-scope');
const { resolveCatalogProductForName } = require('./completion-product-defaults');
const { fetchStarterFootprint } = require('./exclusion-starter-footprint');
const { cropBounds, buildMetricFrame } = require('./roof-imagery-geometry');
const { buildBoraCareDosageHints } = require('./boracare-closeout');
const { pestBandForVisit } = require('./pest-band-sprayer');
const { detectServiceLine } = require('./service-report/service-line-configs');
const { countyWallsForVisit } = require('./property-lookup/termite-bait-walls');
const { MOSQUITO } = require('./pricing-engine/constants');
const { mosquitoMixFor } = require('./mosquito-rotation');
const { savedCountyFacts } = require('./property-county-facts');

const FOOTPRINT_LOOKUP_TIMEOUT_MS = 2500;
const SARASOTA_CITIES_RE = /\b(sarasota|venice|osprey|nokomis|north\s*port|siesta\s*key|englewood|longboat\s*key)\b/i;

const firstPos = (...vals) => vals.map(Number).find((n) => Number.isFinite(n) && n > 0) || null;
const parseJson = (raw) => {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
};
const streetOf = (row) => (row?.address_line1 || row?.line1)
  ? normalizedStampedStreet(row.address_line1 || row.line1, row.address_line2 || row.line2, row.city, row.zip)
  : null;
const formatAddress = (src = {}) => [
  [src.address_line1 || src.service_address_line1, src.address_line2 || src.service_address_line2].filter(Boolean).join(' ').trim(),
  src.city || src.service_address_city,
  src.state || src.service_address_state || ((src.city || src.service_address_city) ? 'FL' : ''),
  src.zip || src.service_address_zip,
].filter(Boolean).join(', ').trim();
const strictSameScope = (scope, addr) => Boolean(scope && addr && normalizedEstimateStreet(addr) && sameResolvedProperty(scope, normalizedEstimateStreet(addr)));

async function matchPropertyRow(db, customer, svc, scopeKey, primary) {
  if (svc.property_id) {
    const row = await db('customer_properties').where({ id: svc.property_id, customer_id: customer.id }).first().catch(() => null);
    return (!row || (scopeKey && (!streetOf(row) || !sameResolvedProperty(scopeKey, streetOf(row))))) ? { ambiguous: true } : { property: row };
  }
  const rows = await db('customer_properties').where({ customer_id: customer.id, active: true }).limit(20).select().catch(() => []);
  if (!scopeKey) {
    const proven = Boolean(primary) && await customerHasOnlyPrimaryPremises(db, customer.id, customer, primary, { unresolvedFails: true }).catch(() => false);
    return (!proven || rows.length > 1) ? { ambiguous: true } : { property: rows[0] || null };
  }
  const matches = rows.filter((r) => streetOf(r) && sameResolvedProperty(scopeKey, streetOf(r)));
  return matches.length > 1 ? { ambiguous: true } : { property: matches[0] || null };
}

async function resolveVisitContext(db, svc) {
  const customer = svc?.customer_id ? await db('customers').where({ id: svc.customer_id }).first().catch(() => null) : null;
  if (!customer) return null;
  const resolved = await resolveVisitPropertyScope(svc, db).catch(() => ({ key: null, hasEvidence: true }));
  if (resolved.hasEvidence && !resolved.key) return { customer, ambiguous: true };
  const primary = streetOf(customer);
  const res = await matchPropertyRow(db, customer, svc, resolved.key, primary);
  if (res.ambiguous) return { customer, ambiguous: true };
  const scope = resolved.key || streetOf(res.property) || (!res.property ? primary : null);
  const isPrimary = Boolean(scope && primary && sameResolvedProperty(scope, primary));
  return { customer, property: res.property, scope, isPrimary, address: formatAddress(svc.service_address_line1 ? svc : (res.property || (isPrimary ? customer : {}))) };
}

function estimatePropertyType(inp) {
  if (inp.propertyType) return inp.propertyType;
  if (inp.isCommercial === true) return 'commercial';
  if (inp.isCommercial === false) return 'residential';
  return null;
}

function dimsFromEstimateData(raw) {
  const data = parseJson(raw);
  if (!data || typeof data !== 'object') return null;
  const inp = data.engineInputs || data.inputs || data.engineInput || {};
  const reqProfile = data.engineRequest?.profile || {};
  const lotSqFt = inp.lotSizeMeasured === false ? null : firstPos(inp.lotSqFt, reqProfile.lotSqFt);
  const footprintSqFt = inp.buildingSizeMeasured === true ? firstPos(inp.footprintSqFt, inp.footprint) : null;
  return {
    homeSqFt: firstPos(inp.homeSqFt, inp.livingAreaSqFt, reqProfile.homeSqFt, reqProfile.livingAreaSqFt),
    linearFtPerimeter: firstPos(inp.linearFtPerimeter, inp.perimeterFt, inp.linearFeet, reqProfile.linearFtPerimeter),
    lotSqFt,
    footprintSqFt,
    lawnSqFt: firstPos(inp.measuredTurfSf, inp.lawnSqFt, reqProfile.turfSqFt, reqProfile.lawnSqFt),
    propertyType: estimatePropertyType(inp) || estimatePropertyType(reqProfile),
  };
}

function dimsFromEstimateSizing(property) {
  if (!property?.address_line1) return {};
  const measurements = parseJson(property.service_area_measurements);
  const sizing = measurements ? savedEstimateSizing({ ...property, service_area_measurements: measurements }) : null;
  if (!sizing || typeof sizing !== 'object') return {};
  return {
    homeSqFt: firstPos(sizing.homeSqFt, sizing.livingAreaSqFt),
    linearFtPerimeter: firstPos(sizing.linearFtPerimeter, sizing.perimeterFt),
    lawnSqFt: firstPos(sizing.turfSqFt, sizing.lawnSqFt),
  };
}

async function loadScopedEstimateDims(db, svc, scope) {
  const rows = await db('estimates').where({ customer_id: svc.customer_id }).whereNull('archived_at')
    .whereIn('status', ['accepted', 'sent', 'viewed']).orderBy('created_at', 'desc').limit(12)
    .select('id', 'status', 'address', 'estimate_data').catch(() => []);
  const list = [...(rows || [])];
  if (svc.source_estimate_id && !list.some((r) => String(r.id) === String(svc.source_estimate_id))) {
    const linked = await db('estimates').where({ id: svc.source_estimate_id, customer_id: svc.customer_id }).whereNull('archived_at')
      .first('id', 'status', 'address', 'estimate_data').catch(() => null);
    if (linked) list.unshift(linked);
  }
  const sorted = list.sort((a, b) => (a.status === 'accepted' ? 0 : 1) - (b.status === 'accepted' ? 0 : 1));
  const merged = {};
  const scopedRows = [];
  for (const row of sorted) {
    const matchesLinked = svc.source_estimate_id && String(row.id) === String(svc.source_estimate_id) && (!scope || !row.address || strictSameScope(scope, row.address));
    if (!matchesLinked && !strictSameScope(scope, row.address)) continue;
    scopedRows.push(row);
    const dims = dimsFromEstimateData(row.estimate_data);
    if (!dims) continue;
    for (const k of ['homeSqFt', 'linearFtPerimeter', 'lotSqFt', 'footprintSqFt', 'lawnSqFt', 'propertyType']) {
      if (merged[k] == null && dims[k] != null) merged[k] = dims[k];
    }
  }
  merged._scopedEstimateRows = scopedRows;
  return merged;
}

const MULTI_UNIT_LOOKUP_RE = /condo|hoa|multi|apartment|townhome_assoc/i;

function isUnsafeAggregateLookup(snap, record) {
  if (!snap || snap.unassessedVacantParcel) return true;
  if (Number(record?.unitCount || snap.unitCount || 0) > 1) return true;
  if (snap.isMultiUnit === true || snap.aggregateParcel === true) return true;
  const propType = String(snap.propertyType || record?.propertyType || '').trim();
  return Boolean(propType && MULTI_UNIT_LOOKUP_RE.test(propType));
}

// The home's own number of floors. A whole condo or apartment building's floors say nothing about one unit.
function storiesOf(cached) {
  const snap = parseJson(cached?.enriched_snapshot);
  const record = parseJson(cached?.property_record);
  if (isUnsafeAggregateLookup(snap, record)) return null;
  return firstPos(parseJson(cached.verified_overrides)?.stories?.value, snap.stories, record?.stories);
}

function dimsFromCachedRow(cached) {
  if (!cached) return null;
  const overrides = parseJson(cached.verified_overrides) || {};
  const snap = parseJson(cached.enriched_snapshot);
  const record = parseJson(cached.property_record);
  const unsafeAggregate = isUnsafeAggregateLookup(snap, record);
  const safe = unsafeAggregate ? {} : snap;
  const homeSqFt = firstPos(overrides.squareFootage?.value, safe.homeSqFt, safe.livingAreaSqFt);
  const lotSqFt = firstPos(overrides.lotSize?.value, safe.lotSqFt, safe.lotSizeSqFt);
  const footprintSqFt = firstPos(safe.footprintSqFt, safe.footprint);
  const estimatedAtticSqFt = firstPos(safe.estimatedAtticSqFt, safe.atticSqFt);
  if (homeSqFt || lotSqFt || footprintSqFt || estimatedAtticSqFt) {
    return { homeSqFt, lotSqFt, footprintSqFt, estimatedAtticSqFt, unsafeAggregate, stories: storiesOf(cached) };
  }
  return unsafeAggregate ? { unsafeAggregate: true } : null;
}

async function loadLookupDims(address, deps, svc) {
  if (!address) return {};
  try {
    const cacheMod = require('./property-lookup/lookup-cache');
    const cached = await (deps.getCachedLookup || cacheMod.getCachedLookup)(address);
    const autofillLive = require('../config/feature-gates').propertySizedProductAutofillLive();
    if (!autofillLive) {
      const snap = parseJson(cached?.enriched_snapshot);
      if (!snap || snap.unassessedVacantParcel) return {};
      return {
        homeSqFt: firstPos(snap.homeSqFt, snap.livingAreaSqFt),
        lotSqFt: firstPos(snap.lotSqFt, snap.lotSizeSqFt),
        footprintSqFt: firstPos(snap.footprintSqFt, snap.footprint),
        estimatedAtticSqFt: firstPos(snap.estimatedAtticSqFt, snap.atticSqFt),
        stories: storiesOf(cached),
      };
    }
    const fromCache = dimsFromCachedRow(cached);
    // The county's own drawing of the walls, on a pest visit only: no other service's feet change.
    if (fromCache) return { ...fromCache, countyWalls: detectServiceLine(svc.service_type) === 'pest' ? countyWallsForVisit(address, cached) : null };
    const storedFn = deps.getStoredPropertyDimensions || (!deps.getCachedLookup ? cacheMod.getStoredPropertyDimensions : null);
    const stored = storedFn ? await storedFn(address) : null;
    if (!stored) return {};
    return {
      homeSqFt: firstPos(stored.homeSqFt, stored.livingAreaSqFt),
      lotSqFt: firstPos(stored.lotSqFt, stored.lotSizeSqFt),
      footprintSqFt: firstPos(stored.footprintSqFt, stored.footprint),
    };
  } catch { return {}; }
}

const RESIDENTIAL_PROPERTY_TYPES = new Set([
  'single_family',
  'townhome_end',
  'townhome_interior',
  'duplex',
  'condo_ground',
  'condo_upper',
]);

function classifyPropertyType(raw) {
  if (!raw) return null;
  if (isCommercialProperty({ propertyType: raw })) return 'commercial';
  const norm = normalizePropertyType(raw);
  return RESIDENTIAL_PROPERTY_TYPES.has(norm) ? 'residential' : null;
}

function resolvePropertyType({ property, customer, isPrimary, estimateDims }) {
  const candidates = [property?.property_type, estimateDims.propertyType, isPrimary ? customer?.property_type : null];
  for (const raw of candidates) {
    const classified = classifyPropertyType(raw);
    if (classified) return classified;
  }
  return 'unknown';
}

function resolveStationBait({ profile, propertyType, catalog }) {
  const type = profile?.findingsType;
  const rows = Array.isArray(catalog) ? catalog : [];
  if (type === 'termite_bait_station') {
    const row = resolveCatalogProductForName('Trelona Compressed Termite Bait Cartridges', rows);
    return row ? { productId: String(row.id), name: row.name, perStation: 2, unit: 'each', label: '2 cartridges / serviced station' } : null;
  }
  if (type === 'rodent_bait_station') {
    const target = propertyType === 'residential'
      ? { name: 'Tomcat Bait Chunx with Bromethalin', label: 'Residential bromethalin blocks' }
      : (propertyType === 'commercial' ? { name: 'Contrac Blox', label: 'Commercial Contrac blocks' } : null);
    const row = target ? resolveCatalogProductForName(target.name, rows) : null;
    return row ? { productId: String(row.id), name: row.name, perStation: null, unit: 'each', label: target.label } : null;
  }
  return null;
}

function resolveMosquitoArea({ areas, estimateDims, lookupDims, property, customer, isPrimary }) {
  if (areas.mosquito?.sqft > 0) return { mosquitoAreaSqft: areas.mosquito.sqft, mosquitoAreaEstimated: false };
  // The share of a lot the barrier spray covers, as the quote's cost counts it. An estimate's mosquito area is the whole yard, not what is sprayed.
  const lot = firstPos(estimateDims.lotSqFt, property?.lot_sqft, isPrimary ? customer?.lot_sqft : null, lookupDims.lotSqFt);
  return lot
    ? { mosquitoAreaSqft: Math.round(lot * MOSQUITO.productUsage.sprayedLotShare), mosquitoAreaEstimated: true }
    : { mosquitoAreaSqft: null, mosquitoAreaEstimated: false };
}

function resolveCoords(svc, property, customer, isPrimary) {
  const sources = [property, svc, isPrimary ? customer : null].filter(Boolean);
  for (const src of sources) {
    const lat = Number(src.latitude ?? src.lat);
    const lng = Number(src.longitude ?? src.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) > 0.1 && Math.abs(lng) > 0.1) {
      return { lat, lng };
    }
  }
  return null;
}

function resolveFootprintCounty(svc, property, customer, isPrimary) {
  const explicit = [property?.county, svc?.service_address_county, isPrimary ? customer?.county : null]
    .map((v) => String(v || '').trim())
    .find(Boolean);
  if (explicit) return explicit;
  const city = String(property?.city || svc?.service_address_city || (isPrimary ? customer?.city : '') || '').trim();
  return SARASOTA_CITIES_RE.test(city) ? 'sarasota' : 'manatee';
}

const ATTACHED_OR_MULTI_UNIT_RE = /condo|hoa|multi|apartment|townhome|duplex/i;

function isMultiUnitProperty({ property, customer, isPrimary, estimateDims, lookupDims }) {
  if (lookupDims?.unsafeAggregate) return true;
  const primary = isPrimary ? customer : null;
  if (String(property?.address_line2 || primary?.address_line2 || '').trim()) return true;
  return ATTACHED_OR_MULTI_UNIT_RE.test(String(property?.property_type || estimateDims?.propertyType || primary?.property_type || ''));
}

async function loadFootprintDims({ svc, property, customer, isPrimary, estimateDims, lookupDims, deps }) {
  const propertyType = resolvePropertyType({ property, customer, isPrimary, estimateDims });
  const hasLinear = Boolean(firstPos(property?.linear_ft_perimeter, estimateDims.linearFtPerimeter, isPrimary ? customer?.linear_ft_perimeter : null, lookupDims.countyWalls?.wallsFt));
  const hasHomeSqft = Boolean(firstPos(estimateDims.homeSqFt, lookupDims.homeSqFt));
  if ((hasLinear && hasHomeSqft) || propertyType === 'commercial' || isMultiUnitProperty({ property, customer, isPrimary, estimateDims, lookupDims })) {
    return {};
  }
  const coords = resolveCoords(svc, property, customer, isPrimary);
  if (!coords) return {};
  const fetchFn = deps.fetchStarterFootprint || fetchStarterFootprint;
  let timer = null;
  try {
    const [xmin, ymin, xmax, ymax] = cropBounds(coords.lat, coords.lng, 60);
    const frame = buildMetricFrame({ xmin, ymin, xmax, ymax }, 512, 512, coords.lat);
    const county = resolveFootprintCounty(svc, property, customer, isPrimary);
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), FOOTPRINT_LOOKUP_TIMEOUT_MS);
      timer.unref?.();
    });
    const fp = await Promise.race([fetchFn(coords.lat, coords.lng, county, frame), timeoutPromise]);
    if (!fp) return {};
    return {
      linearFtPerimeter: firstPos(fp.perimeterFt),
      footprintSqft: firstPos(fp.areaSqFt),
    };
  } catch { return {}; } finally {
    if (timer) clearTimeout(timer);
  }
}

// A roof outline runs past the walls and is sometimes another building's (one read 695 ft for 176). Take off the overhang, and drop it,
// its area too, when it is far from what the first floor's living area comes to (owner 2026-12-24).
const OVERHANG_FT = 8;
const LIVING_AROUND = 5.5; // feet around per side of the living area; client/src/lib/pest-tanks.js AROUND.living
function trustedOutline(footprintDims, { estimateDims, estimateSizing, lookupDims }) {
  const feet = firstPos(footprintDims.linearFtPerimeter) ? footprintDims.linearFtPerimeter - OVERHANG_FT : null;
  if (!(feet > 0)) return footprintDims;
  const living = firstPos(estimateDims.homeSqFt, estimateSizing.homeSqFt, lookupDims.homeSqFt);
  const expected = living && lookupDims.stories ? LIVING_AROUND * Math.sqrt(living / lookupDims.stories) : null;
  if (expected && (feet < 0.8 * expected || feet > 1.4 * expected)) return {};
  return { ...footprintDims, linearFtPerimeter: feet };
}

// The sizes the free county pass keeps on the home, behind everything the lookup already has. A shared building's say nothing
// about one unit, so they are left out with the lookup's own.
function withCountyFacts(lookupDims, property) {
  const facts = lookupDims.unsafeAggregate ? null : savedCountyFacts(property);
  if (!facts) return lookupDims;
  return {
    ...lookupDims,
    homeSqFt: firstPos(lookupDims.homeSqFt, facts.homeSqft),
    lotSqFt: firstPos(lookupDims.lotSqFt, facts.lotSqft),
    stories: firstPos(lookupDims.stories, facts.stories),
    savedLinearFt: firstPos(facts.linearFt),
  };
}

// The county pass's saved feet stand in for an outline that did not come back. They go through trustedOutline again, because the
// home's size on file may have changed since; the overhang it takes off is put back first.
const withSavedFeet = (outline, { savedLinearFt }) => (firstPos(outline.linearFtPerimeter) || !savedLinearFt
  ? outline : { ...outline, linearFtPerimeter: savedLinearFt + OVERHANG_FT });

// The walls only. The way around the pool cage goes along when it is longer, for a technician who sprays around it.
function countyFeet({ wallsFt, aroundCageFt }) {
  const cage = aroundCageFt > wallsFt ? { linearFtWithCage: Math.round(aroundCageFt) } : {};
  return { linearFtPerimeter: Math.round(wallsFt), linearFtSource: 'county_walls', ...cage };
}

function resolveLinearPerimeter({ property, estimateDims, estimateSizing = {}, lookupDims = {}, customer, isPrimary, footprintDims, attached = false }) {
  if (firstPos(property?.linear_ft_perimeter)) return { linearFtPerimeter: Math.round(Number(property.linear_ft_perimeter)), linearFtSource: 'property' };
  // Shared walls: only a size a technician saved counts.
  if (attached) return { feetUnknown: true };
  if (firstPos(estimateDims.linearFtPerimeter)) return { linearFtPerimeter: Math.round(Number(estimateDims.linearFtPerimeter)), linearFtSource: 'estimate' };
  if (firstPos(estimateSizing.linearFtPerimeter)) return { linearFtPerimeter: Math.round(Number(estimateSizing.linearFtPerimeter)), linearFtSource: 'estimate_sizing' };
  if (isPrimary && firstPos(customer?.linear_ft_perimeter)) return { linearFtPerimeter: Math.round(Number(customer.linear_ft_perimeter)), linearFtSource: 'customer' };
  if (lookupDims.countyWalls) return countyFeet(lookupDims.countyWalls);
  if (firstPos(footprintDims?.linearFtPerimeter)) return { linearFtPerimeter: Math.round(Number(footprintDims.linearFtPerimeter)), linearFtSource: 'footprint' };
  return {};
}

function resolveHomeSqftSource(estimateDims, estimateSizing, lookupDims, footprintDims) {
  if (estimateDims.homeSqFt) return 'estimate';
  if (estimateSizing?.homeSqFt) return 'estimate_sizing';
  if (lookupDims.homeSqFt) return 'lookup';
  return footprintDims?.footprintSqft ? 'footprint' : null;
}

// What sets the feet around a home: the building's outline, else its living area over its floors. Null when neither is known.
function resolveFirstFloor({ homeSqft, estimateDims, lookupDims, footprintDims }) {
  const outline = firstPos(estimateDims.footprintSqFt, footprintDims.footprintSqft, lookupDims.footprintSqFt);
  if (outline) return { firstFloorSqft: Math.round(outline), firstFloorSource: 'outline' };
  if (homeSqft && lookupDims.stories) return { firstFloorSqft: Math.round(homeSqft / lookupDims.stories), firstFloorSource: 'living' };
  return { firstFloorSqft: null, firstFloorSource: null };
}

function boraCareDosageSpread(args) {
  const boraCare = buildBoraCareDosageHints(args);
  return boraCare ? { boraCare } : {};
}

function buildDosageHints({ areas, estimateDims, estimateSizing = {}, lookupDims, footprintDims = {}, turf, property, customer, isPrimary, profile, catalog, svc = null }) {
  const homeSqft = firstPos(estimateDims.homeSqFt, estimateSizing.homeSqFt, lookupDims.homeSqFt, footprintDims.footprintSqft);
  const { mosquitoAreaSqft, mosquitoAreaEstimated } = resolveMosquitoArea({
    areas, estimateDims, lookupDims, property, customer, isPrimary,
  });
  const exactLawn = firstPos(areas.lawn?.sqft, turf?.lawn_sqft, property?.property_sqft, isPrimary ? customer?.property_sqft : null);
  const fallbackLawn = firstPos(estimateDims.lawnSqFt, estimateSizing.lawnSqFt);
  const lawnSqft = exactLawn || fallbackLawn || null;
  const propertyType = resolvePropertyType({ property, customer, isPrimary, estimateDims });
  const attached = isMultiUnitProperty({ property, customer, isPrimary, estimateDims, lookupDims });
  const linearFields = resolveLinearPerimeter({ property, estimateDims, estimateSizing, lookupDims, customer, isPrimary, footprintDims, attached });
  return {
    homeSqft: homeSqft ? Math.round(homeSqft) : null,
    homeSqftSource: resolveHomeSqftSource(estimateDims, estimateSizing, lookupDims, footprintDims),
    ...resolveFirstFloor({ homeSqft, estimateDims, lookupDims, footprintDims }),
    ...linearFields,
    mosquitoAreaSqft: mosquitoAreaSqft ? Math.round(mosquitoAreaSqft) : null,
    mosquitoAreaEstimated,
    lawnSqft: lawnSqft ? Math.round(lawnSqft) : null,
    lawnSqftEstimated: !exactLawn && Boolean(fallbackLawn),
    propertyType,
    stationBait: resolveStationBait({ profile, propertyType, catalog }),
    ...boraCareDosageSpread({ profile, svc, scopedEstimateRows: estimateDims._scopedEstimateRows, lookupDims }),
  };
}

async function loadCloseoutDosageHints(db, svc, { profile = null, catalog = [], deps = {} } = {}) {
  try {
    if (!db || !svc?.customer_id) return null;
    const [ctx, pestBand] = await Promise.all([resolveVisitContext(db, svc), pestBandForVisit(svc, db)]);
    if (!ctx || ctx.ambiguous) {
      return {
        homeSqft: null, homeSqftSource: null, mosquitoAreaSqft: null, mosquitoAreaEstimated: false,
        lawnSqft: null, lawnSqftEstimated: false, propertyType: 'unknown',
        stationBait: resolveStationBait({ profile, propertyType: 'unknown', catalog }), pestBand,
      };
    }
    const { customer, property, scope, isPrimary, address } = ctx;
    const areas = propertyServiceAreasEnabled() && property?.address_line1 ? reviewedAreas(property) : {};
    const estimateSizing = dimsFromEstimateSizing(property);
    const [estimateDims, foundDims, turf] = await Promise.all([
      loadScopedEstimateDims(db, svc, scope),
      loadLookupDims(address, deps, svc),
      isPrimary ? db('customer_turf_profiles').where({ customer_id: customer.id, active: true }).first('lawn_sqft').catch(() => null) : Promise.resolve(null),
    ]);
    const lookupDims = withCountyFacts(foundDims, property);
    const outline = await loadFootprintDims({ svc, property, customer, isPrimary, estimateDims, lookupDims, deps });
    const footprintDims = trustedOutline(withSavedFeet(outline, lookupDims), { estimateDims, estimateSizing, lookupDims });
    return { ...buildDosageHints({ areas, estimateDims, estimateSizing, lookupDims, footprintDims, turf, property, customer, isPrimary, profile, catalog, svc }), pestBand, ...await mosquitoMixFor(db, svc, profile) };
  } catch { return null; }
}

module.exports = { loadCloseoutDosageHints, resolveVisitContext, trustedOutline };
