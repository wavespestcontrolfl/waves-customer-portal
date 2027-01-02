/**
 * Estimate slot availability — thin wrapper around scheduling/find-time.js
 * for the customer-facing estimate view.
 *
 * Given an estimate token's underlying row, returns the best route-aware
 * time slots over the next 14 days. Route-optimality is detour-based
 * (the cost the fleet
 * actually pays, not raw distance to the nearest stop) because find-time
 * already computed it that way and the signal is honest.
 *
 * Customer-facing label is copy-only: "Nearby {dayName} — {techFirstName}
 * is servicing a property close to you" — renders from the data this
 * service returns without exposing other customers' info. We carry the
 * underlying detourMinutes on the response for future A/B testing.
 *
 * This module knows nothing about route-level optimization and doesn't touch
 * Google's Routes API or DistanceMatrix. Haversine-based detour from
 * find-time.js is good enough at current volume, and it's zero per-request
 * API cost. The only Google call we make is geocoding the estimate's
 * address — once per unique address, cached 24h.
 *
 * TODO(separate-PR): customers table naming drift — the canonical coordinate
 * columns are `latitude` / `longitude` (added by 20260414000029_geofence_timers).
 * find-time.js also reads `customers.lat as cust_lat` which isn't a real
 * column on customers, so that alias returns null; the query falls back to
 * scheduled_services.lat/lng which IS real. Consolidate naming in a
 * dedicated surgical PR.
 */
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const db = require('../models/db');
const { applyAssignable, absentTechDays, loadTechShifts, shiftBounds } = require('./technician-eligibility');
const logger = require('./logger');
const { DEAD_RODENT_LINE_KEYS, isDeadRodentLine, SAME_DAY_FEE_KEY } = require('./pricing-engine/dead-rodent-lines');
const { findAvailableSlots } = require('./scheduling/find-time');
const {
  isOutdoorHoldGateLive, loadActiveOutdoorHolds, isOutdoorSelfBookingResolved,
  slotBlockedByOutdoorHold, filterOutdoorHeldSlots, outdoorHoldsCacheKey,
} = require('./scheduling/rain-outdoor-hold');
const { capacityEnabled, selfServeArrivalGraceMinutes } = require('./scheduling/policy');
const { bookedVisitOrLiveHold } = require('./scheduling/reservation-occupancy');
const { guardedCoordSelects } = require('./scheduling/day-stops');
const {
  travelGapAdmission, markNeedsArrivalGrace, slotNeedsArrivalGrace,
  travelGapEnabled, travelBufferMinutes, customerFacingBufferMinutes, travelGapArrivalGraceMinutes,
} = require('./scheduling/travel-gap');
const { ensureCatalogLoaded, expectedServiceMinutes, stopExpectedMinutesSync, expectedMinutesForServices } = require('./scheduling/expected-service-minutes');
const { addETDays, etDateString, etParts, parseETDateTime } = require('../utils/datetime-et');
const { lawnOrBedWeedKey, withoutBedWeeds } = require('../utils/bed-weed-plan-identity');
const { signSlotOffer, appendOfferToSlotId, CAPACITY_OFFER_POLICY, MAKE_ROOM_OFFER_POLICY } = require('../utils/slot-offer-token');
const { resolveEstimateZone, zoneSlugOf } = require('./slot-zone');
const {
  getZoneFunnelDays, applyZoneDayFunnel, dropOtherTruckDays, onZoneDay, fallbackCenterZoneName,
} = require('./scheduling/zone-day-funnel');
const { resolveZoneRouteDaySlug, readZoneRouteDays, preferRouteDayDates, zoneRouteDaysPolicyKey } = require('./scheduling/zone-route-days');
const {
  CUSTOMER_DAY_END_MINUTES, customerOfferGrid,
  refreshCustomerBookingWindowConfig, currentDayEndMinutes, currentLunchInterval, customerWindowAdmits,
  customerLastStart16Enabled,
} = require('./scheduling/customer-windows');
const { selfServeNoticeMinutes } = require('./scheduling/self-serve-notice');
const featureGates = require('../config/feature-gates');
const { isEnabled } = featureGates;
const { startSlotRainPlan, demoteByRainTier, withDisplayTier } = require('./scheduling/customer-rain-rank');
const { getDailyRainOutlookBounded } = require('./weather-forecast');
const {
  pricingBundleMatchesEstimateTotals,
} = require('./estimate-pricing-bundle-utils');
const { namedProgram } = require('./tree-shrub-visit-choice');

const BLOCKED_STATES_FOR_SLOTS = new Set(['accepted', 'declined', 'expired']);

const DEFAULT_OPTS = {
  windowDays: 14,
  maxResults: 6,
  proximityDriveMinutes: 20,
  expanderMaxResults: 3,
  durationMinutes: 60,
  includeWeekends: true,
  // Fallback only — getAvailableSlots/getSlotDebug override this with the
  // live self-serve notice window (selfServeNoticeMinutes(), owner ruling
  // 2026-09-23, default 24h) unless a caller passes its own
  // minimumLeadMinutes (tests, internal callers). Kept here so a direct
  // caller of a lower-level helper (earliestBookableMinuteForDate,
  // filterPastSlotsForToday, buildAsapCapacitySlotsForTechs) that supplies
  // no override still gets a sane default.
  minimumLeadMinutes: 120,
};

const SERVICE_LABELS = {
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  mosquito: 'Mosquito',
  tree_shrub: 'Tree & Shrub',
  termite_bait: 'Termite Bait',
  palm_injection: 'Palm Injection',
  rodent_bait: 'Rodent Bait Stations',
};

const MAX_ESTIMATE_SLOT_DURATION_MINUTES = 180;
// Engine key of an area add-on row (GATE_AREA_ADDONS) in a one-time profile.
const AREA_ADDON_ENGINE_KEY = 'area_addon';
// Working-day start for customer-facing slots — mirrors DAY_START_HOUR (8:00)
// in scheduling/find-time.js, which generates every route-derived offer.
// Keep the two in sync.
const SLOT_DAY_START_MINUTES = 8 * 60;
// Customer-facing service day close (scheduling/customer-windows.js) — a
// 17:00 start plus the standard 60-minute visit ends at 18:00. Shared with
// slot-reservation.js's server-side re-validation via this module's export.
// FIXED FALLBACK ONLY — kept as the static default other consumers (and
// tests) expect. The actual bound any admission check should use is
// customer-windows.js's currentDayEndMinutes(), which honors a preserved
// (non-18:00) booking_config.day_end override once
// refreshCustomerBookingWindowConfig() has been awaited (Codex r1 P2 on
// #4663 — estimate offers/reservations used to ignore that override).
const SLOT_DAY_END_MINUTES = CUSTOMER_DAY_END_MINUTES;
// Furthest-out date any offer surface produces: the public route clamps
// ?windowDays to this and findEstimateSlots caps the AI date parse's
// maxDaysOut to it. slot-reservation enforces the same bound on reserve so a
// crafted slotId can't book beyond what any surface offers.
const MAX_SLOT_HORIZON_DAYS = 90;

// ---------- in-memory caches ----------

const wrapperCache = new Map();      // key: `${estimateId}:${hourOfDay}` → { result, expiresAt }
let wrapperCacheGeneration = 0;      // bumped on every invalidation so in-flight reads cannot refill stale occupancy
const WRAPPER_TTL_MS = 5 * 60 * 1000;

const geocodeCache = new Map();      // key: normalized address → { coords, expiresAt }
const GEOCODE_TTL_MS = 24 * 60 * 60 * 1000;

function cacheHour() {
  return new Date().toISOString().slice(0, 13); // 'YYYY-MM-DDTHH' — 1-hour bucket
}

function cleanupCache(cache) {
  const now = Date.now();
  for (const [k, v] of cache.entries()) {
    if (v.expiresAt < now) cache.delete(k);
  }
}

// ---------- estimate service profile ----------

function parseEstimateData(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof value === 'object' ? value : {};
}

function firstPositiveNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function normalizeFrequencyKey(value) {
  if (value == null) return '';
  const raw = String(value).trim().toLowerCase();
  if (!raw) return '';
  const compact = raw.replace(/[^a-z0-9]/g, '');
  if (['monthly', 'month', 'everymonth', '12x', '12xperyear'].includes(compact)) return 'monthly';
  if (['bimonthly', 'bimonth', 'everyothermonth', 'everytwomonths', 'every2months', '6x', '6xperyear'].includes(compact)) return 'bi_monthly';
  if (['quarterly', 'quarter', 'everyquarter', 'everythreemonths', 'every3months', '4x', '4xperyear'].includes(compact)) return 'quarterly';
  const numeric = Number(raw);
  if (Number.isFinite(numeric) && numeric > 0) {
    if (numeric >= 12) return 'monthly';
    if (numeric >= 6) return 'bi_monthly';
    return 'quarterly';
  }
  return raw;
}

function normalizeSelectionToken(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

const LAWN_TIER_META = {
  basic: { label: 'Quarterly', visitsPerYear: 4, frequencyKey: 'quarterly' },
  standard: { label: 'Bi-monthly', visitsPerYear: 6, frequencyKey: 'bi_monthly' },
  enhanced: { label: 'Every 6 weeks', visitsPerYear: 9, frequencyKey: 'every_6_weeks' },
  premium: { label: 'Monthly', visitsPerYear: 12, frequencyKey: 'monthly' },
};

// Mosquito ladder selections (seasonal9 / monthly12) carry no
// perServiceTreatments, so recurringRowsForEstimate falls back to the
// STORED row — a monthly-default estimate selected as seasonal9 would
// profile 12 visits and slip past every seasonal guard downstream (winter
// slots listed, reserved, and seeded — codex r13 P0). The selected tier
// token restamps the mosquito row's visit count AND label (a stored
// default's label would otherwise read "9x Monthly Mosquito Control",
// which slot-reservation persists into the appointment notes dispatch
// reads — codex #3000 post-merge P2).
const MOSQUITO_TIER_PROFILE = {
  seasonal9: { visitsPerYear: 9, label: 'Seasonal Mosquito Control' },
  seasonal_feb_oct: { visitsPerYear: 9, label: 'Seasonal Mosquito Control' },
  monthly12: { visitsPerYear: 12, label: 'Monthly Mosquito Control' },
};

// The bundle's per-service cadence axes ({ lawn_care, tree_shrub, mosquito }
// → tier key); anything but a plain object means "no axes sent".
function bundleServiceCadences(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function lawnTierKeyForValue(value) {
  if (value == null) return '';
  const raw = String(value).trim().toLowerCase();
  if (!raw) return '';
  const compact = raw.replace(/[^a-z0-9]/g, '');
  const numeric = Number(raw);
  if (raw.includes('premium') || compact === 'monthly' || compact === '12x' || compact === '12xperyear' || numeric === 12) return 'premium';
  if (raw.includes('enhanced') || compact === 'every6weeks' || compact === '9x' || compact === '9xperyear' || numeric === 9) return 'enhanced';
  if (raw.includes('standard') || compact === 'bimonthly' || compact === '6x' || compact === '6xperyear' || numeric === 6) return 'standard';
  if (raw.includes('basic') || compact === 'quarterly' || compact === '4x' || compact === '4xperyear' || numeric === 4) return 'basic';
  return '';
}

function lawnTierKeyForRow(row = {}) {
  return lawnTierKeyForValue(
    row.serviceTierKey
    || row.tier
    || row.key
    || row.name
    || row.label
    || row.v
    || row.visitsPerYear
    || row.frequency
  );
}

function serviceKeyFor(value = {}) {
  const raw = String(
    value.service || value.service_key || value.key || value.kind
    || value.name || value.label || value.displayName || ''
  ).toLowerCase();
  if (/lawn|turf|fertili[sz]|weed|fungus|chinch/.test(raw)) return lawnOrBedWeedKey(raw);
  if (/mosquito/.test(raw)) return 'mosquito';
  if (/tree|shrub|ornamental/.test(raw)) return 'tree_shrub';
  if (/palm/.test(raw)) return 'palm_injection';
  if (/rodent|rat|mouse|mice/.test(raw)) return 'rodent_bait';
  // Recurring foam must be classified BEFORE the bare /termite/ test: the
  // 2026-08-25 rename made the display name "Recurring Termite Foam Service",
  // which carries a termite token — order alone would silently re-route it to
  // termite_bait sizing and lose the 120/180-min foam tier. The one-time
  // "Termite Foam Service" (no recurring token) still falls through to
  // termite_bait below, preserving its pre-rename window.
  if (/foam[_\s]*recurring|recurring[_\s]*(?:termite[_\s]*)?foam/.test(raw)) return 'foam_recurring';
  if (/termite/.test(raw)) return 'termite_bait';
  // Legacy labels reach slot sizing as bare foam forms ("Recurring Foam
  // Treatment" / "FoamRecurring") with no mapped service key — classify foam
  // here, after termite, so one-time drill-and-foam labels keep the termite
  // window while bare foam labels get the foam tier.
  if (/foam/.test(raw)) return 'foam_recurring';
  if (/pest|roach|ant|spider|perimeter|general/.test(raw)) return 'pest_control';
  return raw.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'service';
}

function labelForService(row = {}) {
  const key = serviceKeyFor(row);
  return row.displayName || row.label || row.name || SERVICE_LABELS[key] || 'Service';
}

function visitsForService(row = {}) {
  return firstPositiveNumber(
    row.visitsPerYear,
    row.appsPerYear,
    row.visits,
    row.apps,
    row.frequency,
  );
}

function clampDuration(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_OPTS.durationMinutes;
  const rounded = capacityEnabled() ? Math.ceil(n) : Math.ceil(n / 15) * 15;
  return Math.max(30, Math.min(MAX_ESTIMATE_SLOT_DURATION_MINUTES, rounded));
}

const FREQUENCY_LABELS = {
  quarterly: 'Quarterly',
  bi_monthly: 'Bi-monthly',
  monthly: 'Monthly',
};

function visitsForFrequencyKey(key) {
  switch (normalizeFrequencyKey(key)) {
    case 'monthly': return 12;
    case 'bi_monthly': return 6;
    case 'quarterly': return 4;
    default: return null;
  }
}

function pestTiersForEstimateData(estData = {}) {
  const result = estData.result && typeof estData.result === 'object'
    ? estData.result
    : (estData.engineResult && typeof estData.engineResult === 'object' ? estData.engineResult : {});
  const inner = result.results && typeof result.results === 'object' ? result.results : {};
  if (Array.isArray(inner.pestTiers)) return inner.pestTiers;
  if (Array.isArray(result.pestTiers)) return result.pestTiers;
  return [];
}

function lawnTiersForEstimateData(estData = {}) {
  const result = estData.result && typeof estData.result === 'object'
    ? estData.result
    : (estData.engineResult && typeof estData.engineResult === 'object' ? estData.engineResult : estData);
  const inner = result.results && typeof result.results === 'object' ? result.results : {};
  if (Array.isArray(inner.lawn)) return inner.lawn;
  if (Array.isArray(result.lawn)) return result.lawn;
  return [];
}

function frequencyKeyForPestTier(tier = {}) {
  return normalizeFrequencyKey(
    tier.key
    || tier.label
    || tier.frequency
    || tier.cadence
    || tier.apps
    || tier.v
  );
}

function selectedFrequencyValue(estData = {}, selectedFrequency = '') {
  return selectedFrequency
    || estData.customerSelection?.serviceTierKey
    || estData.customerSelection?.frequencyKey
    || estData.customerSelection?.frequency
    || '';
}

function frequencyMatchesSelection(frequency = {}, selectedValue = '') {
  if (!selectedValue) return false;
  const serviceCategory = serviceKeyFor({
    service: frequency.serviceCategory || frequency.service || frequency.serviceKey || frequency.category,
    label: frequency.label,
  });
  if (serviceCategory === 'lawn_care') {
    const requestedTierKey = lawnTierKeyForValue(selectedValue);
    const candidateTierKey = lawnTierKeyForRow(frequency);
    if (requestedTierKey || candidateTierKey) {
      return !!requestedTierKey && requestedTierKey === candidateTierKey;
    }
  }

  const requestedToken = normalizeSelectionToken(selectedValue);
  const requestedFrequency = normalizeFrequencyKey(selectedValue);
  const candidateValues = [
    frequency.key,
    frequency.frequencyKey,
    ...(serviceCategory === 'lawn_care' ? [] : [frequency.billingFrequencyKey]),
    frequency.serviceTierKey,
    frequency.tier,
    frequency.label,
  ];
  if (candidateValues.some((value) => normalizeSelectionToken(value) === requestedToken)) return true;
  if (requestedFrequency && candidateValues.some((value) => normalizeFrequencyKey(value) === requestedFrequency)) return true;
  return false;
}

function selectedGeneratedLawnFrequency(estimate = {}, estData = {}, selectedFrequency = '') {
  const requestedValue = selectedFrequencyValue(estData, selectedFrequency);
  const requestedTierKey = lawnTierKeyForValue(requestedValue);
  if (!requestedTierKey) return null;

  const lawnTiers = lawnTiersForEstimateData(estData);
  const recurringRows = storedRecurringRowsForEstimate(estimate, estData);
  const hasLawnSignal = lawnTiers.length > 0
    || recurringRows.some((row) => serviceKeyFor(row) === 'lawn_care')
    || /lawn|turf|fertili[sz]|weed|fungus|chinch/i.test(withoutBedWeeds(estimate.service_interest))
    || !!estData.inputs?.services?.lawn
    || !!estData.engineInputs?.services?.lawn;
  if (!hasLawnSignal) return null;

  const tier = lawnTiers.find((row) => lawnTierKeyForRow(row) === requestedTierKey) || {};
  const meta = LAWN_TIER_META[requestedTierKey];
  const visits = firstPositiveNumber(tier.v, tier.visitsPerYear, tier.appsPerYear, tier.frequency, meta.visitsPerYear);
  const perTreatment = firstPositiveNumber(tier.pa, tier.perTreatment, tier.perApp, tier.perVisit);

  return {
    key: requestedTierKey,
    label: meta.label,
    serviceCategory: 'lawn_care',
    serviceTierKey: requestedTierKey,
    frequencyKey: meta.frequencyKey,
    visitsPerYear: visits,
    perServiceTreatments: [{
      ...tier,
      service: 'lawn_care',
      label: `Lawn Care (${meta.label})`,
      visitsPerYear: visits,
      perTreatment,
    }],
  };
}

function storedRecurringRowsForEstimate(estimate = {}, estData = {}) {
  // Use the acceptance reader so nested/engine rows and deduplicated aliases
  // describe the same service mix here and during conversion.
  const rows = require('./estimate-converter').recurringServicesFromEstimateData(estData);
  if (rows.length) return rows.map((row) => ({ ...row }));

  if (estimate.service_interest) {
    return String(estimate.service_interest)
      .split(/\s*\+\s*|\s*,\s*/)
      .map((label) => label.trim())
      .filter(Boolean)
      .map((label) => ({ label, name: label }));
  }
  return [];
}

function selectedGeneratedPricingFrequency(estimate = {}, estData = {}, selectedFrequency = '') {
  const requestedValue = selectedFrequencyValue(estData, selectedFrequency);
  const requested = normalizeFrequencyKey(requestedValue);
  if (!requested) return null;

  const pestTiers = pestTiersForEstimateData(estData);
  const recurringRows = storedRecurringRowsForEstimate(estimate, estData);
  const hasPestSignal = pestTiers.length > 0
    || recurringRows.some((row) => serviceKeyFor(row) === 'pest_control')
    || /pest/i.test(String(estimate.service_interest || ''))
    || !!estData.inputs?.services?.pest
    || !!estData.engineInputs?.services?.pest;
  if (!hasPestSignal) return selectedGeneratedLawnFrequency(estimate, estData, selectedFrequency);

  const pestTier = pestTiers.find((tier) => frequencyKeyForPestTier(tier) === requested) || null;
  const pestVisits = firstPositiveNumber(
    pestTier?.apps,
    pestTier?.v,
    pestTier?.visitsPerYear,
    pestTier?.visits,
    visitsForFrequencyKey(requested),
  );
  const pestPerTreatment = firstPositiveNumber(
    pestTier?.pa,
    pestTier?.perTreatment,
    pestTier?.perApp,
    pestTier?.perVisit,
  );
  const perServiceTreatments = [{
    service: 'pest_control',
    label: `Pest Control (${pestTier?.label || FREQUENCY_LABELS[requested] || requested})`,
    visitsPerYear: pestVisits,
    perTreatment: pestPerTreatment,
  }];

  const seen = new Set(['pest_control']);
  for (const row of recurringRows) {
    const key = serviceKeyFor(row);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    perServiceTreatments.push({
      ...row,
      service: key,
      label: labelForService(row),
      visitsPerYear: visitsForService(row),
      perTreatment: firstPositiveNumber(row.perTreatment, row.perApp, row.perVisit),
    });
  }

  return {
    key: requested,
    label: FREQUENCY_LABELS[requested] || selectedFrequency || requested,
    perServiceTreatments,
  };
}

function selectedPricingFrequency(estimate = {}, estData = {}, selectedFrequency = '') {
  const bundle = estData.sendSnapshot?.pricingBundle;
  const frequencies = Array.isArray(bundle?.frequencies) ? bundle.frequencies : [];
  if (frequencies.length && pricingBundleMatchesEstimateTotals(bundle, estimate)) {
    const requestedValue = selectedFrequencyValue(estData, selectedFrequency);
    return frequencies.find((frequency) => frequencyMatchesSelection(frequency, requestedValue))
      || frequencies[0];
  }
  return selectedGeneratedPricingFrequency(estimate, estData, selectedFrequency);
}

function recurringRowsForEstimate(estimate = {}, estData = {}, selectedFrequency = '', serviceCadences = null) {
  const frequency = selectedPricingFrequency(estimate, estData, selectedFrequency);
  const stored = storedRecurringRowsForEstimate(estimate, estData);
  const selected = Array.isArray(frequency?.perServiceTreatments)
    ? frequency.perServiceTreatments.map((row) => ({ ...row })) : [];
  if (estimate.show_one_time_option || estimate.showOneTimeOption) {
    const { shouldPersistPestOnlyRecurringChoice, isPestServiceName } = require('../routes/estimate-public');
    if (shouldPersistPestOnlyRecurringChoice(estimate, estData)) {
      return (selected.length ? selected : stored)
        .filter((row) => isPestServiceName(row.name || row.label || row.service));
    }
  }
  // A generated lawn tier describes only lawn. Apply its selected cadence
  // without interpreting omitted companions as customer removals. Keep the
  // converter's precise identities: bait, rental and bond are distinct rows.
  const { recurringServiceKey } = require('./estimate-converter');
  const selectedKeys = new Set(selected.map(recurringServiceKey));
  const rows = [...selected, ...stored.filter((row) => !selectedKeys.has(recurringServiceKey(row)))];
  const cadences = bundleServiceCadences(serviceCadences)
    || namedProgram(estData, selectedFrequencyValue(estData, selectedFrequency));
  if (!cadences) return rows;

  // Bundle selectedFrequency owns pest; the other axes must be restamped
  // BEFORE the converter decides which physical programs it can schedule.
  // Reuse acceptance's offered-tier ladder and row writers, including the
  // real catalog identity and cadence aliases (not just visitsPerYear).
  const acceptance = require('../routes/estimate-public');
  const writers = {
    lawn_care: acceptance.applySelectedLawnTierToEstimateData,
    tree_shrub: acceptance.applySelectedTreeShrubTierToEstimateData,
    mosquito: acceptance.applySelectedMosquitoTierToEstimateData,
  };
  return Object.entries(cadences).reduce((current, [service, tierKey]) => {
    const writer = writers[service];
    const row = current.find((candidate) => recurringServiceKey(candidate) === service);
    if (!writer || !row) return current;
    const ladder = acceptance.bundleSectionLadderForService(service, estData, row, estData?.result?.recurring?.discount);
    // A single-tier section has no ladder and acceptance retains its row.
    if (!ladder) return current;
    const tier = ladder.find((entry) => entry.key === String(tierKey).trim());
    if (!tier) throw require('./combined-visit-capacity').capacityUnavailable();
    return writer({ recurring: { services: current } }, tier).recurring.services;
  }, rows);
}

function compactServiceLabel(label) {
  return String(label || 'Service')
    .replace(/\s*\([^)]*\)\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'Service';
}

function formatServiceProfileLabel(services) {
  const parts = [];
  const seen = new Set();
  for (const svc of services) {
    const base = compactServiceLabel(svc.label);
    const visits = Number(svc.visitsPerYear);
    const label = Number.isFinite(visits) && visits > 0
      ? `${Math.round(visits)}x ${base}`
      : base;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(label);
  }
  return parts.join(' + ');
}

// An area add-on row's profile fields: its engine on-site minutes and its price
// (only the positive ones). Any other service has none.
function areaAddOnProfileFields(service, item, amount) {
  if (service !== AREA_ADDON_ENGINE_KEY && service !== 'area_addon_fire_ant_yard') return {};
  const minutes = Math.ceil(Number(item.onSiteMinutes));
  const area = Number(item.areaSqFt);
  const tier = Number(item.tierSqFt);
  return {
    ...(minutes > 0 ? { durationMinutes: minutes } : {}),
    ...(amount > 0 ? { addOnPrice: Math.round(amount * 100) / 100 } : {}),
    // The sold scope: the booking writes it onto the visit (area_addon_scope), so the job card
    // can say how much was sold and which grass authorized the rate.
    ...(item.addOnKey ? { addOnKey: String(item.addOnKey) } : {}),
    ...(area > 0 ? { areaSqFt: area } : {}),
    ...(tier > 0 ? { tierSqFt: tier } : {}),
    ...(item.grassType ? { grassType: String(item.grassType) } : {}),
  };
}

// Dead Rodent Removal: the engine's on-site minutes for the chosen access tier
// (45 easy reach, 90 attic) are a duration floor for the booking, like an area add-on's minutes.
// A row without them (an older save) keeps the catalog default.
function deadAnimalProfileFields(service, item) {
  if (!isDeadRodentLine(service)) return {};
  const minutes = Math.ceil(Number(item.onSiteMinutes));
  return minutes > 0 ? { durationMinutes: minutes } : {};
}

// Billable one-time services for a one-time accept, so the reserved appointment's
// service label + notes show the actual mix (e.g. a pest visit plus a separately
// billed Bora-Care wood treatment) instead of a generic "One-time service" that
// hides paid add-ons from dispatch/tech.
//
// Delegates to the canonical billing/normalization helpers so the mix matches what
// is actually billed/accepted: normalizeOneTimeBreakdown already drops on-program
// (included) rows, reads top-level specItems, and infers the service for name-only
// rows. Lazy require avoids a route<->service load cycle.
const {
  oneTimeLawnProfileFields,
  commercialOneTimeProfileFields,
  syntheticOneTimeChoiceRow,
  isSkippedOneTimeChoiceRow,
  oneTimeRowDisplayLabel,
  profileDedupeKey,
} = require('./scheduling/onetime-lawn-profile');

function oneTimeProfileServices(estimate = {}, estData = {}) {
  let ep;
  try { ep = require('../routes/estimate-public'); } catch (_) { ep = {}; }
  const { normalizeOneTimeBreakdown, serviceCategoryForOneTimeChoice, serviceCategoryForOneTimeItem, oneTimeInvoiceLabelForCategory } = ep;
  if (typeof normalizeOneTimeBreakdown !== 'function') return [];

  const rows = [];
  const seen = new Set();
  const seenEngineKeys = new Map();
  // `service` is the category (used for the row's service field + label dedup).
  const add = (service, label, engineKey = null, catalogServiceKey = null, extraFields = {}) => {
    const clean = String(label || '').trim();
    const key = profileDedupeKey(clean, catalogServiceKey, extraFields);
    if (!clean || !service || seen.has(key)) return;
    // One ENGINE identity = one profile service, however many display rows
    // it was itemized into: a V2 rodent exclusion quote carries a row per
    // section ("Rodent Exclusion — Wire Mesh Points", "… — Bird Boxes", …)
    // all keyed rodent_exclusion, and a second profile row would make the
    // adoption stamp reject the profile as multi-service (codex #3521 r1
    // P1). Collapse onto the first row and drop its section suffix so the
    // visit is named for the job, not one of its parts.
    // Only COMPONENT rows of one itemized job collapse — same engine key
    // AND the same "<Job> — <Section>" label prefix. Two distinct paid
    // products can deliberately share a key (oneTimeLawn + lawnPestControl
    // both emit one_time_lawn) and must both stay in the profile, or the
    // appointment's accepted-service mix drops paid work (codex #3521 r8
    // P1).
    if (engineKey && seenEngineKeys.has(engineKey)) {
      const existing = seenEngineKeys.get(engineKey);
      const prefixOf = (text) => { const i = text.indexOf(' — '); return i > 0 ? text.slice(0, i).trim().toLowerCase() : null; };
      const existingPrefix = prefixOf(existing.rawLabel || existing.label);
      const incomingPrefix = prefixOf(clean);
      const isExclusionComponent = engineKey === 'rodent_exclusion' || engineKey === 'exclusion';
      if (isExclusionComponent || (existingPrefix && incomingPrefix && existingPrefix === incomingPrefix)) {
        existing.rawLabel = existing.rawLabel || existing.label;
        const dashIdx = existing.rawLabel.indexOf(' — ');
        if (dashIdx > 0) existing.label = existing.rawLabel.slice(0, dashIdx).trim();
        else if (isExclusionComponent) existing.label = 'Rodent Exclusion';
        if (Number(extraFields.durationMinutes) > (Number(existing.durationMinutes) || 0)) {
          existing.durationMinutes = Number(extraFields.durationMinutes);
        }
        return;
      }
    }
    seen.add(key);
    // `service` is the CATEGORY (pest specialties all collapse to
    // 'pest_control'), which is right for labelling but destroys the identity
    // the catalog is keyed on. `engineKey` preserves the row's RAW pricing-engine
    // key so slot-reservation's catalogServiceIdForProfile can stamp service_id
    // for specialties like german_roach / stinging_insect — without it, both
    // query engine_key='pest_control' and stay unstamped (codex #3328 r1 P1).
    // `catalogServiceKey` is the VERIFIED catalog identity a keyed public
    // quote froze on the line — exact-key resolution ahead of containment
    // for products whose engine key is deliberately unaliased
    // (cockroach_control / pest_initial_roach; codex #3842 r3 P1).
    const row = { service, label: clean, visitsPerYear: null, engineKey: engineKey || null, catalogServiceKey: catalogServiceKey || null };
    // An area add-on carries the engine's on-site minutes as a duration
    // floor (the capacity pass books max(catalog default, these minutes)) and
    // its price, which becomes the visit's add-on row at accept
    // (area-addon-visit-rows.js). The price is internal: the public profile
    // drops it.
    const { _rowDisambiguator, ...cleanExtras } = extraFields;
    Object.assign(row, cleanExtras);
    rows.push(row);
    if (engineKey && !seenEngineKeys.has(engineKey)) seenEngineKeys.set(engineKey, row);
  };
  const labelForCategory = (category) => (typeof oneTimeInvoiceLabelForCategory === 'function'
    ? oneTimeInvoiceLabelForCategory(category)
    : null);

  // For a show_one_time_option estimate the customer's chosen visit is synthetic;
  // derive its category (pest, mosquito, …) so the appointment names the right
  // primary instead of a hardcoded pest visit, and so the matching priced row in
  // the breakdown isn't duplicated as an add-on.
  const breakdownItems = normalizeOneTimeBreakdown(estData).items || [];
  const estimateIsCommercial = typeof ep.estimateHasCommercialScope === 'function' && ep.estimateHasCommercialScope(estData);
  const showOneTimeOption = !!(estimate.show_one_time_option || estimate.showOneTimeOption);
  let primaryCategory = null;
  let hasSyntheticChoice = false;
  if (showOneTimeOption && typeof serviceCategoryForOneTimeChoice === 'function') {
    primaryCategory = serviceCategoryForOneTimeChoice(estData) || null;
    // The synthetic primary carries the raw one-time engine key (pest/mosquito)
    // or exact catalogServiceKey (lawn). When knockdown is the ONLY sold lawn
    // service (no recurring lawn plan or other lawn treatment), skip the
    // synthetic row so the real knockdown item becomes the sole primary.
    const synthetic = syntheticOneTimeChoiceRow(primaryCategory, breakdownItems, estData, ep);
    if (synthetic) {
      hasSyntheticChoice = true;
      add(synthetic.service, synthetic.label, synthetic.engineKey, synthetic.catalogServiceKey, synthetic.extraFields);
    }
  }

  // Setup fees and discounts carry no dispatchable service. A positive
  // one_time_adjustment ("Other one-time services") is intentionally NOT here — it
  // is a real billable charge that dispatch must perform, so it stays visible
  // (negative adjustments are dropped by the discount/amount guards below).
  // rodent_guarantee is the payment-only guarantee RIDER (its catalog row
  // is a duration-zero internal-only billing construct) — never a
  // dispatchable visit. Letting it into the profile can make it the
  // PRIMARY (the engine emits it before later services), so a guarantee +
  // plugging estimate would stamp the field visit with the payment-only
  // identity and hide the sold plugging work from its completion/report
  // lane (codex #3485 r21 P1). It stays on the invoice/billing side; the
  // rodent_guarantee_combo bundle is NOT excluded — it carries real field
  // work.
  const NON_SERVICE = ['waveguard_setup', 'manual_discount', 'rodent_bundle_discount', 'rodent_guarantee', SAME_DAY_FEE_KEY];
  // The area add-ons the estimate sells NOW, by its row's pricing authority (estimate-result-container storedAreaAddOnRows:
  // a SERVER reprice can leave an empty `result` beside a stale `engineResult` that still lists an add-on). The gate and
  // the limit recheck read this set; the booking profile must not carry an add-on they do not see.
  // An enabled, itemized authored proposal that sells no add-on sells none, whatever engine rows it retains (the
  // persisted detector's rule, v1-legacy-mapper estimateDataCarriesAreaAddOns): then the set is empty.
  const rowAuthority = { pricingAuthority: estimate.pricing_authority ?? estimate.pricingAuthority ?? null };
  const currentAddOnKeys = new Set(require('./pricing-engine/v1-legacy-mapper').estimateDataCarriesAreaAddOns(estData, rowAuthority)
    ? require('./estimate-result-container').storedAreaAddOnRows(estData, rowAuthority).map((row) => row.addOnKey)
    : []);
  let lawnRowIndex = 0;
  for (const item of breakdownItems) {
    if (!item || typeof item !== 'object') continue;
    if (item.service === AREA_ADDON_ENGINE_KEY && !currentAddOnKeys.has(item.addOnKey)) continue;
    if (item.quoteRequired === true || item.kind === 'discount') continue;
    const service = String(item.service || '').toLowerCase();
    if (NON_SERVICE.includes(service)) continue;
    const amount = Number(item.amount ?? item.price ?? item.total);
    // A row a service credit zeroed (kind 'included' / marker) is still
    // scheduled work and still part of its job's scope — it must reach the
    // collapse below so the appointment is profiled as the whole job, not
    // as whichever section happened to stay billable (codex #3521 r19 P1).
    const creditedScope = item.kind === 'included' || item.serviceSpecificDiscountApplied === true;
    if (!Number.isFinite(amount) || (amount <= 0 && !creditedScope)) continue;
    const rawCategory = typeof serviceCategoryForOneTimeItem === 'function' ? serviceCategoryForOneTimeItem(item) : null;
    if (isSkippedOneTimeChoiceRow(hasSyntheticChoice, primaryCategory, rawCategory, service, item)) continue;
    const category = service === 'one_time_lawn' ? 'lawn_care' : rawCategory;
    const label = oneTimeRowDisplayLabel(service, item, category, labelForCategory);
    add(category || service || 'one_time_service', label, service || null, item.catalogServiceKey || null, {
      ...areaAddOnProfileFields(service, item, amount),
      ...deadAnimalProfileFields(service, item),
      ...oneTimeLawnProfileFields(service, item), ...commercialOneTimeProfileFields(item, estimateIsCommercial),
      ...(service === 'one_time_lawn' && !item.catalogServiceKey && !item.treatmentType ? { _rowDisambiguator: `lawn#${++lawnRowIndex}` } : {}),
    });
  }
  return rows;
}

// A seasonal (Feb–Oct) mosquito selection must never book its FIRST visit in
// the Nov–Jan gap: the converter seeds the series from the booked date, and a
// winter parent counts as one of the nine — one prohibited winter treatment
// and only eight in-season (codex r8 P1). The profile's services carry the
// SELECTED frequency's rows, so a mosquito row at nine visits/year identifies
// the seasonal program (the converter forces the same rule at seeding).
// Admin/office bookings don't come through this service and keep their
// explicit override.
function seasonalSelectionProfile(serviceProfile = {}) {
  if (serviceProfile.serviceMode === 'one_time') return false;
  return (serviceProfile.services || []).some(
    (row) => row.service === 'mosquito' && Number(row.visitsPerYear) === 9,
  );
}

function inMosquitoSeason(dateStr) {
  const month = Number(String(dateStr || '').slice(5, 7));
  return month >= 2 && month <= 10;
}

function profilePolicyContext(serviceProfile = {}) {
  const list = Array.isArray(serviceProfile?.services) ? serviceProfile.services : [];
  const serviceKeys = list.map((s) => s?.catalogServiceKey || s?.engineKey || s?.service).filter(Boolean);
  const serviceLabels = [serviceProfile?.serviceLabel, ...list.map((s) => s?.label || s?.name)].filter(Boolean);
  return { serviceKeys, serviceLabels };
}

function filterSeasonalSlots(slots = [], serviceProfile, now = new Date()) {
  const afterMosquito = seasonalSelectionProfile(serviceProfile)
    ? slots.filter((slot) => inMosquitoSeason(slot.date))
    : slots;
  const ctx = profilePolicyContext(serviceProfile);
  if (!ctx.serviceKeys.length && !ctx.serviceLabels.length) return afterMosquito;
  const { filterSlotsByServicePolicy } = require('./scheduling/service-booking-policy');
  return filterSlotsByServicePolicy(afterMosquito, { ...ctx, now });
}

// First day of the mosquito season on/after the given ET date string: an
// in-season date passes through; Nov/Dec resolve to the FOLLOWING Feb 1,
// January to its own Feb 1.
function nextSeasonStartFrom(dateStr) {
  const m = Number(String(dateStr || '').slice(5, 7));
  if (m >= 2 && m <= 10) return String(dateStr);
  const y = Number(String(dateStr).slice(0, 4));
  return `${m === 1 ? y : y + 1}-02-01`;
}

// The end of a seasonal browse window opening at `from`: the date reached
// after consuming `days` further IN-SEASON days (Nov–Jan don't count), so the
// window always carries a full complement of offerable days. Matches
// etDateRange's `start + windowDays` shape when the tail is long enough, and
// crosses the winter gap when it isn't — an Oct 31 start would otherwise
// hold a single filtered day (codex #3000 post-merge P2). Bounded walk.
function seasonalWindowEnd(from, days) {
  const target = Math.max(1, Number(days) || DEFAULT_OPTS.windowDays) + 1;
  let at = parseETDateTime(`${String(from).slice(0, 10)}T12:00`);
  let counted = 0;
  for (let i = 0; i < 220; i++) {
    const dateStr = etDateString(at);
    if (inMosquitoSeason(dateStr)) {
      counted += 1;
      if (counted >= target) return dateStr;
    }
    at = addETDays(at, 1);
  }
  return etDateString(at);
}

// How many days out the seasonal offer surfaces may reach: far enough to
// cover the END of the WIDEST seasonal browse window the public route
// permits (?windowDays clamps to MAX_SLOT_HORIZON_DAYS), counted in
// IN-SEASON days across the Nov–Jan gap (codex r10 P2 + #3000 post-merge P2
// + #3005 P2 — a horizon keyed to the 14-day default would let a wide
// straddling window offer slots the reservation gate then rejects). In
// mid-season with a long tail this equals the standard horizon exactly.
function seasonalMaxHorizonDays(now = new Date()) {
  const today = etDateString(now);
  const windowEnd = seasonalWindowEnd(nextSeasonStartFrom(today), MAX_SLOT_HORIZON_DAYS);
  const daysOut = Math.round(
    (new Date(`${windowEnd}T12:00:00Z`) - new Date(`${today}T12:00:00Z`)) / 86400000,
  );
  return Math.max(MAX_SLOT_HORIZON_DAYS, daysOut);
}

// Moving PR B1 (GATE_MOVING_ESTIMATE): a new-home estimate's offer window
// never opens before the move-in date. The rolling window opens on it (a
// seasonal selection at the first in-season day on or after it) and stops at
// the horizon reserveSlot accepts for that selection (the seasonal one for a
// seasonal profile); an explicit window only loses the days before move-in.
// An empty window (dateFrom > dateTo) offers nothing.
function moveInWindow({ moveInDate, dateFrom, dateTo, explicit, seasonal, windowDays, now = new Date() }) {
  if (!moveInDate || dateFrom >= moveInDate) return { dateFrom, dateTo };
  if (explicit) return { dateFrom: moveInDate, dateTo };
  const span = Math.max(1, Number(windowDays) || DEFAULT_OPTS.windowDays);
  const start = seasonal ? nextSeasonStartFrom(moveInDate) : moveInDate;
  const end = seasonal ? seasonalWindowEnd(start, span) : etDateString(addETDays(new Date(`${start}T12:00:00Z`), span));
  const horizon = etDateString(addETDays(now, seasonal ? seasonalMaxHorizonDays(now) : MAX_SLOT_HORIZON_DAYS));
  return { dateFrom: start, dateTo: end < horizon ? end : horizon };
}

// In-season sub-ranges of a window. A straddling window (late-October start
// crossing to February) must reach the slot GENERATORS as separate segments:
// their candidate caps apply during date enumeration, so a continuous
// Oct–Feb range would spend the whole cap on Nov–Jan days the seasonal
// filter then discards, leaving February with no fallback slots (codex
// #3005 P2). Non-seasonal callers and non-straddling windows keep the
// single original range.
function seasonalDateSegments(dateFrom, dateTo, seasonal) {
  const from = String(dateFrom).slice(0, 10);
  const to = String(dateTo).slice(0, 10);
  if (!seasonal) return [[from, to]];
  const segments = [];
  let segStart = null;
  let segEnd = null;
  let at = parseETDateTime(`${from}T12:00`);
  for (let i = 0; i < 400; i++) {
    const d = etDateString(at);
    if (inMosquitoSeason(d)) {
      if (!segStart) segStart = d;
      segEnd = d;
    } else if (segStart) {
      segments.push([segStart, segEnd]);
      segStart = null;
    }
    if (d >= to) break;
    at = addETDays(at, 1);
  }
  if (segStart) segments.push([segStart, segEnd]);
  return segments.length ? segments : [[from, to]];
}

// A one-time visit that carries area add-ons (or a Dead Rodent Removal line, whose
// sold access tier carries its on-site minutes: 45 easy reach, 90 attic) reserves
// at least the sum of their engine on-site minutes, whatever the capacity gate
// says (the default 60 would book a three-add-on visit, or an attic search, into
// one hour). These rows ride the visit's primary service: when another service is
// also sold it keeps the minutes today's rule gives it (`base`) and theirs come on
// top; alone they are sized by the larger of `base` and their sum. None, no
// change. The result is not capped at MAX_ESTIMATE_SLOT_DURATION_MINUTES: a floor
// the cap lowered would not be a floor. With the capacity gate on the catalog pass
// sums the same minutes per service (resolveCatalogSlotProfile).
const ON_SITE_MINUTE_ENGINE_KEYS = new Set([AREA_ADDON_ENGINE_KEY, 'area_addon_fire_ant_yard', ...DEAD_RODENT_LINE_KEYS]);
function oneTimeVisitDurationMinutes(base, services, serviceMode, estData = null, pricingAuthority = null, showOneTimeOption = false) {
  if (serviceMode !== 'one_time') return base;
  let duration = base;
  const addOns = services.filter((row) => ON_SITE_MINUTE_ENGINE_KEYS.has(row.engineKey));
  const addOnMinutes = addOns.reduce((sum, row) => sum + (Number(row.durationMinutes) || 0), 0);
  if (addOnMinutes > 0) {
    const floor = addOns.length < services.length ? base + addOnMinutes : Math.max(base, addOnMinutes);
    duration = Math.max(duration, capacityEnabled() ? Math.ceil(floor) : Math.ceil(floor / 15) * 15);
  }
  if (estData) {
    const { estimateVisitDurationSummary, roundToNearestHour } = require('./pricing-engine/service-duration');
    const summary = estimateVisitDurationSummary(estData, { serviceMode: 'one_time', pricingAuthority, showOneTimeOption });
    if (summary.onSiteMinutes && summary.onSiteMinutes > 60) {
      const calibrated = summary.slotMinutes || roundToNearestHour(summary.onSiteMinutes);
      duration = Math.max(duration, calibrated);
    }
  }
  return duration;
}

function calibratedBigJobDuration(row, estData, serviceKey, preserveCapacity, pricingAuthority = null) {
  const { resolveRecurringSlotBigJobDuration } = require('./pricing-engine/service-duration');
  return resolveRecurringSlotBigJobDuration(row, estData, serviceKey, {
    capacityLive: Boolean(capacityEnabled() || preserveCapacity),
    pricingAuthority,
  });
}

function attachEstimateProfileSizing(profile, estData) {
  const sizing = require('./property-sizing-sync').extractEstimateSizing(estData);
  if (sizing) profile.propertySizing = sizing;
  return profile;
}

function resolveEstimateSlotProfile(estimate = {}, userOpts = {}) {
  const estData = parseEstimateData(estimate.estimate_data);
  const serviceMode = userOpts.serviceMode === 'one_time' ? 'one_time' : 'recurring';
  const selectedFrequency = userOpts.selectedFrequency || '';
  const cadences = bundleServiceCadences(userOpts.serviceCadences);
  // The bundle mosquito axis, when sent — part of the wrapper-cache key so
  // a seasonal-axis slot list can never be served from the pest-frequency
  // cache bucket (and vice versa). In a bundle the mosquito tier travels on
  // this axis while selectedFrequency stays the pest cadence (r14 P1).
  const mosquitoAxis = normalizeSelectionToken(cadences?.mosquito);
  const combinedPolicy = serviceMode !== 'one_time'
    && (process.env.GATE_VISIT_COMBINED_CAPACITY === 'true' || userOpts.preserveCombinedCapacity === true);
  let recurringSelection = [];
  let services;
  if (serviceMode === 'one_time') {
    services = oneTimeProfileServices(estimate, estData);
  } else {
    recurringSelection = recurringRowsForEstimate(estimate, estData, selectedFrequency, combinedPolicy ? cadences : null);
    if (combinedPolicy) {
      const converter = require('./estimate-converter');
      const isLegacyRodentRow = require('./billing-cadence').legacyRodentRowPredicateFor(estData);
      const units = converter.combineRecurringServicesForScheduling(
        converter.foldTermiteRentalIntoBait(recurringSelection).filter((row) => !isLegacyRodentRow(row)), {
          acceptFrequency: selectedFrequency,
          supplementalCompanions: converter.supplementalCompanionLines(estData),
        },
      );
      recurringSelection = [
        ...units.remaining,
        ...units.standalone.map((unit) => unit.service),
        ...units.combos.flatMap((unit) => unit.route.retiredBySeparateVisits ? unit.combinedFrom : [unit.service]),
      ];
    }
    services = recurringSelection
      .map((row) => {
        const key = serviceKeyFor(row);
        const label = labelForService(row);
        // The category collapse erases the commercial identity
        // (commercial_pest → 'pest_control'), and an operator-authored
        // label need not say "commercial" — carry the fact as data so the
        // cadence catalog link can refuse residential rows (codex r12 P1).
        const rawIdentity = [row.service, row.serviceKey, row.service_key, row.key, row.name, row.label, row.displayName]
          .filter(Boolean).join(' ');
        const pricingAuthority = estimate.pricing_authority ?? estimate.pricingAuthority ?? null;
        const resolvedDuration = calibratedBigJobDuration(row, estData, key, userOpts.preserveCapacity, pricingAuthority);
        return {
          service: key,
          label,
          visitsPerYear: visitsForService(row),
          commercial: /commercial/i.test(rawIdentity) || undefined,
          ...(resolvedDuration ? { durationMinutes: resolvedDuration } : {}),
        };
      })
      .filter((row) => row.service && row.label);
    const mosquitoTier = MOSQUITO_TIER_PROFILE[mosquitoAxis || normalizeSelectionToken(selectedFrequency)];
    if (mosquitoTier) {
      services = services.map((row) => (row.service === 'mosquito' ? { ...row, ...mosquitoTier } : row));
    }
  }

  // Legacy and single-service bookings retain their default. Combined stops
  // reserve the owner-approved 60 minutes for EACH selected service (or the
  // calibrated >60m allowance for an enlarged big-job member), and only when
  // every member can be seeded as its own recurring program.
  const hasEnlargedCombinedMember = combinedPolicy && services.length > 1
    && services.some((svc) => Number(svc.durationMinutes) > 60);
  if (hasEnlargedCombinedMember) {
    services = services.map((svc) => ({
      ...svc,
      durationMinutes: Math.max(60, Number(svc.durationMinutes) || 60),
    }));
  }
  const reservationServiceMix = combinedPolicy && services.length > 1
    ? require('./combined-visit-capacity').capacityForServices(
      services,
      hasEnlargedCombinedMember ? services.map((svc) => svc.durationMinutes) : undefined,
    )
    : null;
  if (reservationServiceMix) {
    const { converterFollowUpSeedingPattern } = require('./estimate-converter');
    const seedable = (row, index) => {
      const profile = services[index];
      const selected = { ...row, visitsPerYear: profile.visitsPerYear };
      if (profile.service === 'pest_control') {
        selected.frequency = require('./recurring-appointment-seeder').patternFromVisitsPerYear(profile.visitsPerYear);
      }
      return !!converterFollowUpSeedingPattern(selected, { service_type: profile.label });
    };
    if (process.env.GATE_SEPARATE_COMBO_VISITS !== 'true' || !recurringSelection.every(seedable)) {
      throw require('./combined-visit-capacity').capacityUnavailable();
    }
  }
  const baseSlotDuration = clampDuration(userOpts.durationMinutes || DEFAULT_OPTS.durationMinutes);
  const { primaryBookedService, fields: firstVisitFields, preferredLabel } = resolveSingleFirstVisitChoice(
    serviceMode, reservationServiceMix, services, userOpts.firstVisitService,
  );
  const singleBigJobDuration = primaryBookedService && Number(primaryBookedService.durationMinutes) > 60
    ? Number(primaryBookedService.durationMinutes)
    : 0;
  const pricingAuthority = estimate.pricing_authority ?? estimate.pricingAuthority ?? null;
  const showOneTimeOption = Boolean(estimate.show_one_time_option || estimate.showOneTimeOption);
  const durationMinutes = reservationServiceMix
    ? reservationServiceMix.durationMinutes
    : Math.max(
      oneTimeVisitDurationMinutes(baseSlotDuration, services, serviceMode, estData, pricingAuthority, showOneTimeOption),
      singleBigJobDuration,
    );
  const serviceLabel = (userOpts.firstVisitService ? preferredLabel : '')
    || formatServiceProfileLabel(services)
    || estimate.service_interest
    || (serviceMode === 'one_time' ? 'One-time service' : 'Estimate service');

  return attachEstimateProfileSizing({
    serviceMode,
    selectedFrequency: normalizeFrequencyKey(selectedFrequency) || null,
    mosquitoCadence: mosquitoAxis || null,
    durationMinutes,
    serviceLabel,
    services,
    ...firstVisitFields,
    ...(reservationServiceMix ? { reservationServiceMix } : {}),
  }, estData);
}

// The services THIS appointment performs. Without a combined recurring
// allocation the held appointment belongs to the converter's primary
// service and companion programs book separately; one-time paid add-ons
// remain work on this same appointment. Shared by the catalog resolution
// below and the rain ranking, which must judge only the work done in the
// slot (Codex #6127 r3). Idempotent on an already-narrowed profile.
// Moving PR B1 (GATE_MOVING_ESTIMATE): a new-home estimate offers no first
// visit before the move-in date, which the customer can still change. Only
// a stamped estimate reads its move; every other estimate skips the lookup.
// A plan offer's quote (owner 2026-11-19: the one-time job is the first plan
// visit) offers none before its own firstVisitFrom, the stamp on the estimate.
// The page's read and the 07:05 fill list's (scheduling/gap-candidates.js).
async function estimateMoveInDate(estimate) {
  const data = parseEstimateData(estimate.estimate_data);
  return data?.move?.moveId
    ? (await require('./customer-moves').moveForEstimate(estimate.id))?.move_in_date || null
    : require('./plan-offer-estimate').planOfferOf(data)?.firstVisitFrom || null;
}

function resolveSingleFirstVisitChoice(serviceMode, reservationServiceMix, services = [], requestedFirst = '') {
  if (serviceMode === 'one_time' || reservationServiceMix || !Array.isArray(services) || services.length === 0) {
    return { primaryBookedService: null, fields: {}, preferredLabel: '' };
  }
  const seen = new Set();
  const choices = [];
  for (const svc of services) {
    if (!svc?.service || seen.has(svc.service)) continue;
    seen.add(svc.service);
    // The service's name alone: without pest, a 9 or 12 visit lawn came out as "Lawn Care (Quarterly)".
    choices.push({ service: svc.service, label: compactServiceLabel(svc.label || svc.service) });
  }
  const normalized = typeof requestedFirst === 'string' ? requestedFirst.trim().toLowerCase() : '';
  const chosen = (normalized && services.find((svc) => svc.service === normalized))
    || services.find((svc) => svc.service === 'pest_control')
    || services[0];
  if (choices.length <= 1) {
    return { primaryBookedService: chosen, fields: {}, preferredLabel: '' };
  }
  return {
    primaryBookedService: chosen,
    fields: { firstVisitChoices: choices, selectedFirstService: chosen.service },
    preferredLabel: chosen.label || '',
  };
}

function appointmentServicesFor(profile = {}) {
  const services = Array.isArray(profile.services) ? profile.services : [];
  if (profile.reservationServiceMix || profile.serviceMode === 'one_time') return services;
  const preferred = profile.selectedFirstService
    ? services.find((service) => service.service === profile.selectedFirstService)
    : null;
  return [preferred || services.find((service) => service.service === 'pest_control') || services[0]].filter(Boolean);
}

// { resolvedServiceKey } for a resolved catalog row; nothing when the lookup
// found none, so a profile without one keeps today's exact shape.
function resolvedKeyOf(catalog) {
  return catalog && catalog.service_key ? { resolvedServiceKey: catalog.service_key } : {};
}

function reconcileOneTimeCatalogDuration(profile, services, estimate, userOpts, catalogTotal) {
  const explicitMin = Number(userOpts.durationMinutes) > 0 ? clampDuration(userOpts.durationMinutes) : 0;
  const fallback = Math.max(catalogTotal, Number(profile.durationMinutes) > 60 ? Number(profile.durationMinutes) : 0, explicitMin);
  if (profile.serviceMode !== 'one_time' || explicitMin || services.some((s) => ON_SITE_MINUTE_ENGINE_KEYS.has(s.engineKey))) return fallback;
  const summary = require('./pricing-engine/service-duration').estimateVisitDurationSummary(parseEstimateData(estimate.estimate_data), {
    serviceMode: 'one_time',
    pricingAuthority: estimate.pricing_authority || estimate.pricingAuthority || null,
    showOneTimeOption: Boolean(estimate.show_one_time_option || estimate.showOneTimeOption),
  });
  const catalogFloor = Math.max(...services.map((s) => Number(s.durationMinutes) || 0), 0);
  const durationMinutes = summary.onSiteMinutes > 60 && summary.lines.length >= services.length
    ? Math.max(summary.slotMinutes, catalogFloor)
    : fallback;
  if (services.length === 1) services[0] = { ...services[0], durationMinutes };
  return durationMinutes;
}

/** Keep classification synchronous; resolve catalog allowances once at every
 * booking boundary. This is also used inside reserve/commit transactions. */
async function resolveCatalogSlotProfile(estimate, userOpts = {}, conn = db) {
  const profile = resolveEstimateSlotProfile(estimate, userOpts);
  if (!capacityEnabled() && !userOpts.preserveCapacity) return profile;
  const { catalogLinkForProfile } = require('./slot-reservation');
  const { serviceDurationMinutes } = require('./service-library');
  const appointmentServices = appointmentServicesFor(profile);
  const services = [];
  for (const service of appointmentServices) {
    let catalog;
    try {
      catalog = await catalogLinkForProfile(conn, { ...profile, services: [service] }, {
        preserveCapacity: userOpts.preserveCapacity,
        strictAllowanceRead: true,
      });
    } catch (catalogError) {
      const unavailable = require('./scheduling/arrival-route').capacityError('catalog_unavailable');
      unavailable.cause = catalogError;
      throw unavailable;
    }
    const duration = serviceDurationMinutes(catalog, DEFAULT_OPTS.durationMinutes, { preserveCapacity: userOpts.preserveCapacity });
    // resolvedServiceKey: the catalog row this lookup resolved (cadence or
    // engine key), kept for the rain ranking, which classifies by catalog
    // identity (Codex #6127 r1). Internal: stripped from the public profile.
    services.push({ ...service, durationMinutes: Math.max(duration, Number(service.durationMinutes) || 0), ...resolvedKeyOf(catalog) });
  }
  const capacity = profile.reservationServiceMix
    ? require('./combined-visit-capacity').capacityForServices(services, services.map(service => service.durationMinutes)) : null;
  const catalogTotal = services.reduce((total, service) => total + service.durationMinutes, 0) || DEFAULT_OPTS.durationMinutes;
  const durationMinutes = capacity
    ? capacity.durationMinutes
    : reconcileOneTimeCatalogDuration(profile, services, estimate, userOpts, catalogTotal);
  return { ...profile, services, serviceLabel: formatServiceProfileLabel(services) || profile.serviceLabel,
    durationMinutes,
    ...(capacity ? { reservationServiceMix: capacity } : {}) };
}

// ---------- geocoding ----------

async function geocodeAddress(address) {
  const key = (address || '').trim().toLowerCase();
  if (!key) return null;

  cleanupCache(geocodeCache);
  const cached = geocodeCache.get(key);
  if (cached) return cached.coords;

  const apiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) {
    logger.warn('[estimate-slots] no GOOGLE_MAPS_API_KEY — skipping geocode');
    return null;
  }

  try {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${apiKey}`;
    const resp = await fetch(url);
    const data = await resp.json();
    if (data.status !== 'OK' || !data.results?.length) {
      logger.warn(`[estimate-slots] geocode failed for "${address.slice(0, 60)}": ${data.status}`);
      return null;
    }
    const loc = data.results[0].geometry.location;
    const coords = { lat: loc.lat, lng: loc.lng };
    geocodeCache.set(key, { coords, expiresAt: Date.now() + GEOCODE_TTL_MS });
    return coords;
  } catch (err) {
    logger.error(`[estimate-slots] geocode error: ${err.message}`);
    return null;
  }
}

// ---------- coordinate resolution ----------

function parseCityFromAddress(address) {
  const raw = String(address || '').trim();
  if (!raw) return '';
  const parts = raw.split(',').map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 3) return parts[parts.length - 2];
  const match = raw.match(/,\s*([^,]+),\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?/i);
  return match?.[1]?.trim() || '';
}

async function fallbackZoneCenter(city) {
  const normalizedCity = String(city || '').trim().toLowerCase();
  if (!normalizedCity) return null;
  try {
    const zones = await db('service_zones').select('zone_name', 'cities', 'center_lat', 'center_lng');
    const validCoords = (zone) => {
      const lat = zone?.center_lat != null ? Number(zone.center_lat) : null;
      const lng = zone?.center_lng != null ? Number(zone.center_lng) : null;
      return Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0
        ? { lat, lng }
        : null;
    };
    // Deep-south cities keep the retained Port Charlotte row's CENTER even
    // though the consolidation moved their zone ownership to the Venice row
    // (whose cities scan would otherwise hand back Venice coords ~25mi
    // north) — see fallbackCenterZoneName in zone-day-funnel.js. A missing
    // or coord-less alias row falls through to the normal cities scan.
    const aliasName = fallbackCenterZoneName(normalizedCity);
    const candidates = [];
    if (aliasName) {
      candidates.push(zones.find(
        (zone) => String(zone.zone_name || '').trim().toLowerCase() === aliasName,
      ));
    }
    candidates.push(zones.find((zone) => {
      const cities = Array.isArray(zone.cities) ? zone.cities : [];
      return cities.some((candidate) => String(candidate || '').trim().toLowerCase() === normalizedCity);
    }));
    for (const match of candidates) {
      const coords = validCoords(match);
      if (coords) {
        return { ...coords, source: 'service_zone_fallback', city, zoneName: match.zone_name || null };
      }
    }
  } catch (err) {
    logger.warn(`[estimate-slots] service-zone fallback failed: ${err.message}`);
  }
  return null;
}

// `opts.paidCalls === false` (the daily no-time-soon check): never geocode and never fall back to a zone center;
// stored customer coords that cannot be used throw COORDS_NEED_GEOCODE for the caller to skip the estimate.
async function resolveEstimateCoords(estimate, opts = {}) {
  let customerAddress = '';
  let customerCity = '';
  let estimateAddressIsCustomerAddress = true;

  // Prefer linked-customer coords (zero cost, zero external call) — but ONLY
  // when the estimate actually quotes the customer's on-file address. A
  // multi-property estimate keeps the customer_id while quoting a DIFFERENT
  // address (codex #3244 r1): trusting the cached coords there stamps the
  // second property's hold with the first property's location and poisons
  // route ranking. When the addresses differ, fall through to geocoding the
  // quoted address, and don't offer the customer address as a geocode
  // fallback either — a wrong route anchor is worse than none.
  if (estimate.customer_id) {
    try {
      const cust = await db('customers')
        .where({ id: estimate.customer_id })
        .first('latitude', 'longitude', 'address_line1', 'address_line2', 'city', 'state', 'zip');
      // Full canonical tuple (street+unit, city, zip) — a street-prefix test
      // reused the wrong city's coords for same-street-name properties
      // (codex #3244 r8).
      const { estimateQuotesCustomerAddress } = require('./estimate-property-linkage');
      estimateAddressIsCustomerAddress = estimateQuotesCustomerAddress(estimate.address, cust || {});
      const lat = cust?.latitude != null ? Number(cust.latitude) : null;
      const lng = cust?.longitude != null ? Number(cust.longitude) : null;
      if (estimateAddressIsCustomerAddress
        && Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0) {
        return { lat, lng, source: 'customer_record' };
      }
      customerAddress = [cust?.address_line1, cust?.city, cust?.state, cust?.zip].filter(Boolean).join(', ');
      customerCity = cust?.city || '';
    } catch (err) {
      // strictReads: a failed read is the caller's to report, never "no stored location" (the 07:05 fill list).
      if (opts.strictReads) throw err;
      logger.warn(`[estimate-slots] customer coord lookup failed: ${err.message}`);
    }
  }

  if (opts.paidCalls === false) {
    const err = new Error('estimate coordinates need a geocode');
    err.code = 'COORDS_NEED_GEOCODE';
    throw err;
  }

  // Fallback: geocode the exact estimate address (plus the customer address
  // only when the estimate quotes that same address).
  const addressCandidates = [
    estimate.address,
    estimateAddressIsCustomerAddress ? customerAddress : null,
  ].filter(Boolean);
  for (const address of addressCandidates) {
    const coords = await geocodeAddress(address);
    if (coords) {
      return { ...coords, source: 'geocoded' };
    }
  }

  // Last resort for local/dev or missing geocode keys: match the city to the
  // same service-zone centers used by the book-online availability route.
  const city = parseCityFromAddress(estimate.address) || customerCity || parseCityFromAddress(customerAddress);
  const zoneCoords = await fallbackZoneCenter(city);
  if (zoneCoords) return zoneCoords;

  return null;
}

// ---------- slot classification ----------

function parseAnchorTime(anchorStr) {
  // Anchor strings from find-time look like 'Sarah Smith (09:30)' or
  // 'HQ (start of day)'. Extract minutes-since-midnight; null if not
  // a real stop (HQ) or unparseable.
  if (!anchorStr) return null;
  const m = anchorStr.match(/\((\d{1,2}):(\d{2})\)\s*$/);
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mm)) return null;
  return h * 60 + mm;
}

function pickNearbyAnchor(slot) {
  // Detour is cheap because at least one anchor is a real stop. Pick the
  // non-HQ anchor; when both are real stops, pick whichever is closer in
  // time to the slot's start_time (the user's spec — that's the stop the
  // customer-facing 'we're close by' label would most naturally reference).
  const afterIsReal = !!slot?.insertion?.after_stop_id;
  const beforeIsReal = !!slot?.insertion?.before_stop_id;
  if (!afterIsReal && !beforeIsReal) return null;

  const slotStartMin = parseAnchorTime(`x (${slot.start_time})`);
  const afterMin = afterIsReal ? parseAnchorTime(slot.insertion.after) : null;
  const beforeMin = beforeIsReal ? parseAnchorTime(slot.insertion.before) : null;

  if (afterIsReal && !beforeIsReal) return 'after';
  if (beforeIsReal && !afterIsReal) return 'before';
  if (slotStartMin == null) return 'after'; // arbitrary tiebreak
  const afterDelta = afterMin == null ? Infinity : Math.abs(slotStartMin - afterMin);
  const beforeDelta = beforeMin == null ? Infinity : Math.abs(slotStartMin - beforeMin);
  return afterDelta <= beforeDelta ? 'after' : 'before';
}

// Round a "HH:MM" string to the next full hour. e.g. "08:13" → "09:00",
// "08:00" → "08:00" (idempotent when already on an hour mark). Used to
// clean up find-time's minute-precise start times — customers expect
// hour-rounded service windows ("9:00–10:00", not "8:13–9:13").
// The slight delay (up to 59 min) from find-time's earliestStart is
// acceptable: find-time already accounts for latestEnd when computing
// the candidate, so the rounded window still usually fits the day.
function roundUpToHour(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return hhmm;
  const parts = hhmm.split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] || 0);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  if (m === 0) return `${String(h).padStart(2, '0')}:00`;
  const nextH = (h + 1) % 24;
  return `${String(nextH).padStart(2, '0')}:00`;
}

function addMinutesToHHMM(hhmm, minutes) {
  const parts = String(hhmm).split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] || 0);
  if (!Number.isFinite(h)) return hhmm;
  const total = h * 60 + (Number.isFinite(m) ? m : 0) + (Number(minutes) || 0);
  const nextH = Math.floor(total / 60) % 24;
  const nextM = ((total % 60) + 60) % 60;
  return `${String(nextH).padStart(2, '0')}:${String(nextM).padStart(2, '0')}`;
}

function slotWindowFitsDay(windowStart, windowEnd) {
  const startMin = timeToMinutes(windowStart);
  const endMin = timeToMinutes(windowEnd);
  if (startMin == null || endMin == null) return true;
  // The ONE customer-window admission rule (scheduling/customer-windows.js
  // customerWindowAdmits, Codex r4 on #4663) — grid floor (09:00-17:00,
  // never find-time's own 08:00 shift-start, in EITHER capacity mode),
  // resolved close (currentDayEndMinutes(), honoring a preserved
  // booking_config.day_end override), all in one call.
  // This is the one choke point every customer-facing slot (ASAP and
  // route) runs through, in both capacity modes.
  return customerWindowAdmits({ startMin, endMin });
}

function splitSlotResults(slots, maxResults, expanderMaxResults) {
  const visibleCount = Math.max(0, Number(maxResults) || 0);
  const moreCount = Math.max(0, Number(expanderMaxResults) || 0);
  const safeSlots = Array.isArray(slots) ? slots : [];
  return {
    primary: safeSlots.slice(0, visibleCount),
    expander: safeSlots.slice(visibleCount, visibleCount + moreCount),
  };
}

function dateWithTimeSlotId(date, windowStart, techId) {
  return `${date}_${String(windowStart).replace(':', '-')}_${techId || 'unassigned'}`;
}

function dedupeSlots(slots = []) {
  const byKey = new Map();
  for (const slot of slots) {
    const key = slot?.slotId || `${slot?.date}|${slot?.windowStart}|${slot?.techId || 'unassigned'}`;
    if (!key) continue;
    const existing = byKey.get(key);
    if (!existing || slot?.routeOptimal === true || (slot?.nearbyJob && !existing.nearbyJob)) {
      byKey.set(key, slot);
    }
  }
  return [...byKey.values()];
}

// GATE_ESTIMATE_SLOT_ONE_PER_HOUR (owner 2026-10-25, second technician): the
// picker lists ONE opening per date + start time, the way /book keeps one
// technician per `date|startTime` (routes/booking.js). dedupeSlots keys on the
// technician, so two technicians at the same hour both reached the customer
// ("Tue 9:00" twice), the "Only N openings" badge counted both, and the repeat
// pushed other times out of the short list. The kept slot is one COMPLETE
// slot object (its own techId, slotId and hold fields) — nothing is merged
// from the dropped one, so reserve still holds a real technician. The best
// slot of an hour is the one the picker itself sorts first
// (compareCustomerFacingSlots: route-optimal, then the shortest detour to a
// nearby job, then the slot id), so the choice never depends on list order.
// A slot with no date or no start is left alone.
function collapseSameStartSlots(slots = []) {
  const byStart = new Map();
  const out = [];
  for (const slot of slots) {
    if (!slot?.date || !slot?.windowStart) {
      out.push(slot);
      continue;
    }
    const key = `${slot.date}|${slot.windowStart}`;
    const at = byStart.get(key);
    if (at === undefined) {
      byStart.set(key, out.length);
      out.push(slot);
    } else if (slotNeedsArrivalGrace(out[at]) !== slotNeedsArrivalGrace(slot)) {
      if (!slotNeedsArrivalGrace(slot)) out[at] = slot;
    } else if (compareCustomerFacingSlots(slot, out[at]) < 0) {
      out[at] = slot;
    }
  }
  return out;
}

// LIVE service-line map (GATE_SERVICE_LINE_MAP=live, owner 2026-10-30, build 4):
// the offer names only the technicians the held visit's line(s) map to. Read at
// call time off the module so suites that mock config/feature-gates down to a
// few functions read it as off; the gate off or shadow adds no query.
function lineMapOfferLive() {
  return typeof featureGates.serviceLineMapMode === 'function' && featureGates.serviceLineMapMode() === 'live';
}

/**
 * The service line(s) of the visit THIS estimate's hold creates: the one primary
 * program (primaryProfileService, the rule the hold's catalog stamp uses), or every
 * program of a combined capacity hold, whose single window needs a technician on
 * every line. Line = catalog category first, then name (serviceLineFor).
 */
async function heldVisitLines(serviceProfile, conn = db) {
  const { primaryProfileService } = require('./area-addon-visit-rows');
  const { serviceLineFor } = require('./scheduling/line-technician');
  const held = serviceProfile.reservationServiceMix
    ? serviceProfile.services
    : [primaryProfileService(serviceProfile)].filter(Boolean);
  const lines = [];
  for (const service of held) {
    const { line } = await serviceLineFor(conn, {
      serviceKey: service.resolvedServiceKey || service.catalogServiceKey || null,
      serviceType: service.label || service.service,
    });
    if (line) lines.push(line);
  }
  return [...new Set(lines)];
}

// null = keep today's offers (gate not live, no asked line has a technician set,
// or the map is unreadable: getting the customer on the calendar beats withholding times).
// The territory place is the ZIP typed in the QUOTED address only: a multi-property
// estimate keeps the customer_id while quoting another property (see resolveEstimateCoords).
async function lineOfferRankingFor(serviceProfile, estimate = null, conn = db) {
  if (!lineMapOfferLive()) return null;
  try {
    const { lineOfferRanking } = require('./scheduling/line-technician');
    const { parseRawAddress } = require('../utils/address-normalizer');
    const zip = estimate && estimate.address ? parseRawAddress(estimate.address).zip || null : null;
    return await lineOfferRanking(conn, { lines: await heldVisitLines(serviceProfile, conn), place: zip ? { zip } : null });
  } catch (err) {
    logger.warn(`[estimate-slots] service-line map unreadable, offering today's list: ${err.message}`);
    return null;
  }
}

/**
 * Apply the ranking to a slot list. Always drops a slot whose technician the
 * ranking rules out. With `sameStart` (the merged, collision-checked pool) it also
 * keeps, at one date + start, only the lowest-rank technician's slot: the home
 * technician wins a start both have, the gap technician fills the starts the home
 * technician has none for. A slot keeps its own technician (and first name), so the
 * page names who will come. No ranking returns the very same array.
 */
function applyLineOfferRule(slots, ranking, { sameStart = false } = {}) {
  if (!ranking || !Array.isArray(slots)) return slots;
  const startOf = (slot) => (slot?.date && slot?.windowStart ? `${slot.date}|${slot.windowStart}` : null);
  const ranked = slots.map((slot) => [slot, ranking.rankOf(slot?.techId)]).filter(([, rank]) => rank != null);
  if (!sameStart) return ranked.map(([slot]) => slot);
  const best = new Map();
  for (const [slot, rank] of ranked) {
    const key = startOf(slot);
    if (key && (!best.has(key) || rank < best.get(key))) best.set(key, rank);
  }
  return ranked.filter(([slot, rank]) => !startOf(slot) || rank === best.get(startOf(slot))).map(([slot]) => slot);
}

// Read through the module object at call time: suites that mock
// config/feature-gates down to a few functions then read the gate as off.
function onePerHourOn() {
  return typeof featureGates.estimateSlotOnePerHourLive === 'function'
    && featureGates.estimateSlotOnePerHourLive() === true;
}

// GATE_TECH_SHIFT_HOURS, read the same way, as its part of the offer cache key (getAvailableSlots).
function estimateWeatherServiceTypes(serviceProfile) {
  const list = Array.isArray(serviceProfile?.services) ? serviceProfile.services : [];
  if (list.length) {
    return list.map((s) => ({
      name: s.label || String(s.service || '').replace(/_/g, ' '),
      serviceKey: s.catalogServiceKey || s.resolvedServiceKey || null,
    }));
  }
  const label = serviceProfile?.serviceLabel || null;
  return label ? [{ name: label, serviceKey: null }] : [];
}

async function loadEstimateOutdoorHolds(serviceProfile) {
  if (!isOutdoorHoldGateLive()) return { holds: [], applicableHolds: [], key: 'rain-hold:none', todayEt: null };
  const todayEt = etDateString();
  const holds = await loadActiveOutdoorHolds({ todayEt });
  if (!holds.length) return { holds: [], applicableHolds: [], key: 'rain-hold:none', todayEt };
  const outdoor = await isOutdoorSelfBookingResolved({
    customerFacing: true,
    serviceTypes: estimateWeatherServiceTypes(serviceProfile),
  });
  return {
    holds,
    applicableHolds: outdoor ? holds : [],
    key: outdoorHoldsCacheKey(holds),
    todayEt,
  };
}

async function applyEstimateOutdoorHolds(slots, { serviceProfile, holds, todayEt }) {
  if (!holds?.length || !Array.isArray(slots) || !slots.length) return slots;
  return filterOutdoorHeldSlots(slots, {
    serviceTypes: estimateWeatherServiceTypes(serviceProfile),
    durationMinutes: serviceProfile?.durationMinutes || 60,
    holds,
    todayEt,
  });
}

function shiftHoursKey() {
  return typeof featureGates.techShiftHoursLive === 'function' && featureGates.techShiftHoursLive() === true
    ? 'shift-hours:on' : 'shift-hours:off';
}

// Gate off returns the very same array, so the output is byte-identical.
function applyOnePerHour(slots) {
  return onePerHourOn() ? collapseSameStartSlots(slots) : slots;
}

function shouldDeferCollapse(lineRanking, pool) {
  return Boolean(lineRanking) || pool.some(slotNeedsArrivalGrace);
}

function compareCustomerFacingSlots(a, b) {
  const dateCmp = String(a?.date || '').localeCompare(String(b?.date || ''));
  if (dateCmp !== 0) return dateCmp;

  const timeCmp = String(a?.windowStart || '').localeCompare(String(b?.windowStart || ''));
  if (timeCmp !== 0) return timeCmp;

  if (!!a?.routeOptimal !== !!b?.routeOptimal) return a?.routeOptimal ? -1 : 1;

  const aDetour = a?.nearbyJob?.detourMinutes ?? Infinity;
  const bDetour = b?.nearbyJob?.detourMinutes ?? Infinity;
  if (aDetour !== bDetour) return aDetour - bDetour;

  return String(a?.slotId || '').localeCompare(String(b?.slotId || ''));
}

function etDateRange(windowDays, now = new Date()) {
  const safeWindowDays = Math.max(1, Number(windowDays) || DEFAULT_OPTS.windowDays);
  const start = etDateString(now);
  const end = etDateString(addETDays(now, safeWindowDays));
  return { dateFrom: start, dateTo: end };
}

function enumerateETDateStrings(dateFrom, dateTo, { includeWeekends = true } = {}) {
  const dates = [];
  const start = new Date(`${dateFrom}T12:00:00Z`);
  const end = new Date(`${dateTo}T12:00:00Z`);
  for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const ymd = d.toISOString().slice(0, 10);
    const dow = d.getUTCDay();
    if (!includeWeekends && (dow === 0 || dow === 6)) continue;
    dates.push(ymd);
  }
  return dates;
}

// Generalized for a lead that can span calendar days (the self-serve
// notice default is 24h — SELF_SERVE_NOTICE_HOURS, replacing the old flat
// 120-minute same-day-only lead): resolve the ET calendar date the
// earliest-bookable INSTANT (now + lead) falls on, rather than assuming
// only "today" is ever restricted. A `date` strictly before that day is
// entirely inside the lead (every minute rejected — Infinity, so
// `startMin >= earliest` never passes); strictly after it is entirely
// clear (0 — no restriction, same as the original); the day itself gets
// the exact minute-of-day floor. Reduces to the original same-day formula
// whenever `now + lead` never crosses midnight (true for the old 120-min
// lead on all but the last two hours of the day).
function earliestBookableMinuteForDate(date, now = new Date(), minimumLeadMinutes = DEFAULT_OPTS.minimumLeadMinutes) {
  const lead = Math.max(0, Number(minimumLeadMinutes) || 0);
  const earliestInstant = new Date(now.getTime() + lead * 60000);
  const earliestDateStr = etDateString(earliestInstant);
  if (date < earliestDateStr) return Infinity;
  if (date > earliestDateStr) return 0;
  const parts = etParts(earliestInstant);
  // Round UP when seconds/milliseconds remain: the commit gate
  // (violatesSelfServeNotice) compares exact instants, so at 11:00:30 the
  // 11:00 start is INSIDE the window — offering it here (minute precision
  // says 11:00 >= 11:00) would hand out a slot reserveSlot immediately
  // refuses. ET offsets are whole hours, so UTC seconds/ms are the ET ones.
  const subMinute = earliestInstant.getUTCSeconds() > 0 || earliestInstant.getUTCMilliseconds() > 0 ? 1 : 0;
  return parts.hour * 60 + parts.minute + subMinute;
}

function buildAsapCapacitySlotsForTechs({
  dateFrom,
  dateTo,
  durationMinutes,
  techs = [],
  includeWeekends = true,
  minimumLeadMinutes = DEFAULT_OPTS.minimumLeadMinutes,
  now = new Date(),
  // Enumerate the bounded date horizon before collision filtering and selection.
  excludeDates = null,
  // A tech marked out on a date (technician_absences, via
  // technician-eligibility.js absentTechDays) — Set of `${techId}:${date}`,
  // or null/omitted for byte-identical legacy behavior (every direct test
  // call of this pure function). buildAsapCapacitySlots below is the one
  // caller that loads and passes it.
  absentDays = null,
} = {}) {
  if (!techs.length) return [];

  const groups = [];
  for (const date of enumerateETDateStrings(dateFrom, dateTo, { includeWeekends })) {
    if (excludeDates && excludeDates.has(date)) continue;
    const earliestMinute = earliestBookableMinuteForDate(date, now, minimumLeadMinutes);
    // Read at call time (customerOfferGrid(), not a module-level constant) so
    // a mid-process GATE_CUSTOMER_LAST_START_16 flip takes effect immediately.
    // slotWindowFitsDay below re-verifies the real window.
    for (const windowStart of customerOfferGrid()) {
      if (timeToMinutes(windowStart) < earliestMinute) continue;
      const windowEnd = addMinutesToHHMM(windowStart, durationMinutes);
      if (!slotWindowFitsDay(windowStart, windowEnd)) continue;
      const group = [];
      for (const tech of techs) {
        if (absentDays && absentDays.has(`${tech.id}:${date}`)) continue;
        group.push({
          slotId: dateWithTimeSlotId(date, windowStart, tech.id),
          date,
          windowStart,
          windowEnd,
          durationMinutes,
          techFirstName: (tech.name || '').split(/\s+/)[0] || null,
          techId: tech.id,
          routeOptimal: false,
          nearbyJob: null,
          capacityType: 'asap_open',
        });
      }
      groups.push(group);
    }
  }
  return groups.flat().sort(compareCustomerFacingSlots);
}

async function buildAsapCapacitySlots(options = {}) {
  // Full-route capacity requires a verified location and route simulation.
  if (capacityEnabled()) return [];
  // Same pool as find-time: assignable staff only, so an office-only or
  // prospective row never produces an offer that reserveSlot then rejects.
  const techs = await applyAssignable(db('technicians'))
    .select('technicians.id', 'technicians.name');
  // ASAP capacity enumerates its own dates (it deliberately skips the
  // route-aware find-time path), so owner blackout days are excluded here —
  // selection happens after all dates have been checked. Fail-open helper.
  let excludeDates = null;
  let absentDays = null;
  if (options.dateFrom && options.dateTo) {
    const { getBlackoutDates } = require('./scheduling/blackout-dates');
    const blackout = await getBlackoutDates(options.dateFrom, options.dateTo);
    if (blackout.size) excludeDates = blackout;
    // Same enumerate-its-own-dates reasoning as blackout above: this ASAP
    // generator never goes through find-time, so it needs its own read of
    // absent tech-days (technician-eligibility.js) rather than inheriting
    // one from a shared find-time context.
    absentDays = techs.length
      ? await absentTechDays(db, { dateFrom: options.dateFrom, dateTo: options.dateTo, technicianIds: techs.map((tech) => tech.id) })
      : new Set();
  }
  return buildAsapCapacitySlotsForTechs({ ...options, techs, excludeDates, absentDays });
}

// Reorder a date-sorted slot pool so customers see a spread of distinct
// days instead of every window on the single soonest date. Without this,
// the soonest available date (e.g. one busy Sunday) fills all six primary
// cards and the list reads like "Sunday 10a / Sunday 11a / Sunday 1p /
// ..." — visually monotonous and hides nearer-term variety on Mon/Wed/etc.
//
// Strategy mirrors booking.js curateSlots: one window per day, in
// chronological order, then a second pass for any remaining capacity. The
// soonest day's earliest-time slot stays first — that's the "book me ASAP"
// option, surfaced regardless of route proximity. Input must already be
// sorted by compareCustomerFacingSlots so each day's bucket is best-first.
function diversifyByDay(sortedSlots) {
  if (!Array.isArray(sortedSlots) || sortedSlots.length <= 1) return sortedSlots;
  const byDate = new Map(); // insertion order = chronological (input is date-asc)
  for (const slot of sortedSlots) {
    const date = slot?.date || '';
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push(slot);
  }
  // Each bucket is time-asc (compareCustomerFacingSlots). The soonest day
  // (index 0) keeps its earliest window so the first card is always the
  // genuine ASAP option, regardless of route proximity. Every later day is
  // rotated by its position so the list leads with a spread of times
  // (9a, 10a, 11a, 1p, ...) instead of nine identical 9 AM windows — the
  // same "choice across the day" intent as booking.js curateSlots.
  const buckets = [...byDate.values()].map((bucket, dayIndex) => {
    if (dayIndex === 0 || bucket.length <= 1) return bucket;
    const offset = dayIndex % bucket.length;
    return [...bucket.slice(offset), ...bucket.slice(0, offset)];
  });
  const ordered = [];
  for (let rank = 0; ordered.length < sortedSlots.length; rank += 1) {
    let addedThisRank = false;
    for (const bucket of buckets) {
      if (bucket[rank]) {
        ordered.push(bucket[rank]);
        addedThisRank = true;
      }
    }
    if (!addedThisRank) break;
  }
  return ordered;
}

// True first-day availability BEFORE curation — selectCustomerFacingSlots
// diversifies by day and slices to a display limit, so the customer-facing
// list under-represents per-day counts. Any scarcity claim must come from
// the full bookable pool, never the curated list.
function firstDayAvailability(bookable) {
  const dates = (Array.isArray(bookable) ? bookable : [])
    .map((slot) => slot?.date)
    .filter(Boolean);
  if (!dates.length) return null;
  const firstDay = dates.reduce((min, d) => (d < min ? d : min));
  return { date: firstDay, openCount: dates.filter((d) => d === firstDay).length };
}

// Matches the scarcity badge's threshold (client glassScarcityInfo shows
// "Only N openings" for openCount 1–2). Keep the two in sync.
const SCARCE_FIRST_DAY_MAX = 2;
// Rain tier for a confirmed forecast-wet outdoor slot (rain-fit.js: avoid + >=60% PoP).
// Unknown-inside-horizon (1) and rain-OK dry (1) keep normal lead pinning.
const WET_OUTDOOR_TIER = 2;

function isWetOutdoorSlot(slot, rainTierOf) {
  return typeof rainTierOf === 'function' && Number(rainTierOf(slot)) >= WET_OUTDOOR_TIER;
}

// First-day availability aligned to the lead card when an outdoor booking's
// entire earliest day is forecast-wet and drier slots exist (owner 2026-12-14).
function firstDayAvailabilityForLead(bookable, rainTierOf = null) {
  const raw = firstDayAvailability(bookable);
  if (!raw || typeof rainTierOf !== 'function') return raw;
  const list = Array.isArray(bookable) ? bookable : [];
  if (list.some((s) => s?.date === raw.date && !isWetOutdoorSlot(s, rainTierOf))) return raw;
  const nonWet = list.filter((s) => !isWetOutdoorSlot(s, rainTierOf));
  const lead = nonWet.length ? firstDayAvailability(nonWet) : null;
  return lead ? { date: lead.date, openCount: list.filter((s) => s?.date === lead.date).length } : raw;
}

// Route-first ordering (GATE_GEO_SLOT_RANKING): the first card keeps the
// guaranteed soonest bookable option, then every route-optimal slot (detour
// ≤ proximityDriveMinutes to an existing stop, per classifySlot) in the
// day-diversified spread, then the remaining pure-capacity days. The
// route-fit threshold is the existing 20-minute proximity bound — no new
// tunables. Input must already be sorted by compareCustomerFacingSlots
// (same contract as diversifyByDay).
// Promotion requires a REAL neighboring stop, not just a low detour:
// classifySlot sets routeOptimal from detour minutes alone, which is also
// true for an empty day whose only anchors are HQ (near-HQ addresses) —
// nearbyJob is the signal that a technician actually has a calendar stop
// adjacent to this slot (pickNearbyAnchor returns null for HQ-only
// insertions). Codex 2026-07-20.
function isRouteFitSlot(s) {
  return !!(s?.routeOptimal && s?.nearbyJob);
}

function routeFirstOrder(sorted) {
  if (!Array.isArray(sorted) || sorted.length <= 1) return sorted;
  const soonest = sorted[0];
  // Partition FIRST, diversify each partition WITH the soonest card still in
  // place, then drop it from whichever spread it leads. Removing it before
  // diversifying would hand its day's second window the day-0 lead of the
  // remainder spread — so a pool with no route-fit slots would order
  // differently from the ungated spread instead of degrading to it
  // (Codex 2026-07-20).
  const routeFit = diversifyByDay(sorted.filter(isRouteFitSlot))
    .filter((s) => s !== soonest);
  const rest = diversifyByDay(sorted.filter((s) => !isRouteFitSlot(s)))
    .filter((s) => s !== soonest);
  return [soonest, ...routeFit, ...rest];
}

function selectWithinPool(sorted, { routeFirst = false, rainTierOf = null } = {}) {
  const diversified = routeFirst ? routeFirstOrder(sorted) : diversifyByDay(sorted);
  // Scarce first day (≤2 bookable windows): pin ALL of that day's slots
  // ahead of the cross-day spread so the scarcity badge ("Only N openings")
  // matches every advertised card (owner bug report 2026-07-07).
  const firstDay = sorted[0].date;
  const firstDaySlots = sorted.filter((s) => s?.date === firstDay);
  if (firstDaySlots.length > 1 && firstDaySlots.length <= SCARCE_FIRST_DAY_MAX) {
    const rest = diversified.filter((s) => s?.date !== firstDay);
    return demoteByRainTier([...firstDaySlots, ...rest], rainTierOf, firstDaySlots.length);
  }
  return demoteByRainTier(diversified, rainTierOf, 1);
}

// `rainTierOf` (scheduling/customer-rain-rank.js):
// Confirmed forecast-wet outdoor slots (tier >= 2) are never pinned at card #1
// when drier slots exist (owner 2026-12-14): dry/non-wet slots run the normal
// lead + scarce-day pin first, and confirmed-wet slots trail behind them with
// `display_tier` so the picker stays dry-first without ever emptying the list
// when every available slot is wet.
function selectCustomerFacingSlots(slots, limit, { routeFirst = false, rainTierOf = null } = {}) {
  const safeLimit = Math.max(0, Number(limit) || 0);
  if (!safeLimit) return [];

  const sorted = (Array.isArray(slots) ? slots : [])
    .filter(Boolean)
    .sort(compareCustomerFacingSlots);
  if (!sorted.length) return [];

  if (typeof rainTierOf === 'function') {
    const nonWet = [];
    const wet = [];
    for (const s of sorted) {
      if (isWetOutdoorSlot(s, rainTierOf)) wet.push(s);
      else nonWet.push(s);
    }
    if (wet.length && nonWet.length) {
      const lead = selectWithinPool(nonWet, { routeFirst, rainTierOf });
      const wetOrdered = (routeFirst ? routeFirstOrder(wet) : diversifyByDay(wet))
        .map((s) => withDisplayTier(s, Number(rainTierOf(s))));
      return [...lead, ...wetOrdered].slice(0, safeLimit);
    }
  }

  return selectWithinPool(sorted, { routeFirst, rainTierOf }).slice(0, safeLimit);
}

// Drop any candidate the reserve gate would reject, so every offered slot is
// actually reservable on tap. Two ways a shown slot used to 409:
//   1. Rounded display window landing on a same-tech booking — find-time
//      evaluates the un-rounded earliestStart; classifySlot's hour-rounding
//      can shift the displayed window forward by up to 59 minutes, onto the
//      very next anchor find-time was routing around.
//   2. An UNASSIGNED booking in the estimate's zone overlapping the window —
//      reserveSlot's zone-capacity check treats the zone as one capacity
//      pool, but this filter only compared same-tech rows, so the generator
//      kept offering the window, every tap 409'd, and the refreshed list
//      still showed the same slot (dead-end loop, found live 2026-07-13).
// This filter must mirror reserveSlot's conflict checks; the shared zone
// resolution lives in slot-zone.js so the two sides can't drift.
//   3. (GATE_SLOT_TRAVEL_GAP) A window that merely TOUCHES a stop across a
//      real drive — the ASAP capacity lane is
//      not route-aware, so a 9–10 AM Palmetto window was offered against a
//      10–11 AM Bradenton stop 32 modeled minutes away (2026-09-03). The
//      tech-blind travel-gap rule (scheduling/travel-gap.js) drops it here,
//      the same predicate reserveSlot/commitReservation enforce via
//      findConflictingVisits' `travel` option. `coords` = the estimate's pin
//      (null on the no-coords branch → buffer-only).
// `ownEstimateId`: the estimate whose slots these are. Its OWN live hold must
// not remove its own window from the offer (codex r8 P1) — a customer who
// reserved and then reloaded was shown the window as taken, so the legacy
// page could report no times at all and leave a still-live reservation
// unconfirmable, and the React page forced a needless re-pick. Another
// estimate's hold still blocks, exactly as before.
// This estimate's service mix as the rows technician-capabilities reads (one service type per requested service).
function capabilityRowsFor(serviceMix) {
  return serviceMix.services.map((key) => ({ service_type: key.replace(/_/g, ' ') }));
}

// filterCollidingSlots' rows with each visit the caller moves at its new time (booking-make-room.js: the stops that
// give up an hour move later the same day). Every rule in the filter then reads the day as it would be.
function shiftMovedRows(rows, shiftedServiceMinutes) {
  if (!shiftedServiceMinutes?.size) return rows;
  return rows.map((row) => {
    const minutes = shiftedServiceMinutes.get(String(row.id));
    if (!minutes) return row;
    return { ...row, window_start: addMinutesToHHMM(row.window_start, minutes), window_end: row.window_end ? addMinutesToHHMM(row.window_end, minutes) : row.window_end };
  });
}

// One list asks about the same days many times (each make-room hour is judged on its whole day), so the build keeps what
// it read in `reads`, a Map that lives as long as that list. No `reads` (the hold's own proof): every ask reads again.
function readOnce(reads, key, read) {
  if (!reads) return read();
  if (!reads.has(key)) {
    reads.set(key, read().catch((err) => {
      reads.delete(key);
      throw err;
    }));
  }
  return reads.get(key);
}

// filterCollidingSlots' rows: every visit and live hold on the dates, sized for the travel gap. Shared through
// readOnce, so the filter never writes to a row (shiftMovedRows copies the ones it moves).
async function readCollisionRows(conn, { dateFrom, dateTo, excludeServiceIds, ownEstimateId, readMakeRoomMoves }) {
  // GATE_VISIT_HOLD: a held visit blocks no hour here either (slot-reservation applies the same rule at the commit).
  let collisionQuery = require('./visit-hold').excludeHeld(conn('scheduled_services')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .whereBetween('scheduled_services.scheduled_date', [dateFrom, dateTo])
    .whereNotIn('scheduled_services.status', NOT_A_ROUTE_STOP_STATUSES), 'scheduled_services')
    // A visit staff booked keeps its old hold timestamp until cleanup runs;
    // it is a booked stop, not a lapsed hold, so it still blocks its hour.
    .andWhere(bookedVisitOrLiveHold);
  if (excludeServiceIds.length) collisionQuery = collisionQuery.whereNotIn('scheduled_services.id', excludeServiceIds);
  if (ownEstimateId) {
    // This estimate's own UNCOMMITTED hold is not a collision for itself
    // (codex r8 P1). Narrow on purpose: a COMMITTED visit of this estimate
    // still blocks (customer_id is set), and only an id the caller supplied
    // is excluded. Chained conditionally rather than through .modify() so the
    // builder stays the bare sequence this module's unit doubles implement.
    collisionQuery = collisionQuery.andWhere((q) => {
      q.whereNot((own) => {
        own.where('scheduled_services.source_estimate_id', ownEstimateId)
          .whereNull('scheduled_services.customer_id')
          .whereNotNull('scheduled_services.reservation_expires_at');
      });
    });
  }
  const rows = await collisionQuery
    .select(
      'scheduled_services.id',
      'scheduled_services.technician_id',
      'scheduled_services.scheduled_date',
      'scheduled_services.window_start',
      'scheduled_services.window_end',
      'scheduled_services.estimated_duration_minutes',
      'scheduled_services.zone',
      'scheduled_services.customer_id',
      'scheduled_services.reservation_expires_at',
      ...(readMakeRoomMoves ? ['scheduled_services.make_room_moves'] : []),
      'customers.city as customer_city',
      // Coordinates + service identity are only needed for the optional
      // travel-gap check (expected-minutes padding, owner ruling 2026-09-23).
      // Hold identity above also serves the unconditional global overlap check.
      ...(travelGapEnabled()
        ? [...guardedCoordSelects(conn), 'scheduled_services.property_id', 'scheduled_services.source_estimate_id',
          'scheduled_services.recurring_parent_id',
          'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
          'scheduled_services.service_address_city', 'scheduled_services.service_address_zip',
          'scheduled_services.service_type', 'scheduled_services.service_key_snapshot',
          // Planning-minute inputs (stopExpectedMinutesSync), as the booking check's reader selects them.
          'scheduled_services.is_recurring', 'scheduled_services.is_callback',
          'scheduled_services.followup_included', 'scheduled_services.notes']
        : []),
    );
  if (travelGapEnabled()) {
    await ensureCatalogLoaded(conn);
    await require('./property-sizing-sync').attachPropertySizing(conn, rows);
  }
  return rows;
}

async function filterCollidingSlots(slots, {
  dateFrom, dateTo, estimateZone = null, coords = null, serviceMix = null, ownEstimateId = null,
  // This estimate's own catalog expected-service minutes (owner ruling
  // 2026-09-23) — null/omitted falls back to each slot's own window length
  // (zero padding, legacy drive+buffer gap). Computed once by the caller
  // from its resolved service profile; independent of `coords`.
  candidateExpectedMinutes = null,
  // Visits that are being MOVED by the caller: their own rows are not
  // collisions for the slot they are moving to.
  excludeServiceIds = [],
  // Visits the caller moves LATER the same day (booking make-room): a Map of
  // scheduled_services id -> minutes. Each row counts at its own window shifted
  // by those minutes (shiftMovedRows).
  shiftedServiceMinutes,
  // What this list build already read (readOnce); omitted, everything is read now.
  reads = null,
  conn = db,
} = {}) {
  if (!Array.isArray(slots) || slots.length === 0) return slots;
  let inactiveTechs = new Set();
  if (serviceMix) {
    const ids = [...new Set(slots.map((slot) => slot.techId).filter(Boolean))];
    const inactive = await readOnce(reads, `inactive ${[...ids].sort()} ${serviceMix.services}`, () => require('./technician-capabilities').inactiveCapabilitiesForServices(conn, ids, capabilityRowsFor(serviceMix)));
    inactiveTechs = new Set(inactive.map((row) => String(row.technician_id)));
  }
  // GATE_TECH_SHIFT_HOURS (technician-eligibility.js shiftBounds): a window
  // outside its technician's shift is never offered. The finder holds its own
  // starts inside the shift; an ASAP hour, and a start this page rounds up to
  // the hour (classifySlot), are held to it here. Gate off: no read, and
  // nothing is dropped.
  const shiftOf = await readOnce(reads, 'shifts', () => loadTechShifts(conn));
  const insideShift = (slot) => {
    const day = shiftBounds(shiftOf(slot.techId, slot.date), 0, 24 * 60);
    const startMin = timeToMinutes(slot.windowStart);
    const endMin = timeToMinutes(slot.windowEnd);
    // A window with no readable time is left to the checks below, as before.
    return startMin == null || endMin == null || (startMin >= day.openMin && endMin <= day.closeMin);
  };
  if (capacityEnabled()) {
    // The complete route already includes its technician's work and unassigned
    // blockers. A global fixed-window pass would erase certified flexibility.
    return dropLiveMakeRoomDestinations(slots.filter(slot => slot.routeMode === 'arrival_windows' && slot.techId
      && !inactiveTechs.has(String(slot.techId)) && slotWindowFitsDay(slot.windowStart, slot.windowEnd) && insideShift(slot)),
    { conn, dateFrom, dateTo, ownEstimateId });
  }
  // Mode on: a live make-room hold also holds each move's destination (see the loop below), so its moves ride along.
  const readMakeRoomMoves = makeRoomOffersOn(makeRoomModeNow());
  const rowArgs = { dateFrom, dateTo, excludeServiceIds, ownEstimateId, readMakeRoomMoves };
  const rows = shiftMovedRows(await readOnce(reads, `rows ${JSON.stringify(rowArgs)}`, () => readCollisionRows(conn, rowArgs)), shiftedServiceMinutes);
  const candidatePin = { lat: coords?.lat ?? null, lng: coords?.lng ?? null };

  const zoneSlug = zoneSlugOf(estimateZone);
  const zoneCities = new Set(
    (estimateZone?.cities || []).map((c) => String(c || '').toLowerCase()).filter(Boolean),
  );

  const rowsById = new Map(rows.map((row) => [String(row.id), row]));
  const byTechDate = new Map();
  // Every live row per date: reserveSlot's tech-conflict query drops its
  // technician filter for a techless slot, so an unassigned candidate must
  // collide against ALL bookings that day — not just unassigned ones.
  const allByDate = new Map();
  // Unassigned rows in the estimate's zone per date — the generator half of
  // reserveSlot's zone-capacity check. Matching is by zone slug or customer
  // city, both case-insensitive: over-filtering here at worst hides a
  // window, while under-filtering recreates the 409 loop.
  const zoneByDate = new Map();
  for (const row of rows) {
    const date = (typeof row.scheduled_date === 'string'
      ? row.scheduled_date
      : row.scheduled_date.toISOString()).slice(0, 10);
    const startMin = timeToMinutes(String(row.window_start || '').slice(0, 5));
    const explicitEndMin = timeToMinutes(String(row.window_end || '').slice(0, 5));
    const fallbackDuration = Number(row.estimated_duration_minutes) > 0
      ? Number(row.estimated_duration_minutes)
      : DEFAULT_OPTS.durationMinutes;
    const busyEndMin = explicitEndMin ?? (startMin != null ? startMin + fallbackDuration : null);
    const busy = {
      startMin,
      endMin: busyEndMin,
      // Row's technician, read only by the tech-scoped branch below (GATE_MULTI_TECH_CONFIRM).
      technicianId: row.technician_id,
      lat: row.lat ?? null,
      lng: row.lng ?? null,
      hold: row.reservation_expires_at != null && row.customer_id == null,
      // Expected-minutes padding credit for THIS row (owner ruling
      // 2026-09-23) — only resolved when the travel-gap check runs; the
      // same per-stop rule the booking check credits (planning table while
      // live, else the catalog; no match falls back to the window length).
      ...(travelGapEnabled() && startMin != null && busyEndMin != null ? {
        windowMinutes: busyEndMin - startMin,
        expectedMinutes: stopExpectedMinutesSync(row, busyEndMin - startMin),
      } : {}),
    };
    const key = `${row.technician_id || 'unassigned'}|${date}`;
    if (!byTechDate.has(key)) byTechDate.set(key, []);
    byTechDate.get(key).push(busy);
    if (!allByDate.has(date)) allByDate.set(date, []);
    allByDate.get(date).push(busy);
    // A LIVE make-room hold (booking-make-room: the hold row carries the stops that move later) makes each move's
    // destination busy on that technician-day too, with the moved stop's pin and expected minutes so the travel gap
    // sees it. The stop's current row stays busy as it is. The destination counts as a committed stop (the moved stop is
    // a real visit there), not as a hold.
    for (const move of readMakeRoomMoves && busy.hold ? makeRoomMovesOf(row) : []) {
      const moved = rowsById.get(String(move.id));
      const toMin = timeToMinutes(move.to);
      const widthMin = Number(move.widthMin);
      if (!moved || toMin == null || !(widthMin > 0)) continue;
      const destination = {
        ...busy,
        startMin: toMin,
        endMin: toMin + widthMin,
        hold: false,
        lat: moved.lat ?? null,
        lng: moved.lng ?? null,
        ...(travelGapEnabled() ? { windowMinutes: widthMin, expectedMinutes: stopExpectedMinutesSync(moved, widthMin) } : {}),
      };
      byTechDate.get(key).push(destination);
      allByDate.get(date).push(destination);
    }
    if (!row.technician_id && estimateZone) {
      const rowZone = String(row.zone || '').toLowerCase();
      const rowCity = String(row.customer_city || '').toLowerCase();
      if ((zoneSlug && rowZone === zoneSlug) || (rowCity && zoneCities.has(rowCity))) {
        if (!zoneByDate.has(date)) zoneByDate.set(date, []);
        zoneByDate.get(date).push(busy);
      }
    }
  }

  const overlapsAny = (busyList, slotStart, slotEnd) => busyList.some((b) => {
    if (b.startMin == null || b.endMin == null) return false;
    return slotStart < b.endMin && slotEnd > b.startMin;
  });

  return slots.filter((s) => {
    if (serviceMix && (!s.techId || inactiveTechs.has(String(s.techId)))) return false;
    const slotStart = timeToMinutes(s.windowStart);
    const slotEnd = timeToMinutes(s.windowEnd);
    if (slotStart == null || slotEnd == null) return true;
    if (!slotWindowFitsDay(s.windowStart, s.windowEnd) || !insideShift(s)) return false;
    const techBusy = s.techId
      ? (byTechDate.get(`${s.techId}|${s.date}`) || [])
      : (allByDate.get(s.date) || []);
    // GATE_MULTI_TECH_CONFIRM (hour mode): each technician's route is separate, so only
    // rows that are unassigned or on this slot's technician count against it, holds
    // included (reserveSlot's probes scope the same way). Gate off, or a slot with no
    // technician: every live row that day, as before.
    const dayRows = scopeToTechnician(allByDate.get(s.date) || [], s.techId);
    const committed = dayRows.filter((b) => !b.hold);
    if (overlapsAny(committed, slotStart, slotEnd)) return false;
    if (overlapsAny(techBusy, slotStart, slotEnd)) return false;
    if (overlapsAny(zoneByDate.get(s.date) || [], slotStart, slotEnd)) return false;
    // Travel gap is tech-blind (one field tech) — every live row that day; with
    // GATE_MULTI_TECH_CONFIRM on, the slot technician's rows plus unassigned ones.
    // The candidate's own expected-minutes padding credit (owner ruling
    // 2026-09-23) applies when IT is the early side of the pair — e.g. a
    // packed-before-next-stop candidate; a slot with no known duration
    // falls back to legacy (no windowMinutes -> paddingMinutesOf is 0).
    const candidateWindow = Number.isFinite(s.durationMinutes) ? s.durationMinutes : (slotEnd - slotStart);
    const expectedMinutes = Number.isFinite(candidateExpectedMinutes) ? Math.min(candidateExpectedMinutes, candidateWindow) : candidateWindow;
    const admission = travelGapAdmission(
      { startMin: slotStart, endMin: slotEnd, ...candidatePin, windowMinutes: candidateWindow, expectedMinutes },
      dayRows,
      { arrivalGraceMinutes: travelGapArrivalGraceMinutes(), technicianId: s.techId || null, requireAssignedTech: true },
    );
    if (!admission.allowed) return false;
    if (admission.usedGrace) markNeedsArrivalGrace(s);
    return true;
  });
}

// GATE_BOOKING_MAKE_ROOM on, capacity mode (Codex #7796 P2): a make-room hold made in hour mode keeps its moved stops'
// new hours for its whole life, even after capacity mode turns on. The capacity route knows only real rows, so a window
// over one of those hours is dropped here; the reserve refuses it too (slot-reservation makeRoomDestinationClash). The
// technician scope is the hour-mode check's (scopeToTechnician); this estimate's own holds are left out (its reserve
// releases them first). Off and shadow read nothing.
async function dropLiveMakeRoomDestinations(slots, { conn, dateFrom, dateTo, ownEstimateId = null }) {
  if (!slots.length || !dateFrom || !dateTo || makeRoomModeNow() !== 'on') return slots;
  const holds = await conn('scheduled_services')
    .where('scheduled_date', '>=', dateFrom)
    .where('scheduled_date', '<=', dateTo)
    .whereNull('customer_id')
    .whereNotNull('reservation_expires_at')
    .whereRaw('reservation_expires_at > NOW()')
    .whereNotNull('make_room_moves')
    .modify((q) => { if (ownEstimateId) q.whereRaw('source_estimate_id IS DISTINCT FROM ?', [ownEstimateId]); })
    .select('technician_id', 'scheduled_date', 'make_room_moves');
  const taken = (holds || []).flatMap((hold) => {
    const date = (typeof hold.scheduled_date === 'string' ? hold.scheduled_date : hold.scheduled_date.toISOString()).slice(0, 10);
    return makeRoomMovesOf(hold).map((move) => {
      const startMin = timeToMinutes(String(move.to || '').slice(0, 5));
      return { date, technicianId: hold.technician_id, startMin, endMin: startMin == null ? null : startMin + Number(move.widthMin) };
    });
  }).filter((busy) => busy.startMin != null && Number.isFinite(busy.endMin));
  if (!taken.length) return slots;
  return slots.filter((slot) => {
    const start = timeToMinutes(slot.windowStart);
    const end = timeToMinutes(slot.windowEnd);
    if (start == null || end == null) return true;
    const sameDay = taken.filter((busy) => busy.date === slot.date);
    return !scopeToTechnician(sameDay, slot.techId).some((busy) => start < busy.endMin && end > busy.startMin);
  });
}

// The moves a make-room hold row carries ({ id, from, to, widthMin }), or [].
function makeRoomMovesOf(row) {
  let held = row?.make_room_moves;
  if (typeof held === 'string') {
    try { held = JSON.parse(held); } catch { return []; }
  }
  return Array.isArray(held?.moves) ? held.moves : [];
}

// GATE_BOOKING_MAKE_ROOM as the page reads it, at call time; any error reads as off.
function makeRoomModeNow() {
  try {
    return require('./scheduling/booking-make-room').bookingMakeRoomMode();
  } catch {
    return 'off';
  }
}

// Rows that count against a slot on `techId`'s route. Gate off, or a techless slot:
// every row (the one-technician rule). Gate on: unassigned rows and that technician's own.
function scopeToTechnician(rows, techId) {
  if (!techId || !featureGates.multiTechConfirmLive()) return rows;
  return rows.filter((b) => b.technicianId == null || String(b.technicianId) === String(techId));
}

function timeToMinutes(hhmm) {
  if (!hhmm) return null;
  const parts = String(hhmm).split(':');
  const h = Number(parts[0]);
  const m = Number(parts[1] || 0);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

// Dates in [dateFrom, dateTo] that already have at least one committed route
// stop (tech-blind — one active field tech) — same active-row predicate
// filterCollidingSlots' own query uses. Packing rule (owner bug report
// 2026-09-23): once a date has a real stop, the customer-facing pool for
// that date must contain ONLY the packed find-time ends — a synthetic
// hourly ASAP window on such a date is exactly the hole-maker the bug
// report describes, so buildAsapCapacitySlots' output for these dates is
// dropped before it ever reaches selection. An empty date (no rows here)
// is untouched — ASAP windows keep filling it exactly as before.
//
// `ownEstimateId`: this estimate's OWN uncommitted hold is not a stop for
// itself (same narrow predicate as filterCollidingSlots) — the route
// generator and the collision filter both exclude it, so counting it here
// would strip every ASAP window from a date whose only row is the customer's
// own live hold and leave the reloaded picker unable to confirm it (Codex r1
// P1). A committed visit of this estimate (customer_id set) still counts.
// Whether `slot`'s date already has a stop that packs it (stopDatesInRange's set).
function dateHasStop(stopDates, slot) {
  return stopDates.has(slot.date) || (!!slot.techId && stopDates.has(`${slot.techId}|${slot.date}`));
}

async function stopDatesInRange(dateFrom, dateTo, ownEstimateId = null) {
  if (!dateFrom || !dateTo) return new Set();
  try {
    // GATE_VISIT_HOLD: a held visit packs no day (gate off: no clause).
    let query = require('./visit-hold').excludeHeld(db('scheduled_services')
      .whereBetween('scheduled_date', [dateFrom, dateTo])
      .whereNotIn('status', NOT_A_ROUTE_STOP_STATUSES), 'scheduled_services')
      .whereNotNull('window_start')
      // Same rule as the collision filter: a staff-booked visit stays a stop.
      .where(bookedVisitOrLiveHold);
    if (ownEstimateId) {
      query = query.whereNot((own) => {
        own.where('source_estimate_id', ownEstimateId)
          .whereNull('customer_id')
          .whereNotNull('reservation_expires_at');
      });
    }
    const dayOf = (d) => (typeof d === 'string' ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10));
    if (featureGates.multiTechConfirmLive()) {
      // GATE_MULTI_TECH_CONFIRM: a technician's stop packs only that technician's day. The set
      // holds the date of every unassigned stop (blocks every technician) and a
      // `<techId>|<date>` key per assigned stop; read it with dateHasStop().
      const scoped = await query.distinct('scheduled_date', 'technician_id');
      return new Set(scoped.map((r) => (r.technician_id ? `${r.technician_id}|${dayOf(r.scheduled_date)}` : dayOf(r.scheduled_date))));
    }
    const rows = await query
      .distinct('scheduled_date')
      .pluck('scheduled_date');
    return new Set(rows.map(dayOf));
  } catch (err) {
    logger.warn(`[estimate-slots] stop-date lookup failed — ASAP windows left unfiltered: ${err.message}`);
    return new Set();
  }
}

// Filter a customer-facing slot pool by time-of-day preference ('morning' |
// 'afternoon' | 'evening' | 'any'). morning = before noon; afternoon/evening
// fall inside the 12pm–5pm working window.
function filterTimeOfDay(slots, timeOfDay) {
  if (!timeOfDay || timeOfDay === 'any') return slots;
  return (Array.isArray(slots) ? slots : []).filter((s) => {
    const min = timeToMinutes(s.windowStart);
    if (min == null) return true;
    return timeOfDay === 'morning' ? min < 12 * 60 : min >= 12 * 60;
  });
}

// Drop any candidate on today's Eastern date whose displayed window starts
// before the earliest bookable minute (now + lead time). buildAsapCapacitySlots
// already honors this when it generates ASAP windows, but route-aware slots
// from find-time and synthetic capacity can still
// land in the past — e.g. a 10 AM route window that is still shown at 11 AM.
// Filtering here, just before the final customer-facing selection, covers
// every slot source consistently.
function filterPastSlotsForToday(slots, { now = new Date(), minimumLeadMinutes = DEFAULT_OPTS.minimumLeadMinutes } = {}) {
  return (Array.isArray(slots) ? slots : []).filter((s) => {
    const earliest = earliestBookableMinuteForDate(s.date, now, minimumLeadMinutes);
    if (earliest <= 0) return true; // future date — nothing to trim
    const startMin = timeToMinutes(s.windowStart);
    if (startMin == null) return true;
    return startMin >= earliest;
  });
}

// Chance-of-rain decoration: office-point NWS daily
// outlook — rain is a DAILY value, so every slot on the same date shares it.
// Stamped onto the customer-facing slots BEFORE signing/caching so the field
// survives the 5-min wrapper cache. Fail-open: a null outlook (deadline,
// outage) stamps nothing and the payload keeps today's exact shape.
const RAIN_OFFICE_POINT = { lat: 27.4217, lng: -82.4065 };

function stampSlotRainChances(slots, outlook) {
  if (!outlook) return;
  for (const slot of (Array.isArray(slots) ? slots : [])) {
    const chance = outlook[slot.date]?.rainChance;
    if (Number.isFinite(chance)) slot.rainChance = chance;
  }
}

// Sign the final customer-facing slots (booking-audit round 2): the HMAC
// binds surface + THIS estimate + date/start/tech/duration + arrival grace +
// expiry, and the sig+exp+arrivalGrace ride INSIDE the slotId
// (`base.exp.arrivalGrace.sig`) so every client — SlotPicker, EstimateViewPage,
// the server-rendered estimate page — keeps sending `{ slotId }` untouched.
// reserveSlot refuses any slotId that doesn't verify, so the constraint
// checks it also runs are defense-in-depth, not the gate.
// Runs LAST (after dedupe/spread/selection, which key off the base slotId).
//
// arrivalGrace (owner ruling 2026-09-28, Codex round 2 on #5314): the exact
// grace value THIS slot was offered under — never re-derived live at
// reserve/accept time, which could read a since-changed env value for a
// hold that was already validly certified under the value at THIS instant.
// Signed as 0 (no grace) for anything OTHER than a find-time/packCapacityEnds
// capacity slot (`slot.routeMode === 'arrival_windows'`, stamped by
// classifySlot from find-time's own route_mode, deleted below before the
// slot ever reaches the client) — the ONLY generator that runs every
// candidate through packCapacityEnds' grace-aware buffer waiver and
// withinArrivalGrace filter before a slot survives to be signed at all
// (Codex r2 P1 fallback-audit finding on 95e1f84fdb: signing the live grace
// onto EVERY slot regardless of origin would let a future non-route-mode
// generator's slot carry a leniency it was never checked against, and
// reserveSlot's real whole-route re-simulation could then refuse it with
// 'arrival_grace' at a bound TIGHTER than the 120-minute promise such a
// slot was always meant to keep — grace must only ever ADD leniency, never
// subtract it). buildAsapCapacitySlots already self-guards to `[]` under
// capacity mode today (so this is not a live gap), but signing must not
// depend on staying correct by accident in a different function.
function signCustomerFacingSlots(slots, estimateId) {
  return (Array.isArray(slots) ? slots : []).map((slot) => {
    const arrivalGrace = slot.routeMode === 'arrival_windows'
      ? selfServeArrivalGraceMinutes({ date: slot.date })
      : 0;
    const offer = signSlotOffer({
      surface: 'estimate',
      scopeId: String(estimateId),
      date: slot.date,
      startMinutes: timeToMinutes(slot.windowStart),
      technicianId: slot.techId || null,
      durationMinutes: slot.durationMinutes,
      // The make-room hour (slot.makeRoom, set only by makeRoomOfferSlot in mode on) is signed under its own tag.
      policy: slot.makeRoom === true ? MAKE_ROOM_OFFER_POLICY : (capacityEnabled() ? CAPACITY_OFFER_POLICY : undefined),
      arrivalGrace,
    });
    const publicSlot = { ...slot, slotId: appendOfferToSlotId(slot.slotId, { ...offer, arrivalGrace }) };
    delete publicSlot.routeMode;
    delete publicSlot.makeRoom;
    return publicSlot;
  });
}

// Sign every distinct opening ONCE across `primary`, `expander`, and
// `calendarSlots` so the same slot always carries the exact same signed
// `slotId` across lists even across a millisecond tick (SchedulePicker joins
// recommended chips to calendar slots by exact `slotId`).
function signEstimateOfferLists({ primary, expander, calendarPool }, estimateId) {
  const signedIdByBase = new Map();
  const signList = (list) => (Array.isArray(list) ? list : []).map((slot) => {
    const baseId = slot.slotId;
    if (baseId && signedIdByBase.has(baseId)) {
      const publicSlot = { ...slot, slotId: signedIdByBase.get(baseId) };
      delete publicSlot.routeMode;
      delete publicSlot.makeRoom;
      return publicSlot;
    }
    const [signed] = signCustomerFacingSlots([slot], estimateId);
    if (baseId) signedIdByBase.set(baseId, signed.slotId);
    return signed;
  });
  return {
    primary: signList(primary),
    expander: signList(expander),
    calendarSlots: signList(calendarPool),
  };
}

function classifySlot(slot, proximityDriveMinutes, durationMinutes = DEFAULT_OPTS.durationMinutes) {
  const routeOptimal = Number.isFinite(slot.detour_minutes) && slot.detour_minutes <= proximityDriveMinutes
    && (!capacityEnabled() || slot.stops_that_day > 0);
  const nearbyAnchor = routeOptimal ? pickNearbyAnchor(slot) : null;
  // Round display times to clean hour boundaries. slotId still uses the
  // rounded start so collisions between two slots that rounded to the
  // same hour (possible at the edge of find-time's range) don't both
  // generate identical IDs — techId differentiates.
  const windowStart = roundUpToHour(slot.start_time);
  const windowEnd = addMinutesToHHMM(windowStart, durationMinutes);
  return {
    slotId: `${slot.date}_${windowStart.replace(':', '-')}_${slot.technician?.id || 'unassigned'}`,
    date: slot.date,
    windowStart,
    windowEnd,
    durationMinutes,
    ...(capacityEnabled() ? { routeMode: slot.route_mode } : {}),
    techFirstName: (slot.technician?.name || '').split(/\s+/)[0] || null,
    techId: slot.technician?.id || null,
    routeOptimal,
    nearbyJob: routeOptimal && nearbyAnchor
      ? { detourMinutes: slot.detour_minutes }
      : null,
  };
}

// Route check for the estimate page's lists (GATE_CUSTOMER_ROUTE_CHECK,
// scheduling/customer-route-check.js). OFFER LISTS ONLY: a caller opts in with
// `offer: true` (the page's available-slots and find-slots routes); every other
// caller (reserve refresh, one-tap purchase, text-offer rechecks) gets 'off' and the
// unfiltered list. Gate off: returns the list untouched and the module is never
// loaded. Fail-open: any error serves the list as is.
function routeCheckModeFor(userOpts) {
  if (userOpts.offer !== true) return 'off';
  try {
    return require('./scheduling/customer-route-check').customerRouteCheckMode();
  } catch {
    return 'off';
  }
}

// Same service identity slot-reservation stamps on `prospective` so route-check
// and make-room plan the service's real planning minutes instead of falling back
// to the full 60-min window in live `plan` mode.
function prospectiveServiceFields(serviceProfile) {
  const services = Array.isArray(serviceProfile?.services) ? serviceProfile.services : [];
  const sizingFields = {
    is_new_visit: true,
    ...(serviceProfile?.propertySizing ? { property_sizing: serviceProfile.propertySizing } : {}),
  };
  if (!services.length) {
    return {
      ...(serviceProfile?.serviceLabel ? { service_type: serviceProfile.serviceLabel } : {}),
      ...sizingFields,
    };
  }
  const label = services.map((s) => s.label || s.service).filter(Boolean).join(' ') || serviceProfile?.serviceLabel;
  return {
    ...(label ? { service_type: label } : {}),
    ...(services.length > 1 ? { combined_services: true } : {}),
    ...sizingFields,
  };
}

// ONE check per request, over the FINAL eligible pool: after the collision, lead-time,
// season, time-of-day and zone-day filters, right before the display selection. It sees
// only slots the customer could be shown, so its floor is judged on that set and a
// removal can never leave an empty picker (the floor returns the pool whole). The helper
// returns the input's own objects in input order. Returns the pool unchanged with the
// gate off or on any error.
function dropUncertifiedGraced(pool) {
  return Array.isArray(pool) && pool.some(slotNeedsArrivalGrace) ? pool.filter((s) => !slotNeedsArrivalGrace(s)) : pool;
}
function estimateRouteCheckTarget(coords, durationMinutes, estimateId, serviceProfile) {
  return {
    prospective: { lat: coords?.lat, lng: coords?.lng, estimated_duration_minutes: durationMinutes, ...prospectiveServiceFields(serviceProfile) },
    excludeEstimateId: estimateId,
  };
}
async function certifyGracedOnlyInPool(pool, { coords, estimateId, durationMinutes, serviceProfile, budgetMs, routeDays }) {
  if (!Array.isArray(pool) || !pool.some(slotNeedsArrivalGrace)) return pool;
  const routeCheck = require('./scheduling/customer-route-check');
  const checked = await routeCheck.filterOfferedSlots({
    surface: 'estimate_grace', mode: 'shadow', slots: pool.filter(slotNeedsArrivalGrace), durationMinutes, today: new Date(), floor: false, routeDays,
    ...(budgetMs != null ? { budgetMs } : {}),
    target: estimateRouteCheckTarget(coords, durationMinutes, estimateId, serviceProfile),
  });
  const certified = new Set(Array.isArray(checked.slots) ? checked.slots : []);
  return pool.filter((s) => !slotNeedsArrivalGrace(s) || certified.has(s));
}
async function routeCheckedPool(pool, { coords, estimateId, durationMinutes, mode, serviceProfile = null, budgetMs, routeDays }) {
  try {
    if (!pool.length) return pool;
    if (mode === 'off') return await certifyGracedOnlyInPool(pool, { coords, estimateId, durationMinutes, serviceProfile, budgetMs, routeDays });
    const routeCheck = require('./scheduling/customer-route-check');
    const checked = await routeCheck.filterOfferedSlots({
      surface: 'estimate', mode, slots: pool, durationMinutes, today: new Date(), routeDays,
      ...(budgetMs != null ? { budgetMs } : {}),
      target: estimateRouteCheckTarget(coords, durationMinutes, estimateId, serviceProfile),
    });
    return Array.isArray(checked.slots) ? checked.slots : dropUncertifiedGraced(pool);
  } catch (err) {
    logger.warn(`[customer-route-check] estimate check failed, serving the unfiltered list: ${err.message}`);
    return dropUncertifiedGraced(pool);
  }
}
async function routeCheckWithFunnelFallback({ allBookable, funnelDays, preferredSeedDates, funneledEligible, funnel, checkOpts }) {
  const deadline = Date.now() + (checkOpts?.budgetMs || 1500);
  let currentFunneled = funneledEligible;
  let currentFunnel = funnel;
  let routeChecked = await routeCheckedPool(currentFunneled, checkOpts);
  const excluded = new Set();
  while (currentFunnel && routeChecked.length === 0 && currentFunneled.length > 0 && excluded.size < allBookable.length) {
    const remainingBudgetMs = deadline - Date.now();
    if (remainingBudgetMs <= 0) break;
    currentFunneled.forEach((s) => excluded.add(s));
    const remaining = allBookable.filter((s) => !excluded.has(s));
    if (!remaining.length) break;
    const next = applyZoneDayFunnel(remaining, funnelDays, { preferredSeedDates });
    if (!next.slots.length) break;
    currentFunneled = next.slots;
    currentFunnel = next.funnel;
    routeChecked = await routeCheckedPool(currentFunneled, { ...checkOpts, budgetMs: remainingBudgetMs });
  }
  return { routeChecked, funneledEligible: currentFunneled, funnel: currentFunnel };
}

// Make room at booking (GATE_BOOKING_MAKE_ROOM, scheduling/booking-make-room.js). OFFER LISTS ONLY, like the route
// check above: every other caller gets 'off'. Off: the module is never loaded. Any error reads as off.
function makeRoomModeFor(userOpts) {
  // paidCalls: false (the read-only daily check) writes no make-room row.
  if (userOpts.offer !== true || userOpts.paidCalls === false) return 'off';
  try {
    return require('./scheduling/booking-make-room').bookingMakeRoomMode();
  } catch {
    return 'off';
  }
}

// The zone-day funnel as the page resolved it (applyZoneDayFunnel): its cluster days, plus the one seed day when it
// seeded one. funnelDays null = no funnel. Per truck (`techDays`, owner rule B) a cluster day admits only its own
// trucks (onZoneDay); the seed day is never a zone day (dropOtherTruckDays ran on the pool it was chosen from).
function funnelAllows(funnelDays, funnel, slot, techDays = null) {
  return !funnelDays || onZoneDay(slot.date, slot.techId, funnelDays, techDays)
    || (funnel?.mode === 'seeded' && funnel.seedDate === slot.date);
}

// This page's own offer rules for one window the make-room check tries: the request's dates and weekends, the
// customer grid and close, the zone days, the time of day, the notice and the season.
function makeRoomAdmit({ opts, serviceProfile, dateFrom, dateTo, funnelDays, funnelTechDays = null, funnel = null, outdoorHolds = [] }) {
  return (slot) => {
    if (!slot?.date || slot.date < dateFrom || slot.date > dateTo) return false;
    if (!enumerateETDateStrings(slot.date, slot.date, { includeWeekends: opts.includeWeekends }).length) return false;
    if (!slotWindowFitsDay(slot.windowStart, slot.windowEnd)) return false;
    if (!funnelAllows(funnelDays, funnel, slot, funnelTechDays)) return false;
    if (outdoorHolds.length && slotBlockedByOutdoorHold(outdoorHolds, {
      date: slot.date,
      technicianId: slot.techId ?? null,
      startMin: timeToMinutes(slot.windowStart),
      endMin: timeToMinutes(slot.windowEnd),
    })) return false;
    const kept = filterPastSlotsForToday(filterTimeOfDay([slot], opts.timeOfDay), { minimumLeadMinutes: opts.minimumLeadMinutes });
    return filterSeasonalSlots(kept, serviceProfile).length === 1;
  };
}

// GATE_BOOKING_MAKE_ROOM: records which taken hours this customer could have, over the final pool. Not awaited:
// the list never waits for it, and it never changes the list.
// The page's own placement rules for one make-room hour (booking-make-room.js), on the day with the moved stops at
// their new times: filterCollidingSlots with the classified pool's arguments (overlaps, live holds, zone limits,
// capability, the day fit, and the travel gap with this estimate's expected minutes), then the service-line rule.
// Resolves true, or the reason the page would not offer the hour.
// `conn`: the hold's transaction when the proof runs inside reserve or extend (no second pool connection under its locks).
function makeRoomPlacement({ estimateZone, coords, serviceMix, candidateExpectedMinutes, estimateId, lineRanking, reads = null, conn = db }) {
  return async (slot, shiftedServiceMinutes) => {
    const kept = await filterCollidingSlots([slot], {
      dateFrom: slot.date, dateTo: slot.date, estimateZone, coords, serviceMix, candidateExpectedMinutes, ownEstimateId: estimateId, shiftedServiceMinutes, reads, conn,
    });
    if (!kept.length) return 'page_collision';
    return applyLineOfferRule(kept, lineRanking).length ? true : 'service_line';
  };
}

// The offer cache key's part for the list below: a flip of either gate it reads must not serve the other list.
function routeOfferDimensions(userOpts) {
  if (userOpts.offer !== true || featureGates.bookingRouteOffersLive?.() !== true) return [];
  return [`route_offers:${featureGates.sharedArrivalWindowsMode?.()}`];
}

// GATE_BOOKING_ROUTE_OFFERS (scheduling/booking-route-offers.js): the final free list, sorted, with the hours the driven
// route allows. Each of them still passes this page's own placement rules, with only the technician's own booked stops of
// that day left out: other holds, unassigned visits, interviews, zone limits, capability, shift and the service line.
async function routeOfferPool(pool, userOpts, args) {
  if (userOpts.offer !== true || featureGates.bookingRouteOffersLive?.() !== true) return pool;
  const { estimateId, estimateZone, coords, serviceMix, candidateExpectedMinutes, lineRanking } = args;
  const pageRules = async (slots, ownStopIds) => {
    const day = { dateFrom: slots[0].date, dateTo: slots[0].date, ownEstimateId: estimateId };
    const kept = await filterCollidingSlots(slots, { ...day, estimateZone, coords, serviceMix, candidateExpectedMinutes, excludeServiceIds: ownStopIds });
    return applyLineOfferRule(await dropLiveMakeRoomDestinations(kept, { ...day, conn: db }), lineRanking);
  };
  const list = await require('./scheduling/booking-route-offers').withRouteOffers(pool, {
    ...args, conn: db, pageRules, onePerHour: onePerHourOn(), nearMinutes: DEFAULT_OPTS.proximityDriveMinutes,
  });
  return list === pool ? pool : [...list].sort(compareCustomerFacingSlots);
}

// Mode on, hour mode only: the page offers one make-room hour (booking-make-room findMakeRoomOffers). Capacity mode
// offers nothing and keeps the shadow-style background check.
function makeRoomOffersOn(mode) {
  return mode === 'on' && !capacityEnabled();
}

// Longest the page waits for the offer pass, budget included: past it the page serves the free list.
const MAKE_ROOM_OFFER_WAIT_MS = 2500;

// The earliest passing make-room hour as a slot in the exact shape of the page's other hour-mode slots (classifySlot),
// marked for signCustomerFacingSlots; null when none passes, on a time-out, or on any error.
async function makeRoomOfferSlot(args, { durationMinutes }) {
  let timer;
  try {
    // The finder and the card's technician name, both inside the page's one wait.
    const build = async () => {
      const found = await require('./scheduling/booking-make-room').findMakeRoomOffers({ ...args, includeSavingPass: true });
      const earliest = found?.hours?.[0];
      if (!earliest) return null;
      let name = null;
      try { name = earliest.techId ? (await db('technicians').where({ id: earliest.techId }).first('name'))?.name || null : null; } catch { /* the card names no one */ }
      return { hour: earliest, techName: name };
    };
    const built = await Promise.race([
      build(),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), MAKE_ROOM_OFFER_WAIT_MS); }),
    ]);
    if (!built) return null;
    const { hour, techName } = built;
    const windowStart = hour.start;
    return {
      slotId: dateWithTimeSlotId(hour.date, windowStart, hour.techId),
      date: hour.date,
      windowStart,
      windowEnd: addMinutesToHHMM(windowStart, durationMinutes),
      durationMinutes,
      techFirstName: (techName || '').split(/\s+/)[0] || null,
      techId: hour.techId || null,
      routeOptimal: false,
      nearbyJob: null,
      makeRoom: true,
    };
  } catch (err) {
    logger.warn(`[booking-make-room] offer not built, serving the free list: ${err.message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// The page's "Our best times" strip reads the first cards of the list (client SlotPicker).
const BEST_TIMES_CARDS = 3;

// The list with the one make-room hour in it, never longer than `total` (the last free card makes room). An hour on a
// day before the pool's first free day is the soonest card and goes first. An hour on a later day
// (GATE_MAKE_ROOM_LATER_DAYS: a day with no free time after the first free day) is one more choice on its own day, not a
// best time: it goes after the first BEST_TIMES_CARDS cards, and always inside the list.
function insertWetMakeRoomSlot(selected, makeRoomSlot, total, rainTierOf) {
  const stamped = withDisplayTier(makeRoomSlot, Number(rainTierOf(makeRoomSlot)));
  const firstWetIdx = selected.findIndex((s) => isWetOutdoorSlot(s, rainTierOf));
  if (firstWetIdx === -1) return [...selected, stamped].slice(0, total);
  return [...selected.slice(0, firstWetIdx), stamped, ...selected.slice(firstWetIdx)].slice(0, total);
}

function firstFreeDayForMakeRoom(pool, hasNonWet, rainTierOf) {
  const list = Array.isArray(pool) ? pool : [];
  const effective = hasNonWet ? list.filter((slot) => !isWetOutdoorSlot(slot, rainTierOf)) : list;
  return effective.map((slot) => slot?.date).filter(Boolean).sort()[0] ?? null;
}

function withMakeRoomSlot(selected, makeRoomSlot, { pool, total, rainTierOf = null }) {
  if (selected.some((s) => s.date === makeRoomSlot.date && s.windowStart === makeRoomSlot.windowStart)) return selected;
  const hasTier = typeof rainTierOf === 'function';
  const makeRoomWet = isWetOutdoorSlot(makeRoomSlot, rainTierOf);
  const hasNonWet = hasTier && selected.some((s) => !isWetOutdoorSlot(s, rainTierOf));
  if (makeRoomWet && hasNonWet) return insertWetMakeRoomSlot(selected, makeRoomSlot, total, rainTierOf);
  if (hasTier && !makeRoomWet && !hasNonWet && selected.length) {
    return [makeRoomSlot, ...selected.map((s) => withDisplayTier(s, Number(rainTierOf(s))))].slice(0, total);
  }
  const firstFreeDay = firstFreeDayForMakeRoom(pool, hasNonWet, rainTierOf);
  if (firstFreeDay == null || makeRoomSlot.date < firstFreeDay) return [makeRoomSlot, ...selected].slice(0, total);
  const at = Math.max(0, Math.min(BEST_TIMES_CARDS, selected.length, total - 1));
  return [...selected.slice(0, at), makeRoomSlot, ...selected.slice(at)].slice(0, total);
}

// The hold's proof of one make-room hour (slot-reservation reserveSlot and extendReservation): the finder's own checks
// for that one hour, with this page's admit and placement rules built from the same helpers the offer used. `estimate`
// is the locked estimate row; `serviceProfile` may be null (an extend has none: the season and service-line rules,
// which only narrow who may be offered, were proven when the hold was reserved). Resolves { shiftMin, moves } or
// { reason }; never throws.
async function verifyMakeRoomOffer({ conn, estimate, serviceProfile = null, prospectiveService = null, serviceMix = null, estimateZone = null, coords, date, windowStart, techId, durationMinutes, candidateExpectedMinutes }) {
  try {
    if (!coords) return { reason: 'no_pin' };
    const startMin = timeToMinutes(windowStart);
    const lineRanking = serviceProfile ? await lineOfferRankingFor(serviceProfile, estimate, conn) : null;
    const routeDaySlug = await resolveZoneRouteDaySlug({ lat: coords.lat, lng: coords.lng, estimateZone, conn });
    const opts = { ...DEFAULT_OPTS, includeWeekends: true, timeOfDay: 'any', minimumLeadMinutes: selfServeNoticeMinutes() };
    return await require('./scheduling/booking-make-room').verifyMakeRoomHour({
      conn, date, startMin, techId, durationMinutes, point: coords, estimateId: estimate.id, candidateExpectedMinutes,
      prospectiveService: prospectiveService || prospectiveServiceFields(serviceProfile),
      capabilityRows: serviceMix ? capabilityRowsFor(serviceMix) : null,
      zoneSlug: routeDaySlug,
      // The offer was signed for this exact hour, so the request's own window and zone days were proven then.
      admit: makeRoomAdmit({ opts, serviceProfile: serviceProfile || {}, dateFrom: date, dateTo: date, funnelDays: null }),
      placement: makeRoomPlacement({ estimateZone, coords, serviceMix, candidateExpectedMinutes, estimateId: estimate.id, lineRanking, conn }),
    });
  } catch (err) {
    logger.warn(`[booking-make-room] hold proof failed: ${err.message}`);
    return { reason: 'error' };
  }
}

function startMakeRoomCheck(mode, args) {
  if (mode === 'off') return;
  try {
    Promise.resolve(require('./scheduling/booking-make-room').startBackgroundCheck({ ...args, mode, surface: 'estimate' })).catch(() => {});
  } catch (err) {
    logger.warn(`[booking-make-room] check not started: ${err.message}`);
  }
}

// Full chronological list of open slots for the estimate calendar grid (every
// open day and hour in the window, plus any make-room offer). `primary` and
// `expander` stay curated for the "Our best times" strip and legacy consumers.
function buildCalendarSlots(pool, makeRoomSlot = null) {
  const combined = makeRoomSlot ? [...(pool || []), makeRoomSlot] : [...(pool || [])];
  return dedupeSlots(combined).sort(compareCustomerFacingSlots);
}

// Gate/policy dimensions included in the offer cache key so live flips never
// serve stale offers built under different capacity/ranking/hold/make-room rules.
function cachePolicyDimensions(makeRoomOffer, userOpts) {
  const mode = capacityEnabled()
    ? 'capacity_v2'
    : (featureGates.schedulingPlanMinutesOnly?.() ? 'plan_minutes' : 'legacy_capacity');
  const dims = [
    mode,
    featureGates.multiTechConfirmLive?.() ? 'multi_tech:on' : 'multi_tech:off',
    isEnabled('geoSlotRanking') ? 'geo_rank:on' : 'geo_rank:off',
    featureGates.visitHoldLive?.() ? 'visit_hold:on' : 'visit_hold:off',
  ];
  if (capacityEnabled()) dims.push(`grace:${selfServeArrivalGraceMinutes()}`);
  else {
    const gapGrace = travelGapArrivalGraceMinutes();
    if (gapGrace > 0) dims.push(`gap_grace:${gapGrace}`);
  }
  if (makeRoomOffer) {
    dims.push(
      featureGates.makeRoomEmptyHourLive?.() ? 'mr_empty:on' : 'mr_empty:off',
      featureGates.makeRoomLaterDaysLive?.() ? 'mr_later:on' : 'mr_later:off',
    );
  }
  return [...dims, ...routeOfferDimensions(userOpts)];
}

function canStoreInWrapperCache({ funnelDays, skipResultCache, bypassCache, routeDayPolicyKey, cacheGenerationAtStart }) {
  return funnelDays == null && !skipResultCache && !bypassCache && routeDayPolicyKey != null
    && wrapperCacheGeneration === cacheGenerationAtStart;
}

// ---------- main ----------

async function getAvailableSlots(estimateId, userOpts = {}) {
  const cacheGenerationAtStart = wrapperCacheGeneration;
  // Self-serve notice window (owner ruling 2026-09-23) is the live default
  // lead — read at call time so a SELF_SERVE_NOTICE_HOURS flip needs no
  // redeploy — overridable by an explicit userOpts.minimumLeadMinutes
  // (tests, internal callers) via the spread order below.
  const opts = { ...DEFAULT_OPTS, minimumLeadMinutes: selfServeNoticeMinutes(), ...userOpts };

  // One booking_config read (lunch interval + day-end override, 60s TTL) for
  // every synchronous lunch/day-end check this call makes below — see
  // scheduling/customer-windows.js (Codex r1 P2s on #4663).
  await refreshCustomerBookingWindowConfig();

  const estimate = await db('estimates').where({ id: estimateId }).first();
  if (!estimate) {
    throw Object.assign(new Error('estimate not found'), { code: 'ESTIMATE_NOT_FOUND' });
  }
  if (BLOCKED_STATES_FOR_SLOTS.has(estimate.status)) {
    throw Object.assign(new Error(`cannot load slots for estimate in state '${estimate.status}'`), { code: 'ESTIMATE_TERMINAL' });
  }
  if (estimate.expires_at && new Date(estimate.expires_at) < new Date()) {
    throw Object.assign(new Error('estimate has expired'), { code: 'ESTIMATE_EXPIRED' });
  }
  Object.assign(opts, require('./same-day-fee').sameDayFeeDates(estimate, userOpts.serviceMode, opts));
  const serviceProfile = await resolveCatalogSlotProfile(estimate, userOpts);
  // LIVE line map: null with the gate off or shadow (no query), or no technician set for the held visit's line(s).
  const lineRanking = await lineOfferRankingFor(serviceProfile, estimate);
  const publicServiceProfile = {
    ...serviceProfile,
    services: serviceProfile.services.map((service) => {
      const publicService = { ...service };
      delete publicService.engineKey;
      delete publicService.catalogServiceKey;
      delete publicService.resolvedServiceKey;
      delete publicService.addOnPrice;
      delete publicService.addOnKey;
      delete publicService.areaSqFt;
      delete publicService.tierSqFt;
      delete publicService.grassType;
      return publicService;
    }),
  };
  delete publicServiceProfile.reservationServiceMix;
  delete publicServiceProfile.propertySizing;

  // Cache check — keyed per (estimateId, hour bucket).
  cleanupCache(wrapperCache);
  // Zone route day policy (GATE_ZONE_ROUTE_DAYS + system_settings
  // schedule_zone_route_days) versioned into the key, resolved BEFORE the
  // lookup: a gate flip or config edit (incl. the `{}` kill switch) must not
  // serve — or hide — offers built under the old detour cap for the TTL.
  // null = config unreadable this request: neither read nor write the cache.
  const routeDayPolicyKey = await zoneRouteDaysPolicyKey(db);
  const routeCheckMode = routeCheckModeFor(userOpts);
  // GATE_BOOKING_MAKE_ROOM on (hour mode): this list may carry one make-room hour; read at call time.
  const makeRoomMode = makeRoomModeFor(userOpts);
  const makeRoomOffer = makeRoomOffersOn(makeRoomMode);
  const moveInDate = await estimateMoveInDate(estimate);
  const outdoorHoldState = await loadEstimateOutdoorHolds(serviceProfile);
  const cacheKey = [
    estimateId,
    `move-in:${moveInDate || 'none'}`,
    `route-days:${routeDayPolicyKey}`,
    ...cachePolicyDimensions(makeRoomOffer, userOpts),
    // A flip of GATE_CUSTOMER_LAST_START_16 must not serve cached 17:00 offers.
    customerLastStart16Enabled() ? 'last_start_16' : 'last_start_17',
    // A flip of GATE_ESTIMATE_SLOT_ONE_PER_HOUR must not serve the other list shape.
    onePerHourOn() ? 'one_per_hour' : 'per_tech',
    // The RESOLVED bounds, not just the gate flag (Codex push-audit P1 on
    // #4663): booking_config's lunch interval / day-end override refreshes
    // on its own 60s TTL (customer-windows.js), independent of this 5-min
    // offer cache — an owner narrowing either mid-window must not keep
    // serving offers the reservation validation (which re-reads current
    // config) would then reject.
    `${currentLunchInterval().startMinutes}-${currentLunchInterval().endMinutes}`,
    currentDayEndMinutes(),
    cacheHour(),
    opts.windowDays,
    opts.maxResults,
    opts.expanderMaxResults,
    opts.includeWeekends ? 'weekends' : 'weekdays',
    serviceProfile.serviceMode,
    serviceProfile.selectedFrequency || 'default',
    serviceProfile.mosquitoCadence || 'noaxis',
    serviceProfile.selectedFirstService || 'default_first',
    JSON.stringify(serviceProfile.services),
    serviceProfile.durationMinutes,
    `sizing:${serviceProfile.propertySizing ? JSON.stringify(serviceProfile.propertySizing) : 'none'}`,
    opts.minimumLeadMinutes,
    opts.dateFrom || 'auto',
    opts.dateTo || 'auto',
    opts.timeOfDay || 'any',
    // Address in the key: zone resolution (and with it the funnel and the
    // zone-capacity collision context) hangs off estimates.address, which
    // several writers rewrite (admin revise, customer-address fan-out) —
    // and this cache is per-process, so invalidation from the writing
    // process can't reach other instances. Keying on the address makes any
    // process recompute the moment it sees the new value; the residual
    // linked-customer-city edge (city changes while the estimate address
    // doesn't) stays TTL-bounded.
    String(estimate.address || '').trim().toLowerCase(),
    // Travel policy in the key: the gate and buffer are read at call time
    // by reserveSlot, while filterCollidingSlots ran when this entry was
    // built — a flip or buffer change must not serve now-prohibited slots
    // until TTL (GH codex #3803 r1 P1).
    travelGapEnabled() ? `travel-gap:${travelBufferMinutes()}` : 'travel-gap:off',
    // Route check mode (GATE_CUSTOMER_ROUTE_CHECK) in the key: an off / shadow / true
    // switch must not serve the other mode's list for the TTL. An entry built for a
    // caller that did not ask for the check (offer unset) is always 'off'.
    `route-check:${routeCheckMode}`,
    // A gate flip to live must not serve the other list for the TTL.
    ...(lineMapOfferLive() ? ['line-map:live'] : []),
    // A list with a make-room hour (mode on) is never served to a caller in another mode, or the other way round.
    ...(makeRoomOffer ? ['make-room:on'] : []),
    // A flip of GATE_TECH_SHIFT_HOURS must not serve the other list for the TTL: filterCollidingSlots drops a window
    // outside its technician's shift only while the gate is on. A change of the hours themselves is TTL-bounded.
    shiftHoursKey(),
    // Active outdoor rain-out holds (GATE_RAINOUT_BATCH_MOVER): saving or clearing a hold invalidates cached offers immediately.
    outdoorHoldState.key,
  ].join(':');
  // opts.bypassCache (explicit, off by default): a caller that must act on
  // the CURRENT calendar — the texting AI's send-time recheck of a quoted
  // time — recomputes instead of trusting a 5-minute entry that another
  // estimate's booking never invalidated, and never writes its own
  // (uncapped) result over the page's.
  const bypassCache = userOpts.bypassCache === true;
  // opts.paidCalls === false (explicit, off by default; the read-only daily check): no geocode and no Google road
  // estimate, and no make-room row written. Everything else answers as the page does.
  const paidCalls = userOpts.paidCalls !== false;
  // A ranked list is never cached: a map edit must show at once. Nor is a far-south list (the funnel's day set read;
  // see the write at the end), so the funnel and owner rule B per truck always read the current calendar.
  const cached = bypassCache || routeDayPolicyKey == null || lineRanking ? undefined : wrapperCache.get(cacheKey);
  if (cached && !serviceProfile.reservationServiceMix) {
    // The result was cached for 5 min but the bucket can straddle a lead-time
    // boundary — a slot bookable when cached (e.g. 13:00 at 10:59 ET) can be
    // inside the cutoff by the time it's served (11:01 ET). If re-applying the
    // lead-time filter would drop nothing, serve the cache as-is. If it would
    // drop a stale same-day window, the capped cache can't backfill the next
    // bookable window from the full pool, so invalidate and recompute below.
    const cachedLists = [cached.result.primary, cached.result.expander, cached.result.calendarSlots].map((list) => list || []);
    const [primary, expander, calendarSlots] = cachedLists.map((list) => filterPastSlotsForToday(list, { minimumLeadMinutes: opts.minimumLeadMinutes }));
    if (primary.length === cachedLists[0].length && expander.length === cachedLists[1].length && calendarSlots.length === cachedLists[2].length) {
      return { ...cached.result, metadata: { ...cached.result.metadata, cacheHit: true } };
    }
    wrapperCache.delete(cacheKey);
  }

  // Rain chips: kick off ONE bounded office-point outlook now so it overlaps
  // the slot computation below. Bounded + cached + fail-open inside the
  // service; the extra .catch is belt-and-braces — this decoration must never
  // break or delay a slot payload.
  const rainOutlookPromise = getDailyRainOutlookBounded(RAIN_OFFICE_POINT.lat, RAIN_OFFICE_POINT.lng).catch(() => null);

  // A caller-supplied explicit window (specific date or AI-parsed range)
  // overrides the rolling windowDays lookahead.
  let { dateFrom, dateTo } = (opts.dateFrom && opts.dateTo)
    ? { dateFrom: opts.dateFrom, dateTo: opts.dateTo }
    : etDateRange(opts.windowDays);
  // Seasonal selection: the DEFAULT rolling window opens at the season start
  // (bookable all winter — codex r10 P2) and always ENDS on the date that
  // gives it a full complement of in-season days, crossing the Nov–Jan gap
  // when the season's tail is shorter than the window (an Oct 31 start would
  // otherwise filter down to a single, usually lead-time-blocked day —
  // codex #3000 post-merge P2). Explicit/AI windows keep their requested
  // dates — an all-winter search legitimately returns nothing.
  if (!(opts.dateFrom && opts.dateTo) && seasonalSelectionProfile(serviceProfile)) {
    dateFrom = nextSeasonStartFrom(dateFrom);
    dateTo = seasonalWindowEnd(dateFrom, Number(opts.windowDays) || DEFAULT_OPTS.windowDays);
  }
  ({ dateFrom, dateTo } = moveInWindow({
    moveInDate, dateFrom, dateTo,
    explicit: !!(opts.dateFrom && opts.dateTo),
    seasonal: !!seasonalSelectionProfile(serviceProfile),
    windowDays: opts.windowDays,
  }));
  const TARGET_TOTAL = opts.maxResults + opts.expanderMaxResults;
  // Resolved once per (uncached) generation and threaded through every
  // filterCollidingSlots pass — reserveSlot resolves the same zone (same
  // shared helper) for its zone-capacity gate. Degrade to null on failure:
  // offering slots without the zone exclusion beats offering none.
  let estimateZone = null;
  let zoneResolutionFailed = false;
  try {
    estimateZone = await resolveEstimateZone(db, estimate);
  } catch (zoneErr) {
    zoneResolutionFailed = true;
    logger.warn(`[estimate-slots] zone resolution failed for estimate ${estimateId}: ${zoneErr.message}`);
  }
  // South-zone day funnel (GATE_SOUTH_ZONE_DAY_FUNNEL): for far-south zones,
  // restrict offers to days the calendar already has a live stop in the zone
  // — evaluated over THIS request's window, so a pinned single-date request
  // seeds that day instead of returning nothing. days null = funnel
  // inactive; the helper fails open on its own.
  const { days: funnelDays, techDays: funnelTechDays, failed: funnelLookupFailed } = await getZoneFunnelDays(db, { estimateZone, dateFrom, dateTo });
  // Owner rule B per truck (GATE_MULTI_TECH_CONFIRM, owner 2026-11-19): a truck on another truck's zone day is never
  // offered. Applied to each pool as it is built, before the page chooses among trucks (the one-per-hour collapse,
  // the line rule's home-first start, the seed day, the customer route check and its floor), so each of those choices
  // runs as with one truck over what is left. Fleet-wide, the very same array.
  const truckDays = (slots) => dropOtherTruckDays(slots, { days: funnelDays, techDays: funnelTechDays }, (s) => s?.techId);
  // Fail-open must stay REQUEST-scoped: when the gate is on and either the
  // zone resolution or the zone-stop lookup failed, this request may be
  // serving an unfunneled pool to a funnel-zone estimate — caching that
  // would extend one transient failure across the whole TTL. Gate off keeps
  // today's caching untouched.
  const skipResultCache = !!serviceProfile.reservationServiceMix || !!lineRanking
    || (isEnabled('southZoneDayFunnel') && (zoneResolutionFailed || funnelLookupFailed));
  const coords = await resolveEstimateCoords(estimate, { paidCalls });
  // Zone route days (GATE_ZONE_ROUTE_DAYS, owner ruling 2026-09-29): the
  // picker's find-time call lifts the detour cap on the zone's route day so
  // an empty Friday can be offered (and seeded by the funnel below). Zone
  // comes from the estimate's coordinates first, its city-resolved
  // estimateZone as the fallback. Null with the gate off (no db call).
  const routeDaySlug = coords
    ? await resolveZoneRouteDaySlug({ lat: coords.lat, lng: coords.lng, estimateZone, conn: db })
    : null;

  // If we can't resolve coords, degrade gracefully: return empty primary,
  // no route-proximity tags. Getting the customer on the calendar still
  // matters more than withholding slots because geocoding failed.
  // Straddling seasonal windows feed the generators per in-season segment
  // (see seasonalDateSegments) — single-range for everything else.
  const slotSegments = seasonalDateSegments(
    dateFrom, dateTo, seasonalSelectionProfile(serviceProfile),
  );
  if (!coords) {
    // Same stop-date suppression as the coords path below (Codex r1 P2):
    // a geocoding failure must not be the one case where the hourly ASAP
    // windows still fill a date that has a committed stop.
    const [asapLists, stopDates] = await Promise.all([
      Promise.all(slotSegments.map(([segFrom, segTo]) => buildAsapCapacitySlots({
        dateFrom: segFrom,
        dateTo: segTo,
        durationMinutes: serviceProfile.durationMinutes,
        includeWeekends: opts.includeWeekends,
        minimumLeadMinutes: opts.minimumLeadMinutes,
      }))),
      stopDatesInRange(dateFrom, dateTo, estimateId),
    ]);
    const asapRaw = applyLineOfferRule(truckDays(asapLists.flat().filter((s) => !dateHasStop(stopDates, s))), lineRanking);
    const asap = await applyEstimateOutdoorHolds(
      await filterCollidingSlots(asapRaw, { dateFrom, dateTo, estimateZone, coords, serviceMix: serviceProfile.reservationServiceMix, ownEstimateId: estimateId }),
      { serviceProfile, holds: outdoorHoldState.applicableHolds, todayEt: outdoorHoldState.todayEt },
    );
    const filtered = applyOnePerHour(applyLineOfferRule(dedupeSlots(asap), lineRanking, { sameStart: true })).sort(compareCustomerFacingSlots);
    const bookable = filterSeasonalSlots(
      filterPastSlotsForToday(filtered, { minimumLeadMinutes: opts.minimumLeadMinutes }),
      serviceProfile,
    );
    // Funnel AFTER the timeOfDay preference (a seed day must be chosen from
    // days that can actually satisfy the request — seeding a morning-only
    // day for an afternoon search would return nothing while another day
    // qualifies) and BEFORE firstDayAvailability, so the scarcity badge
    // counts only days the customer can see. No route data on this path, so
    // a seed falls back to the soonest day.
    const { slots: funneledBookable, funnel } = applyZoneDayFunnel(
      filterTimeOfDay(bookable, opts.timeOfDay), funnelDays,
    );
    const selected = selectCustomerFacingSlots(funneledBookable, TARGET_TOTAL);
    const { primary, expander } = splitSlotResults(selected, opts.maxResults, opts.expanderMaxResults);
    const calendarPool = buildCalendarSlots(funneledBookable);
    const rainOutlook = rainOutlookPromise ? await rainOutlookPromise : null;
    stampSlotRainChances(primary, rainOutlook);
    stampSlotRainChances(expander, rainOutlook);
    stampSlotRainChances(calendarPool, rainOutlook);
    const signedLists = signEstimateOfferLists({ primary, expander, calendarPool }, estimateId);
    const fallback = {
      ...signedLists,
      nearby: [...primary, ...expander].some((s) => s.routeOptimal),
      metadata: {
        // Deliberately no estimateAddress / estimateCoords / coordsSource:
        // this payload feeds the PUBLIC token-gated slot picker, which reads
        // none of them — echoing exact lat/lng back out is a location leak.
        // Admin diagnostics use getSlotDebug, which carries coords itself.
        // Funnel active → count the (time-filtered) days the customer can
        // see; inactive → the full bookable pool, exactly as before.
        firstDayAvailability: firstDayAvailability(funnel ? funneledBookable : bookable),
        dateFrom,
        dateTo,
        windowDays: opts.windowDays,
        proximityDriveMinutes: opts.proximityDriveMinutes,
        includeWeekends: opts.includeWeekends,
        minimumLeadMinutes: opts.minimumLeadMinutes,
        serviceProfile: publicServiceProfile,
        generatedAt: new Date().toISOString(),
        cacheHit: false,
        ...(funnel ? { zoneDayFunnel: funnel } : {}),
      },
    };
    return fallback;
  }

  // This estimate's own catalog expected-service minutes (owner ruling
  // 2026-09-23) — resolved once, shared by find-time's own geometry
  // (`packEnds` below) and filterCollidingSlots' offer/commit-parity check.
  // Not gated on the coords branch specifically: independent of location.
  // Summed across EVERY service in the profile (each clamped to its own
  // duration), never services[0] alone against the whole combined window
  // (push-audit P1) — the same rule slot-reservation applies at commit.
  const candidateExpectedMinutes = travelGapEnabled()
    ? await expectedMinutesForServices(db, serviceProfile.services, serviceProfile.durationMinutes, {
      newVisit: true,
      propertySizing: serviceProfile.propertySizing,
    })
    : serviceProfile.durationMinutes;

  // Pull a generous topN so we can split customer-facing slots post-hoc
  // without a second call. find-time sorts by score (detour + day penalty)
  // ascending, so this includes far more candidates than we'll surface.
  // The route check and the driven-route offers below judge the same technician-days: each day is read once for this list
  // (scheduling/route-days.js), and for an offer list the reads start now, beside the search.
  const routeDays = require('./scheduling/route-days').createRouteDays({ conn: db, start: routeOfferDimensions(userOpts).length > 0, dateFrom, dateTo });
  const [rawLists, asapLists, stopDates] = await Promise.all([
    Promise.all(slotSegments.map(([segFrom, segTo]) => findAvailableSlots({
      lat: coords.lat,
      lng: coords.lng,
      zoneSlug: routeDaySlug,
      durationMinutes: serviceProfile.durationMinutes,
      serviceType: serviceProfile.services.map(service => service.label || service.service).join(' '),
      serviceTypes: serviceProfile.services.map(service => service.label || service.service),
      capacityPlacement: true,
      // This estimate's own uncommitted hold must not occupy the route it is
      // asking about (codex r16 P1) — the non-capacity collision query
      // already excludes it; capacity generation needs the same.
      excludeEstimateId: estimateId,
      // Travel gap (GATE_SLOT_TRAVEL_GAP): customer-facing turnaround buffer.
      bufferMinutes: customerFacingBufferMinutes(),
      // Packed-ends (customer-facing lane, owner bug report 2026-09-23):
      // both ends of a real route gap instead of one earliest-only
      // candidate — see find-time.js's packEnds option.
      packEnds: true,
      // Self-serve arrival grace (owner ruling 2026-09-28) — the estimate
      // picker is the ONLY caller that opts in (guard-tested); its commit
      // path (slot-reservation.js reserveSlot/commitReservation) has no
      // pre-verify strict travel probe under capacity, unlike /book and the
      // rebooker, so a grace-kept slot here is actually committable.
      arrivalGrace: true,
      // The resolved whole-visit credit (above) — find-time must not
      // re-derive it from one service key.
      expectedMinutes: candidateExpectedMinutes,
      isNewVisit: true,
      propertySizing: serviceProfile.propertySizing || null,
      // false = the conservative drive model, none of the Google allowance (find-time travelAllowance).
      providerTravel: paidCalls,
      // Customer-facing day close (scheduling/customer-windows.js) — find-time's
      // own DAY_END_HOUR default (17) stays untouched for staff/optimizer
      // callers that don't pass this. currentDayEndMinutes() honors a
      // preserved booking_config.day_end override (Codex r1 P2 on #4663).
      dayEndHour: currentDayEndMinutes() / 60,
      // Capacity mode's shared shift starts at 08:00 for every caller; this
      // is the public estimate picker, which only ever offers the documented
      // customer grid (09:00-17:00, docs/public-route-contracts.md) — never
      // an 08:00 start (Codex r3 P0 on #4663).
      customerFacing: true,
      dateFrom: segFrom,
      dateTo: segTo,
      topN: Number.MAX_SAFE_INTEGER,
      includeWeekends: opts.includeWeekends,
    }))),
    capacityEnabled() ? Promise.resolve([]) : Promise.all(slotSegments.map(([segFrom, segTo]) => buildAsapCapacitySlots({
      dateFrom: segFrom,
      dateTo: segTo,
      durationMinutes: serviceProfile.durationMinutes,
      includeWeekends: opts.includeWeekends,
      minimumLeadMinutes: opts.minimumLeadMinutes,
    }))),
    stopDatesInRange(dateFrom, dateTo, estimateId),
  ]);
  const raw = { slots: rawLists.flatMap((r) => r?.slots || []) };
  // A date with a committed stop offers ONLY the packed find-time ends — a
  // synthetic hourly ASAP window there is the exact hole-maker the bug
  // report describes (owner ruling 2026-09-23). An empty date is untouched.
  const asapRaw = applyLineOfferRule(truckDays(asapLists.flat().filter((s) => !dateHasStop(stopDates, s))), lineRanking);

  const classifiedRaw = applyLineOfferRule(truckDays((raw?.slots || [])
    .map((s) => classifySlot(s, opts.proximityDriveMinutes, serviceProfile.durationMinutes))), lineRanking);
  // Drop candidates whose rounded display window collides with a real
  // existing booking on the same tech/date — see filterCollidingSlots.
  // Apply technician-scoped outdoor weather holds BEFORE dedupe/applyOnePerHour
  // so pausing one truck never hides another truck's open slot at the same start.
  const holdOpts = { serviceProfile, holds: outdoorHoldState.applicableHolds, todayEt: outdoorHoldState.todayEt };
  const reads = new Map();
  const keepPlaceable = async (slots) => applyEstimateOutdoorHolds(
    await filterCollidingSlots(slots, { dateFrom, dateTo, estimateZone, coords, serviceMix: serviceProfile.reservationServiceMix, candidateExpectedMinutes, ownEstimateId: estimateId, reads }),
    holdOpts,
  );

  // Target: always show the soonest upcoming customer-facing windows first,
  // even when those windows are not route-optimal. Route-optimality remains
  // a per-slot badge/copy signal, not a reason to bury sooner dates.
  const [classified, asap] = await Promise.all([keepPlaceable(classifiedRaw), keepPlaceable(asapRaw)]);
  // LIVE line map: with a ranked list, the home-first choice at one start and the
  // one-per-hour collapse wait for the customer route check below, so a home slot that
  // check rejects leaves the gap technician's slot at that start. No ranking: today's
  // order (collapse first; applyLineOfferRule with no ranking returns its input).
  const collapseStarts = (slots) => applyOnePerHour(applyLineOfferRule(slots, lineRanking, { sameStart: true }));
  const mergedPool = dedupeSlots([...asap, ...classified]);
  const deferCollapse = shouldDeferCollapse(lineRanking, mergedPool);
  const sortedPool = (deferCollapse ? mergedPool : collapseStarts(mergedPool)).sort(compareCustomerFacingSlots);
  // Preserve the collision-checked windows while choosing the displayed options.
  const bookable = filterSeasonalSlots(
    filterPastSlotsForToday(sortedPool, { minimumLeadMinutes: opts.minimumLeadMinutes }),
    serviceProfile,
  );
  // Funnel AFTER the timeOfDay preference (a seed day must come from days
  // that can satisfy the request — a morning-only seed day for an afternoon
  // search would return nothing while another day qualifies) and BEFORE
  // firstDayAvailability (the scarcity badge must count visible days). Seed
  // preference follows find-time's score order — classifiedRaw preserves it
  // per segment — so an empty-zone window seeds the cheapest-detour day,
  // not just the soonest.
  // Ranked over route candidates that SURVIVE every customer-facing filter
  // — collision, requested daypart, lead time, season — in find-time's
  // preserved score order (filter() keeps it). A best-scored window that
  // collided, falls outside the daypart, or has entered today's lead
  // cutoff must not rank its date: a later ASAP window can keep that date
  // in the pool, and the funnel would seed it on a detour score belonging
  // to an unavailable window (codex #3473 r2+r3 P2s).
  const seedRankedRoute = filterSeasonalSlots(
    filterPastSlotsForToday(filterTimeOfDay(classified, opts.timeOfDay), { minimumLeadMinutes: opts.minimumLeadMinutes }),
    serviceProfile,
  );
  let preferredSeedDates = [];
  for (const s of seedRankedRoute) {
    if (s?.date && !preferredSeedDates.includes(s.date)) preferredSeedDates.push(s.date);
  }
  // The zone's route day seeds first (GATE_ZONE_ROUTE_DAYS) — an empty
  // Friday's detour score is the whole HQ round trip, so score order alone
  // would rank it behind any other far day. Same-request config read, only
  // when the gate resolved a route-day zone.
  if (routeDaySlug) {
    preferredSeedDates = preferRouteDayDates(preferredSeedDates, {
      zoneSlug: routeDaySlug, config: await readZoneRouteDays(db),
    });
  }
  const allBookable = filterTimeOfDay(bookable, opts.timeOfDay).sort(compareCustomerFacingSlots);
  const { slots: initialFunneled, funnel: initialFunnel } = applyZoneDayFunnel(allBookable, funnelDays, { preferredSeedDates });
  // GATE_CUSTOMER_ROUTE_CHECK: drop only a start that would make another customer late,
  // over the final eligible pool (every filter above has run). Inside this uncached
  // builder, so a wrapper cache hit neither recomputes nor logs.
  const { routeChecked: clockChecked, funneledEligible, funnel } = await routeCheckWithFunnelFallback({ allBookable, funnelDays, preferredSeedDates, funneledEligible: initialFunneled, funnel: initialFunnel, checkOpts: { coords, estimateId, durationMinutes: serviceProfile.durationMinutes, mode: routeCheckMode, serviceProfile, routeDays } });
  // Post-visit forecast rain demotion only (24 h after lawn; 2-3 h other outdoor; never hides for prior rain).
  const rainPlanFor = startSlotRainPlan(clockChecked, { profile: serviceProfile, services: appointmentServicesFor(serviceProfile), point: coords, db });
  const requestArgs = {
    estimateId, coords, durationMinutes: serviceProfile.durationMinutes, candidateExpectedMinutes,
    prospectiveService: prospectiveServiceFields(serviceProfile),
    dateFrom, dateTo,
    // The page's capability rule (filterCollidingSlots) for the technician whose stop would move or share its hour.
    capabilityRows: serviceProfile.reservationServiceMix ? capabilityRowsFor(serviceProfile.reservationServiceMix) : null,
    // The zone the page passes find-time, for the self-serve drive cap's route-day lift.
    zoneSlug: routeDaySlug,
    admit: makeRoomAdmit({ opts, serviceProfile, dateFrom, dateTo, funnelDays, funnelTechDays, funnel, outdoorHolds: outdoorHoldState.applicableHolds }),
  };
  // GATE_BOOKING_ROUTE_OFFERS (offer lists only): the hours the driven route allows join the pool and the far-costlier
  // hours of a day leave it. The very same array comes back when nothing changes.
  const routeChecked = await routeOfferPool(clockChecked, userOpts, { ...requestArgs, estimateZone, serviceMix: serviceProfile.reservationServiceMix, lineRanking, routeDays });
  // GATE_BOOKING_MAKE_ROOM: the taken hours this customer could have, measured against this same final pool.
  const makeRoomArgs = {
    ...requestArgs, pool: routeChecked,
    placement: makeRoomPlacement({ estimateZone, coords, serviceMix: serviceProfile.reservationServiceMix, candidateExpectedMinutes, estimateId, lineRanking, reads }),
  };
  // Mode on: the earliest passing make-room hour joins the list below (the free list when none does). Shadow, and
  // capacity mode, keep the background check and never change the list.
  let makeRoomSlot = null;
  if (makeRoomOffer) makeRoomSlot = await makeRoomOfferSlot(makeRoomArgs, { durationMinutes: serviceProfile.durationMinutes });
  else startMakeRoomCheck(makeRoomMode, makeRoomArgs);
  // The scarcity count below reads `bookable` when no funnel is active: leave out what the check removed.
  let countedBookable = bookable;
  if (routeChecked !== funneledEligible) {
    const checked = new Set([...funneledEligible, ...routeChecked]);
    countedBookable = [...bookable.filter((slot) => !checked.has(slot)), ...routeChecked].sort(compareCustomerFacingSlots);
  }
  // LIVE line map or graced candidates: run the one-per-hour collapse AFTER
  // routeCheckedPool so an uncertified graced tech never hides a valid alternate tech.
  const funneledBookable = deferCollapse ? collapseStarts(routeChecked) : routeChecked;
  if (deferCollapse) countedBookable = collapseStarts(countedBookable);
  // Route-first ordering only on the coords path — the no-coords fallback
  // above has no detour data, so its ordering is unchanged either way.
  const { rainTierOf } = await rainPlanFor([...funneledBookable, makeRoomSlot]);
  const selected = selectCustomerFacingSlots(funneledBookable, TARGET_TOTAL, {
    routeFirst: isEnabled('geoSlotRanking'),
    rainTierOf,
  });
  // The make-room hour on a day before every free slot is the soonest card: first, ahead of the free list's own pinned
  // and spread order (unless confirmed forecast-wet while dry slots exist). The free list is selected, counted and badged
  // as without it; the last card makes room. A make-room hour on a later day (GATE_MAKE_ROOM_LATER_DAYS) is placed by withMakeRoomSlot.
  const shown = makeRoomSlot ? withMakeRoomSlot(selected, makeRoomSlot, { pool: routeChecked, total: TARGET_TOTAL, rainTierOf }) : selected;
  const { primary, expander } = splitSlotResults(shown, opts.maxResults, opts.expanderMaxResults);
  const calendarPool = buildCalendarSlots(funneledBookable, makeRoomSlot);

  // Stamp rain BEFORE signing/caching (see stampSlotRainChances) so the
  // wrapper cache serves the decorated slots for its whole 5-min TTL.
  const rainOutlook = rainOutlookPromise ? await rainOutlookPromise : null;
  stampSlotRainChances(primary, rainOutlook);
  stampSlotRainChances(expander, rainOutlook);
  stampSlotRainChances(calendarPool, rainOutlook);

  const signedLists = signEstimateOfferLists({ primary, expander, calendarPool }, estimateId);
  const result = {
    // Signed at the edge; the 5-min wrapper cache stores the SIGNED result,
    // well inside the offer TTL (see slot-offer-token.js).
    ...signedLists,
    nearby: [...primary, ...expander].some((s) => s.routeOptimal),
    metadata: {
      // Deliberately no estimateAddress / estimateCoords / coordsSource:
      // this payload feeds the PUBLIC token-gated slot picker, which reads
      // none of them — echoing exact lat/lng back out is a location leak.
      // Admin diagnostics use getSlotDebug, which carries coords itself.
      // Funnel active → count the (time-filtered) days the customer can
      // see; inactive → the full bookable pool, exactly as before.
      firstDayAvailability: firstDayAvailabilityForLead(funnel ? funneledBookable : countedBookable, rainTierOf),
      dateFrom,
      dateTo,
      windowDays: opts.windowDays,
      proximityDriveMinutes: opts.proximityDriveMinutes,
      includeWeekends: opts.includeWeekends,
      minimumLeadMinutes: opts.minimumLeadMinutes,
      serviceProfile: publicServiceProfile,
      generatedAt: new Date().toISOString(),
      cacheHit: false,
      ...(funnel ? { zoneDayFunnel: funnel } : {}),
      // TODO: PR B's accept-handler invalidates this cache on every new
      // scheduled_services insert. For now, the 5-min TTL is the only
      // staleness guard.
    },
  };

  // Never cache a funnel-ACTIVE result: the funnel's day set changes with
  // EVERY zone-stop mutation (create/cancel/reschedule/hold-expiry on ANY
  // estimate in the zone), and reserveSlot only invalidates the booking
  // estimate's own entries — a cached cluster/seed day could steer other
  // estimates to yesterday's answer for the whole TTL. Keyed off funnelDays,
  // not the result descriptor: an empty funneled pool returns funnel:null
  // but must not be cached either, or a cancellation that opens a
  // cluster-day slot stays invisible until TTL expiry. Funneled-zone
  // estimates are a small slice of traffic; recomputing beats versioning
  // the cache by schedule state. Non-funneled results keep today's caching.
  if (canStoreInWrapperCache({ funnelDays, skipResultCache, bypassCache, routeDayPolicyKey, cacheGenerationAtStart })) {
    wrapperCache.set(cacheKey, { result, expiresAt: Date.now() + WRAPPER_TTL_MS });
  }
  return result;
}

// ---------- Waves AI date/time search ----------

// Natural-language slot search for the estimate page. Parses the customer's
// free-text "when" into a date window + time-of-day, then returns the matching
// open slots (same primary/expander shape SlotPicker already renders) plus a
// short recap line and a `nearby` flag for the soft route-density message.
async function findEstimateSlots(estimateId, userOpts = {}) {
  const { parseWhen, summarizeWindow } = require('./scheduling/parse-when');
  const query = String(userOpts.query || '').trim();

  // Seasonal selections may search across the winter gap ("February") even
  // when the standard 90-day horizon ends before the season opens.
  let maxDaysOut = MAX_SLOT_HORIZON_DAYS;
  try {
    const estimateRow = await db('estimates').where({ id: estimateId }).first();
    if (estimateRow && seasonalSelectionProfile(resolveEstimateSlotProfile(estimateRow, {
      serviceMode: userOpts.serviceMode,
      selectedFrequency: userOpts.selectedFrequency,
      serviceCadences: userOpts.serviceCadences,
      firstVisitService: userOpts.firstVisitService,
    }))) {
      maxDaysOut = seasonalMaxHorizonDays();
    }
  } catch { /* fall back to the standard horizon */ }

  const when = await parseWhen(query, {
    now: new Date(),
    minDaysOut: 0,
    maxDaysOut,
    defaultWindowDays: DEFAULT_OPTS.windowDays,
  });

  const result = await getAvailableSlots(estimateId, {
    serviceMode: userOpts.serviceMode,
    selectedFrequency: userOpts.selectedFrequency,
    serviceCadences: userOpts.serviceCadences,
    firstVisitService: userOpts.firstVisitService,
    dateFrom: when.dateFrom,
    dateTo: when.dateTo,
    timeOfDay: when.timeOfDay,
    offer: userOpts.offer === true,
    // Widen the result set for a search — the window may span several days.
    maxResults: 8,
    expanderMaxResults: 4,
  });

  const primary = result.primary || [];
  const expander = result.expander || [];
  const calendarSlots = result.calendarSlots || [];
  const allFound = calendarSlots.length ? calendarSlots : [...primary, ...expander];
  const nearby = allFound.some((s) => s.routeOptimal);
  return {
    summary: summarizeWindow(when, { count: allFound.length, nearby }),
    understood: when.understood,
    window: { date_from: when.dateFrom, date_to: when.dateTo },
    time_of_day: when.timeOfDay,
    nearby,
    primary,
    expander,
    calendarSlots,
  };
}

// ---------- admin debug variant ----------

async function getSlotDebug(estimateId, userOpts = {}) {
  // Same live-notice default as getAvailableSlots — the admin debug view
  // must reflect the lead a customer actually sees, not the old constant.
  const opts = { ...DEFAULT_OPTS, minimumLeadMinutes: selfServeNoticeMinutes(), ...userOpts };
  // Mirrors the live path's config read so this debug surface's dayEndHour
  // reflects what the customer is actually offered (Codex r1 P2 on #4663).
  await refreshCustomerBookingWindowConfig();
  const estimate = await db('estimates').where({ id: estimateId }).first();
  if (!estimate) {
    const err = new Error('estimate not found');
    err.code = 'ESTIMATE_NOT_FOUND';
    throw err;
  }

  const startedAt = Date.now();
  const geocodeBefore = geocodeCache.size;
  const serviceProfile = await resolveCatalogSlotProfile(estimate, userOpts);
  const coords = await resolveEstimateCoords(estimate);
  const geocodeAfter = geocodeCache.size;

  if (!coords) {
    return {
      estimate: { id: estimate.id, token: estimate.token, status: estimate.status, address: estimate.address },
      error: 'could not resolve estimate coordinates',
      computeTimeMs: Date.now() - startedAt,
    };
  }

  // Same first bookable day as the live path (moveInWindow): a new-home estimate's move-in date, or a plan
  // offer's first visit date. Without it this view lists slots before the first day the customer can book.
  const { dateFrom, dateTo } = moveInWindow({
    moveInDate: await estimateMoveInDate(estimate),
    ...etDateRange(opts.windowDays),
    explicit: false,
    seasonal: !!seasonalSelectionProfile(serviceProfile),
    windowDays: opts.windowDays,
  });

  // Same zone-route-day lift as the live path (GATE_ZONE_ROUTE_DAYS), from
  // coordinates only — this debug view has no resolved estimateZone.
  const routeDaySlug = await resolveZoneRouteDaySlug({ lat: coords.lat, lng: coords.lng, conn: db });

  const raw = await findAvailableSlots({
    lat: coords.lat,
    lng: coords.lng,
    zoneSlug: routeDaySlug,
    durationMinutes: serviceProfile.durationMinutes,
    serviceTypes: serviceProfile.services.map(service => service.label || service.service),
    capacityPlacement: true,
    // Same own-hold exclusion as the live path, so the debug surface
    // reflects what the customer is actually offered (codex r16 P1).
    excludeEstimateId: estimateId,
    bufferMinutes: customerFacingBufferMinutes(),
    packEnds: true,
    // Same grace opt-in as the live path — this debug view must show what
    // the customer is actually offered (owner ruling 2026-09-28).
    arrivalGrace: true,
    serviceKey: serviceProfile.services[0]?.catalogServiceKey || serviceProfile.services[0]?.engineKey || null,
    // Same customer-facing day close as the live path (see above).
    dayEndHour: currentDayEndMinutes() / 60,
    // Same customer-grid restriction as the live path — this admin debug
    // view exists to mirror exactly what the customer is offered, so it must
    // never show an 08:00 candidate the live path would never surface
    // (Codex r3 P0 on #4663).
    customerFacing: true,
    dateFrom,
    dateTo,
    topN: 200, // broad — debug surface wants everything
    includeWeekends: opts.includeWeekends,
  });

  // getSlotDebug classifies find-time's raw output directly — it never runs
  // through filterCollidingSlots (the live path's slot-zone/occupancy pass,
  // which needs a real DB customer/estimate context this debug surface
  // doesn't build), so slotWindowFitsDay's admission check (customerFacing
  // above only restricts capacity mode's own generator, not a legacy-mode
  // raw candidate) never ran either. This debug view exists to mirror
  // exactly what the customer is offered (Codex r4 P2 on #4663).
  const classified = (raw?.slots || [])
    .map((s) => ({
      ...classifySlot(s, opts.proximityDriveMinutes, serviceProfile.durationMinutes),
      raw: {
        score: s.score,
        detour_minutes: s.detour_minutes,
        baseline_drive_minutes: s.baseline_drive_minutes,
        total_drive_minutes: s.total_drive_minutes,
        insertion: s.insertion,
        stops_that_day: s.stops_that_day,
      },
    }))
    .filter((c) => slotWindowFitsDay(c.windowStart, c.windowEnd));

  return {
    estimate: {
      id: estimate.id,
      token: estimate.token,
      status: estimate.status,
      address: estimate.address,
      customerId: estimate.customer_id,
    },
    coords,
    travelGap: { enabled: travelGapEnabled(), bufferMinutes: travelBufferMinutes() },
    window: { dateFrom, dateTo, durationMinutes: serviceProfile.durationMinutes },
    serviceProfile,
    proximityDriveMinutes: opts.proximityDriveMinutes,
    rawEvaluated: raw?.evaluated || 0,
    rawTotalFeasible: raw?.total_feasible || 0,
    routeOptimalCount: classified.filter((s) => s.routeOptimal).length,
    cacheSnapshot: {
      wrapperEntries: wrapperCache.size,
      geocodeEntries: geocodeAfter,
      geocodeMissedThisRequest: geocodeAfter > geocodeBefore ? 1 : 0,
    },
    computeTimeMs: Date.now() - startedAt,
    slots: classified,
  };
}

// Narrow cache invalidation for PR B's accept handler — one slot booking
// on estimate X means estimate X's cached slot list is stale, but nothing
// else is. Scans all cache entries and drops anything keyed to this
// estimate (across all hour buckets — the key shape is `${estimateId}:${hour}`).
function invalidateEstimate(estimateId) {
  if (!estimateId) return 0;
  wrapperCacheGeneration += 1;
  const prefix = `${estimateId}:`;
  let dropped = 0;
  for (const k of wrapperCache.keys()) {
    if (k.startsWith(prefix)) { wrapperCache.delete(k); dropped++; }
  }
  return dropped;
}

// Global flush — a schedule-wide fact changed (owner blackout added/removed),
// so EVERY estimate's cached slot list may now offer a wrong date. The cache
// is small (5-min TTL) and recomputes lazily; correctness beats warmth.
function invalidateAllEstimates() {
  wrapperCacheGeneration += 1;
  const dropped = wrapperCache.size;
  wrapperCache.clear();
  return dropped;
}

module.exports = {
  getAvailableSlots,
  findEstimateSlots,
  getSlotDebug,
  invalidateEstimate,
  invalidateAllEstimates,
  resolveEstimateSlotProfile,
  resolveCatalogSlotProfile,
  // The services one appointment performs: the rain ranking's and the fill list's (day-replan/fill-list.js) read.
  appointmentServicesFor,
  // The page's name for a set of services ("4x Pest Control + Lawn Care"): the fill list names the visit with it.
  formatServiceProfileLabel,
  // A new-home estimate's move-in date (no first visit before it): the page's and the fill list's read.
  estimateMoveInDate,
  // The offer/commit collision guard.
  filterCollidingSlots,
  // Shared with slot-reservation so holds can be geo-stamped as route anchors.
  resolveEstimateCoords,
  // The hold's proof of one make-room hour (GATE_BOOKING_MAKE_ROOM on): slot-reservation reserveSlot / extendReservation.
  verifyMakeRoomOffer,
  seasonalSelectionProfile,
  inMosquitoSeason,
  nextSeasonStartFrom,
  seasonalWindowEnd,
  seasonalDateSegments,
  seasonalMaxHorizonDays,
  // Business bounds shared with slot-reservation's server-side validation
  // and the public route's windowDays clamp.
  SLOT_DAY_START_MINUTES,
  SLOT_DAY_END_MINUTES,
  MAX_SLOT_HORIZON_DAYS,
  // Exposed for tests — don't rely on them in app code.
  _internals: {
    moveInWindow,
    oneTimeProfileServices,
    filterSeasonalSlots,
    parseAnchorTime,
    pickNearbyAnchor,
    classifySlot,
    buildAsapCapacitySlots,
    buildAsapCapacitySlotsForTechs,
    dedupeSlots,
    collapseSameStartSlots,
    earliestBookableMinuteForDate,
    enumerateETDateStrings,
    etDateRange,
    filterPastSlotsForToday,
    splitSlotResults,
    selectCustomerFacingSlots,
    firstDayAvailabilityForLead,
    appointmentServicesFor,
    diversifyByDay,
    compareCustomerFacingSlots,
    resolveEstimateSlotProfile,
    addMinutesToHHMM,
    routeCheckWithFunnelFallback,
    slotWindowFitsDay,
    signCustomerFacingSlots,
    filterCollidingSlots,
    applyLineOfferRule,
    lineOfferRankingFor,
    heldVisitLines,
    clearCaches() { wrapperCacheGeneration += 1; wrapperCache.clear(); geocodeCache.clear(); require('./scheduling/expected-service-minutes').clearExpectedServiceMinutesCache(); },
    stopDatesInRange,
    prospectiveServiceFields,
    makeRoomAdmit,
    makeRoomPlacement,
    makeRoomOfferSlot,
    withMakeRoomSlot,
  },
};
