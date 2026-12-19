/**
 * Intelligence Bar — Lawn/Irrigation Field Read (`get_lawn_stop_context`)
 * server/services/intelligence-bar/lawn-field-tools.js
 *
 * Scoped through tech-tools.js (techs see only customers on their own 7-day
 * route, never notes, mL rates, prices, or stored access codes). Strictly
 * property-scoped via resolveVisitPropertyScope + PropertyPrefsStore so a
 * secondary or ambiguous visit never leaks primary-home turf, irrigation, or
 * application history.
 */
const db = require('../../models/db');
const { etDateString } = require('../../utils/datetime-et');
const { loadServiceRecordFacts, SERVICE_RECORD_COLUMNS } = require('./service-record-facts');
const applicationLimits = require('../application-limits');
const PropertyPrefsStore = require('../property-preferences-store');
const { parseConfirmedFields, rainSensorConfirmedAfterMove, waterSourceConfirmedAfterMove } = require('../irrigation-schedule-confirmation');
const { isVisitLiveForTechAccess, collectStoredAccessCodes, redactFreeTextAccessCodes } = require('../technician-visit-scope');
const { resolveVisitPropertyScope, sameResolvedProperty, customerHasOnlyPrimaryPremises } = require('../service-report/visit-property-scope');
const linkage = require('../estimate-property-linkage');

const DEAD_STATUSES = ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'];
const RECOGNIZED_COUNTY_ZONES = new Set(['sarasota', 'manatee', 'charlotte']);
const HISTORY_LIMIT = 25;
const HISTORY_PAGE_SIZE = 100;
const HISTORY_MAX_SCAN = 2000;
const TURF_RISK_FLAGS = [
  ['known_chinch_history', 'chinch_history'],
  ['known_disease_history', 'disease_history'],
  ['known_drought_stress', 'drought_stress'],
  ['large_patch_history', 'large_patch_history'],
  ['nematode_assay_flag', 'nematode_flag'],
];

const orNull = (v) => (v === undefined ? null : v);
const toDateOnly = (v) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));

function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val !== 'string' || !val.trim()) return [];
  try { const p = JSON.parse(val); return Array.isArray(p) ? p : []; } catch { return []; }
}

function fertilizerBlackoutAdvisory(turf, addr, todayDate) {
  const t = turf || {};
  const loc = addr || {};
  const location = { city: t.municipality || loc.city || null, zip: loc.zip || null };
  const jurisdictions = applicationLimits.getJurisdictions(location);
  const northPort = t.ordinance_zone === 'north_port' || jurisdictions.includes('north_port');
  const countyKey = jurisdictions.find((j) => j !== 'north_port') || (RECOGNIZED_COUNTY_ZONES.has(t.ordinance_zone) ? `${t.ordinance_zone}_county` : null);
  if (northPort) {
    return { active: applicationLimits.isInBlackout(todayDate, 'north_port', location), jurisdiction: 'City of North Port', window: 'April 1–September 30 (N+P turf blackout)' };
  }
  if (countyKey) {
    return { active: applicationLimits.isInBlackout(todayDate, countyKey, location), jurisdiction: countyKey.replace(/_/g, ' '), window: 'June 1–September 30 (N+P blackout)' };
  }
  return { active: null, jurisdiction: 'Unknown jurisdiction', window: 'Unknown — verify property city or ZIP before applying nitrogen or phosphorus fertilizer.' };
}

function daysBetweenDates(earlierDate, todayStr) {
  const d1 = toDateOnly(earlierDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d1) || !/^\d{4}-\d{2}-\d{2}$/.test(todayStr)) return null;
  const ms = new Date(`${todayStr}T12:00:00Z`).getTime() - new Date(`${d1}T12:00:00Z`).getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 86400000)) : null;
}

function applyMoveConfirmation(p, t) {
  if (!p.irrigation_home_changed_at) return { p, t, moved: false };
  const ok = new Set(parseConfirmedFields(p.irrigation_confirmed_fields));
  return {
    moved: true,
    t: {},
    p: {
      irrigation_system: p.irrigation_system,
      irrigation_run_minutes: ok.has('irrigation_run_minutes') ? p.irrigation_run_minutes : null,
      watering_days: ok.has('watering_days') ? p.watering_days : [],
      irrigation_system_type: ok.has('irrigation_system_type') ? p.irrigation_system_type : [],
      irrigation_inches_per_week: ok.has('irrigation_inches_per_week') ? p.irrigation_inches_per_week : null,
      rain_sensor: rainSensorConfirmedAfterMove(p) ? p.rain_sensor : null,
      irrigation_water_source: waterSourceConfirmedAfterMove(p) ? p.irrigation_water_source : null,
    },
  };
}

function shapeIrrigationSnapshot(prefs, turf, { redactFreeText = false, knownCodes = null } = {}) {
  if (!prefs && !turf) return { has_irrigation_numbers: false, irrigation: null };
  const { p, t, moved } = applyMoveConfirmation(prefs || {}, turf || {});
  const safeText = (v) => (v && redactFreeText ? redactFreeTextAccessCodes(v, knownCodes) : orNull(v));
  const inches = p.irrigation_inches_per_week != null ? p.irrigation_inches_per_week : orNull(t.irrigation_inches_per_week);
  const noteHasDigits = typeof p.irrigation_schedule_notes === 'string' && /\d/.test(p.irrigation_schedule_notes);
  return {
    has_irrigation_numbers: Boolean(p.irrigation_run_minutes != null || inches != null || noteHasDigits),
    ...(moved ? { irrigation_unconfirmed_after_move: true } : {}),
    irrigation: {
      system_on_file: orNull(p.irrigation_system),
      zones: orNull(p.irrigation_zones),
      run_minutes_per_zone: orNull(p.irrigation_run_minutes),
      watering_days: parseJsonArray(p.watering_days),
      head_types: parseJsonArray(p.irrigation_system_type),
      inches_per_week: inches,
      controller_location: safeText(p.irrigation_controller_location),
      schedule_notes: safeText(p.irrigation_schedule_notes),
      rain_sensor: orNull(p.rain_sensor),
      water_source: orNull(p.irrigation_water_source),
      issues: safeText(p.irrigation_issues),
      turf_irrigation_type: orNull(t.irrigation_type),
      turf_irrigation_status: orNull(t.irrigation_status),
    },
  };
}

function shapeTurfSnapshot(turf, customer) {
  const t = turf || {};
  const c = customer || {};
  return {
    grass_type: t.grass_type || c.lawn_type || 'unknown',
    cultivar: orNull(t.cultivar),
    sun_exposure: orNull(t.sun_exposure),
    county: orNull(t.county),
    ordinance_zone: orNull(t.ordinance_zone),
    soil_ph: orNull(t.soil_ph),
    soil_k_ppm: orNull(t.soil_k_ppm),
    thatch_in: orNull(t.thatch_measurement_in),
    known_risks: TURF_RISK_FLAGS.filter(([k]) => Boolean(t[k])).map(([, label]) => label),
  };
}

function findLastProductMatch(records, facts, query, todayStr) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return undefined;
  for (const r of records) {
    const matched = facts.productsFor(r).filter((p) => String(p.name || '').toLowerCase().includes(needle));
    if (matched.length) {
      return { query, found: true, date: toDateOnly(r.service_date), days_ago: daysBetweenDates(r.service_date, todayStr), service_type: r.service_type, products: matched };
    }
  }
  return { query, found: false, note: `No recorded application matching "${query}" in the last ${records.length} completed visits for this property.` };
}

async function resolveVisitForLawnContext(customer, input, techId, technician, todayStr) {
  let visit = null;
  if (input.service_id) {
    const q = db('scheduled_services').where({ id: input.service_id, customer_id: customer.id }).whereNotIn('status', DEAD_STATUSES);
    if (techId) q.where('technician_id', techId);
    visit = await q.first();
    if (!visit) return { missing: true };
  } else {
    const q = db('scheduled_services').where({ customer_id: customer.id, scheduled_date: todayStr }).whereNotIn('status', DEAD_STATUSES);
    if (techId) q.where('technician_id', techId);
    const todays = await q.select();
    visit = Array.isArray(todays) && todays.length === 1 ? todays[0] : null;
  }
  if (technician && visit && input.service_id) {
    const live = await isVisitLiveForTechAccess(db, { visitId: visit.id, techId, customerId: customer.id, today: todayStr, visit });
    if (!live) return { missing: true };
  }
  return { visit };
}

async function resolvePremiseContext(customer, visit, caches) {
  const primaryStreet = linkage.normalizedStampedStreet(customer.address_line1, customer.address_line2, customer.city, customer.zip);
  const onlyPrimary = primaryStreet
    ? await customerHasOnlyPrimaryPremises(db, customer.id, customer, primaryStreet, { unresolvedFails: true }).catch(() => false)
    : false;
  const targetScope = visit
    ? await resolveVisitPropertyScope(visit, db, caches)
    : (onlyPrimary ? { key: primaryStreet, hasEvidence: Boolean(primaryStreet) } : { key: null, hasEvidence: false });
  const visitIsPrimary = Boolean(targetScope.key && primaryStreet && sameResolvedProperty(targetScope.key, primaryStreet))
    || (!targetScope.hasEvidence && onlyPrimary);
  return { primaryStreet, onlyPrimary, targetScope, visitIsPrimary };
}

const pickCityZip = (src) => (src ? { city: src.city || null, zip: src.zip || null } : { city: null, zip: null });

function resolveBlackoutLocation(visit, customer, premise, caches) {
  const v = visit || {};
  if (!premise.targetScope.key) return premise.visitIsPrimary ? pickCityZip(customer) : pickCityZip(null);
  if (v.service_address_line1) return pickCityZip({ city: v.service_address_city, zip: v.service_address_zip });
  if (v.property_id) return pickCityZip(caches.propertyById.get(v.property_id));
  if (v.source_estimate_id) {
    const est = caches.estimateById.get(v.source_estimate_id);
    return pickCityZip(est ? linkage.parseEstimateAddress(est.address || '') : null);
  }
  return premise.visitIsPrimary ? pickCityZip(customer) : pickCityZip(null);
}

function matchesPremiseRow(rowScope, premise) {
  if (rowScope.hasEvidence && !rowScope.key) return false;
  if (!rowScope.hasEvidence) return Boolean(premise.onlyPrimary);
  return Boolean(premise.targetScope.key && sameResolvedProperty(rowScope.key, premise.targetScope.key));
}

async function loadScopedServiceRecords(customer, premise, caches) {
  if (!premise.targetScope.key && !premise.onlyPrimary) return [];
  const cols = [
    ...SERVICE_RECORD_COLUMNS.map((c) => `sr.${c}`),
    'ss.property_id', 'ss.service_address_line1', 'ss.service_address_line2',
    'ss.service_address_city', 'ss.service_address_zip', 'ss.source_estimate_id',
  ];
  const kept = [];
  for (let offset = 0; kept.length < HISTORY_LIMIT && offset < HISTORY_MAX_SCAN; offset += HISTORY_PAGE_SIZE) {
    const batch = await db('service_records as sr')
      .leftJoin('scheduled_services as ss', 'sr.scheduled_service_id', 'ss.id')
      .where({ 'sr.customer_id': customer.id, 'sr.status': 'completed' })
      .orderBy('sr.service_date', 'desc')
      .orderBy('sr.id', 'desc')
      .offset(offset)
      .limit(HISTORY_PAGE_SIZE)
      .select(cols);
    if (!batch || !batch.length) break;
    for (const r of batch) {
      if (matchesPremiseRow(await resolveVisitPropertyScope(r, db, caches), premise)) kept.push(r);
      if (kept.length >= HISTORY_LIMIT) break;
    }
    if (batch.length < HISTORY_PAGE_SIZE) break;
  }
  return kept;
}

async function loadPropertyIrrigationAndTurf(customer, visit, premise) {
  const propertyId = (visit && visit.property_id) || null;
  if (premise.visitIsPrimary) {
    const [eff, turf] = await Promise.all([
      PropertyPrefsStore.readEffectivePreferences(db, customer.id, propertyId),
      db('customer_turf_profiles').where({ customer_id: customer.id }).first(),
    ]);
    return { prefs: eff && !eff.error ? eff.prefs : null, turf: turf || null, propertyId };
  }
  if (!propertyId || !premise.targetScope.key) return { prefs: null, turf: null, propertyId: null };
  const eff = await PropertyPrefsStore.readEffectivePreferences(db, customer.id, propertyId);
  const explicitOnly = eff && !eff.error && !eff.inherited ? (eff.explicitOverrides || null) : null;
  return { prefs: explicitOnly, turf: null, propertyId };
}

async function loadKnownCodesForRedaction(customer, technician) {
  if (!technician) return null;
  const sources = await PropertyPrefsStore.readAllCustomerAccessCodeSources(db, customer.id).catch(() => []);
  return [...new Set((sources || []).flatMap((s) => collectStoredAccessCodes(s, customer)))];
}

function formatRecentLawnVisits(records, facts, technician) {
  const lawnRecords = records.filter((r) => /lawn|turf|tree|shrub|palm|fert|weed|ornamental/i.test(String(r.service_type || '')));
  const shown = (lawnRecords.length ? lawnRecords : records).slice(0, 6);
  return shown.map((r) => ({
    date: toDateOnly(r.service_date), type: r.service_type, tech: facts.technicianFor(r),
    ...(technician ? {} : { notes: facts.notesFor(r) }), products: facts.productsFor(r),
  }));
}

async function getLawnStopContext(input, { techId = null, technician = false, forTech = false, resolveAuthorizedCustomer, isMlUnit }) {
  const customer = await resolveAuthorizedCustomer(input, techId);
  if (!customer) return { error: 'Customer not found' };

  const todayDate = new Date();
  const todayStr = etDateString(todayDate);
  const visitRes = await resolveVisitForLawnContext(customer, input, techId, technician, todayStr);
  if (visitRes.missing) return { error: 'Customer not found' };
  const visit = visitRes.visit;
  const caches = { propertyById: new Map(), estimateById: new Map() };
  const premise = await resolvePremiseContext(customer, visit, caches);

  const [{ prefs, turf, propertyId }, records, knownCodes] = await Promise.all([
    loadPropertyIrrigationAndTurf(customer, visit, premise),
    loadScopedServiceRecords(customer, premise, caches),
    loadKnownCodesForRedaction(customer, technician),
  ]);
  const premisesUnverified = !premise.visitIsPrimary && !premise.targetScope.key;
  const facts = await loadServiceRecordFacts(records, { hideUnit: forTech ? isMlUnit : null });
  const irrigationSnap = shapeIrrigationSnapshot(prefs, turf, { redactFreeText: Boolean(technician), knownCodes });
  const productMatch = premisesUnverified && input.product_query
    ? { query: input.product_query, found: false, note: 'Multiple properties or unverified premises on this account. Pass service_id before checking chemical history.' }
    : findLastProductMatch(records, facts, input.product_query, todayStr);
  const blackoutLocation = resolveBlackoutLocation(visit, customer, premise, caches);

  return {
    customer: [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim(),
    customer_id: customer.id,
    ...(propertyId ? { property_id: propertyId } : {}),
    ...(premisesUnverified ? { property_scope_required: true, property_scope_note: 'Multiple properties or unverified premises on this account. Pass service_id to scope lawn, irrigation, and chemical history to a specific visit.' } : {}),
    ...irrigationSnap,
    turf_profile: premise.visitIsPrimary ? shapeTurfSnapshot(turf, customer) : null,
    ...(premise.visitIsPrimary ? {} : { turf_profile_note: 'Primary-home turf profile withheld for secondary or unverified premises.' }),
    fertilizer_blackout: fertilizerBlackoutAdvisory(turf, blackoutLocation, todayDate),
    ...(productMatch !== undefined ? { last_matching_application: productMatch } : {}),
    recent_lawn_visits: formatRecentLawnVisits(records, facts, technician),
  };
}

module.exports = { getLawnStopContext, _test: { fertilizerBlackoutAdvisory, resolveBlackoutLocation } };
