// Fail-closed property outline reuse (GATE_OUTLINE_REUSE, dark by default — owner 2026-12-15).
// Same-family only (pest/lawn/mosquito), stamped visit address + canonical address verified, manual
// earlier-visit sources filtered in SQL before LIMIT, coverage-matched exterior evidence on completed
// visits, reused-map provenance preserved, and FOR SHARE source row lock + revalidation through commit.
const db = require('../models/db');
const featureGates = require('../config/feature-gates');
const logger = require('./logger');
const { resolveTraceEligibility } = require('./service-report/trace-eligibility');
const { resolveVisitAddress } = require('./service-report/report-identity-snapshot');
const { isReserviceVisit } = require('./reservice-asks');
const { addressCanNameProperty, unitKey, streetEmbeddedUnitKey, normalizeZip, normStreet } = require('./customer-properties');
const { dateOnlyString } = require('../utils/date-only');
const TREATMENT_AREA_SCOPES = require('../../shared/treatment-area-scopes.json');
const { isLawnPestName } = require('../config/one-time-lawn-names');
const INTERIOR_SCOPE_SET = new Set((TREATMENT_AREA_SCOPES.interior || []).map((s) => s.toLowerCase()));

const KEY_TO_FAMILY = new Map([
  ...['pest_general_quarterly', 'pest_general_bimonthly', 'pest_general_monthly', 'pest_general_semiannual', 'pest_initial_cleanout', 'one_time_pest_control'].map((k) => [k, 'pest']),
  ...['lawn_care_6_week', 'lawn_care_monthly', 'lawn_care_8_week', 'lawn_care_program', 'one_time_lawn_treatment', 'lawn_fertilization'].map((k) => [k, 'lawn']),
  ...['mosquito_monthly', 'mosquito_seasonal', 'mosquito_event'].map((k) => [k, 'mosquito']),
]);
const FINDINGS_TO_FAMILY = new Map([['one_time_pest_treatment', 'pest'], ['one_time_lawn_treatment', 'lawn'], ['mosquito_event', 'mosquito']]);

const HARD_EXCLUDE_SERVICE_RE = /\b(re-?service|call\s*back|callback|bed\s*bugs?|german\s*roach|bait\s*station|trapping|exclusion|sanitation|inspection|wdo|misting|bee|wasp|mud\s*dauber|hornet|dethatch|plugging|aeration|palm\s*injection|termite|wildlife|wood\s*destroying|consult)/i;
const LOCKED_OR_INTERIOR_RE = /\b(locked\s*gate|gate\s*(was\s*)?locked|inaccessible|no\s*access|could\s*not\s*access|unable\s*to\s*access|dog\s*(in|out\s*in)\s*(the\s*)?yard|interior[\s-]*only|inside[\s-]*only|no\s*exterior|skipped\s*(the\s*)?(exterior|back\s*yard|backyard|yard|lawn)|inspection[\s-]*only|did\s*not\s*(treat|spray)\s*(the\s*)?(exterior|yard|lawn|outside)|(front|back|side)\s*(yard|lawn)\s*only|(patio|lanai|fence\s*line)\s*only)\b/i;
const PERIMETER_COVERAGE_RE = /\b(exterior|perimeter|foundation|outside)\b/i;
const WHOLE_LAWN_RE = /\b(full\s*yard|whole\s*(lawn|yard)|entire\s*(lawn|yard)|all\s*(turf|lawn|yards?))\b/i;
const PARTIAL_LAWN_RE = /\b(front|back|side)\b/i;
const YARD_COVERAGE_RE = /\b(yard|perimeter|foliage|exterior|outside|lawn|shrubs?|beds|barrier)\b/i;
const INTERIOR_AREA_RE = /\b(interior|kitchen|bath|bathroom|bedroom|living|attic|closet|pantry|laundry|garage\s*interior|inside)\b/i;
const PEST_LABEL_RE = /\b(quarterly|bi-?monthly|monthly|semi-?annual|general|one-?time|initial)\b.*\bpest\b|\bpest\s*(control|cleanout|maintenance|service)\b/i;
const TREE_SHRUB_RE = /\b(tree|shrub|ornamental|palm|irrigation)\b/i;
const LAWN_COVERAGE_METHODS = new Set(['broadcast_spray', 'granular_broadcast']);
const MOSQUITO_COVERAGE_METHODS = new Set(['fog_ulv', 'broadcast_spray', 'barrier_spray']);
const WHOLE_MOSQUITO_RE = /\b(yard|foliage|lawn|shrubs?|beds|full\s*property)\b/i;
const NON_COVERAGE_METHOD_RE = /(spot|bait|gel|dust|crack|crevice|trap|interior|void)/i;
const FAMILY_MODES = { pest: new Set(['perimeter']), lawn: new Set(['lawn', 'lawn_highlight']), mosquito: new Set(['yard']) };
const OUTLINE_QUERY_COLS = ['tzm.*', 'ss.service_type', 'ss.service_key_snapshot', 'ss.is_callback', 'ss.scheduled_date', 'ss.property_id as source_property_id'];

function classifyByLabel(label) {
  if (PEST_LABEL_RE.test(label) && !isLawnPestName(label)) return 'pest';
  if (/\blawn\b|\bturf\b/i.test(label) && !TREE_SHRUB_RE.test(label)) return 'lawn';
  return /\bmosquito\b/i.test(label) ? 'mosquito' : null;
}

function classifyOutlineFamily({ serviceType = '', findingsType = null, serviceKey = null } = {}) {
  const key = String(serviceKey || '').trim().toLowerCase();
  const findings = String(findingsType || '').trim().toLowerCase();
  const label = String(serviceType || '').trim();
  if (/reservice|re_service|callback/.test(key)) return null;
  if (HARD_EXCLUDE_SERVICE_RE.test(label) || HARD_EXCLUDE_SERVICE_RE.test(findings)) return null;
  return KEY_TO_FAMILY.get(key) || FINDINGS_TO_FAMILY.get(findings) || classifyByLabel(label);
}

function parseFormattedAddress(raw) {
  const parts = String(raw || '').split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length && /^(usa|united states)$/i.test(parts[parts.length - 1])) parts.pop();
  if (!parts.length) return null;
  const out = { address_line1: parts[0], address_line2: null, city: null, state: null, zip: null };
  const tail = parts.slice(1);
  if (tail.length) {
    const stZip = tail[tail.length - 1].match(/^([A-Za-z]{2})\s+(\d{5})(?:-\d{4})?$/);
    if (stZip) { out.state = stZip[1].toUpperCase(); out.zip = stZip[2]; tail.pop(); }
    else if (/^\d{5}(?:-\d{4})?$/.test(tail[tail.length - 1])) out.zip = tail.pop().slice(0, 5);
    if (!out.state && tail.length && /^[A-Za-z]{2}$/.test(tail[tail.length - 1])) out.state = tail.pop().toUpperCase();
    if (tail.length) out.city = tail.pop();
    if (tail.length) out.address_line2 = tail.join(' ');
  }
  return out;
}

const unitOfRecord = (rec) => unitKey(rec?.address_line2) || streetEmbeddedUnitKey(rec?.address_line1) || '';

function sharesLocality(a, b) {
  const [zA, zB] = [normalizeZip(a.zip), normalizeZip(b.zip)];
  if (zA && zB) return zA === zB;
  const [cA, cB] = [normStreet(a.city), normStreet(b.city)];
  return Boolean(cA && cB && cA === cB);
}

function canonicalAddressRecordMatches(a, b) {
  if (!a?.address_line1 || !b?.address_line1) return false;
  if (!sharesLocality(a, b)) return false;
  if (unitOfRecord(a) !== unitOfRecord(b)) return false;
  return addressCanNameProperty(a, b) && addressCanNameProperty(b, a);
}

function canonicalAddressMatches(rawSourceAddress, targetRecord) {
  const src = parseFormattedAddress(rawSourceAddress);
  return src ? canonicalAddressRecordMatches(src, targetRecord) : false;
}

function parsePathPoints(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return [];
  try { const parsed = JSON.parse(raw); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}

function isHandSavedOutlineRow(row, family) {
  if (!row || !FAMILY_MODES[family] || typeof row.snapshot_s3_key !== 'string' || !row.snapshot_s3_key) return false;
  if (row.capture_mode === 'interior') return false;
  const pts = parsePathPoints(row.path_points);
  if (family === 'pest') return pts.length >= 2 && (row.capture_mode === 'perimeter' || row.capture_mode == null);
  return Boolean(row.closed_loop) && pts.length >= 3 && FAMILY_MODES[family].has(row.capture_mode);
}

// Reused rows keep the source visit's S3 key (`/<source_service_id>/...`); manual traces own theirs.
function isManualSourceOutlineRow(row, family) {
  return isHandSavedOutlineRow(row, family) && Boolean(row.scheduled_service_id) && row.snapshot_s3_key.includes(`/${row.scheduled_service_id}/`);
}

function isReusedTreatmentZoneRow(row) {
  const key = typeof row?.snapshot_s3_key === 'string' ? row.snapshot_s3_key : '';
  return Boolean(key && row?.scheduled_service_id && key.includes('treatment-zones/') && !key.includes(`/${row.scheduled_service_id}/`));
}

const datePartOf = (raw) => dateOnlyString(raw) || '';
const timestampToken = (raw) => (!raw ? null : (raw instanceof Date ? raw.toISOString() : String(raw)));

function isEarlierSourceVisit(row, scheduledService) {
  if (!row || !scheduledService || String(row.scheduled_service_id) === String(scheduledService.id)) return false;
  const [srcDate, curDate] = [datePartOf(row.scheduled_date), datePartOf(scheduledService.scheduled_date)];
  return srcDate && curDate ? srcDate < curDate : true;
}

const areaStringsOf = (areas) => (Array.isArray(areas) ? areas.map((a) => (typeof a === 'string' ? a : a?.name || a?.area || '')).filter(Boolean) : []);
const isInteriorTag = (t) => INTERIOR_SCOPE_SET.has(String(t || '').trim().toLowerCase()) || INTERIOR_AREA_RE.test(String(t || ''));
const productMethodOf = (p) => String(p?.applicationMethod || p?.method || p?.application_method || '').trim().toLowerCase();

function productAreaStringsOf(products) {
  if (!Array.isArray(products)) return [];
  return products
    .filter((p) => p && typeof p === 'object')
    .flatMap((p) => [p.applicationArea, p.area, p.application_area, p.treated_place, ...(Array.isArray(p.areaPlaces) ? p.areaPlaces : []), ...(Array.isArray(p.treated_places) ? p.treated_places : [])])
    .filter((v) => typeof v === 'string')
    .flatMap((v) => v.split(','))
    .map((part) => part.trim())
    .filter(Boolean);
}

const hasExteriorProtocolScope = (scopes) => Array.isArray(scopes) && scopes.some((s) => s && typeof s === 'object' && String(s.scope || '').toLowerCase() === 'exterior' && s.treatmentApplied === true);

function productConfirmsPerimeter(p, areas) {
  const method = productMethodOf(p);
  const tags = productAreaStringsOf([p]);
  if (method === 'perimeter_spray') {
    return tags.length > 0 ? tags.some((t) => PERIMETER_COVERAGE_RE.test(t)) : (areas.length === 0 || areas.some((a) => PERIMETER_COVERAGE_RE.test(a)));
  }
  if (method) return false;
  return tags.some((t) => PERIMETER_COVERAGE_RE.test(t)) || (tags.length === 0 && areas.some((a) => PERIMETER_COVERAGE_RE.test(a)));
}

function hasPestPerimeterEvidence({ areas, protocolActionScopes, products, methods }) {
  if (products.some((p) => productConfirmsPerimeter(p, areas))) return true;
  return hasExteriorProtocolScope(protocolActionScopes) && !(methods.length > 0 && methods.every((m) => NON_COVERAGE_METHOD_RE.test(m)));
}

function isPartialLawnArea(psa, p) {
  if (!psa) return false;
  if (psa.explicitVisitArea === true) return true;
  const full = Number(psa.propertyAreaSqft) || 0;
  const treated = Number(psa.treatedSqft) || 0;
  if (treated > 0 && full > treated) return true;
  const target = Math.max(treated, full);
  if (!target || !p) return false;
  const unit = String(p.areaUnit || '').trim().toLowerCase();
  const prodArea = (!unit || unit === 'sqft') ? Number(p.areaValue) : 0;
  return prodArea > 0 && prodArea < target;
}

function isFullAreaApplication(p, areas, psa, { family, methods, requireScope }) {
  if (isPartialLawnArea(psa, p) || !methods.has(productMethodOf(p))) return false;
  const pTags = productAreaStringsOf([p]);
  const scope = pTags.length ? pTags : areas;
  if (!scope.length) return !requireScope;
  const joined = scope.join(' ');
  if (/\b(only|partial|spot|patio|lanai|edge|fence\s*line)\b/i.test(joined) || (!YARD_COVERAGE_RE.test(joined) && scope.every(isInteriorTag))) return false;
  if (WHOLE_LAWN_RE.test(joined)) return true;
  if (PARTIAL_LAWN_RE.test(joined)) return /\bfront\b/i.test(joined) && /\bback\b/i.test(joined);
  return family === 'mosquito' ? WHOLE_MOSQUITO_RE.test(joined) : /\b(lawn|turf|yard)\b/i.test(joined);
}

function hasPositiveExteriorWork({ family, areas, protocolActionScopes, products, propertyServiceArea }) {
  const prodList = Array.isArray(products) ? products : [];
  const prodTags = productAreaStringsOf(prodList);
  const methods = prodList.map(productMethodOf).filter(Boolean);
  if (family === 'pest') return hasPestPerimeterEvidence({ areas, protocolActionScopes, products: prodList, methods });
  if (!prodList.length || (prodTags.length > 0 && !prodTags.some((t) => YARD_COVERAGE_RE.test(t)) && prodTags.every(isInteriorTag))) return false;
  if (family === 'lawn') return prodList.some((p) => isFullAreaApplication(p, areas, propertyServiceArea, { family, methods: LAWN_COVERAGE_METHODS, requireScope: false }));
  return prodList.some((p) => isFullAreaApplication(p, areas, propertyServiceArea, { family, methods: MOSQUITO_COVERAGE_METHODS, requireScope: !hasExteriorProtocolScope(protocolActionScopes) }));
}

function hasConfirmedExteriorEvidence({ family, completionAreas, protocolActionScopes, products, notes, propertyServiceArea } = {}) {
  if (!family) return { ok: false, reason: 'ineligible_family' };
  if (LOCKED_OR_INTERIOR_RE.test(String(notes || ''))) return { ok: false, reason: 'locked_or_interior_note' };
  const areas = areaStringsOf(completionAreas);
  if (areas.some((a) => LOCKED_OR_INTERIOR_RE.test(a))) return { ok: false, reason: 'locked_or_interior_area' };
  if (areas.length > 0 && !areas.some((a) => YARD_COVERAGE_RE.test(a)) && areas.every(isInteriorTag)) return { ok: false, reason: 'interior_only_areas' };
  return hasPositiveExteriorWork({ family, areas, protocolActionScopes, products, propertyServiceArea }) ? { ok: true, reason: 'confirmed_exterior' } : { ok: false, reason: family === 'pest' ? 'no_exterior_evidence' : 'no_applied_work' };
}

async function loadAddressRow(knex, table, id) {
  return id ? knex(table).where({ id }).first('address_line1', 'address_line2', 'city', 'state', 'zip') : null;
}

async function resolveCurrentAddressRecord(knex, svc) {
  if (!svc) return null;
  const [cust, prop] = await Promise.all([loadAddressRow(knex, 'customers', svc.customer_id), loadAddressRow(knex, 'customer_properties', svc.property_id)]);
  const resolved = resolveVisitAddress({ visit: svc, customer: cust || {} });
  const visitRec = resolved.line1 ? { address_line1: resolved.line1, address_line2: resolved.line2, city: resolved.city, state: resolved.state, zip: resolved.zip } : null;
  const stamped = Boolean(svc.service_address_line1 && String(svc.service_address_line1).trim());
  // Stamped appointment address wins; fail closed if linked property address conflicts.
  if (stamped && prop?.address_line1 && !canonicalAddressRecordMatches(visitRec, prop)) return null;
  return stamped ? visitRec : (prop?.address_line1 ? prop : visitRec);
}

async function customerHasSingleActiveHome(knex, customerId) {
  if (!customerId) return false;
  const rows = await knex('customer_properties').where({ customer_id: customerId, active: true }).limit(2).select('id');
  return rows.length <= 1;
}

function pickMatchingCandidate(rows, family, scheduledService, targetAddr) {
  return rows.find((row) => (
    isEarlierSourceVisit(row, scheduledService)
    && !isCallbackOrReservice(row, null)
    && classifyOutlineFamily({ serviceType: row.service_type, serviceKey: row.service_key_snapshot }) === family
    && isManualSourceOutlineRow(row, family)
    && canonicalAddressMatches(row.address, targetAddr)
  )) || null;
}

async function queryOutlines(knex, filterFn, scheduledService, family) {
  const q = knex('treatment_zone_maps as tzm').join('scheduled_services as ss', 'ss.id', 'tzm.scheduled_service_id');
  filterFn(q);
  if (family === 'pest') q.where((inner) => inner.where('tzm.capture_mode', 'perimeter').orWhereNull('tzm.capture_mode'));
  else if (FAMILY_MODES[family]) q.whereIn('tzm.capture_mode', Array.from(FAMILY_MODES[family]));
  q.where('ss.id', '<>', scheduledService.id).where('ss.status', 'completed')
    .where((inner) => inner.where('ss.is_callback', false).orWhereNull('ss.is_callback'))
    .whereNotNull('tzm.snapshot_s3_key').whereRaw("tzm.snapshot_s3_key LIKE '%/' || tzm.scheduled_service_id::text || '/%'");
  const curDate = datePartOf(scheduledService.scheduled_date);
  if (curDate) q.where('ss.scheduled_date', '<', curDate);
  return q.orderBy('tzm.updated_at', 'desc').orderBy('ss.scheduled_date', 'desc').limit(15).select(OUTLINE_QUERY_COLS);
}

async function findReusablePropertyOutline({ knex = db, scheduledService, family }) {
  if (!scheduledService?.id || !family) return null;
  const targetAddr = await resolveCurrentAddressRecord(knex, scheduledService);
  if (!targetAddr) return null;
  if (scheduledService.property_id) {
    const byProp = await queryOutlines(knex, (q) => q.where('ss.property_id', scheduledService.property_id), scheduledService, family);
    const hit = pickMatchingCandidate(byProp, family, scheduledService, targetAddr);
    if (hit) return { sourceRow: hit, family, matchedBy: 'property_id', targetAddr };
  }
  if (!scheduledService.customer_id || !(await customerHasSingleActiveHome(knex, scheduledService.customer_id))) return null;
  const legacyRows = await queryOutlines(knex, (q) => q.where('ss.customer_id', scheduledService.customer_id).whereNull('ss.property_id'), scheduledService, family);
  const hit = pickMatchingCandidate(legacyRows, family, scheduledService, targetAddr);
  return hit ? { sourceRow: hit, family, matchedBy: 'legacy_single_home_address', targetAddr } : null;
}

const normalizedCaptureMode = (sourceMode, family) => sourceMode || (family === 'pest' ? 'perimeter' : null);
const familyForVisit = (svc, completionProfile) => classifyOutlineFamily({ serviceType: svc?.service_type, findingsType: completionProfile?.findingsType, serviceKey: completionProfile?.serviceKey || svc?.service_key_snapshot });
const isCallbackOrReservice = (svc, completionProfile) => svc?.is_callback === true || isReserviceVisit({ is_callback: svc?.is_callback === true, service_key: completionProfile?.serviceKey || svc?.service_key_snapshot });
const isOutlineReuseGateOn = () => featureGates.outlineReuseLive() && featureGates.isEnabled('treatmentZoneMap');

async function findReusablePropertyOutlineSummary({ knex = db, scheduledService, completionProfile }) {
  if (!isOutlineReuseGateOn() || isCallbackOrReservice(scheduledService, completionProfile)) return null;
  const family = familyForVisit(scheduledService, completionProfile);
  if (!family) return null;
  try {
    const match = await findReusablePropertyOutline({ knex, scheduledService, family });
    if (!match) return null;
    const src = match.sourceRow;
    const sourceUpdatedAt = timestampToken(src.updated_at);
    return {
      available: true,
      family,
      captureMode: normalizedCaptureMode(src.capture_mode, family),
      linearFt: src.linear_ft ?? null,
      sourceDate: src.scheduled_date || sourceUpdatedAt,
      sourceId: src.id ?? null,
      sourceUpdatedAt,
    };
  } catch (err) {
    logger.warn(`[outline-reuse] summary lookup unavailable for ${scheduledService?.id}: ${err?.code || 'unknown'}`);
    return null;
  }
}

function visitExcludedFromReuse({ svc, completionProfile, visitOutcome, allowOutlineReuse, skipOutlineReuse, isIncompleteVisit, isBackfillCompletion, noPesticideApplied, traceShown }) {
  if (!isOutlineReuseGateOn()) return 'gate_off';
  if (skipOutlineReuse === true) return 'tech_skipped';
  if (allowOutlineReuse !== true) return 'not_reuse_capable_submit';
  if (visitOutcome !== undefined && visitOutcome !== 'completed') return 'outcome_not_completed';
  if (isCallbackOrReservice(svc, completionProfile)) return 'reservice_or_callback';
  return (isIncompleteVisit || isBackfillCompletion || noPesticideApplied || traceShown === false) ? 'visit_excluded' : null;
}

function checkFreezePreconditions(params) {
  const blocked = visitExcludedFromReuse(params);
  if (blocked) return { reason: blocked };
  const { svc, completionProfile, completionAreas, protocolActionScopes, products, notes, propertyServiceArea } = params;
  const family = familyForVisit(svc, completionProfile);
  const evidence = hasConfirmedExteriorEvidence({ family, completionAreas, protocolActionScopes, products, notes, propertyServiceArea });
  if (!evidence.ok) return { reason: evidence.reason };
  const eligibility = resolveTraceEligibility({ findingsType: completionProfile?.findingsType, serviceKey: completionProfile?.serviceKey, displayName: svc?.service_type || '' });
  return eligibility?.eligible ? { family } : { reason: eligibility?.reason || 'trace_ineligible' };
}

function buildFrozenOutlineRecord(svc, src, family, sp) {
  return {
    scheduled_service_id: svc.id, customer_id: svc.customer_id || src.customer_id || null,
    // Preserve original manual tracer attribution (reused copy keeps source S3 key for provenance).
    created_by_technician_id: src.created_by_technician_id || null,
    path_points: JSON.stringify(parsePathPoints(src.path_points)), closed_loop: Boolean(src.closed_loop),
    linear_ft: src.linear_ft ?? null, center_lat: src.center_lat ?? null, center_lng: src.center_lng ?? null,
    zoom: src.zoom ?? null, address: src.address || null, snapshot_s3_key: src.snapshot_s3_key,
    mask_s3_key: src.mask_s3_key || null, capture_mode: normalizedCaptureMode(src.capture_mode, family), updated_at: sp.fn.now(),
  };
}

function lockedSourceStillValid(lockedSrc, match, family, expectedOffer) {
  if (!lockedSrc || String(lockedSrc.scheduled_service_id) !== String(match.sourceRow.scheduled_service_id)) return false;
  if (expectedOffer?.sourceId != null && String(lockedSrc.id) !== String(expectedOffer.sourceId)) return false;
  if (expectedOffer?.sourceUpdatedAt != null && timestampToken(lockedSrc.updated_at) !== timestampToken(expectedOffer.sourceUpdatedAt)) return false;
  return isManualSourceOutlineRow(lockedSrc, family) && canonicalAddressMatches(lockedSrc.address, match.targetAddr);
}

function perimeterFeetTooShort(family, lockedSrc, products, recordedFeet) {
  if (family !== 'pest' || !(Number(lockedSrc?.linear_ft) > 0)) return false;
  const prodFt = (Array.isArray(products) ? products : [])
    .filter((p) => productMethodOf(p) === 'perimeter_spray' && String(p?.areaUnit || p?.area_unit || '').toLowerCase().includes('ft'))
    .map((p) => Number(p.areaValue ?? p.area_value))
    .filter((n) => Number.isFinite(n) && n > 0);
  const explicitFt = Number(recordedFeet) > 0 ? Number(recordedFeet) : (prodFt.length ? Math.max(...prodFt) : 0);
  return explicitFt > 0 && explicitFt < Number(lockedSrc.linear_ft) * 0.5;
}

async function freezeReusableOutlineForVisit(params) {
  const check = checkFreezePreconditions(params);
  if (!check.family) return { reused: false, reason: check.reason };
  const { trx, svc, products, expectedOffer, recordedPerimeterFeet } = params;
  try {
    return await trx.transaction(async (sp) => {
      if (await sp('treatment_zone_maps').where({ scheduled_service_id: svc.id }).first('id')) return { reused: false, reason: 'already_traced' };
      const match = await findReusablePropertyOutline({ knex: sp, scheduledService: svc, family: check.family });
      if (!match) return { reused: false, reason: 'no_prior_outline' };
      const lockedSrc = await sp('treatment_zone_maps').where({ id: match.sourceRow.id }).forShare().first('*');
      if (!lockedSourceStillValid(lockedSrc, match, check.family, expectedOffer)) return { reused: false, reason: 'source_changed' };
      if (perimeterFeetTooShort(check.family, lockedSrc, products, recordedPerimeterFeet)) return { reused: false, reason: 'partial_perimeter_feet' };
      const inserted = await sp('treatment_zone_maps').insert(buildFrozenOutlineRecord(svc, lockedSrc, check.family, sp)).onConflict('scheduled_service_id').ignore().returning('*');
      const row = inserted?.[0] || null;
      return row ? { reused: true, row, family: check.family, sourceServiceId: lockedSrc.scheduled_service_id, matchedBy: match.matchedBy } : { reused: false, reason: 'already_traced' };
    });
  } catch (err) {
    logger.warn(`[outline-reuse] freeze skipped for ${svc?.id}: ${err?.code || 'unknown'}`);
    return { reused: false, reason: 'lookup_failed' };
  }
}

function combinedExclusionNotes(technicianNotes, targetSvc, body) {
  return [technicianNotes, targetSvc?.notes, body?.technicianNotes, body?.notes, body?.rawNote].filter(Boolean).join('\n');
}

function mergedPropertyServiceArea(body, structuredNotes) {
  if (!body?.propertyServiceArea && !structuredNotes?.propertyServiceArea) return null;
  return { ...(body?.propertyServiceArea || {}), ...(structuredNotes?.propertyServiceArea || {}) };
}

async function applyCompletionOutlineReuse({ structuredNotes, lockedSvcRow, svc, technicianNotes, body, ...args }) {
  const b = body || {};
  const targetSvc = lockedSvcRow || svc;
  const outcome = await freezeReusableOutlineForVisit({
    ...args,
    svc: targetSvc,
    notes: combinedExclusionNotes(technicianNotes, targetSvc, b),
    propertyServiceArea: mergedPropertyServiceArea(b, structuredNotes),
    expectedOffer: { sourceId: b.reusableOutlineSourceId ?? null, sourceUpdatedAt: b.reusableOutlineUpdatedAt ?? null },
    recordedPerimeterFeet: b.perimeterFeet ?? b.perimeterLinearFt ?? null,
    allowOutlineReuse: b.allowOutlineReuse === true,
    skipOutlineReuse: b.skipOutlineReuse === true,
  });
  if (outcome.reused && outcome.row?.updated_at && structuredNotes?.traceJudged) structuredNotes.traceJudged.seen = outcome.row.updated_at;
  return outcome;
}

module.exports = {
  classifyOutlineFamily, parseFormattedAddress, canonicalAddressMatches, isHandSavedOutlineRow, isManualSourceOutlineRow, isReusedTreatmentZoneRow,
  hasConfirmedExteriorEvidence, findReusablePropertyOutline, findReusablePropertyOutlineSummary, freezeReusableOutlineForVisit, applyCompletionOutlineReuse,
};
