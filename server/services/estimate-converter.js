/**
 * Estimate Auto-Converter — when an estimate is accepted, automatically:
 *   1. Set customer pipeline_stage to 'active_customer'
 *   2. Determine WaveGuard tier from selected services count
 *   3. Calculate monthly_rate from estimate data
 *   4. Create scheduled_services for recurring services
 *   5. Log the conversion in activity_log
 */

const db = require('../models/db');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { isMistingSystemIdentity, mistingInstallInvoiceLines } = require('../utils/mosquito-misting-system');
const { ANNUAL_PREPAY_COVERAGE_LINE_KIND } = require('../utils/annual-prepay-line-kinds');
const logger = require('./logger');
const { isAssignable } = require('./technician-eligibility');
const VisitCapacity = require('./combined-visit-capacity');
const { serviceDurationMinutes } = require('./service-library');
const AvailabilityEngine = require('./availability');
const { paidEstimateVisitsQuery } = require('./assessment-booking');
const { WAVEGUARD, ANNUAL_PREPAY_DISCOUNT_PCT, LAWN_PRICING_V2, areaAddOnConfig } = require('./pricing-engine/constants');
const { estimateLawnFloorArmed, lawnRowsShowFloorEnforcement } = require('./estimate-floor-signal-replay');
// Canonical service-key tier membership (aliased: this module's local
// serviceCountsTowardWaveGuardTier is the svc-shaped, line-flag-aware form).
const { serviceCountsTowardWaveGuardTier: serviceKeyCountsTowardTier } = require('./pricing-engine/discount-engine');
const {
  billingIntervalMonthsForFrequencyKey,
  customerPreservesMonthlyMembership,
  inferFrequencyKeyFromEstimateData,
  normalizeFrequencyKey,
  perApplicationChargeAmount,
  resolveBillingCadence,
} = require('./billing-cadence');
const AccountMembershipEmail = require('./account-membership-email');
const AcceptEffects = require('./estimate-accept-effects');
const {
  sendNewRecurringWelcome,
  isNewRecurringSignupCandidate,
} = require('./new-recurring-welcome-sms');
const { etDateString } = require('../utils/datetime-et');
const { visitsPerYearForCadence, prepayCoverageCadenceForPattern } = require('./prepay-cadence');
const { FORMER_CUSTOMER_STAGES } = require('./customer-stages');
const { normalizeGrassType, GRASS_SOURCE } = require('./lawn-grass-context');
const { loadExistingQualifyingServiceKeys } = require('./waveguard-existing-services');
// Termite annual-plan sign-before-pay (slice 3a, owner ruling 2026-09-24):
// termiteAnnualPlanSelectionEnabled combines GATE_TERMITE_ANNUAL_PLAN with
// GATE_CANCEL_FLOW_V2 (the same single reader pricing-engine/estimate-engine
// and estimate-offer-version use to decide whether a FRESH quote can even
// price the plan), and selectedTermiteAnnualPlanRows reads the accepted
// program off the estimate's own stored data. Both dark by default, so this
// import is inert everywhere the plan is not live.
const { termiteAnnualPlanSelectionEnabled, multiTechTextTimesLive } = require('../config/feature-gates');
const { selectedTermiteAnnualPlanRows } = require('./estimate-termite-program-rows');
// Codex P0: the LIVE gate alone is wrong for an already-DELIVERED annual
// offer — estimate-offer-version.js's own annualPlanPublicReplayBlocked
// treats a delivered offer as acceptable even after the gate flips off, so
// the converter must honor that same persisted evidence rather than
// re-deciding from the live gate alone (which would let a stale offer skip
// straight to money+term with no signature the moment the gate is
// disabled). annualPlanHasDeliveredOffer reads a stamp already written at
// send time (estimate_data.deliveryState + its fingerprint) — no new state.
const { annualPlanHasDeliveredOffer } = require('./estimate-offer-version');

// Find the first grassType/grass_type string anywhere in the estimate data
// (confirmed primary path is inputs.grassType, but estimate shapes vary).
// Depth-capped to avoid pathological recursion.
// The billing lane THIS acceptance leaves the customer in — passed
// explicitly into the membership.started email (#3140 resolution): the email
// is fire-and-forget and can race the still-uncommitted accept transaction,
// so the email service's own loadCustomer may read the PRE-accept row and
// resolve the wrong lane. Mirrors the customers-row stamp exactly: annual
// prepay is re-stamped 'annual_prepay' at the term choke point; a current
// monthly member accepting an add-on keeps their model; everyone else
// converts to per-application (owner ruling 2026-07-09).
function acceptedBillingLaneForConversion({
  billingTerm,
  preservesExistingMembership,
  customerBillingMode,
  waveguardTier,
  monthlyRate,
}) {
  if (billingTerm === 'prepay_annual') return 'annual_prepay';
  const { resolveBillingLane } = require('./billing-lane');
  return resolveBillingLane({
    billing_mode: preservesExistingMembership ? (customerBillingMode || null) : 'per_application',
    waveguard_tier: waveguardTier,
    monthly_rate: monthlyRate,
  }).mode;
}

// The per-application figure the WELCOME EMAIL quotes — the price that
// applies to WHAT WAS JUST ACCEPTED (codex #3271 r2). This deliberately
// DIVERGES from stampedPerApplicationFee for one audience: an
// already-per_application customer accepting an add-on keeps their
// customer-level fee (preserving it is intentional — the fee is the
// completion fallback for EVERY per-app visit without a row price, so
// overwriting it would re-price the ORIGINAL series), but the add-on's own
// scheduled rows carry THIS estimate's amount, and the email lists exactly
// the newly accepted services — quoting them at the OLD plan's fee told the
// customer the wrong price. Same derivation as the stamp's new-customer
// branch: a single-recurring-unit accept quotes this estimate's exact
// cadence amount (monthly-rate fallback when no cadence resolved); a
// multi-service accept returns an EXPLICIT null — no single per-application
// figure exists, and sendMembershipStarted keeps an explicit null blank so
// the row drops (round-1 fix) instead of resurrecting a stale row fee.
// The per-application amount the membership.started email may quote for
// THIS acceptance: the derived per-visit charge of a single recurring unit,
// or nothing. It never falls back to the monthly figure — the converter no
// longer stamps that as a fee and completion will not bill it, so quoting
// it "per application" would promise a charge that never comes (validation
// audit DATA-001 / pre-push codex P1). An unresolved amount (null) makes the
// email omit the per-application line.
function emailPerApplicationAmountForConversion({
  recurringUnitCount,
  perApplicationAmount,
}) {
  if (recurringUnitCount !== 1) return null;
  return Number(perApplicationAmount) > 0 ? Number(perApplicationAmount) : null;
}

function findGrassTypeDeep(node, depth = 6) {
  if (depth < 0 || node == null || typeof node !== 'object') return null;
  for (const k of ['grassType', 'grass_type']) {
    if (typeof node[k] === 'string' && node[k].trim()) return node[k];
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === 'object') {
      const found = findGrassTypeDeep(v, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

// A lawn this estimate sells: a recurring lawn service, or a one-time lawn
// treatment (owner 2026-12-21) on its mapped one-time row or its engine line.
const sellsLawnPlan = (services) => (Array.isArray(services) ? services : []).some((svc) => recurringServiceKey(svc) === 'lawn_care');
function sellsLawn(recurringServices, estimateData) {
  return sellsLawnPlan(recurringServices)
    || [...estimateOneTimeItemsFromData(estimateData), ...estimateLineItemsFromData(estimateData)].some((row) => row?.service === 'one_time_lawn');
}

// Grass type to persist on estimate acceptance, or null. Gated on a LAWN service
// being present: the admin estimate form always saves grassType (defaulting to
// st_augustine even for pest-only accepts), so an ungated write would stamp a
// fake default turf profile on non-lawn customers.
function grassTypeToPersist(recurringServices, estimateData) {
  return sellsLawn(recurringServices, estimateData) ? normalizeGrassType(findGrassTypeDeep(estimateData)) : null;
}

const RecurringAppointmentSeeder = require('./recurring-appointment-seeder');

const WAVEGUARD_SETUP_FEE = 99;

// The website funnel service an accepted estimate's FIRST visit is, or '' when
// the website engine cannot represent it. One funnel service only: every sold
// recurring line must map (through the explicit sms-book-funnel-map table, never
// a keyword guess) to the SAME funnel key. A combined or multi-service plan (pest
// plus lawn never share a stop), a service /book does not book (bait stations,
// bond, palm injection ...) and an estimate with no recurring line the table can
// name all return '' and keep the old by-city engine for that estimate.
function funnelKeyForEstimate(recurringServices, estimate) {
  const map = require('./sms-book-funnel-map');
  const lines = (Array.isArray(recurringServices) ? recurringServices : []).filter((svc) => svc && typeof svc === 'object');
  if (!lines.length) return map.funnelKeyForServiceName(estimate?.service_interest);
  const keys = lines.map((svc) => map.funnelKeyForCatalogKey(recurringServiceKey(svc)));
  return keys.every(Boolean) && new Set(keys).size === 1 ? keys[0] : '';
}

// funnelKeyForEstimate for a stored estimate: its sold recurring lines and
// service_interest, read the way convertEstimate reads them. The text drafter's
// estimate-linked OPEN TIMES (GATE_MULTI_TECH_TEXT_TIMES) asks the website engine
// for THIS estimate's service through it. '' = not representable.
async function funnelKeyForEstimateId(estimateId, database = db) {
  if (!estimateId) return '';
  const estimate = await database('estimates').where({ id: estimateId }).first();
  if (!estimate) return '';
  let estimateData = estimate.estimate_data;
  if (typeof estimateData === 'string') {
    try { estimateData = JSON.parse(estimateData); } catch { estimateData = {}; }
  }
  return funnelKeyForEstimate(recurringServicesFromEstimateData(estimateData || {}), estimate);
}

/**
 * Pick the first service date for a freshly-converted customer.
 *
 * Preference order:
 *   1. Earliest date from AvailabilityEngine (a day when a tech is already
 *      working the customer's zone AND zone capacity isn't full). This keeps
 *      new customers clustered onto existing routes instead of creating
 *      one-off detours.
 *   2. Fallback: today + 7 days, bumped forward off Sunday. Used when we
 *      can't resolve the customer's zone (empty city, new area) or when no
 *      tech is scheduled in that zone across the 14-day window.
 *
 * With GATE_MULTI_TECH_TEXT_TIMES on and a single website funnel service for the
 * estimate (funnelKeyForEstimate), step 1 reads the website booking engine (per
 * technician, route-aware) instead of the by-city engine; any other estimate
 * keeps the by-city engine. Step 2 is unchanged.
 *
 * Returns a YYYY-MM-DD string ready for scheduled_services.scheduled_date.
 */
async function pickFirstServiceDate(customer, estimateId, { serviceKey = '' } = {}) {
  try {
    // GATE_MULTI_TECH_TEXT_TIMES (multi-tech booking PR 4): an estimate the
    // website engine can represent (serviceKey) is placed by it; any other keeps
    // the by-city engine. No usable pin or no open day falls to the + 7 days rule.
    const found = multiTechTextTimesLive() && serviceKey
      ? await websiteEngineFirstDay(customer, estimateId, serviceKey)
      : await byCityFirstDay(customer, estimateId);
    if (found) {
      logger.info(`[estimate-converter] Snapped first service to route day ${found.date} (${found.via})`);
      return found.date;
    }
  } catch (e) {
    logger.error(`[estimate-converter] Availability lookup failed, falling back: ${e.message}`);
  }
  return fallbackFirstServiceDate(customer);
}

// The first day the website booking engine (per technician, route-aware) has a
// feasible start for THIS estimate's funnel service at the customer's pin, else
// the middle of their city. `internal`: staff-side scheduling never depends on
// the public funnel's kill switch (GATE_SELF_BOOKING) or on the account being
// signed in. { date, via } or null.
async function websiteEngineFirstDay(customer, estimateId, serviceKey) {
  if (!customer.id && !customer.city) return null;
  const offered = await require('./scheduling/text-offer-times').textOfferDays({
    customerId: customer.id || null, estimateId, city: customer.city || null, serviceKey, internal: true,
  });
  const date = (offered?.days || []).find((d) => d.slots?.length)?.date;
  return date ? { date, via: `website engine, ${serviceKey}, pin: ${offered.pinSource}` } : null;
}

// The old by-city engine's first day. { date, via } or null.
async function byCityFirstDay(customer, estimateId) {
  if (!customer.city) return null;
  const avail = await AvailabilityEngine.getAvailableSlots(customer.city, estimateId);
  const date = avail?.days?.[0]?.date;
  return date ? { date, via: `zone: ${avail.zone}` } : null;
}

// Moving PR B1 (GATE_MOVING_ESTIMATE): a new-home estimate's first visit is
// placed from the NEW address's city and never before the move-in date. Until
// the move is applied the customer's own pin and city are the old house's, so
// pickFirstServiceDate would route the visit there.
async function moveFirstServiceDate(move, estimateId, { serviceKey = '' } = {}) {
  const moveIn = move.move_in_date || null;
  const city = (move.normalized_address && move.normalized_address.city) || null;
  try {
    let days = [];
    if (multiTechTextTimesLive() && serviceKey) {
      const pin = await require('./scheduling/text-offer-times').cityCentre(city);
      if (pin) {
        const { availabilityForPin } = require('../routes/booking')._internals;
        const availability = await availabilityForPin({ lat: pin.lat, lng: pin.lng, serviceKey, internal: true });
        days = (availability?.days || []).filter((d) => d.slots?.length);
      }
    } else if (city) {
      days = (await AvailabilityEngine.getAvailableSlots(city, estimateId))?.days || [];
    }
    const day = days.find((d) => d && d.date && (!moveIn || d.date >= moveIn));
    if (day) {
      logger.info(`[estimate-converter] Move estimate ${estimateId}: first visit on route day ${day.date} at the new address`);
      return day.date;
    }
  } catch (e) {
    // The code only: a knex message carries the query's bindings.
    logger.error(`[estimate-converter] Move estimate ${estimateId}: availability lookup failed (${e?.code || e?.name || 'error'}), falling back`);
  }
  return fallbackFirstServiceDate({ city }, { notBefore: moveIn });
}

// Fallback — today + 7 (or `notBefore` when later), nudged off closed days
// (weekly days off + one-off blackouts) via the shared helper; was a
// Sunday-only snap before the weekly-days-off setting existed. Bounded walk,
// fail-open like the helper.
async function fallbackFirstServiceDate(customer, { notBefore = null } = {}) {
  let fallback = new Date(Date.now() + 7 * 86400000);
  let dateStr = fallback.toISOString().split('T')[0];
  if (notBefore && dateStr < notBefore) {
    fallback = new Date(`${notBefore}T12:00:00Z`);
    dateStr = notBefore;
  }
  try {
    const { isBlackoutDate } = require('./scheduling/blackout-dates');
    for (let i = 0; i < 14 && (await isBlackoutDate(dateStr)); i++) {
      fallback.setDate(fallback.getDate() + 1);
      dateStr = fallback.toISOString().split('T')[0];
    }
  } catch (e) {
    logger.warn(`[estimate-converter] closed-day nudge failed (failing open): ${e.message}`);
  }
  logger.info(`[estimate-converter] No route-day match for city "${customer.city || '(empty)'}", using fallback ${dateStr}`);
  return dateStr;
}

/**
 * Determine WaveGuard tier based on the number of tier-qualifying recurring
 * services selected. Excluded recurring rows such as Palm Injection and Rodent
 * Bait Stations still schedule, but they do not move the customer into Silver+.
 *
 * Discount values + min-service thresholds are sourced from
 * `pricing-engine/constants.WAVEGUARD.tiers` — the single source of truth
 * (see docs/pricing/POLICY.md). Returns title-cased tier names because
 * `customers.waveguard_tier` and the admin UI both expect
 * 'Bronze'/'Silver'/'Gold'/'Platinum'.
 *
 * Earlier this file defined a local table with Platinum=0.18, which drifted
 * from the engine's 0.20 — Platinum customers were being activated at 2pp
 * less than they were quoted. Now derived live so any future tier change
 * lands in one place.
 */
function determineTier(serviceCount, hasRecurringServices = false) {
  const t = WAVEGUARD.tiers;
  if (serviceCount >= t.platinum.minServices) return { tier: 'Platinum', discount: t.platinum.discount };
  if (serviceCount >= t.gold.minServices)     return { tier: 'Gold',     discount: t.gold.discount };
  if (serviceCount >= t.silver.minServices)   return { tier: 'Silver',   discount: t.silver.discount };
  if (serviceCount >= t.bronze.minServices)   return { tier: 'Bronze',   discount: t.bronze.discount };
  if (hasRecurringServices)                   return { tier: 'Bronze',   discount: t.bronze.discount };
  return { tier: 'none', discount: 0 };
}

function recurringServiceKey(svc = {}) {
  // serviceKey/service_key joined the vocabulary (codex r22 pre-push P1):
  // a persisted { service_key: 'palm_injection' } line otherwise resolved
  // through its LABEL alone and could misclassify.
  const raw = String(svc.service || svc.serviceKey || svc.service_key || svc.key || svc.name || svc.label || svc.displayName || '').toLowerCase();
  const words = raw.replace(/[_-]+/g, ' ');
  if (
    raw.includes('palm_injection')
    || raw.includes('palm_treatment')
    || /\bpalm injection\b|\bpalm tree\b|\bpalms?\b/.test(words)
  ) return 'palm_injection';
  // NOT commercial — commercial_rodent_bait must reach the commercial block below
  // and keep its distinct (non-WaveGuard-discountable) key.
  if (
    !raw.includes('commercial') && (
      raw.includes('rodent_bait')
      || raw.includes('rodent_monitoring')
      || (raw.includes('rodent') && /bait|station|monitor/.test(raw))
    )
  ) return 'rodent_bait';
  // The mosquito MISTING system plan (GATE_MOSQUITO_MISTING) is its own identity: it must never read as the barrier
  // mosquito program (solo-mosquito setup fee, prepay waiver, tier count, seeder routing). It is never a commercial
  // auto-priced program, so this runs before the commercial and residential mosquito checks.
  if (isMistingSystemIdentity(raw)) return 'mosquito_misting';
  // Commercial auto-priced lines keep a DISTINCT key — they must never be
  // classified as residential lawn_care/tree_shrub, which are discountable for
  // annual prepay (the flat commercial price would then get a 5% prepay cut).
  if (raw.includes('commercial')) {
    if (raw.includes('lawn') || raw.includes('turf')) return 'commercial_lawn';
    if (raw.includes('tree') || raw.includes('shrub') || raw.includes('ornamental')) return 'commercial_tree_shrub';
    if (raw.includes('mosquito')) return 'commercial_mosquito';
    // Only the recurring BAIT/monitoring/station programs get the bait key —
    // commercial termite trenching/WDO or rodent trapping/exclusion are one-time
    // specialty work and must not inherit the recurring line's prepay/tax/schedule
    // behavior (mirrors the residential rodent_bait gate).
    if (raw.includes('termite') && /bait|station|monitor/.test(raw)) return 'commercial_termite_bait';
    if (raw.includes('rodent') && /bait|station|monitor/.test(raw)) return 'commercial_rodent_bait';
    if (raw.includes('pest')) return 'commercial_pest';
  }
  if (!raw.includes('commercial') && /\b(?:foam\s*recurring|recurring\s*(?:termite\s*)?foam)\b/.test(words)) return 'foam_recurring';
  if (raw.includes('pest')) return 'pest_control';
  if (raw.includes('lawn')) return 'lawn_care';
  if (raw.includes('tree') || raw.includes('shrub') || raw.includes('ornamental')) return 'tree_shrub';
  if (raw.includes('mosquito')) return 'mosquito';
  if (raw.includes('termite') && raw.includes('bait')) return 'termite_bait';
  return raw.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

// Combined-service routing (combined-service-completions.md cutover): the
// owner-named pairs complete as ONE service, ONE submission, ONE report. At
// accept, when an estimate carries both lines of a pair AND their visit
// cadences match, the converter schedules ONE combined service — the
// combined catalog name resolves to the combined completion profile
// (primary flow + companion section). Mismatched cadences stay separate
// rows: a monthly pest visit can't absorb a quarterly bait check.
//
// Pricing, WaveGuard tier counting, and billing all read the ESTIMATE
// lines, which this never touches — combining is purely how the sold work
// is scheduled. Route order is precedence: a pest line combines with at
// most ONE companion (rodent bait first), the other stays standalone.
const COMBINED_SERVICE_ROUTES = [
  // The pest+rodent route ("Pest & Rodent Control" / pest_rodent_quarterly)
  // was REMOVED by owner decision 2026-07-12: rodent bait stations ride
  // their own standalone visit instead of combining into the pest visit —
  // see STANDALONE_SUPPLEMENT_ROUTES below. The catalog row + completion
  // profile are retired by 20260712600000.
  {
    primaryKey: 'pest_control',
    companionKey: 'termite_bait',
    catalogServiceKey: 'pest_termite_bait_quarterly',
    // TRUE two-program route — retired under GATE_SEPARATE_COMBO_VISITS
    // (owner 2026-08-31): the pair schedules as two standalone visits.
    retiredBySeparateVisits: true,
    // Exact catalog name (renamed 20260825000010) — the visit label and the
    // catalog row must agree for name-fallback resolution and invoice parity.
    name: 'Quarterly Pest + Termite Bait Station Service',
    // Termite bait station checks are quarterly (termite_active_bait_*);
    // the v1 mapper persists "Termite Bait" with no frequency/visits.
    companionDefaultPattern: 'quarterly',
    // For PEST plans the accepted customerSelection.frequency IS the visit
    // cadence the customer chose (quarterly/bimonthly/monthly plan) and
    // beats stale quote-time line cadence. NOT true for lawn, where the
    // selection stores the BILLING cadence.
    primaryUsesAcceptFrequency: true,
  },
  // Termite bait + bond (owner 2026-07-20): the warranty rides the SAME
  // quarterly station check — one visit, one scheduled row. The route NAME
  // is load-bearing twice over: it carries "%Termite Bond%" so the
  // termite_bonds lifecycle sync recognizes the completed visit, and the
  // "(N-Year Term)" fragment so termYearsFrom mints the RIGHT term (a
  // term-less combined label would mint every bond as 1-year). No combined
  // catalog row exists — catalogServiceKey resolves the BAIT row so the
  // visit closes out under the bait-station completion profile (the bond
  // itself is an internal-only billing rider). Listed AFTER pest+termite:
  // when pest consumes the bait line, the bond schedules standalone (its
  // own internal rider series) — known v1 limitation, documented in the PR.
  {
    primaryKey: 'termite_bait',
    companionKey: 'termite_bond_1yr',
    catalogServiceKey: 'termite_bait',
    name: 'Quarterly Termite Bait Station + Termite Bond Service (1-Year Term)',
    companionDefaultPattern: 'quarterly',
  },
  {
    primaryKey: 'termite_bait',
    companionKey: 'termite_bond_5yr',
    catalogServiceKey: 'termite_bait',
    name: 'Quarterly Termite Bait Station + Termite Bond Service (5-Year Term)',
    companionDefaultPattern: 'quarterly',
  },
  {
    primaryKey: 'termite_bait',
    companionKey: 'termite_bond_10yr',
    catalogServiceKey: 'termite_bait',
    name: 'Quarterly Termite Bait Station + Termite Bond Service (10-Year Term)',
    companionDefaultPattern: 'quarterly',
  },
  {
    primaryKey: 'lawn_care',
    companionKey: 'tree_shrub',
    catalogServiceKey: 'lawn_tree_shrub_combo',
    // TRUE two-program route — retired under GATE_SEPARATE_COMBO_VISITS.
    retiredBySeparateVisits: true,
    // Exact catalog name (renamed 20260825000010).
    name: 'Lawn + Tree & Shrub Service',
    // Pattern equality is NOT enough here: the bimonthly bucket spans 6–11
    // visits/year, so a 9-app lawn and a 6-visit T&S program would pattern
    // as equal. Lawn tiers (6/9/12 apps) and the T&S visit mandate (4x/6x)
    // must agree EXACTLY — both lines need explicit, equal visits-per-year.
    requireVisitsMatch: true,
  },
];

// Sold lines/supplements that schedule as their OWN standalone visit when
// no combined route consumes them. Without this, server-priced estimates
// that persist rodent bait OUTSIDE recurring.services (rodentBaitMo — see
// supplementalCompanionLines) would schedule NOTHING for the bait stations
// after the pest+rodent route removal. The catalog identity is used for
// the scheduled row so completion resolves the typed rodent_bait_station
// profile by service_id/name.
const STANDALONE_SUPPLEMENT_ROUTES = {
  rodent_bait: {
    name: 'Quarterly Rodent Bait Station Service',
    catalogServiceKey: 'rodent_bait_quarterly',
    defaultPattern: 'quarterly',
  },
};

// EXPLICIT service-level cadence only: frequency-ish fields, visit counts,
// or pattern text in the display name. Deliberately NO platform defaults —
// "pest defaults to quarterly" must not bypass the cadence gate for a
// legacy monthly program (Codex P2), and the accept-level billing fallback
// must not override an explicit 4x/6x line (pre-push P1).
// The FIELD-level cadence only — no visits/name inference. The palm forced
// rule needs exactly this distinction: a builder 2-visit palm line with no
// frequency field must still force semiannual, while a line whose FIELD
// contradicts (monthly/quarterly + 2 visits) must fall through to normal
// validation and decline (codex #3349 r4 P1).
// The ONE cadence-field vocabulary (mirrors recurringServiceCadenceKey
// minus its visit-count fallbacks) — explicitCadenceFieldForService and
// explicitlyOneTimeCadence read the SAME list so a spelling can never
// count for one and not the other (r8/r15 shared-vocabulary lesson).
function cadenceFieldRawValues(svc = {}) {
  return [
    svc.frequency, svc.freq, svc.frequencyKey, svc.frequency_key,
    svc.recurringPattern, svc.recurring_pattern,
    svc.cadence, svc.cadenceKey, svc.cadence_key,
    svc.planFrequency, svc.plan_frequency,
  ]
    // `freq` joined the list for the admin-prefill lines that carry it
    // (codex r19 P1): validation reading this vocabulary while the
    // prefill reader gave `freq` precedence let
    // { serviceKey: 'palm_injection', freq: 'monthly' } pass the
    // one-time identity check and book a monthly series on it.
    // Numeric ZERO is a populated (malformed) cadence, not an absent one
    // (codex r26 pre-push P1): `value || ''` would erase it and the
    // forced branches would seed from the visit count — preserved here, it
    // reaches the unrecognized-cadence sentinel and declines.
    .map((value) => (value == null ? '' : String(value)).trim())
    .filter(Boolean);
}

// Recognized one-time spellings — deliberately NOT in
// normalizeRecurringPattern's vocabulary (a one-time value must never
// resolve as a recurring cadence, so inside the converter these fields
// surface the unrecognized sentinel and decline recurring paths, which is
// correct). Consumers that need "is this line EXPLICITLY one-time?"
// (admin catalog matching — codex r17 P2) ask here instead.
const ONE_TIME_CADENCE_RE = /^(one[\s_-]?time|onetime|once|single)$/i;
function explicitlyOneTimeCadence(svc = {}) {
  const values = cadenceFieldRawValues(svc);
  return values.length > 0 && values.every((value) => ONE_TIME_CADENCE_RE.test(value));
}

function explicitCadenceFieldForService(svc = {}) {
  // Every cadence-bearing FIELD spelling persisted on accepted lines —
  // including `cadence`/`planFrequency`, which estimate-public and the
  // per-application reader persist but inferRecurringPattern does not
  // read (codex r7 P1: a palm row { cadence: 'monthly', visitsPerYear: 2 }
  // must count as cadence-bearing so the forced rule stands down and the
  // contradictory data declines through normal validation).
  // Field vocabulary mirrors recurringServiceCadenceKey below (codex r8
  // P1: plan_frequency snake_case included) minus its visit-count
  // fallbacks — visit counts are exactly what this reader must NOT infer
  // from.
  const rawValues = cadenceFieldRawValues(svc);
  const normalized = rawValues.map((value) => RecurringAppointmentSeeder.normalizeRecurringPattern(value));
  // A POPULATED cadence field the normalizer can't read (e.g.
  // 'every_4_months') is still cadence-bearing (pre-push r12 P1): treated
  // as absent, the forced palm/lawn branches would seed from the visit
  // count and override a cadence we couldn't even parse. Same sentinel
  // mechanics as the conflict below — forces stand down, gates and the
  // prepay mirrors decline the row to office scheduling.
  if (normalized.some((value) => !value)) return 'unrecognized_cadence_field';
  const unique = [...new Set(normalized)];
  if (unique.length === 0) return null;
  if (unique.length === 1) return unique[0];
  // Conflicting cadence fields — e.g. frequency 'semiannual' left beside a
  // corrected cadence 'monthly' (codex r10 P1). Behavior must not depend on
  // field precedence: surface a value no real cadence equals, so the
  // forced-palm branch stands down AND the gate's ≠-semiannual check (and
  // the prepay mirror) decline the contradictory row to office scheduling.
  return 'conflicting_cadence_fields';
}

// Conflicting visit-count aliases (mirror of the cadence-field conflict
// rule): { visitsPerYear: 2, visits: 4 } must decline, not seed whichever
// alias firstPositiveNumber happens to read first.
// The ONE alias list every visit-count consumer reads (codex r15 pre-push
// P0: the reader and the conflict check must never disagree on vocabulary,
// and persisted lines carry snake_case spellings too — same lesson as the
// r8 plan_frequency cadence fix). Camel-before-snake preserves the
// pre-existing precedence for camelCase rows.
function visitCountAliasValues(svc = {}) {
  return [
    svc.visitsPerYear, svc.visits_per_year,
    svc.appsPerYear, svc.apps_per_year,
    svc.visits, svc.apps,
    svc.treatmentsPerYear, svc.treatments_per_year,
  ];
}

function visitCountFieldsConflict(svc = {}) {
  const values = visitCountAliasValues(svc)
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && value > 0);
  return new Set(values).size > 1;
}

// A POPULATED count alias that is not a positive number (0, negative,
// non-numeric text) is malformed data, not an absent count (codex r18 P1):
// the readers above discard it, so a { visitsPerYear: 0 } palm row would
// otherwise read as a legacy count-less line and pass the `visits == null`
// compatibility cases. Blank/undefined aliases stay "absent".
function visitCountFieldsInvalid(svc = {}) {
  return visitCountAliasValues(svc).some((value) => {
    if (value === null || value === undefined) return false;
    const raw = String(value).trim();
    if (!raw) return false;
    const num = Number(raw);
    return !(Number.isFinite(num) && num > 0);
  });
}

// The two invalid-cadence sentinels explicitCadenceFieldForService can
// surface. They are deliberately truthy (forces stand down, ≠-checks
// decline) but NEVER a schedulable cadence — any consumer that compares
// two resolved cadences for EQUALITY must reject them first (codex r14
// P1: sentinel === sentinel reads as "cadences agree").
const CADENCE_FIELD_SENTINELS = new Set(['conflicting_cadence_fields', 'unrecognized_cadence_field']);

// Lawn-scoped cadence-field reader (codex r24 P1): the Enhanced lawn
// tier persists a NUMERIC cadence field (service-pricing emits
// frequency: 9), which normalizeRecurringPattern buckets to 'bimonthly'
// via the generic 6-11 visit rule — deliberately, so legacy 9-visit
// mosquito rows never reclassify. For LAWN, nine IS the every-6-weeks
// tier: when every populated cadence field is numeric nine, read
// every_6_weeks instead of the generic bucket.
function lawnCadenceFieldForService(svc = {}) {
  const field = explicitCadenceFieldForService(svc);
  if (field !== 'bimonthly') return field;
  const raws = cadenceFieldRawValues(svc);
  const allNumericNine = raws.length > 0 && raws.every((value) => Number(value) === 9);
  return allNumericNine ? 'every_6_weeks' : field;
}

function explicitServiceCadence(svc = {}) {
  // Lawn-scoped numeric-nine normalization applies in combine routing too
  // (codex r26 P1): Enhanced lawn + 9x T&S lines can both carry numeric
  // frequency: 9, which the generic bucket reads as bimonthly — the
  // combined row then fails the exact-cadence seeding gates. Lawn reads
  // through lawnCadenceFieldForService / LAWN_VISITS_PATTERNS; a
  // tree_shrub-family line whose fields are ALL numeric nine (the
  // engine-backed Enhanced shape) reads every_6_weeks the same way.
  // Mosquito and every other family keep the generic buckets.
  const fam = seedingFamilyKey(svc);
  const isLawn = fam === 'lawn_care';
  const isTreeShrub = fam === 'tree_shrub';
  const allNumericNineFields = (() => {
    const raws = cadenceFieldRawValues(svc);
    return raws.length > 0 && raws.every((value) => Number(value) === 9);
  })();
  const fromFields = isLawn
    ? lawnCadenceFieldForService(svc)
    : (isTreeShrub && allNumericNineFields ? 'every_6_weeks' : explicitCadenceFieldForService(svc));
  if (fromFields) return fromFields;
  const visits = visitsPerYearForRecurringService(svc);
  if (visits) {
    if (isLawn && LAWN_VISITS_PATTERNS[visits]) return LAWN_VISITS_PATTERNS[visits];
    return RecurringAppointmentSeeder.patternFromVisitsPerYear(visits);
  }
  return [svc.label, svc.name, svc.displayName, svc.service_type]
    .map((value) => RecurringAppointmentSeeder.normalizeRecurringPattern(value))
    .find(Boolean) || null;
}

// Server-priced estimates persist rodent bait OUTSIDE recurring.services —
// it rides result.recurring.rodentBaitMo / results.rodBaitMo (the same
// fields estimate-public's recurringServicesWithSupplements reads). Surface
// it to the matcher as a synthetic companion line; supplements never got
// their own scheduled row from the converter, so the combined row is
// strictly added coverage.
// A PINNED pre-realignment rodent row (mapper keeps it inside
// recurring.services with legacyPinnedReplay and no per-application marker)
// is the legacy monthly-billed plan and must convert exactly like the legacy
// rodentBaitMo scalar did — as a standalone supplement on the monthly lane,
// never as the single recurring unit the per-application stamp is derived
// from (codex #3591 r19 P0: a disclosed $49/mo plan would otherwise become
// a $147 per-completion charge under billing_mode per_application).
const { isPinnedLegacyRodentRow, legacyRodentRowPredicateFor } = require('./billing-cadence');

// The whole recurring plan is a pinned pre-realignment rodent bait plan —
// the legacy MONTHLY DUES product (billed monthly, visits covered by dues).
// Such an accept must land on the monthly_membership lane, not the
// estimate-flow per_application stamp: with per_application the monthly
// cron skips the customer and completion collects the monthly figure only
// four times a year (codex #3591 r21 P0). Mixed plans (pest + pinned rodent)
// keep the per-application stamp — the pest half always billed per visit.
// `isLegacyRow` defaults to the pin-only check; the converter passes the
// stored-signal-aware predicate (legacyRodentRowPredicateFor) so a manual
// accept of a pre-realignment quote-wizard row classifies identically to a
// replayed/pinned one (codex #3591 r37 P0).
function isPinnedLegacyRodentOnlyPlan(recurringServices = [], isLegacyRow = isPinnedLegacyRodentRow) {
  const rows = (Array.isArray(recurringServices) ? recurringServices : []).filter((r) => r && typeof r === 'object');
  return rows.length > 0 && rows.every(isLegacyRow);
}

function supplementalCompanionLines(estimateData = {}) {
  const result = estimateData.result || {};
  const recurring = estimateData.recurring || result.recurring || {};
  const resultStats = estimateData.results || result.results || {};
  const lines = [];
  // Pinned OR stored-legacy (unpinned manual-accept shape) rodent row — the
  // same predicate the conversion filter drops it with (codex #3591 r37 P0).
  const isLegacyRow = legacyRodentRowPredicateFor(estimateData);
  const pinnedRow = (Array.isArray(recurring.services) ? recurring.services : []).find(isLegacyRow);
  const rodentMonthly = firstPositiveNumber(
    recurring.rodentBaitMo,
    resultStats.rodBaitMo,
    pinnedRow?.mo,
    pinnedRow?.monthly,
    pinnedRow?.annual > 0 ? pinnedRow.annual / 12 : null,
  );
  if (rodentMonthly) {
    lines.push({ name: 'Rodent Bait Stations', service: 'rodent_bait', monthly: Math.round(rodentMonthly * 100) / 100 });
  }
  return lines;
}

function combineRecurringServicesForScheduling(recurringServices = [], opts = {}) {
  const { acceptFrequency = null, supplementalCompanions = [], forceSeparateRetiredRoutes = false } = opts;
  const remaining = Array.isArray(recurringServices) ? recurringServices.slice() : [];
  const supplements = Array.isArray(supplementalCompanions) ? supplementalCompanions : [];
  const acceptPattern = RecurringAppointmentSeeder.normalizeRecurringPattern(acceptFrequency);
  const combos = [];
  // Companion lines of retired routes, rewritten to their standalone
  // catalog identity (see the retiredBySeparateVisits branch below).
  const standaloneRewrites = [];
  // Read at CALL time (a Railway flip applies to the next accept, no
  // deploy-order coupling): with GATE_SEPARATE_COMBO_VISITS the TRUE
  // two-program routes (pest+termite bait, lawn+T&S) are retired — both
  // lines simply stay in `remaining` and schedule as their own catalog
  // visits, which visit groups can put on one stop. Termite bait never
  // rides as a supplement (supplementalCompanionLines emits rodent bait
  // only), so nothing is orphaned by skipping. The bait+BOND routes are a
  // rider on one visit, not two programs, and keep combining either way.
  const separateComboVisits = forceSeparateRetiredRoutes || process.env.GATE_SEPARATE_COMBO_VISITS === 'true';
  for (const route of COMBINED_SERVICE_ROUTES) {
    if (route.retiredBySeparateVisits && separateComboVisits) continue;
    const primaryIdx = remaining.findIndex((svc) => recurringServiceKey(svc) === route.primaryKey);
    if (primaryIdx === -1) continue;
    // Companion may live in recurring.services OR ride as a supplement.
    let companionIdx = remaining.findIndex((svc) => recurringServiceKey(svc) === route.companionKey);
    const companionFromSupplement = companionIdx === -1
      ? supplements.find((svc) => recurringServiceKey(svc) === route.companionKey) || null
      : null;
    const primary = remaining[primaryIdx];
    const companion = companionIdx !== -1 ? remaining[companionIdx] : companionFromSupplement;
    if (!companion) continue;
    // Conflicted source counts decline the combine on LINE-RESOLVED routes
    // (codex r15 P1): nulling the count below (r12) is enough for the lawn
    // route (requireVisitsMatch refuses), but the bait+bond route combines
    // on cadence alone and its synthetic row then carries NO count — the
    // termite seeding gate requires exactly 4 visits, so a sold quarterly
    // series would silently degrade to a parent-only appointment. Declined,
    // the rows schedule standalone with their pre-existing per-line
    // semantics. Accept-frequency pest routes keep combining: the accepted
    // plan cadence is the truth there (stale-debris doctrine) and the pest
    // seeding gate tolerates the missing count.
    const acceptResolvedPrimary = route.primaryUsesAcceptFrequency && acceptPattern;
    // The COMPANION validates independently on every route (codex r18
    // pre-push P1): only the PRIMARY cadence is accept-resolved, so a
    // conflicted/invalid companion count must decline even when the
    // accepted plan cadence carries the primary. Populated-but-invalid
    // aliases (0/text) are malformed like conflicts.
    if (visitCountFieldsConflict(companion) || visitCountFieldsInvalid(companion)) continue;
    if (!acceptResolvedPrimary
      && (visitCountFieldsConflict(primary) || visitCountFieldsInvalid(primary))) continue;
    // Cadence resolution is role-aware:
    //  - PEST PRIMARY (primaryUsesAcceptFrequency): the ACCEPTED plan
    //    selection wins — it is the customer's FINAL visit-cadence choice,
    //    and the persisted line can carry stale quote-time frequency/visits
    //    (a quarterly quote switched to monthly at accept must not combine
    //    quarterly — pre-push P1). Line cadence is the fallback.
    //  - LAWN PRIMARY: explicit line cadence/visits ONLY —
    //    customerSelection.frequency stores the BILLING cadence for lawn
    //    tiers (commonly monthly), not the visit cadence (pre-push P1).
    //  - COMPANION: explicit line cadence, else the route's program default
    //    (bait-station programs are quarterly regardless of how the pest
    //    plan bills) — NEVER the accepted selection.
    //  - nothing resolvable → no combine.
    const primaryPattern = (route.primaryUsesAcceptFrequency && acceptPattern)
      ? acceptPattern
      : explicitServiceCadence(primary);
    const companionPattern = explicitServiceCadence(companion) || route.companionDefaultPattern || null;
    // Sentinels never satisfy route matching (codex r14 P1): with BOTH
    // sides conflicted/unrecognized, the two sentinels compare EQUAL and
    // the route would combine — discarding the contradictory source
    // fields. Declined, the rows stay standalone for the per-line gates.
    // (A sentinel is truthy on purpose so a conflicted companion never
    // falls back to the route's program default either.)
    if (CADENCE_FIELD_SENTINELS.has(primaryPattern) || CADENCE_FIELD_SENTINELS.has(companionPattern)) continue;
    if (!primaryPattern || !companionPattern || primaryPattern !== companionPattern) continue;
    // Visits-per-year guards (pre-push P1): patternFromVisitsPerYear buckets
    // are coarse, so explicit visit counts are the cadence truth when known.
    // A count that CONTRADICTS the line's resolved cadence is stale quote
    // debris — it neither blocks nor rides (an accepted quarterly plan with
    // a stale 12-visit pest line must still combine — pre-push P1).
    // CONFLICTING visit-count aliases are unresolvable, not debris (codex
    // r12 P1): the readers below select the first alias, and the synthetic
    // combo row discards the source fields — so the per-line conflict
    // declines could never see the contradiction again. Treated as "no
    // explicit count", the lawn route's requireVisitsMatch declines the
    // combine and the untouched row falls to the per-line gates (which
    // decline it to office scheduling); on accept-frequency routes the
    // combine stands but the contested count never rides.
    const primaryVisitsRaw = visitCountFieldsConflict(primary)
      ? null
      : visitsPerYearForRecurringService(primary);
    const companionVisitsRaw = visitCountFieldsConflict(companion)
      ? null
      : visitsPerYearForRecurringService(companion);
    // Nine visits AGREE with every_6_weeks (codex r26 P1): the generic
    // 6-11 bucket reads nine as bimonthly, so the Enhanced lawn/T&S pair
    // (day-gap cadence, not month-based) would never satisfy the
    // visits-match requirement.
    const visitsAgreeWithPattern = (visits, pattern) => !!visits
      && (RecurringAppointmentSeeder.patternFromVisitsPerYear(visits) === pattern
        || (pattern === 'every_6_weeks' && visits === 9));
    const primaryVisits = visitsAgreeWithPattern(primaryVisitsRaw, primaryPattern)
      ? primaryVisitsRaw
      : null;
    const companionVisits = visitsAgreeWithPattern(companionVisitsRaw, companionPattern)
      ? companionVisitsRaw
      : null;
    if (primaryVisits && companionVisits && primaryVisits !== companionVisits) continue;
    if (route.requireVisitsMatch && !(primaryVisits && companionVisits)) continue;
    // Remove combined lines from remaining (higher index first so the lower
    // stays valid); a supplement was never in remaining.
    const removeIdxs = [primaryIdx, companionIdx].filter((idx) => idx !== -1).sort((a, b) => b - a);
    for (const idx of removeIdxs) remaining.splice(idx, 1);
    // Only carry a visit count that AGREES with the resolved cadence — when
    // the accepted pattern overrode a stale line, that line's count would
    // over-seed follow-ups (12 visits at quarterly spacing — pre-push P1).
    // Omitted, the seeder uses the pattern's own visit default.
    const candidateVisits = firstPositiveNumber(primaryVisits, companionVisits);
    const consistentVisits = visitsAgreeWithPattern(candidateVisits, primaryPattern)
      ? candidateVisits
      : null;
    combos.push({
      route,
      frequency: primaryPattern,
      combinedFrom: [primary, companion],
      // The synthetic line the scheduling loop consumes: carries the
      // combined catalog name (profile resolution) and explicit frequency
      // so no downstream inference re-derives cadence from the name.
      service: {
        name: route.name,
        frequency: primaryPattern,
        combinedCatalogServiceKey: route.catalogServiceKey,
        // Under GATE_SEPARATE_COMBO_VISITS the rider (bait+bond) route now
        // WINS the clean count-less bait the retired pest route used to
        // consume, and termite seeding requires exactly 4 visits — without
        // the quarterly default the sold series would stop after one check
        // (audit P0). Pre-gate stays count-only.
        ...(consistentVisits ? { visitsPerYear: consistentVisits }
          : (separateComboVisits && route.primaryKey === 'termite_bait'
            && primaryPattern === 'quarterly'
            && !visitCountFieldsConflict(primary) && !visitCountFieldsInvalid(primary))
            // Count-less OR cadence-disagreeing stale counts both
            // normalize to the quarterly 4 (audit P0) — the r12 posture:
            // cadence is the truth, disagreeing counts are debris. Only
            // conflicted/invalid aliases decline.
            ? { visitsPerYear: 4 } : {}),
      },
    });
  }
  // Retired-route companion rewrite (GATE_SEPARATE_COMBO_VISITS) — runs
  // AFTER the route loop so an ELIGIBLE bait+bond rider route has already
  // claimed the bait (audit P0: a bond line that cannot combine — invalid
  // or mismatched — must not suppress this). A bait line still here beside
  // a pest primary is the retired pest+bait pair: standalone termite
  // seeding requires exactly 4 visits, and companionDefaultPattern used to
  // carry the count-less shape, so route it through the STANDALONE
  // pipeline (the rodent-bait precedent — both accept branches schedule
  // and seed standalone units, same-trip anchored on reserved accepts).
  // Conflicted/invalid/mismatched lines keep their per-line semantics.
  // Lawn+T&S needs no rewrite: a T&S line seeds per-line via the
  // allowlist, and the reserved branch promotes it like lawn/palm.
  if (separateComboVisits) {
    for (const route of COMBINED_SERVICE_ROUTES) {
      if (!route.retiredBySeparateVisits || route.companionKey !== 'termite_bait') continue;
      const companionIdx = remaining.findIndex((svc) => recurringServiceKey(svc) === route.companionKey);
      const primaryIdx = remaining.findIndex((svc) => recurringServiceKey(svc) === route.primaryKey);
      if (companionIdx === -1 || primaryIdx === -1) continue;
      // Cadence rules mirror the route it replaces (audit P0): for PEST the
      // ACCEPTED plan cadence beats a stale quote-time line cadence, and a
      // real mismatch (accepted monthly beside the quarterly bait) declines
      // exactly as the combine always did — both lines keep their
      // pre-existing per-line semantics. Cadence-less pest with no accepted
      // selection never combined, so it never separates-with-rewrite either.
      const primary = remaining[primaryIdx];
      const primaryPattern = (route.primaryUsesAcceptFrequency && acceptPattern)
        || explicitServiceCadence(primary) || null;
      if (primaryPattern !== route.companionDefaultPattern) continue;
      // Stamp the accept-resolved cadence onto the separated primary so the
      // per-line scheduler and the reserved pest promotion derive the SAME
      // cadence the customer accepted, not the stale quote line's.
      // The BAIT validates FIRST (audit P0): a mismatched/conflicted
      // companion declines the whole rewrite, and the documented decline
      // outcome is BOTH lines keeping their pre-existing per-line
      // semantics — the pest line must not have been mutated already.
      const companion = remaining[companionIdx];
      const visits = visitsPerYearForRecurringService(companion);
      const cadence = explicitServiceCadence(companion);
      const clean = !visitCountFieldsConflict(companion) && !visitCountFieldsInvalid(companion)
        && (visits == null || visits === 4)
        && (!cadence || cadence === route.companionDefaultPattern);
      if (!clean) continue;
      // Normalize the separated primary WHENEVER the rewrite succeeds, not
      // only when frequency changes (audit P0): a line already carrying
      // frequency 'quarterly' plus a stale visitsPerYear: 12 would seed 12
      // quarterly occurrences — three years of billable service. The old
      // combined path discarded counts that disagreed with cadence (r12);
      // conflicted/invalid aliases are discarded the same way. The
      // frequency stamp also resolves the accepted cadence over a stale
      // quote-time line cadence (primaryPattern is accept-resolved above).
      const normalizedPrimary = { ...primary, frequency: primaryPattern };
      const primaryCount = visitsPerYearForRecurringService(primary);
      const primaryCountAgrees = !!primaryCount
        && RecurringAppointmentSeeder.patternFromVisitsPerYear(primaryCount) === primaryPattern
        && !visitCountFieldsConflict(primary) && !visitCountFieldsInvalid(primary);
      if (!primaryCountAgrees) {
        for (const field of ['visitsPerYear', 'visits_per_year', 'appsPerYear', 'apps_per_year',
          'visits', 'apps', 'treatmentsPerYear', 'treatments_per_year']) {
          delete normalizedPrimary[field];
        }
      }
      remaining[primaryIdx] = normalizedPrimary;
      remaining.splice(companionIdx, 1);
      standaloneRewrites.push({
        catalogServiceKey: 'termite_bait',
        service: {
          name: 'Termite Bait Station Service',
          frequency: cadence || route.companionDefaultPattern,
          visitsPerYear: 4,
        },
      });
    }
  }

  // Standalone rewrites (owner decision 2026-07-12): sold rodent bait that
  // no route consumed schedules as its own catalog visit — both when it is
  // a recurring.services line (in `remaining`) and when it rides only as a
  // server-priced supplement (never in `remaining` at all). The catalog
  // identity replaces the raw line name so the scheduled row resolves the
  // typed profile instead of the generic fallback.
  const standalone = [...standaloneRewrites];
  const consumedSupplementKeys = new Set(
    combos.flatMap((combo) => combo.combinedFrom.map((line) => recurringServiceKey(line))),
  );
  for (let i = remaining.length - 1; i >= 0; i -= 1) {
    const line = remaining[i];
    const key = recurringServiceKey(line);
    const standaloneRoute = STANDALONE_SUPPLEMENT_ROUTES[key];
    if (!standaloneRoute) continue;
    // Sentinel cadences never become a schedulable standalone program
    // (codex r18 pre-push P1): persisted as `frequency`, downstream
    // inference ignores the token and derives quarterly from the rewritten
    // catalog name — a contradictory/unreadable source line would silently
    // seed a quarterly series. The line stays in `remaining` for the
    // normal per-line path instead.
    if (CADENCE_FIELD_SENTINELS.has(explicitServiceCadence(line))) continue;
    remaining.splice(i, 1);
    // A recurring LINE covering this program also consumes any duplicate
    // supplement below — legacy payloads can carry rodent bait in BOTH
    // places (a lineItems row plus the rodentBaitMo scalar), and scheduling
    // both would double-book the same sold program (Codex P2).
    consumedSupplementKeys.add(key);
    standalone.push({
      catalogServiceKey: standaloneRoute.catalogServiceKey,
      service: {
        name: standaloneRoute.name,
        frequency: explicitServiceCadence(line) || standaloneRoute.defaultPattern,
      },
    });
  }
  for (const supplement of supplements) {
    const key = recurringServiceKey(supplement);
    const standaloneRoute = STANDALONE_SUPPLEMENT_ROUTES[key];
    if (!standaloneRoute || consumedSupplementKeys.has(key)) continue;
    // Same sentinel guard as the line branch above (supplements carry no
    // cadence fields today, but the rewrite must never persist one).
    if (CADENCE_FIELD_SENTINELS.has(explicitServiceCadence(supplement))) continue;
    consumedSupplementKeys.add(key);
    standalone.push({
      catalogServiceKey: standaloneRoute.catalogServiceKey,
      // fromSupplement: this unit exists ONLY because of the scalar — a
      // line-sourced unit was already counted in the recurring lines, so
      // unit counting (prepay block, deposit-intent helper) adds only these.
      fromSupplement: true,
      service: {
        name: standaloneRoute.name,
        frequency: explicitServiceCadence(supplement) || standaloneRoute.defaultPattern,
      },
    });
  }
  return { remaining, combos, standalone };
}

// A reserved (customer-picked) first appointment must reflect the same
// combined decision as the auto-schedule path — otherwise the slot row
// keeps the standalone primary name and every follow-up it seeds misses
// the companion section (pre-push P1). A rewrite is safe ONLY when exactly
// one reserved row maps to a combo's primary or companion key: with both
// halves separately reserved, rewriting either would double-cover the
// work, so both stay standalone.
function reservedRowComboRewrites(reservedRows = [], combos = []) {
  const rewrites = [];
  for (const combo of combos) {
    const matching = reservedRows.filter((row) => {
      const key = recurringServiceKey({ name: row.service_type });
      return key === combo.route.primaryKey || key === combo.route.companionKey;
    });
    if (matching.length === 1) rewrites.push({ row: matching[0], combo });
  }
  return rewrites;
}

// Route-family keys a reserved row answers to under
// GATE_SEPARATE_COMBO_VISITS: its LABEL key plus the family of its durable
// catalog identity (id-resolved key, else snapshot). Adopted reservations
// deliberately keep a stale label while identity is authoritative (codex
// r20 P1), so a label-only match would misclassify a bait reservation as
// zero-match and double-schedule the bait+bond program — or, symmetric,
// skip the rewrite it needs. Only the families combo routes name.
const RETIRED_COMBINED_CATALOG_KEYS = new Set(['pest_termite_bait_quarterly', 'lawn_tree_shrub_combo']);

function comboRouteFamiliesFromCatalogKey(serviceKey) {
  const key = String(serviceKey || '');
  if (!key) return [];
  if (key === 'pest_termite_bait_quarterly') return ['pest_control', 'termite_bait'];
  if (key.startsWith('pest_general')) return ['pest_control'];
  if (key === 'termite_bait' || key.startsWith('termite_active')) return ['termite_bait'];
  if (/^termite_bond_\d+yr$/.test(key)) return [key];
  if (key === 'lawn_tree_shrub_combo') return ['lawn_care', 'tree_shrub'];
  if (key.startsWith('lawn_')) return ['lawn_care'];
  if (key.startsWith('tree_shrub')) return ['tree_shrub'];
  return [];
}

function reservedRowComboKeys(row, idMap) {
  const keys = new Set([recurringServiceKey({ name: row.service_type })]);
  const identity = (idMap && idMap.get(row.service_id)) || String(row.service_key_snapshot || '') || null;
  for (const fam of comboRouteFamiliesFromCatalogKey(identity)) keys.add(fam);
  return keys;
}

// Identity-aware match set for one combo — used ONLY under
// GATE_SEPARATE_COMBO_VISITS (both for the exactly-one-match rewrite and
// the zero-match promotion, so the two classifications can never disagree
// and a combo is always either rewritten, promoted, or two-halves-covered).
// The pre-gate path keeps label-only reservedRowComboRewrites byte-for-byte.
// Seed-binding family for a reserved row's durable identity (catalog-first
// binding under GATE_SEPARATE_COMBO_VISITS). A RETIRED combined identity
// binds to its PRIMARY family's line — the legacy combined row classified
// as pest (lawn) and seeded that series, and pest seeding tolerates a
// count-less companion where standalone termite seeding would decline
// (audit P0: falling back to a stale bait label + count-less bait line
// seeded nothing while retiredComboCover suppressed every promotion).
// An ordinary identity binds to its single family; unknown → null (label
// fallback).
function seedFamilyForReservedIdentity(identity) {
  if (identity === 'pest_termite_bait_quarterly') return 'pest_control';
  if (identity === 'lawn_tree_shrub_combo') return 'lawn_care';
  const fams = comboRouteFamiliesFromCatalogKey(identity);
  return fams.length === 1 ? fams[0] : null;
}

function identityAwareComboMatches(reservedRows, combo, idMap) {
  return (reservedRows || []).filter((row) => {
    const keys = reservedRowComboKeys(row, idMap);
    return keys.has(combo.route.primaryKey) || keys.has(combo.route.companionKey);
  });
}

// The UPDATE a combo rewrite applies to the reserved row. The reserve path
// stamps the STANDALONE cadence id + snapshot; the promotion must move the
// durable identity with the label — and when the combined catalog row is
// missing (or the lookup failed and the caller passes null), the standalone
// identity must be CLEARED, not retained: completion resolution prioritizes
// id/snapshot over the label, so a combined-labeled visit that kept its
// standalone identity silently drops the companion completion lane
// (pre-push P1). Null identity falls back to label resolution, which knows
// the combined name.
function combinedRewriteUpdate(combo, catalogRow, protectedDuration) {
  const update = {
    service_type: combo.route.name,
    service_id: null,
    service_key_snapshot: null,
    updated_at: new Date(),
  };
  if (catalogRow) {
    update.service_id = catalogRow.id;
    // Snapshot moves with the id, or a later id outage resolves the visit
    // standalone (codex #3485 r6 P2).
    update.service_key_snapshot = combo.route.catalogServiceKey;
    if (catalogRow.default_duration_minutes) {
      update.estimated_duration_minutes = protectedDuration
        || serviceDurationMinutes(catalogRow);
    }
  }
  return update;
}

// A version-2 reservation freezes one allowance per service. Converter
// identity lookups happen later than reserve/commit, so an inactive or absent
// catalog row can become selectable in between. Lock the row chosen by the
// converter and refuse to attach a catalog identity whose current canonical
// allowance no longer fits the member's certified minutes.
function assertV2CatalogAllowance(catalogRow, allocatedMinutes) {
  if (!catalogRow) return null;
  const allocated = Number(allocatedMinutes);
  const catalogDuration = serviceDurationMinutes(catalogRow, 60, { preserveCapacity: true });
  if (!Number.isInteger(allocated) || allocated <= 0 || catalogDuration > allocated) {
    throw require('./scheduling/arrival-route').capacityError('service_duration_changed');
  }
  // A shorter current policy does not erase a larger certified floor.
  return allocated;
}

function v2CapacityMinutesForCatalog(capacity, catalogServiceKey) {
  if (capacity?.version !== 2) return null;
  const family = RecurringAppointmentSeeder.serviceKeyFor({ service_key: catalogServiceKey });
  const index = capacity.services.indexOf(family);
  return index >= 0 ? capacity.durations[index] : null;
}

function isCatalogCapacityError(error) {
  return error?.code === 'SLOT_UNAVAILABLE'
    && ['service_duration_changed', 'catalog_unavailable'].includes(error?.reason);
}

function serviceCountsTowardWaveGuardTier(svc = {}) {
  if (svc.waveGuardTierEligible === false || svc.countsTowardWaveGuardTier === false) return false;
  return serviceKeyCountsTowardTier(recurringServiceKey(svc));
}

function tierQualifyingRecurringServiceKeys(services = []) {
  const seen = new Set();
  for (const svc of services) {
    if (!serviceCountsTowardWaveGuardTier(svc)) continue;
    const key = recurringServiceKey(svc);
    if (key) seen.add(key);
  }
  return [...seen];
}

function countTierQualifyingRecurringServices(services = []) {
  return tierQualifyingRecurringServiceKeys(services).length;
}

// Rank order for upgrade detection ONLY (notification gating) — non-member
// sentinels (none/One-Time/Commercial/null) rank below every membership tier
// so a first real membership tier counts as an upgrade.
const WAVEGUARD_TIER_RANK = { bronze: 1, silver: 2, gold: 3, platinum: 4 };

function isMembershipTierUpgrade(previousTier, nextTier) {
  const prev = WAVEGUARD_TIER_RANK[String(previousTier || '').trim().toLowerCase()] || 0;
  const next = WAVEGUARD_TIER_RANK[String(nextTier || '').trim().toLowerCase()] || 0;
  return next > prev;
}

// Frozen prior qualifying families from the estimate's membership snapshot
// (codex #3228 r6): the quote deliberately freezes existingServiceKeys at
// save time, and the customer accepts the tier that snapshot priced — a live
// lookup at accept time can diverge when qualifying visits are added,
// completed, or cancelled between save and accept (a saved Silver add-on
// quote must not activate Bronze because its prior visit completed). Returns
// null when the estimate has no snapshot (legacy) — callers fall back to the
// live lookup. An EMPTY snapshot array is meaningful ("no priors at quote
// time") and is honored as-is.
function priorQualifyingKeysFromSnapshot(estimateData) {
  const keys = estimateData?.membershipSnapshot?.existingServiceKeys;
  if (!Array.isArray(keys)) return null;
  return keys.filter((k) => serviceKeyCountsTowardTier(k));
}

// Distinct qualifying-family count across the customer's EXISTING plans plus
// this estimate's additions — the number the combined membership tier is
// determined from. Same union the quote side advertises (estimate-membership-
// context feeds determineWaveGuardTier([...existingKeys, ...addedKeys]) from
// the shared waveguard-existing-services keys), so the ACTIVATED tier can
// never disagree with the QUOTED tier. Both sides emit the same key
// vocabulary (pest_control / lawn_care / tree_shrub / mosquito /
// termite_bait), so a plain set-union dedups overlap.
function combinedTierQualifyingCount(estimateKeys = [], priorKeys = []) {
  return new Set([...estimateKeys, ...priorKeys]).size;
}

function hasWaveGuardSetupService(services = []) {
  return shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices: services });
}

// ── Existing-service tier extension (owner decision 2026-08-10) ──────────
// Applies the FROZEN membershipSnapshot.existingServices plan when an accept
// raises the membership tier: upcoming qualifying visit rows are repriced to
// the frozen per-visit figure (or proportionally, when the contracted price
// moved between save and accept), and annual-prepaid families are credited
// the difference instead of being repriced (their paid term is never
// touched). The frozen plan is the SAME data the estimate page displayed
// (ExistingPlanUpgradeCard), so what was shown is exactly what applies —
// legacy estimates without a frozen plan (or plans frozen while
// GATE_WAVEGUARD_EXTEND_EXISTING was off) apply nothing and keep the
// 2026-08-05 review-bell behavior.
//
// Monthly-lane members are NOT auto-adjusted here: the scalar's interplay
// with this accept's own ledger write is exactly where a silent double-count
// hides, so the extension surfaces a parked exception naming the manual
// adjustment instead (rule 14) — per-application members, the dominant lane,
// bill from the row prices this function updates.
//
// Money invariants honored: unpriced rows stay NULL (never $0, never an
// invented price); a repriced figure only ever goes DOWN; the audit row
// commits atomically with the writes (same savepoint) — extension-with-audit
// or clean rollback, never one without the other. Callers wrap this in a
// nested transaction: a failure rolls back only the extension, never the
// accept.
//
// Money equality is INTEGER CENTS (codex #3338 r9): a ±$0.01 tolerance
// admits values that genuinely differ by a cent (split-remainder prepaid
// allocations, a one-cent price edit), and the frozen figure would then be
// a cent off the real basis. numeric(10,2) columns make exact cents
// well-defined; Math.round absorbs float parse noise.
const extensionSameCents = (a, b) => Math.round(Number(a) * 100) === Math.round(Number(b) * 100);
async function applyFrozenExistingServiceExtension({
  database, customerId, estimateId, estimateData, activatedTier,
  monthlyLaneMember = false, priorQualifyingKeys = [],
}) {
  const summary = {
    applied: false,
    repricedRowCount: 0,
    families: [],
    familyLines: [],
    creditAmount: 0,
    creditLines: [],
    skippedFamilies: [],
    reviewFamilies: [],
    // Families whose frozen plan was only PARTIALLY honored (drift, parked
    // rows, allocation gaps) — the committed recap projects only families
    // absent from this list (codex #3338 r26).
    dirtyFamilies: [],
    // Appointment identities this apply actually repriced or credited —
    // persisted into the audit metadata so a LATER accept's dedup blocks
    // only these exact applications, never a disjoint same-family plan at
    // another property (codex #3338 r8).
    appliedRowIds: [],
    monthlyRateReviewNeeded: false,
    // Current services staff unticked in the estimate tool: kept at their
    // contracted price by that choice, so never a family for office review.
    keptFamilies: [],
  };
  const snapshot = estimateData?.membershipSnapshot;
  const keptKeys = new Set(Array.isArray(snapshot?.extensionKeptKeys) ? snapshot.extensionKeptKeys : []);
  summary.keptFamilies = (priorQualifyingKeys || []).filter((key) => keptKeys.has(key));
  const plan = (Array.isArray(snapshot?.existingServices) ? snapshot.existingServices : [])
    .filter((svc) => Number(svc?.currentPerVisit) > 0
      && Number(svc?.newPerVisit) > 0
      && Number(svc?.perVisitSavings) > 0
      && Array.isArray(svc?.keys) && svc.keys.length > 0);
  if (!plan.length) {
    // Staff ticked nothing: the review names only what they did not keep.
    if (keptKeys.size) summary.reviewFamilies = (priorQualifyingKeys || []).filter((key) => !keptKeys.has(key));
    return summary;
  }
  // The frozen plan belongs to the tier the snapshot advertised — a stale
  // snapshot whose tier disagrees with the activated tier must not apply
  // its numbers.
  if (String(snapshot?.tierLabel || '').trim().toLowerCase()
    !== String(activatedTier || '').trim().toLowerCase()) {
    return summary;
  }
  // Kill switch off but a tier-matching frozen plan exists (saved while it
  // was on): an already-open estimate tab can still promise the extension
  // — projection-time hiding can't reach a rendered page (codex #3338
  // r15) — so the accept parks the plan for review instead of going
  // silent. No plan (every legacy accept) returns above and stays a
  // silent no-op; no money moves either way with the gate off.
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('waveguardExtendExisting')) {
    for (const svc of plan) {
      summary.reviewFamilies.push(`${svc.label || svc.key} (extension gate off at accept — not applied)`);
    }
    return summary;
  }
  const plannedKeys = new Set(plan.flatMap((svc) => svc.keys));
  summary.reviewFamilies = (priorQualifyingKeys || []).filter((key) => !plannedKeys.has(key) && !keptKeys.has(key));

  // Monthly-lane members bill customers.monthly_rate — row writes and
  // prepaid credits would not deliver the displayed reduction (codex #3338
  // r9), so NOTHING is mutated for them: the whole frozen plan parks as a
  // manual rate adjustment BEFORE any write runs. Snapshots now exclude
  // monthly-lane members at save time; this guards mode changes between
  // save and accept and snapshots frozen before that exclusion.
  if (monthlyLaneMember === true) {
    summary.monthlyRateReviewNeeded = true;
    for (const svc of plan) {
      summary.reviewFamilies.push(`${svc.label || svc.key} (monthly-billed — adjust the monthly rate manually)`);
    }
    return summary;
  }

  const { loadExistingRecurringQualifyingRows, qualifyingKeysForRow } = require('./waveguard-existing-services');
  const rows = await loadExistingRecurringQualifyingRows(database, customerId);
  const today = etDateString();
  // DATE-column convention: read the stored calendar day directly.
  const rowDay = (value) => (value instanceof Date
    ? value.toISOString().slice(0, 10)
    : (typeof value === 'string' ? value.split('T')[0] : null));
  const isCallbackRow = (row) => row.is_callback === true || row.is_callback === 1
    || row.is_callback === '1' || row.is_callback === 'true';
  // Extension evidence is ALWAYS the strict predicate (upcoming, not a
  // callback, not created by THIS accept) regardless of the enroll gate —
  // a new rule with no legacy behavior to preserve, same posture as the
  // ownership loader.
  const liveRows = rows.filter((row) => {
    const day = rowDay(row.scheduled_date);
    if (!day || day < today) return false;
    if (isCallbackRow(row)) return false;
    if (row.source_estimate_id && String(row.source_estimate_id) === String(estimateId)) return false;
    return true;
  });

  // At-most-once per covered appointment (codex #3338 r7 dedup, refined by
  // r8): a SECOND tier-raising estimate saved before the first was accepted
  // freezes the same Bronze-origin plan, and accepting both must not
  // reprice or credit the same applications twice. Row reprices self-park
  // on the second pass (the frozen-price check no longer matches the
  // already-lowered price) but the prepaid credit has no natural guard —
  // prepaid_amount is untouched by design. The applied-extension audit row
  // commits atomically with the writes, so it is the reliable at-most-once
  // marker: a plan whose frozen appointments INTERSECT a prior extension's
  // covered appointments parks for owner review instead of re-applying —
  // while a disjoint same-family plan (the same family at another property)
  // still applies. FAIL CLOSED: audits without identities block their whole
  // family; if the probe cannot run, every family parks.
  let priorExtensionCoverage = [];
  try {
    const priorAudits = await database('activity_log')
      .where({ customer_id: customerId, action: 'waveguard_tier_extension_applied' })
      .select('metadata');
    for (const auditRow of priorAudits) {
      let meta;
      try {
        meta = typeof auditRow.metadata === 'string' ? JSON.parse(auditRow.metadata) : auditRow.metadata;
      } catch { meta = null; }
      if (!meta || String(meta.estimateId) === String(estimateId)) continue;
      priorExtensionCoverage.push({
        estimateId: meta.estimateId,
        families: new Set(Array.isArray(meta.families) ? meta.families : []),
        // Covered appointment identities (codex #3338 r8): a prior
        // extension blocks only the appointments it actually repriced or
        // credited — a same-family plan whose frozen rows are DISJOINT
        // (the same Bronze family at a different property) still applies.
        // An audit without identities (malformed) blocks its whole family,
        // fail closed.
        appliedRowIds: Array.isArray(meta.appliedRowIds)
          ? new Set(meta.appliedRowIds.map(String))
          : null,
      });
    }
  } catch (probeErr) {
    logger.warn(`[estimate-converter] prior-extension audit probe failed — parking the plan: ${probeErr.message}`);
    priorExtensionCoverage = null;
  }

  let creditTotal = 0;
  // Per-TERM credit accumulation (mint one ledger movement per prepay term,
  // not one aggregate): the annual-prepay refund clawback reverses by term,
  // so each grant row must carry exactly one term's marker and exactly that
  // term's dollars — an aggregate row naming several terms could only be
  // clawed back all-or-nothing.
  const creditByTerm = new Map();
  for (const svc of plan) {
    if (priorExtensionCoverage === null) {
      summary.reviewFamilies.push(`${svc.label || svc.key} (could not verify prior extensions — apply manually)`);
      summary.dirtyFamilies.push(svc.key);
      continue;
    }
    // ID-pinned apply (codex #3338 r10): only the appointments frozen at
    // save time — a same-family visit created between save and accept was
    // never shown on the card and must not be repriced or credited. Ids
    // survive reschedules (dates don't). A frozen row without identities
    // parks for review rather than falling back to family-wide matching.
    const frozenRowIds = Array.isArray(svc.rowIds) ? svc.rowIds.map(String) : [];
    if (!frozenRowIds.length) {
      summary.reviewFamilies.push(`${svc.label || svc.key} (no frozen appointment identities — apply manually)`);
      continue;
    }
    const priorHit = priorExtensionCoverage.find((prior) => (prior.appliedRowIds === null
      ? svc.keys.some((key) => prior.families.has(key))
      : frozenRowIds.some((id) => prior.appliedRowIds.has(id))));
    if (priorHit) {
      summary.reviewFamilies.push(
        `${svc.label || svc.key} (already extended via estimate #${priorHit.estimateId} — verify before applying again)`,
      );
      summary.dirtyFamilies.push(svc.key);
      continue;
    }
    let familyRows = liveRows.filter((row) => frozenRowIds.includes(String(row.id))
      && qualifyingKeysForRow(row).some((key) => svc.keys.includes(key)));
    if (!familyRows.length) {
      summary.skippedFamilies.push(svc.label || svc.key);
      continue;
    }
    // A frozen appointment missing from the live set (cancelled, moved into
    // the past, reclassified) was advertised on the card but will not be
    // honored — the family is PARTIAL and must not project as fully covered
    // (codex #3338 r7, sibling of r26: an all-missing family skips above and
    // never enters `families`, but a partially-missing one would otherwise
    // ride its applied sibling into appliedFamilies). Matched siblings
    // still apply.
    const matchedFrozenIds = new Set(familyRows.map((row) => String(row.id)));
    const missingFrozenRows = frozenRowIds.filter((id) => !matchedFrozenIds.has(id)).length;
    if (missingFrozenRows > 0) {
      summary.reviewFamilies.push(
        `${svc.label || svc.key} (${missingFrozenRows} frozen visit${missingFrozenRows === 1 ? '' : 's'} no longer eligible — verify manually)`,
      );
      summary.dirtyFamilies.push(svc.key);
    }
    // Composite visits and pre-minted invoices park (codex #3338 r24+r25):
    // a row with scheduled_service_addons nets the primary + add-ons into
    // one estimated_price (discounting the whole figure would discount the
    // non-qualifying add-ons too), and a row whose invoice was already
    // minted (Charge Now / pre-completion mint — the shared mint path
    // REUSES an existing invoice rather than rebuilding it) would keep
    // billing the old amount after a row-only reprice. Both are manual
    // territory. FAIL CLOSED: if either probe cannot run, the whole family
    // parks rather than risking a write the probe would have blocked.
    // Row lock over the family (mint-serialization fast-follow to codex
    // #3338 r7): every invoice-mint lane now takes FOR UPDATE on the visit
    // row before billing it, so holding the same lock from BEFORE the
    // invoice probe until this savepoint commits turns reprice-vs-mint
    // into a true serialization — a mint entering after our lock waits,
    // then sees the new price (or 409s on its stale snapshot); a mint that
    // committed before our lock leaves its invoice for the probe to park.
    // Lock order (scheduled_services → customers) matches the billing
    // helpers; ids sorted for a deterministic intra-table order. The locked
    // values are also the authoritative read for the reprice below —
    // including primary_line_price, which invoice lines PREFER over
    // estimated_price when present, so a reprice that ignored it would
    // leave the invoice billing the old figure with no race at all.
    // FAIL CLOSED: if the lock cannot be taken, the family parks.
    // The lock rides its own nested savepoint (guards round 1): a plain
    // try/catch cannot un-abort a Postgres transaction — a failed SELECT
    // would poison every later statement in this apply. The savepoint
    // rollback restores the transaction; the ROW LOCKS a successful
    // acquire takes survive the savepoint's release and persist to the end
    // of the outer transaction, which is exactly the hold we need.
    let lockedFamilyById;
    try {
      await database.transaction(async (lockSp) => {
        const lockedFamilyRows = await lockSp('scheduled_services')
          .whereIn('id', familyRows.map((row) => row.id))
          .orderBy('id')
          .forUpdate()
          .select('id', 'estimated_price', 'primary_line_price', 'annual_prepay_term_id');
        lockedFamilyById = new Map(lockedFamilyRows.map((row) => [String(row.id), row]));
      });
    } catch (lockErr) {
      logger.warn(`[estimate-converter] family row lock failed — parking ${svc.label || svc.key}: ${lockErr.message}`);
      summary.reviewFamilies.push(`${svc.label || svc.key} (could not lock appointments — apply manually)`);
      summary.dirtyFamilies.push(svc.key);
      continue;
    }
    let compositeOrInvoicedIds;
    try {
      const rowIds = familyRows.map((row) => row.id);
      const [addonRows, invoiceRows] = await Promise.all([
        database('scheduled_service_addons').whereIn('scheduled_service_id', rowIds).select('scheduled_service_id'),
        database('invoices').whereIn('scheduled_service_id', rowIds)
          .whereNot('status', 'void').select('scheduled_service_id'),
      ]);
      compositeOrInvoicedIds = new Set([
        ...addonRows.map((row) => String(row.scheduled_service_id)),
        ...invoiceRows.map((row) => String(row.scheduled_service_id)),
      ]);
    } catch (probeErr) {
      logger.warn(`[estimate-converter] extension addon/invoice probe failed — parking ${svc.label || svc.key}: ${probeErr.message}`);
      summary.reviewFamilies.push(`${svc.label || svc.key} (could not verify add-ons/invoices — apply manually)`);
      summary.dirtyFamilies.push(svc.key);
      continue;
    }
    const parkedComposite = familyRows.filter((row) => compositeOrInvoicedIds.has(String(row.id)));
    if (parkedComposite.length > 0) {
      summary.reviewFamilies.push(
        `${svc.label || svc.key} (${parkedComposite.length} visit${parkedComposite.length === 1 ? '' : 's'} with add-ons or an already-minted invoice — apply manually)`,
      );
      summary.dirtyFamilies.push(svc.key);
      familyRows = familyRows.filter((row) => !compositeOrInvoicedIds.has(String(row.id)));
      if (!familyRows.length) continue;
    }
    // Prepaid-vs-reprice classification comes from the LOCKED row (codex
    // #3344 r7): annual-prepay activation can stamp annual_prepay_term_id
    // between the unlocked liveRows read and the family lock above — the
    // stale object would route a now-covered visit to the reprice path,
    // lowering a price that will never be invoiced instead of issuing the
    // promised prepaid-difference credit. A row missing from the locked
    // set keeps its stale classification — BOTH downstream paths park such
    // rows as drift (reprice: !locked; credit: locked re-read misses it),
    // never write on them.
    const rowIsPrepaid = (row) => {
      const locked = lockedFamilyById.get(String(row.id));
      return locked ? !!locked.annual_prepay_term_id : !!row.annual_prepay_term_id;
    };
    const prepaidRows = familyRows.filter((row) => rowIsPrepaid(row));
    const repriceRows = familyRows.filter((row) => !rowIsPrepaid(row));
    let repriced = 0;
    let driftRows = 0;
    const repricedApplied = [];
    for (const row of repriceRows) {
      const locked = lockedFamilyById.get(String(row.id));
      // Row vanished between the unlocked read and the lock — no longer a
      // live application; the frozen figure no longer describes it.
      if (!locked) {
        driftRows += 1;
        continue;
      }
      const price = Number(locked.estimated_price);
      // Unpriced = NULL stays NULL (billing invariant 8) — but a FROZEN row
      // was priced at the basis when the card displayed it (the snapshot
      // never freezes unpriced rows), so a blank price now means the price
      // moved after save: park as drift (codex #3338 r26 — a silently
      // skipped appointment must not leave its family reading as fully
      // repriced). Never a $0 or invented write either way.
      if (!(price > 0)) {
        driftRows += 1;
        continue;
      }
      // FROZEN figure or nothing (codex #3338 r5): a row whose contracted
      // price moved after the estimate was saved gets NO automatic write —
      // a proportional delta would bill a figure the customer never saw,
      // and stamping the frozen figure could undo a legitimate post-save
      // price change. Drifted rows park for the owner (named in the
      // notification's review clause below). Exact cents (r9): even a
      // one-cent move is a different price than quoted.
      const matchesFrozen = extensionSameCents(price, svc.currentPerVisit);
      if (!matchesFrozen) {
        driftRows += 1;
        continue;
      }
      const next = Number(svc.newPerVisit);
      if (!(next > 0) || next >= price) continue;
      // primary_line_price is the figure invoice lines PREFER over
      // estimated_price when present (buildScheduledServiceInvoiceLines) —
      // a reprice that left it behind would lower the contracted price
      // while the invoice keeps billing the old one, no race required. A
      // set value that AGREES with the contracted price moves with it; a
      // set value that disagrees is a price structure this reprice doesn't
      // understand (add-ons already parked above) — park as drift.
      const primarySet = locked.primary_line_price !== null && locked.primary_line_price !== undefined;
      if (primarySet && !extensionSameCents(Number(locked.primary_line_price), price)) {
        driftRows += 1;
        continue;
      }
      // Concurrency guard (codex #3338 r14): the frozen-or-review invariant
      // must hold against a price edit landing between the row read and
      // this write — the predicate re-asserts the exact LOCKED price the
      // match was computed on (raw value, so pg numeric comparison is
      // exact). With the family lock held this cannot miss; it stays as a
      // belt against a lock refactor. Zero rows updated = drift.
      const casWhere = { id: row.id, estimated_price: locked.estimated_price };
      if (primarySet) casWhere.primary_line_price = locked.primary_line_price;
      const changed = await database('scheduled_services')
        .where(casWhere)
        .update({ estimated_price: next, ...(primarySet ? { primary_line_price: next } : {}) });
      if (!changed) {
        driftRows += 1;
        continue;
      }
      repriced += 1;
      repricedApplied.push({
        id: row.id,
        priorEstimated: locked.estimated_price,
        priorPrimary: locked.primary_line_price,
        primarySet,
      });
      summary.appliedRowIds.push(String(row.id));
    }
    // Mint race re-probe (codex #3338 r7, retained as belt-and-braces): the
    // family lock above now serializes every row-locking mint lane, so a
    // mid-apply invoice can only come from a writer that skipped the lock.
    // Re-probe after the writes and REVERT any repriced row whose invoice
    // appeared mid-apply — the recap must not read a visit as repriced
    // while its collectible invoice carries the old amount. FAIL CLOSED: a
    // failed re-probe reverts every row this family repriced.
    if (repricedApplied.length > 0) {
      let lateMintedIds = null;
      try {
        const lateRows = await database('invoices')
          .whereIn('scheduled_service_id', repricedApplied.map((row) => row.id))
          .whereNot('status', 'void').select('scheduled_service_id');
        lateMintedIds = new Set(lateRows.map((row) => String(row.scheduled_service_id)));
      } catch (probeErr) {
        logger.warn(`[estimate-converter] post-apply invoice re-probe failed — reverting ${svc.label || svc.key}: ${probeErr.message}`);
      }
      const revertRows = lateMintedIds === null
        ? repricedApplied
        : repricedApplied.filter((row) => lateMintedIds.has(String(row.id)));
      if (revertRows.length > 0) {
        for (const row of revertRows) {
          const reverted = await database('scheduled_services')
            .where({ id: row.id, estimated_price: Number(svc.newPerVisit) })
            .update({
              estimated_price: row.priorEstimated,
              ...(row.primarySet ? { primary_line_price: row.priorPrimary } : {}),
            });
          if (!reverted) {
            // Our own in-transaction write is gone — nothing sane can
            // continue; the caller's catch parks the whole extension.
            throw new Error(`extension revert failed for scheduled service ${row.id}`);
          }
          repriced -= 1;
          summary.appliedRowIds = summary.appliedRowIds.filter((id) => id !== String(row.id));
        }
        summary.reviewFamilies.push(
          `${svc.label || svc.key} (${revertRows.length} visit${revertRows.length === 1 ? '' : 's'} invoiced during apply — reverted, adjust manually)`,
        );
        summary.dirtyFamilies.push(svc.key);
      }
    }
    if (driftRows > 0) {
      summary.reviewFamilies.push(
        `${svc.label || svc.key} (${driftRows} visit${driftRows === 1 ? '' : 's'} priced differently than quoted — apply manually)`,
      );
      summary.dirtyFamilies.push(svc.key);
    }
    if (repriced > 0) {
      summary.repricedRowCount += repriced;
      svc.keys.forEach((key) => { if (!summary.families.includes(key)) summary.families.push(key); });
      // "/application" is the one price unit on every rendered discount
      // (owner 2026-08-10, same ruling as the customer card) — "visits"
      // stays schedule language only.
      summary.familyLines.push(
        `${svc.label || svc.key} $${Number(svc.currentPerVisit).toFixed(2)} → $${Number(svc.newPerVisit).toFixed(2)}/application (${repriced} upcoming)`,
      );
    }
    if (prepaidRows.length > 0) {
      // The credit derives from the PAID allocation, never the list row
      // price (codex #3338 r21): a prepaid visit's prepaid_amount is the
      // DISCOUNTED splitCoverageAmount slice, so pct × estimated_price
      // would stack the tier delta on top of the prepay incentive and
      // overcredit every covered application. Within that, FROZEN figure
      // or nothing (same doctrine as the reprice path): the per-row credit
      // is the exact perVisitSavings the card displayed — recomputed pct
      // math can land a half-cent boundary a penny off the displayed
      // figure — and it applies only while the row's paid allocation still
      // equals the frozen basis. A re-split term, like a drifted price,
      // parks; a row without a usable allocation parks. Never a guessed
      // credit.
      const frozenBasis = Number(svc.currentPerVisit);
      const frozenSavings = Number(svc.perVisitSavings);
      let familyCredit = 0;
      let creditedRows = 0;
      let allocationGaps = 0;
      let allocationDrift = 0;
      // The allocations are RE-READ under FOR UPDATE inside this
      // transaction (codex #3338 r7): annual-prepay cancellation, refund,
      // and window edits mutate prepaid_amount, and a credit computed from
      // the earlier unlocked read could pay applications that are no longer
      // prepaid. The row lock makes those writers wait until this accept
      // commits; a row whose term or allocation no longer matches the
      // frozen basis parks. FAIL CLOSED: if the locked read cannot run, the
      // family parks uncredited.
      let lockedById;
      try {
        const lockedRows = await database('scheduled_services')
          .whereIn('id', prepaidRows.map((row) => row.id))
          .forUpdate()
          .select('id', 'prepaid_amount', 'annual_prepay_term_id');
        lockedById = new Map(lockedRows.map((row) => [String(row.id), row]));
      } catch (lockErr) {
        logger.warn(`[estimate-converter] prepaid allocation lock failed — parking ${svc.label || svc.key}: ${lockErr.message}`);
        summary.reviewFamilies.push(`${svc.label || svc.key} (could not verify paid allocations — credit manually)`);
        summary.dirtyFamilies.push(svc.key);
        lockedById = null;
      }
      if (lockedById === null) continue;
      for (const row of prepaidRows) {
        const locked = lockedById.get(String(row.id));
        if (!locked || !locked.annual_prepay_term_id) {
          // Row vanished or its prepay term was cleared since the read —
          // no longer a prepaid application; the frozen figure no longer
          // describes it.
          allocationDrift += 1;
          continue;
        }
        const allocation = Number(locked.prepaid_amount);
        if (!(frozenSavings > 0) || !(allocation > 0)) {
          allocationGaps += 1;
          continue;
        }
        // Exact cents (codex #3338 r9): a one-cent-different allocation is
        // a different paid slice — the frozen savings no longer describes it.
        if (!extensionSameCents(allocation, frozenBasis)) {
          allocationDrift += 1;
          continue;
        }
        familyCredit = Math.round((familyCredit + frozenSavings) * 100) / 100;
        creditedRows += 1;
        summary.appliedRowIds.push(String(row.id));
        // Term breadcrumb (codex #3338 r27, upgraded from breadcrumb to
        // mechanism): each term's slice accumulates separately so the
        // grant below can mint one ledger row per term, carrying the
        // "(term <id>, estimate <id>)" marker the annual-prepay refund
        // clawback reverses by.
        const termKey = String(locked.annual_prepay_term_id);
        creditByTerm.set(termKey, Math.round(((creditByTerm.get(termKey) || 0) + frozenSavings) * 100) / 100);
      }
      if (allocationGaps > 0) {
        summary.reviewFamilies.push(
          `${svc.label || svc.key} (${allocationGaps} prepaid visit${allocationGaps === 1 ? '' : 's'} without a usable paid allocation — credit manually)`,
        );
        summary.dirtyFamilies.push(svc.key);
      }
      if (allocationDrift > 0) {
        summary.reviewFamilies.push(
          `${svc.label || svc.key} (${allocationDrift} prepaid visit${allocationDrift === 1 ? '' : 's'} whose paid allocation changed since the estimate — credit manually)`,
        );
        summary.dirtyFamilies.push(svc.key);
      }
      if (familyCredit > 0) {
        creditTotal = Math.round((creditTotal + familyCredit) * 100) / 100;
        summary.creditLines.push(
          `${svc.label || svc.key} $${familyCredit.toFixed(2)} (${creditedRows} prepaid application${creditedRows === 1 ? '' : 's'} × $${frozenSavings.toFixed(2)}/application off the paid allocation)`,
        );
        svc.keys.forEach((key) => { if (!summary.families.includes(key)) summary.families.push(key); });
      }
    }
  }

  if (creditTotal > 0) {
    const { postCreditMovement, WAVEGUARD_EXTENSION_CREDIT_BY } = require('./customer-credit');
    // One ledger movement PER TERM (refund-clawback fast-follow): the
    // annual-prepay refund flow reverses this credit class term-by-term —
    // an aggregate row naming several terms could only be clawed back
    // all-or-nothing. Each grant carries:
    //  - the "(term <id>, estimate <id>)" marker the reversal selects by
    //    (LIKE '%term <id>,%') and dedupes on — unique per grant, since the
    //    at-most-once audit blocks the same estimate re-crediting a term;
    //  - invoice_id = the term's PREPAY invoice, the same anchor the
    //    pending-completion sweep leg uses to detect a refunded term whose
    //    in-line clawback was lost.
    // Sanity: the per-term map is built from the same frozenSavings adds as
    // creditTotal, so the sum matches by construction; assert anyway —
    // a mismatch means a bookkeeping bug and must park, not underpost.
    const perTermSum = [...creditByTerm.values()].reduce((sum, amt) => Math.round((sum + amt) * 100) / 100, 0);
    if (Math.round(perTermSum * 100) !== Math.round(creditTotal * 100)) {
      throw new Error(`extension credit split mismatch (total ${creditTotal}, per-term ${perTermSum})`);
    }
    let prepayInvoiceByTerm = new Map();
    try {
      // Nested savepoint, not a bare catch (guards round 1): a failed
      // SELECT would abort the outer transaction and the marker-only
      // fallback below could never post — the savepoint rollback is what
      // actually makes this lookup best-effort. The marker alone still
      // supports the in-line clawback; the grant just loses its
      // sweep-recovery anchor.
      await database.transaction(async (anchorSp) => {
        const termRows = await anchorSp('annual_prepay_terms')
          .whereIn('id', [...creditByTerm.keys()])
          .select('id', 'prepay_invoice_id');
        prepayInvoiceByTerm = new Map(termRows.map((row) => [String(row.id), row.prepay_invoice_id || null]));
      });
    } catch (termErr) {
      prepayInvoiceByTerm = new Map();
      logger.warn(`[estimate-converter] prepay-invoice anchor lookup failed for extension credit: ${termErr.message}`);
    }
    for (const [termId, termCredit] of [...creditByTerm.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      await postCreditMovement({
        customerId,
        delta: termCredit,
        source: 'adjustment',
        invoiceId: prepayInvoiceByTerm.get(termId) || null,
        note: `WaveGuard ${activatedTier} extension — prepaid-term difference (term ${termId}, estimate ${estimateId})`,
        createdBy: WAVEGUARD_EXTENSION_CREDIT_BY,
        // First event of the marker's grant/claw/restore log — insert-order
        // stamped so the log's created_at ordering is the true event order.
        stampInsertOrder: true,
      }, database.isTransaction ? database : null);
    }
    summary.creditAmount = creditTotal;
  }

  summary.applied = summary.repricedRowCount > 0 || summary.creditAmount > 0;
  summary.monthlyRateReviewNeeded = summary.applied && monthlyLaneMember === true;
  if (summary.applied) {
    // Audit rides the same savepoint as the writes — extension-with-audit
    // or clean rollback, never one without the other.
    await database('activity_log').insert({
      customer_id: customerId,
      action: 'waveguard_tier_extension_applied',
      description: `WaveGuard ${activatedTier} extension: ${summary.repricedRowCount} upcoming visit(s) repriced${summary.creditAmount > 0 ? `, $${summary.creditAmount.toFixed(2)} prepaid-difference credit` : ''} (estimate #${estimateId})`,
      metadata: JSON.stringify({
        estimateId,
        tier: activatedTier,
        families: summary.families,
        // The exact appointments repriced/credited — the dedup key a later
        // accept's at-most-once check intersects against (codex #3338 r8).
        appliedRowIds: [...summary.appliedRowIds].sort(),
        repricedRowCount: summary.repricedRowCount,
        familyLines: summary.familyLines,
        creditAmount: summary.creditAmount,
        creditLines: summary.creditLines,
        skippedFamilies: summary.skippedFamilies,
        reviewFamilies: summary.reviewFamilies,
        monthlyRateReviewNeeded: summary.monthlyRateReviewNeeded,
      }),
    });
  }
  return summary;
}

// An ADD-ON accept (existing recurring customer buying a NEW service family)
// must not clobber monthly_rate with just the add-on's monthly: for a monthly
// member the billing cron charges monthly_rate directly, so the overwrite
// silently swaps their whole bill for the add-on's slice; for per-application
// customers the rate feeds MRR, LTV, and every membership predicate. The
// customer's total becomes existing + add-on (the combined-tier quote card
// promises exactly that: additions are discounted "without repricing current
// service"). A SAME-family accept (re-quote/reprice — the #3228 adoption
// path, which stamps source_estimate_id on the adopted row before conversion
// runs) keeps the replace semantic: the new quote IS that plan's new price.
//
// Returns the existing rate to SUM onto when this accept is a true add-on;
// 0 in every other case (fail-safe: any classification doubt → replace,
// the pre-existing behavior). Live pipeline stages only — a churned/dormant
// re-signup's stale rate must never be summed back in.
// Full classification context for an accept against the customer's existing
// billed plans. addOnBase carries the #3241 sum semantics (existing rate for
// a proven-disjoint add-on, else 0); hadOtherLiveFamilies feeds the
// plan-rate ledger's review signal (a legacy multi-plan customer whose
// un-splittable scalar is being replaced — the owner hand-fix case, now
// surfaced instead of silent).
// The customer's other live recurring plan rows the add-on classifier reads
// (classifyAddOnAcceptContext), and the family each one classifies to.
// Exported so the Intelligence Bar accept_estimate card pins exactly this
// evidence and the accept re-checks it under its locks.
function otherPlanRowsQuery(conn, { customerId, estimateId, adoptedExistingAppointmentId = null }) {
  const { TERMINAL_STATUSES } = require('./waveguard-existing-services');
  return conn('scheduled_services')
    .leftJoin('services', 'scheduled_services.service_id', 'services.id')
    .select(
      'scheduled_services.id',
      'scheduled_services.service_type',
      'scheduled_services.is_callback',
      'scheduled_services.property_id',
      'scheduled_services.service_address_line1',
      'scheduled_services.service_address_line2',
      'scheduled_services.service_address_city',
      'scheduled_services.service_address_zip',
      'scheduled_services.source_estimate_id',
      'services.service_key as catalog_service_key',
      'services.name as catalog_service_name',
    )
    .where('scheduled_services.customer_id', customerId)
    .whereNotIn('scheduled_services.status', TERMINAL_STATUSES)
    .where('scheduled_services.is_recurring', true)
    .where((builder) => {
      builder
        .whereNull('scheduled_services.source_estimate_id')
        .orWhereNot('scheduled_services.source_estimate_id', estimateId);
      if (adoptedExistingAppointmentId) {
        builder.orWhere('scheduled_services.id', adoptedExistingAppointmentId);
      }
    });
}

function planRowFamily(row) {
  const { serviceFamilyKeyForAdoption } = require('../routes/estimate-public');
  return serviceFamilyKeyForAdoption({
    service: row.catalog_service_key || null,
    name: row.catalog_service_name || null,
    service_type: row.service_type,
  });
}

// Every input the classifier reads from those rows, sorted: id, family, the
// property scoping fields, and the address / property of the estimate each
// row was sourced from (scopePlanRowsToEstimateProperty reads them).
async function otherPlanRowsPin(conn, { customerId, estimateId }) {
  const rows = (await otherPlanRowsQuery(conn, { customerId, estimateId }) || [])
    .filter((row) => row && row.is_callback !== true);
  const sourceIds = [...new Set(rows.map((row) => row.source_estimate_id).filter(Boolean))];
  const sources = sourceIds.length
    ? await conn('estimates').whereIn('id', sourceIds).select('id', 'address', 'property_id')
    : [];
  const sourceOf = new Map((sources || []).map((e) => [String(e.id), `${e.address || ''}~${e.property_id || ''}`]));
  return rows
    .map((row) => [
      row.id, planRowFamily(row) || '', row.property_id || '', row.service_address_line1 || '', row.service_address_line2 || '',
      row.service_address_city || '', row.service_address_zip || '', row.source_estimate_id || '',
      row.source_estimate_id ? (sourceOf.get(String(row.source_estimate_id)) || '') : '',
    ].join('|'))
    .sort()
    .join(',');
}

// The lawn profile writes an accept makes (saveLawnProfileFromEstimate): the
// grass type to fill (COALESCE — only when the profile has none) and whether
// the estimate's lawn size is applied (an estimate that sells a lawn;
// lawn-size-sync applyEstimateLawnSqft then decides the target). Pure.
function lawnProfileWrites(recurringServices, estimateData) {
  // Fail-soft like both writes: a bad payload means no write, never a broken accept.
  try {
    return {
      grass: grassTypeToPersist(recurringServices, estimateData),
      writesLawnSize: sellsLawn(recurringServices, estimateData),
    };
  } catch (err) {
    logger.warn?.(`[estimate-converter] lawn profile writes skipped: ${err.message}`);
    return { grass: null, writesLawnSize: false };
  }
}

function linkedVisitsAfterCardError() {
  const err = new Error('The estimate, the customer or the bill changed after the card was shown. Nothing was changed.');
  err.code = 'preview_changed';
  err.isOperational = true;
  err.status = 409;
  err.statusCode = 409;
  return err;
}

// A commercial recurring line (convertEstimate's hasCommercialRecurring).
function hasCommercialRecurringLine(services = []) {
  return services.some((svc) => String(recurringServiceKey(svc) || '').startsWith('commercial_'));
}

async function classifyAddOnAcceptContext({
  database, estimateId, estimate, estimateData, customer,
  adoptedExistingAppointmentId = null,
  // strict: a classifier that cannot read its evidence THROWS (an operational
  // 409) instead of falling back to replace semantics. The Intelligence Bar
  // card approves one classification; guessing another at commit would bill
  // on terms the operator never saw.
  strict = false,
} = {}) {
  // sameFamilyAtOtherProperty: does a live same-family plan row provably sit
  // at ANOTHER property? Feeds the ledger-attribution bypass decision (codex
  // #3431 r2 P1) — same-family plans at different properties share one
  // (customer, family) component key, so attribution must be bypassed; when
  // the answer is a proven FALSE the accept goes through applyAcceptToLedger,
  // which preserves unrelated families' slices. null = unknown (classifier
  // didn't run / errored) → conservative bypass.
  const none = { addOnBase: 0, hadOtherLiveFamilies: false, sameFamilyAtOtherProperty: null };
  const existingMonthlyRate = Number(customer?.monthly_rate);
  if (!['active_customer', 'won', 'at_risk'].includes(customer?.pipeline_stage)
    || !Number.isFinite(existingMonthlyRate) || !(existingMonthlyRate > 0)) {
    return none;
  }
  try {
    // Lazy require — estimate-public requires this module inline only, so a
    // function-scope require cannot create a load cycle. Same classifier
    // spine as the adoption gate (one taxonomy, #3228 r5).
    // EVERY recurring line's family, not the adoption helper's primary-only
    // set (codex #3241 r2 P1): estimateFamilyKeysForAdoption deliberately
    // narrows a mixed estimate to its primary family (pest whenever
    // present), so an active T&S customer accepting a pest+T&S estimate
    // would look cross-family and get the old rate summed onto a total
    // that already re-prices T&S. Overlap must see the full family union.
    const {
      serviceFamilyKeyForAdoption,
      appointmentMatchesEstimateFamily,
    } = require('../routes/estimate-public');
    // ONE canonical line source shared with the ledger slicer (codex #3245
    // r18, superseding the #3241 r4 rodent-only supplement union): the
    // acceptance path's recurringServicesWithSupplements — recurring rows,
    // engine lineItems, rodent AND palm supplement reconstruction across
    // every container shape — so classification and slicing can never
    // disagree about which services an accept carries.
    const { acceptedRecurringBillingLines } = require('./plan-rate-ledger');
    const familyKeys = new Set(
      acceptedRecurringBillingLines(estimateData)
        .map((svc) => serviceFamilyKeyForAdoption(svc))
        .filter(Boolean),
    );
    if (familyKeys.size === 0) return none;
    // The customer's BILLED plan rows: live recurring rows, using the SAME
    // coverage semantics as loadActiveRecurringServiceRows (waveguard-
    // existing-services): NOT IN TERMINAL_STATUSES and NO future-only date
    // cutoff (codex #3241 r5 — a visit still en_route/on_site across ET
    // midnight is the customer's plan all the same). is_recurring=true is
    // the billed-plan evidence: ad-hoc one-time bookings never contribute
    // to monthly_rate. Callbacks never represent a plan.
    //
    // Rows sourced from THIS estimate are excluded — the picker path's
    // committed reservation row is this accept's OWN new booking — EXCEPT
    // the genuinely ADOPTED pre-existing appointment (codex r4/r5): it
    // carries this estimate's source_estimate_id since the adoption stamp,
    // but it existed before this accept, so it re-enters BY ID and stands
    // on its own evidence — a billed-plan (is_recurring) same-family row
    // forces replace, while an adopted ad-hoc visit (is_recurring=false,
    // filtered here) proves nothing and a disjoint billed plan still sums.
    // Savepoint-confined (codex #3241 r1, mirroring the prior-services
    // lookup): a SQL error on the caller's accept transaction would abort
    // the whole transaction — the catch below could then only return 0
    // while the customer update still failed, turning this optional lookup
    // into an acceptance-killer instead of the advertised replace fallback.
    const otherPlanRows = await database.transaction((sp) => otherPlanRowsQuery(sp, {
      customerId: customer.id, estimateId, adoptedExistingAppointmentId,
    }));
    let planRows = (Array.isArray(otherPlanRows) ? otherPlanRows : [])
      .filter((row) => row && row.is_callback !== true);
    if (planRows.length === 0) return none;
    // Fail CLOSED on unclassifiable plan rows (codex #3241 r3): a legacy/
    // generic row that resolves to NO family can't prove it's a different
    // family — treating it as disjoint would sum the old rate onto an
    // estimate that may re-price that very plan. Unknown → replace.
    // The REVIEW signal (hadOtherLiveFamilies) reads ALL live plan rows
    // first — an unclassifiable or other-family row anywhere on the
    // account is other live plan money the owner should eyeball when a
    // replace lands.
    const rowFamilyFor = planRowFamily;
    const allRowFamilies = planRows.map(rowFamilyFor);
    const hadOtherLiveFamilies = allRowFamilies.some((family, i) => !family
      || !appointmentMatchesEstimateFamily(planRows[i], familyKeys));
    // Street scope FIRST (codex #3244 r8): an unclassifiable row stamped to
    // ANOTHER property can't be replacement evidence for this one — letting
    // it trip the fail-closed check would replace an account-level
    // monthly_rate with just this property's price. The fail-closed
    // classifiability bar then applies only to rows that could actually be
    // replacement evidence (this property's).
    const droppedOtherPropertyRows = [];
    planRows = await scopePlanRowsToEstimateProperty(planRows);
    // Only rows PROVABLY at another property land in dropped (locatable-but-
    // elsewhere; unlocatable rows are kept, fail closed) — so a same-family
    // hit here is proof of the merged-component hazard, and its absence is
    // proof the accept is safe to attribute through the ledger.
    const sameFamilyAtOtherProperty = droppedOtherPropertyRows
      .some((row) => appointmentMatchesEstimateFamily(row, familyKeys));
    if (planRows.length === 0) return { addOnBase: existingMonthlyRate, hadOtherLiveFamilies, sameFamilyAtOtherProperty };
    const everyRowClassifiable = planRows.every(rowFamilyFor);
    if (!everyRowClassifiable) {
      return { addOnBase: 0, hadOtherLiveFamilies, sameFamilyAtOtherProperty };
    }
    // Property-scoped replace evidence (codex #3244 r2; widened to EVERY
    // addressed estimate on codex #3431 r1 P1): a same-family plan at
    // ANOTHER property is a true ADD-ON — property #1's pest plan must not
    // classify property #2's pest plan as a re-quote (which would REPLACE
    // monthly_rate with one property's rate and under-bill a monthly
    // member). Ungrouped new-property accepts hit the identical shape now
    // that the adoption/series scope admits them. Replace evidence is
    // scoped to rows at THIS estimate's address: stamped rows compare by
    // service_address_line1, unstamped rows resolve via their creating
    // estimate's address, then the customer's primary street; rows that
    // still can't be located keep their replace vote (fail closed).
    // Single-property accepts are unaffected: every row resolves to the
    // estimate's own street and is kept.
    async function scopePlanRowsToEstimateProperty(rows) {
      // property_id is authoritative when BOTH sides carry it (codex #3431
      // r4 P1): an estimate whose address is blank or rejected as
      // non-address evidence but which is LINKED to a property must still
      // scope — otherwise the old property's same-family plan reads as
      // replacement evidence and the accepted property's series never
      // seeds, the exact cascade this lane fixes.
      const estimatePid = estimate?.property_id ? String(estimate.property_id) : '';
      if (!estimate?.address && !estimatePid) return rows;
      // Unit-aware keys (codex #3431 r2 P1): the estimate's unit
      // discriminates only when it supplies one — a unitless legacy estimate
      // at the customer's unit-bearing primary is the SAME property, and
      // mis-classifying it as another property's money would double
      // monthly_rate on a plain re-quote.
      const { makeEstimateScopeKeys, sameScopeKey, scopeKeyLacksLocality } = require('./estimate-property-linkage');
      const scopeKeys = estimate?.address ? makeEstimateScopeKeys(estimate.address) : null;
      const estimateStreet = scopeKeys ? scopeKeys.estimateKey : '';
      if (!estimateStreet && !estimatePid) return rows;
      return database.transaction(async (sp) => {
        // primaryKey (unitless-compat vs the customer's own primary) for
        // the retained-key compares; BLIND keys for street-IDENTITY
        // questions — a unit token is not street identity, so borrow/
        // different-street proofs must not read "Apt 4" as a different
        // street (codex #3431 r9).
        const customerPrimaryStreet = scopeKeys
          ? scopeKeys.primaryKey(customer?.address_line1, customer?.address_line2, customer?.city, customer?.zip)
          : '';
        const primaryBlind = scopeKeys
          ? scopeKeys.blindKey(customer?.address_line1, customer?.address_line2, customer?.city, customer?.zip)
          : '';
        // RETAINED (unit-bearing) primary key: the unit-only-mismatch
        // fallback below must prove the row is the PRIMARY's own unit
        // (codex #3431 r11) — a unitless estimate means the primary, so
        // only the primary's stamped unit is compatible; any OTHER unit
        // at the street is another property.
        const customerPrimaryRetained = scopeKeys
          ? scopeKeys.candidateKey(customer?.address_line1, customer?.address_line2, customer?.city, customer?.zip)
          : '';
        const streetSegment = (key) => String(key || '').split('|')[0];
        // Street-only ESTIMATE key (codex #3431 r4): borrow the primary's
        // locality when the streets agree, so a same-named street stamped
        // in another city can't wildcard-match through sameScopeKey.
        let effectiveEstimateStreet = estimateStreet;
        let effectiveEstimateBlind = scopeKeys ? scopeKeys.blindEstimateKey : '';
        if (estimateStreet && scopeKeyLacksLocality(estimateStreet)
          && customerPrimaryStreet && streetSegment(effectiveEstimateBlind) === streetSegment(primaryBlind)) {
          effectiveEstimateStreet = customerPrimaryStreet;
          effectiveEstimateBlind = primaryBlind;
        }
        const kept = [];
        for (const row of rows) {
          // One source-estimate read per row, shared by the pid recovery
          // and the address recovery below (codex #3431 r10: the creating
          // estimate's property_id distinguishes an unstamped legacy row
          // when the accepting estimate is pid-linked with no usable
          // address — neither the both-ids branch nor the address branch
          // could).
          let srcEstimateRow = null;
          const loadSourceEstimate = async () => {
            if (srcEstimateRow === null && row.source_estimate_id) {
              srcEstimateRow = (await sp('estimates').where({ id: row.source_estimate_id }).first('address', 'property_id')) || false;
            }
            return srcEstimateRow || null;
          };
          if (estimatePid) {
            let rowPid = row.property_id ? String(row.property_id) : '';
            if (!rowPid) {
              const src = await loadSourceEstimate();
              if (src?.property_id) rowPid = String(src.property_id);
            }
            if (rowPid) {
              if (rowPid === estimatePid) kept.push(row);
              else droppedOtherPropertyRows.push(row);
              continue;
            }
          }
          if (!estimateStreet) {
            // Linked-estimate scope with an unlocated row: cannot prove the
            // row is elsewhere — fail closed (replace vote).
            kept.push(row);
            continue;
          }
          let street = scopeKeys.candidateKey(row.service_address_line1, row.service_address_line2, row.service_address_city, row.service_address_zip);
          let rowBlind = scopeKeys.blindKey(row.service_address_line1, row.service_address_line2, row.service_address_city, row.service_address_zip);
          if ((!street || scopeKeyLacksLocality(street)) && row.source_estimate_id) {
            const src = await loadSourceEstimate();
            const recovered = scopeKeys.candidateKeyFromRaw(src?.address);
            if (recovered) {
              street = recovered;
              rowBlind = scopeKeys.blindKeyFromRaw(src?.address);
            }
          }
          // Locality-less ROW key after recovery (codex #3431 r4/r5):
          // borrow the primary's locality when the (unit-blind) streets
          // agree; a PLAINLY DIFFERENT street token is itself property
          // proof (r5 — a legacy line1-only secondary-property row must
          // not read as replace evidence just because its city is
          // unrecorded); only an equal street token with unprovable
          // locality fails closed (kept, and never counted as "provably
          // elsewhere").
          if (street && scopeKeyLacksLocality(street)) {
            if (customerPrimaryStreet && streetSegment(rowBlind) === streetSegment(primaryBlind)) {
              street = customerPrimaryStreet;
              rowBlind = primaryBlind;
            } else if (streetSegment(rowBlind) !== streetSegment(effectiveEstimateBlind)) {
              droppedOtherPropertyRows.push(row);
              continue;
            } else {
              kept.push(row);
              continue;
            }
          }
          if (!street) {
            street = customerPrimaryStreet;
            rowBlind = primaryBlind;
          }
          // DELIBERATE divergence from the adoption predicate's shared-
          // locality requirement (codex #3431 r6): a street match on
          // disjoint locality evidence (city-only vs zip-only) stays KEPT
          // here. Kept = replace evidence = this module's documented
          // doubt-direction (#3241: any classification doubt → replace);
          // dropping on non-proof would instead SUM the old rate onto a
          // same-property re-quote (doubling monthly_rate — the exact r2
          // harm) and falsely count the row as provably-elsewhere for the
          // attribution bypass. Adoption can afford to refuse (the slot
          // picker recovers); rate classification cannot.
          //
          // UNIT-ONLY mismatch is unprovable ONLY for the PRIMARY's own
          // unit (codex #3431 r9/r11): candidate keys retain unit
          // identity, so a unitless estimate (which means the primary) at
          // the customer's own stamped "Apt 4" row mismatches on the
          // retained keys — the blind keys agree AND the row's retained
          // key equals the unit-bearing primary key, so dropping it would
          // double the rate on a plain re-quote. Kept (fail closed). Any
          // OTHER unit at the street (retained key ≠ primary's) is
          // another property and stays dropped.
          if (!street || sameScopeKey(street, effectiveEstimateStreet)) kept.push(row);
          else if (rowBlind && effectiveEstimateBlind && sameScopeKey(rowBlind, effectiveEstimateBlind)
            && customerPrimaryRetained && sameScopeKey(street, customerPrimaryRetained)) kept.push(row);
          else droppedOtherPropertyRows.push(row);
        }
        return kept;
      });
    }
    if (!planRows.some((row) => appointmentMatchesEstimateFamily(row, familyKeys))) {
      return { addOnBase: existingMonthlyRate, hadOtherLiveFamilies, sameFamilyAtOtherProperty };
    }
    return { addOnBase: 0, hadOtherLiveFamilies, sameFamilyAtOtherProperty };
  } catch (addOnErr) {
    if (strict) {
      logger.warn(`[estimate-converter] add-on rate classification failed for customer ${customer?.id} (strict, accept refused): ${addOnErr.message}`);
      throw Object.assign(new Error('Could not read the customer\'s other plans to price this accept. Nothing was changed. Try again, or use Mark accepted on the estimate page.'), {
        isOperational: true, statusCode: 409, code: 'add_on_classification_unavailable',
      });
    }
    logger.warn(`[estimate-converter] add-on rate classification failed for customer ${customer?.id} (monthly_rate keeps replace semantics): ${addOnErr.message}`);
    return none;
  }
}

function calculateAnnualPrepayAmount(monthlyRate) {
  return Math.round((parseFloat(monthlyRate || 0) || 0) * 12 * 100) / 100;
}

function roundMoney(value) {
  const amount = Number(value || 0);
  return Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) / 100 : 0;
}

function resolveFirstApplicationAmount({
  firstApplicationAmount,
  billingCadence,
  perApplicationAmount,
  monthlyRate,
  allowFallback = true,
} = {}) {
  const explicit = roundMoney(firstApplicationAmount);
  if (explicit > 0) return explicit;
  if (allowFallback === false) return 0;
  // The plan's true per-visit price outranks the cadence amount — the two
  // differ exactly when the billing display cadence isn't the visit cadence
  // (see perApplicationChargeAmount in billing-cadence.js).
  const perApp = roundMoney(perApplicationAmount);
  if (perApp > 0) return perApp;
  const cadenceAmount = roundMoney(billingCadence?.amount);
  if (cadenceAmount > 0) return cadenceAmount;
  return roundMoney(monthlyRate);
}

function canAutoSendDraftInvoice({ billingTerm = 'standard', annualPrepayTermId = null } = {}) {
  return billingTerm !== 'prepay_annual' || !!annualPrepayTermId;
}

function shouldAttachScheduledServiceToStandardDraftInvoice({
  firstApplicationAmount,
  firstScheduledServiceId,
} = {}) {
  return !!firstScheduledServiceId && roundMoney(firstApplicationAmount) > 0;
}

// Stamps scheduled_services.first_application_invoice_id on every member a
// freshly-minted combined first-application invoice covers — the reserved
// anchor AND each promoted same-trip sibling ACTUALLY PROMOTED for this
// accept (memberIds, passed by the caller) — in the SAME transaction the
// invoice itself commits in. Durable provenance for
// first-application-sibling-split.js's sweep, replacing its old structural
// guessing (Codex P1, PR #5021 pre-push): an unpriced sibling with no live
// invoice of its own could not be told apart from a genuinely separate,
// independently-billed recurring program that simply hadn't been invoiced
// yet — this records the real relationship once, at the source, instead.
//
// memberIds is the caller's OWN authoritative membership list (Codex
// round-12 P2): estimate-converter.js's own reserved-accept promotion loop
// and estimate-public.js's two mint sites pass the ids they actually just
// inserted/promoted for THIS accept. A same-date RECONSTRUCTION (the prior
// design) could also catch a pre-existing, separately accepted or already
// priced program that merely happens to share the anchor's date — a false
// "split this invoice" alert waiting to happen. So every id in memberIds
// is still independently verified here (same customer, same estimate,
// top-level, recurring, estimated_price IS NULL) before it is stamped —
// never trusted blindly — so a bad id passed by a caller can never stamp
// an unrelated row. No memberIds (or none that verify) means no sibling to
// cover: a single-program accept is never stamped as a pair, so the
// sweep's own membership query (first_application_invoice_id IS NOT NULL,
// grouped) never sees a group of one.
async function stampCombinedFirstApplicationInvoiceCoverage(trx, { invoiceId, anchorId, memberIds = [] } = {}) {
  if (!invoiceId || !anchorId) return;
  const candidateIds = [...new Set((Array.isArray(memberIds) ? memberIds : [])
    .map((id) => (id != null ? String(id) : null))
    .filter((id) => id && id !== String(anchorId)))];
  if (!candidateIds.length) return; // single-program accept — never stamped as a pair
  const anchor = await trx('scheduled_services').where({ id: anchorId })
    .first('customer_id', 'source_estimate_id');
  if (!anchor || !anchor.source_estimate_id) return;
  const verifiedSiblings = await trx('scheduled_services')
    .whereIn('id', candidateIds)
    .where({
      customer_id: anchor.customer_id,
      source_estimate_id: anchor.source_estimate_id,
      is_recurring: true,
    })
    .whereNull('recurring_parent_id')
    .whereNull('estimated_price')
    .select('id');
  if (!verifiedSiblings.length) return; // no VERIFIED sibling — never stamped as a pair
  const memberIdsToStamp = [anchorId, ...verifiedSiblings.map((s) => s.id)];
  await trx('scheduled_services').whereIn('id', memberIdsToStamp).update({ first_application_invoice_id: invoiceId });
}

function normalizeEstimateData(value) {
  if (!value) return {};
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch { return {}; }
  }
  return value;
}

const MISTING_INSTALL_FALLBACK_NAME = 'Mosquito Misting System Installation';
const MISTING_PROPOSAL_SECTIONS = ['buildings', 'programs', 'correctiveWork'];

// The priced amount of a stored row (first positive of the money fields), or null.
function mistingRowPrice(row) {
  return firstPositiveNumber(row.price, row.amount, row.total, row.priceAfterDiscount, row.totalAfterDiscount);
}

// Several sold installs -> { amount: total, description, lines: [{ amount, description }] }; none -> null. The invoices emit one marked
// line per entry; every total, preview and divider uses the total.
function packMistingInstall(entries) {
  if (!entries.length) return null;
  const amount = roundMoney(entries.reduce((sum, entry) => sum + entry.amount, 0));
  const description = entries.length === 1 ? entries[0].description : `${MISTING_INSTALL_FALLBACK_NAME} (${entries.length} systems)`;
  return { amount, description, lines: entries };
}

// An AUTHORED itemized proposal is the accepted quote and may sell an install per building: every line of the proposal sections, each
// line object once (a line listed under two containers is the same line).
function isItemizedAuthoredProposal(proposal) {
  return !!proposal && proposal.enabled === true
    && MISTING_PROPOSAL_SECTIONS.some((key) => Array.isArray(proposal[key]) && proposal[key].length > 0);
}

function proposalLineObjects(proposal) {
  const lines = [
    ...(proposal.buildings || []).flatMap((building) => (building && building.lineItems) || []),
    ...(proposal.programs || []), ...(proposal.correctiveWork || []),
  ];
  return [...new Set(lines.filter((line) => line && typeof line === 'object'))];
}

// Every priced install line of an authored proposal.
function mistingInstallFromProposal(proposal) {
  const { mistingProposalIdentity } = require('../utils/mosquito-misting-system');
  const entries = [];
  for (const line of proposalLineObjects(proposal)) {
    if (mistingProposalIdentity(line) !== 'mosquito_misting_installation') continue;
    const amount = firstPositiveNumber(line.amount, Number(line.unitPrice) * (Number(line.quantity) || 1), line.price);
    if (amount != null) entries.push({ amount: roundMoney(amount), description: String(line.description || line.label || line.name || MISTING_INSTALL_FALLBACK_NAME) });
  }
  return packMistingInstall(entries);
}

// A mapped `mosquito_misting_installation` one-time item (priced, not quote-required). The engine prices ONE system per estimate and the
// same install is mirrored across containers as distinct objects, so the first priced one is the install (never summed with its mirrors).
function mistingInstallFromMappedItems(rows) {
  for (const row of rows) {
    if (String(row.service || '').toLowerCase() !== 'mosquito_misting_installation' || row.quoteRequired === true) continue;
    const amount = mistingRowPrice(row);
    if (amount != null) return packMistingInstall([{ amount: roundMoney(amount), description: String(row.name || row.label || MISTING_INSTALL_FALLBACK_NAME) }]);
  }
  return null;
}

// The raw engine `mosquito_misting` line's installation.price (the shape an engine-origin estimate stores at engineResult.lineItems),
// when the line is priced (quoteRequired !== true).
function mistingInstallFromRawLine(rows) {
  for (const row of rows) {
    if (String(row.service || '').toLowerCase() !== 'mosquito_misting' || row.quoteRequired === true) continue;
    const amount = firstPositiveNumber(row.installation && row.installation.price);
    if (amount != null) {
      return packMistingInstall([{ amount: roundMoney(amount), description: row.tierLabel ? `${row.tierLabel} Installation` : MISTING_INSTALL_FALLBACK_NAME }]);
    }
  }
  return null;
}

// The one-time install of an accepted mosquito misting system (GATE_MOSQUITO_MISTING, misting PR 2a), read from the STORED estimate so
// the invoice bills exactly the figure the quote was sent at (never a live constant: frozen-disclosure rule, same as
// frozenSetupFeeAmount / frozenRodentBaitSetupAmount). It resolves through the SAME authoritative container logic the misting guards use
// (estimate-result-container storedMistingRows / storedEstimateContainer), in this order:
//   1. an AUTHORED, itemized proposal: its priced install lines (the accepted quote; a mapped or raw copy is never added to it);
//   2. a mapped `mosquito_misting_installation` one-time item (not quoteRequired);
//   3. the raw engine `mosquito_misting` line's installation.price when the line is priced;
//   4. any mapped item in the bare data (older / unwrapped shapes), only when no stored misting rows exist.
// Null when the estimate carries no priced install (an oversize layout is an unpriced quote-required row and bills nothing).
// Returns { amount, description, lines }.
function frozenMistingInstall(estimateData = {}, { pricingAuthority = null } = {}) {
  const data = normalizeEstimateData(estimateData);
  if (isItemizedAuthoredProposal(data && data.proposal)) return mistingInstallFromProposal(data.proposal);
  let stored = [];
  try { stored = require('./estimate-result-container').storedMistingRows(data, { pricingAuthority }); } catch { stored = []; }
  const fromStored = mistingInstallFromMappedItems(stored) || mistingInstallFromRawLine(stored);
  if (fromStored || stored.length) return fromStored;
  return mistingInstallFromMappedItems(estimateOneTimeItemsFromData(data, { collapseMirrored: true }));
}

const PALM_LAB_TEST_FALLBACK_NAME = 'UF Lethal Bronzing Lab Test';

function palmLabTestRowFromEstimateData(data) {
  const oneTimeRows = estimateOneTimeItemsFromData(data, { collapseMirrored: true });
  return oneTimeRows.find(
    (row) => row && String(row.service || '').toLowerCase() === 'palm_lethal_bronzing_lab_test' && row.quoteRequired !== true,
  ) || null;
}

function palmInjectionRowFromEstimateData(data) {
  const result = (data && data.result) || data || {};
  const fromResults = result.results ? result.results.injection : null;
  if (fromResults && fromResults.quoteRequired !== true) return fromResults;
  const rows = [result.lineItems, data && data.engineResult ? data.engineResult.lineItems : null].filter(Array.isArray).flat();
  return rows.find((row) => row && String(row.service || '').toLowerCase() === 'palm_injection' && row.quoteRequired !== true) || null;
}

function frozenPalmLabTestFee(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  const labRow = palmLabTestRowFromEstimateData(data);
  if (labRow) {
    const amount = firstPositiveNumber(labRow.priceAfterDiscount, labRow.price, labRow.amount, labRow.total);
    if (amount != null) {
      return { amount: roundMoney(amount), description: String(labRow.name || labRow.label || PALM_LAB_TEST_FALLBACK_NAME) };
    }
  }
  const palmRow = palmInjectionRowFromEstimateData(data);
  const fallbackAmount = firstPositiveNumber(palmRow && palmRow.labTestFee);
  if (fallbackAmount == null) return null;
  const count = Number(palmRow.palmCount || palmRow.palms);
  const modeLabel = palmRow.labTestMode === 'pool' ? 'Pool' : (count > 0 ? `${count} palms` : 'Sample');
  return { amount: roundMoney(fallbackAmount), description: `${PALM_LAB_TEST_FALLBACK_NAME} (${modeLabel})` };
}

function palmLabTestInvoiceLines(palmLabTest) {
  if (!palmLabTest || !(Number(palmLabTest.amount) > 0)) return [];
  return [{
    description: palmLabTest.description || PALM_LAB_TEST_FALLBACK_NAME,
    quantity: 1,
    unit_price: roundMoney(palmLabTest.amount),
    kind: 'palm_lethal_bronzing_lab_test',
  }];
}

function palmLabTestAmount(palmLabTest) {
  return palmLabTest && Number(palmLabTest.amount) > 0 ? roundMoney(palmLabTest.amount) : 0;
}

// One-time lines that ride an annual-prepay invoice beside the coverage amount but are NOT coverage money: the disclosed rodent
// bait-station setup, the misting installation, and the Lethal Bronzing UF lab test pass-through. THE helper every customer-facing
// prepay total is built from (the accept route's quoted/acknowledged total and the operator preview), so the quote can never differ
// from the minted invoice. The commercial tax blend takes only `rodentSetup` as its taxable one-time share, exactly as the
// converter's own invoice does.
function frozenPrepayOneTimeLines(estimateData = {}) {
  const rodentSetup = Number(frozenRodentBaitSetupAmount(estimateData)) || 0;
  const install = frozenMistingInstall(estimateData);
  const mistingInstall = install ? install.amount : 0;
  const labTest = frozenPalmLabTestFee(estimateData);
  const palmLabTest = palmLabTestAmount(labTest);
  return {
    rodentSetup,
    mistingInstall,
    mistingInstallDescription: install ? install.description : null,
    ...(labTest ? { palmLabTest, palmLabTestDescription: labTest.description } : {}),
    total: roundMoney(rodentSetup + mistingInstall + palmLabTest),
  };
}

// Mosquito misting install office bell (misting PR 2a). The install amount is already a named line on the acceptance invoice
// (frozenMistingInstall); no install visit row is created here (a scheduled install visit with a proper billed-on-invoice link is a
// later PR). The office books the install day with the customer after the design visit, before the first plan application. Composed
// with the canonical admin-alert helper; dispatched post-commit by the caller that dispatches the other accept bells, so a rolled-back
// accept never pages. Dedupe key: one bell per estimate. Pure.
function mistingInstallSchedulePayload({ estimateId, customerId, customerName = '', amount, firstPlanDate = null } = {}) {
  const who = String(customerName || '').trim();
  const money = `$${Number(amount).toFixed(2)}`;
  const spec = {
    area: 'Schedule',
    action: who ? `Book ${who}'s misting install` : 'Book the misting install',
    why: `The ${money} install is on the acceptance invoice; book the install day after the design visit.`,
    severity: 'needs-you',
    who: 'person',
    subject: { type: 'estimate', id: String(estimateId) },
    doneWhen: 'misting_install_booked',
    link: `/admin/customers?customerId=${customerId}`,
  };
  const options = {
    link: spec.link,
    bell: true,
    dedupeKey: `misting_install_schedule:${estimateId}`,
    metadata: { estimateId, customerId, amount: Number(amount), firstPlanDate },
  };
  const body = `Estimate #${estimateId} was accepted with a misting system. The ${money} installation is on the acceptance invoice; `
    + `book the install day with the customer after the design visit, before the first plan application on ${firstPlanDate || 'the first plan visit'}. No install visit was created.`;
  try {
    const { composeAdminAlert } = require('./admin-alert-compose');
    const composed = composeAdminAlert(spec);
    options.metadata = { ...options.metadata, ...composed.metadata };
    return { type: 'estimate_converted', title: composed.headline, body: `${composed.why} ${body}`, finalBody: true, options };
  } catch (err) {
    logger.warn(`[estimate-converter] misting install alert compose failed (raw payload used): ${err.message}`);
    return { type: 'estimate_converted', title: `Schedule — ${spec.action}`.slice(0, 60), body, finalBody: true, options };
  }
}

// Raises the misting install office bell and writes the activity note (no install visit row is created). Returns the payload for an
// in-transaction caller to dispatch after commit (opts.deferCommercialScheduleNotification), else null. Never throws: a failure is
// logged and never blocks the accept.
async function raiseMistingInstallBell(database, fx, opts, { estimateId, customerId, customer, estimateData, firstPlanDate = null } = {}) {
  const install = frozenMistingInstall(estimateData);
  if (!install) return null;
  let deferred = null;
  try {
    const payload = mistingInstallSchedulePayload({
      estimateId,
      customerId,
      customerName: customer?.first_name ? `${customer.first_name} ${customer.last_name || ''}`.trim() : '',
      amount: install.amount,
      firstPlanDate: firstPlanDate ? String(firstPlanDate).slice(0, 10) : null,
    });
    deferred = dispatchOrDeferAcceptBell(fx, opts || {}, {
      target: 'misting_install_schedule', payload, failLabel: 'misting install admin notify',
    });
    await database('activity_log').insert({
      customer_id: customerId,
      action: 'misting_install_schedule_needed',
      description: `Estimate #${estimateId}: the $${install.amount.toFixed(2)} misting installation is on the acceptance invoice. No install visit was created; the office books the install day.`,
      metadata: JSON.stringify({ estimateId, amount: install.amount }),
    });
  } catch (installErr) {
    logger.error(`[estimate-converter] Failed to raise the misting install bell for estimate ${estimateId}: ${installErr.message}`);
  }
  return deferred;
}

function estimateLineItemsFromData(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  return data.lineItems
    || data.result?.lineItems
    || data.engineResult?.lineItems
    || data.estimate?.lineItems
    || [];
}

function estimateOneTimeItemsFromData(estimateData = {}, { collapseMirrored = false } = {}) {
  const data = normalizeEstimateData(estimateData);
  const result = data.result && typeof data.result === 'object' ? data.result : data;
  const oneTime = result.oneTime && typeof result.oneTime === 'object' ? result.oneTime : {};
  const nestedOneTime = result.results?.oneTime && typeof result.results.oneTime === 'object'
    ? result.results.oneTime
    : {};
  const keepRow = (item) => item && item.onProg !== true && item.includedOnProgram !== true;
  const containers = [
    Array.isArray(oneTime.items) ? oneTime.items.filter(keepRow) : [],
    Array.isArray(oneTime.specItems) ? oneTime.specItems.filter(keepRow) : [],
    Array.isArray(nestedOneTime.items) ? nestedOneTime.items.filter(keepRow) : [],
    Array.isArray(nestedOneTime.specItems) ? nestedOneTime.specItems.filter(keepRow) : [],
    Array.isArray(result.specItems) ? result.specItems.filter(keepRow) : [],
    Array.isArray(data.one_time?.items) ? data.one_time.items.filter(keepRow) : [],
    Array.isArray(data.oneTimeItems) ? data.oneTimeItems.filter(keepRow) : [],
  ];
  const rows = containers.flat();
  const seen = new Set();
  const objectDeduped = rows.filter((item) => {
    if (seen.has(item)) return false;
    seen.add(item);
    return true;
  });
  if (!collapseMirrored) return objectDeduped;
  // Mapped estimates mirror the SAME specialty row into several containers
  // as distinct objects (oneTime.specItems + root specItems). Collapse
  // those mirrors by content identity WITHOUT erasing legitimate repeated
  // charges (two identical unit treatments in ONE container): each
  // identity's final count = the MAX occurrences seen within any single
  // container (slice 1A-ii, codex r3c).
  const identityOf = (item) => [
    String(item.service || '').toLowerCase(),
    String(item.name || item.label || '').toLowerCase(),
    String(item.price ?? item.amount ?? item.total ?? ''),
  ].join('|');
  const maxPerContainer = new Map();
  for (const container of containers) {
    const counts = new Map();
    for (const item of container) {
      const key = identityOf(item);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const [key, count] of counts) {
      maxPerContainer.set(key, Math.max(maxPerContainer.get(key) || 0, count));
    }
  }
  const emitted = new Map();
  return objectDeduped.filter((item) => {
    const key = identityOf(item);
    const already = emitted.get(key) || 0;
    if (already >= (maxPerContainer.get(key) || 0)) return false;
    emitted.set(key, already + 1);
    return true;
  });
}

function recurringServiceCadenceKey(svc = {}) {
  return String(
    svc.frequency
    || svc.frequencyKey
    || svc.frequency_key
    || svc.cadence
    || svc.planFrequency
    || svc.plan_frequency
    || svc.visitsPerYear
    || svc.appsPerYear
    || svc.visits
    || svc.apps
    || '',
  ).toLowerCase();
}

function recurringServiceIdentityKey(svc = {}) {
  const key = recurringServiceKey(svc);
  if (key) return key;
  const label = String(svc.service || svc.serviceName || svc.service_name || svc.name || svc.label || '').toLowerCase();
  return `${label}|${recurringServiceCadenceKey(svc)}`;
}

const RECURRING_DOLLAR_FIELDS = [
  'mo',
  'monthly',
  'monthlyTotal',
  'monthly_total',
  'monthlyBase',
  'monthlyAfterDiscount',
  'monthlyAfterCredits',
  'ann',
  'annual',
  'annualTotal',
  'annual_total',
  'annualAfterDiscount',
  'annualAfterCredits',
  'perTreatment',
  'perVisit',
  'perApp',
  'pa',
  'price',
];

function isBlankValue(value) {
  return value == null || value === '';
}

function coalesceRecurringServiceRows(existing = {}, next = {}) {
  const merged = { ...existing };
  for (const [key, value] of Object.entries(next)) {
    if (isBlankValue(merged[key]) && !isBlankValue(value)) {
      merged[key] = value;
    }
  }
  for (const field of RECURRING_DOLLAR_FIELDS) {
    if (firstPositiveNumber(next[field]) != null) {
      merged[field] = next[field];
    }
  }
  return merged;
}

// Raw engine bond lines carry service 'termite_bond' + bondTerm — normalize
// to the term-keyed service so scheduling routes and the catalogServiceKey
// lookup match term-specific rows. When bondTerm is absent (older
// snapshots, agent drafts), derive it from ANY supported label field —
// serviceName/service_name are accepted display sources everywhere else,
// so they must feed the parser too (codex #3485 r5 P1). A line with
// neither term source stays unrewritten (no guessed term). Applied at the
// merge choke point so EVERY input representation (stored
// recurring.services rows AND raw lineItems) normalizes identically —
// normalizing only one list split formerly-coalesced duplicates into two
// scheduled bond visits (codex #3485 r5 P1).
function normalizeBondTermService(li) {
  if (!li || typeof li !== 'object') return li;
  // The bond identity can ride any of the key aliases recurringServiceKey
  // accepts (service / serviceKey / service_key) — normalizing only
  // `service` left alias-keyed stored rows deduplicating separately from
  // raw rows and scheduling two bond visits (codex #3485 r8 P1). Every
  // present alias field is rewritten so identity resolution agrees.
  // Blank aliases (null/''/undefined) are ABSENT — recurringServiceKey's
  // `||` chain treats them that way, so a { service: null } name-only row
  // must take the name-only path, not skip normalization (codex r12 P1).
  const keyFields = ['service', 'serviceKey', 'service_key', 'key']
    .filter((f) => li[f] != null && String(li[f]).trim() !== '');
  const labelText = String(li.name || li.label || li.displayName || li.serviceName || li.service_name || '');
  const isBareBond = keyFields.some((f) => li[f] === 'termite_bond');
  // NAME-ONLY legacy rows ("Termite Bond (5-Year Term)" with no key field
  // at all) must normalize too: recurringServiceKey derives a name-based
  // identity for them ('termite_bond_5_year_term') that deduplicates
  // separately from the raw row's term key, scheduling the bond twice
  // (codex #3485 r11 P1). Only rows with NO key evidence qualify — a row
  // keyed to anything else is never reinterpreted from its label.
  const isNameOnlyBond = keyFields.length === 0 && /^termite\s+bond\b/i.test(labelText.trim());
  if (!isBareBond && !isNameOnlyBond) return li;
  // bondYears is emitted alongside bondTerm by the pricing engine and
  // preserved by the estimate adapters — an older persisted row that lost
  // bondTerm but kept the numeric field must not stay bare 'termite_bond'
  // (that shape joins no term-specific route/row, and syncTermiteBonds
  // would default the sold 5/10-year warranty to one year — codex #3485
  // r20 P1). Label parsing stays the last resort.
  const bondYears = Number(li.bondYears);
  const bondTerm = li.bondTerm
    || (Number.isFinite(bondYears) && bondYears > 0 ? `${bondYears}yr` : null)
    || (labelText.match(/(\d+)\s*-\s*Year/i) || [])[1]?.concat('yr')
    || null;
  if (!bondTerm) return li;
  const out = { ...li };
  for (const f of keyFields) {
    if (out[f] === 'termite_bond') out[f] = `termite_bond_${bondTerm}`;
  }
  if (isNameOnlyBond) out.service = `termite_bond_${bondTerm}`;
  return out;
}

function mergeRecurringServiceLists(...lists) {
  const byIdentity = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const svc = normalizeBondTermService(raw);
      const identity = recurringServiceIdentityKey(svc);
      const existing = byIdentity.get(identity);
      byIdentity.set(identity, existing ? coalesceRecurringServiceRows(existing, svc) : { ...svc });
    }
  }
  return [...byIdentity.values()];
}

// Priced recurring lines persisted under engineResult.lineItems (or
// result.lineItems). The quote-wizard / engine-backed save shape stores priced
// recurring services there with NO recurring.services block, so without this a
// lawn-only/tree-only commercial (or foam) estimate would convert with zero
// recurring services — no scheduling, no first-service invoice, and the
// Commercial non-member tier missed. Recurring lines carry an annual amount;
// one-time/specialty lines (price/total) and manual quotes are excluded.
// Raw engine lineItems often omit a display name (the pricers return a service
// key but no name). The scheduler falls back to 'Service' for nameless rows,
// which breaks dispatch/profile resolution — so synthesize a name from the
// canonical service key before these rows reach conversion.
const RECURRING_SERVICE_DISPLAY_NAMES = {
  pest_control: 'Pest Control',
  lawn_care: 'Lawn Care',
  tree_shrub: 'Tree & Shrub',
  mosquito: 'Mosquito',
  termite_bait: 'Termite Bait',
  foam_recurring: 'Recurring Termite Foam Service',
  rodent_bait: 'Rodent Bait Stations',
  palm_injection: 'Palm Injection',
  commercial_lawn: 'Commercial Turf Treatment Program',
  commercial_tree_shrub: 'Commercial Tree & Shrub',
  commercial_pest: 'Commercial Pest Control',
  commercial_mosquito: 'Commercial Mosquito',
  commercial_termite_bait: 'Commercial Termite Bait Monitoring',
  commercial_rodent_bait: 'Commercial Rodent Bait Stations',
};

function recurringLinesFromEngineResult(data = {}) {
  const lineItems = [
    ...(Array.isArray(data.engineResult?.lineItems) ? data.engineResult.lineItems : []),
    ...(Array.isArray(data.result?.lineItems) ? data.result.lineItems : []),
  ];
  return lineItems
    .filter((li) =>
      li
      && typeof li === 'object'
      && li.quoteRequired !== true
      && li.requiresManualReview !== true
      && Number(li.annual) > 0
    )
    .map((li) => {
      // Raw engine bond lines carry service 'termite_bond' + bondTerm —
      // normalize to the term-keyed service so the combined bait+bond
      // scheduling routes match exactly like mapped saves (codex #2915 r2).
      // When bondTerm is absent (older snapshots, agent drafts), derive it
      // from the engine name ("Termite Bond (5-Year Term)") — a bare
      // 'termite_bond' key matches NO catalog row, so the visit scheduled
      // name-only and the warranty defaulted to a 1-year term (2026-08-25
      // audit). A line with neither term source stays unrewritten and keeps
      // today's name-only behavior rather than guessing a term.
      const base = normalizeBondTermService(li);
      if (base.name || base.label || base.displayName || base.serviceName || base.service_name) return base;
      const synthesized = RECURRING_SERVICE_DISPLAY_NAMES[recurringServiceKey(base)];
      return synthesized ? { ...base, name: synthesized } : base;
    });
}

// The recurring rows a save persisted as recurring services (the mapped /
// accepted shape), WITHOUT the engine lineItems folded in. Rows here carry the
// SELECTED cadence's own annual and floor, which the engine-line coalesce
// below would overwrite with the default cadence's figures.
function storedRecurringServiceLists(data = {}) {
  return [
    data.recurring?.services,
    data.result?.recurring?.services,
    data.result?.results?.recurring?.services,
    Array.isArray(data.services) ? data.services.filter((svc) => svc.recurring || svc.frequency || svc.visitsPerYear || svc.visits) : [],
  ];
}

function storedRecurringServicesFromEstimateData(estimateData = {}) {
  return mergeRecurringServiceLists(...storedRecurringServiceLists(normalizeEstimateData(estimateData)));
}

function recurringServicesFromEstimateData(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  return mergeRecurringServiceLists(
    ...storedRecurringServiceLists(data),
    // Deduped by recurringServiceKey, so this coalesces with (never duplicates)
    // any matching recurring.services row from the admin/mapped save shape.
    recurringLinesFromEngineResult(data),
  );
}

function oneTimeRawText(item = {}) {
  return [item.service, item.name, item.displayName, item.label]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[_-]+/g, ' ');
}

function isIgnorableSetupOneTimeItem(item = {}) {
  const service = String(item.service || '').toLowerCase();
  const raw = oneTimeRawText(item);
  return !raw
    || service === 'waveguard_setup'
    || service === 'one_time_adjustment'
    || service === 'rodent_bundle_discount'
    || raw.includes('waveguard setup')
    || raw.includes('membership');
}

function isGeneralPestOneTimeItem(item = {}) {
  const service = String(item.service || '').toLowerCase();
  // An area add-on is never the general one-time pest job ("Fire Ant Yard
  // Treatment" would match the name test below on the word "ant").
  if (service === 'area_addon') return false;
  if (service === 'one_time_pest' || service === 'pest_control') return true;
  if (service === 'german_roach') return false;
  const raw = oneTimeRawText(item);
  if (/roach|cockroach|wasp|bee|hornet|stinging|exclusion|flea|bed\s*bug|termite|rodent|wdo|mosquito|tree|shrub|lawn/.test(raw)) return false;
  return /pest|\bant\b/.test(raw);
}

function isLawnCareOneTimeItem(item = {}) {
  if (isIgnorableSetupOneTimeItem(item)) return true;
  // Area add-ons take their family from the add-on key, not the display name.
  if (String(item.service || '').toLowerCase() === 'area_addon') return areaAddOnConfig(item)?.category === 'lawn_care';
  return /\blawn|turf|weed|fertili[sz]|chinch|fung/.test(oneTimeRawText(item));
}

function isTermiteBaitOneTimeItem(item = {}) {
  if (isIgnorableSetupOneTimeItem(item)) return true;
  const service = String(item.service || '').toLowerCase();
  const raw = oneTimeRawText(item);
  return service === 'termite_bait'
    || service.includes('termite_bait')
    || (raw.includes('termite') && /(bait|station|install|trelona|advance)/.test(raw));
}

// Service-type predicate (independent of existing-customer status): the WaveGuard
// $99 setup applies ONLY to single-service recurring plans — recurring pest
// only, or recurring mosquito only (owner directive 2026-07-10 evening,
// supersedes the same-day pest-mixes rule). Any multi-service recurring
// bundle carries no setup fee (the bundle is the incentive), and lawn /
// termite-bait / rodent-bait / T&S / palm solo plans never carry it — all of
// those earn the annual-prepay % discount instead. This drives the
// prepay-discount decision (which must not depend on the existing-customer
// waiver); shouldIncludeWaveGuardSetupFeeForRecurring layers the
// existing-customer waiver on top for the actual setup invoice.
const MEMBERSHIP_FEE_SOLO_KEYS = new Set(['pest_control', 'mosquito']);
function recurringMixHasMembershipFeeService(recurringServices = []) {
  // An unpriced manual-quote row (e.g. an oversize misting layout) is not a second plan:
  // it must not waive the solo pest/mosquito setup fee.
  const keys = Array.from(new Set(
    (Array.isArray(recurringServices) ? recurringServices : [])
      .filter((item) => !(item && (item.quoteRequired === true || item.requiresCustomQuote === true)))
      .map(recurringServiceKey)
      .filter(Boolean),
  ));
  return keys.length === 1 && MEMBERSHIP_FEE_SOLO_KEYS.has(keys[0]);
}

// Operator-stated setup-fee waiver (agent adjustment channel, owner decision
// 2026-07-23): a per-estimate TRUE waiver — the fee is removed from the
// customer-facing estimate AND never invoiced. Distinct from the
// existing-member waiver (struck-through display) and the annual-prepay
// waiver (fee shown, waived on prepay selection). Set only through the
// confirm-gated operatorPriceAdjustment tool param.
// Customer-level per-application fee stamped at conversion — the completion
// fallback for per-app visits carrying no row price (precedence commentary at
// the call site). Returns null when the fee cannot be derived: the retired
// monthly-rate fallback stamped a quarterly plan's MONTHLY figure as its
// per-visit charge and under-collected two thirds of every visit (validation
// audit DATA-001, 2026-09-02) — a NULL fee makes completion say "no billable
// amount on file — invoice manually" instead.
// The accept's recurring scheduling units and their count (convertEstimate;
// exported so the Intelligence Bar accept_estimate card reads the same count).
function recurringUnitsForAccept(recurringServicesForConversion, estimateData) {
  const supplementalCompanions = supplementalCompanionLines(estimateData);
  // ONE initial scheduling decision for the whole accept (Codex r2 on the
  // pest+rodent removal): the auto-schedule loop, the reservation branch,
  // unit counting, and prepay coverage all read this same result, so the
  // count can never disagree with what actually schedules. Only
  // fromSupplement standalone units add to the count — a line-sourced
  // standalone unit was already counted among the recurring lines, and
  // the combine dedupes a line + duplicate scalar to one unit. A stamped
  // primary-only reservation can separate retired routes after its hold is
  // loaded below; that changes placement only, not the accepted program count.
  const combinedSchedulingOptions = {
    acceptFrequency: estimateData.customerSelection?.frequency || null,
    supplementalCompanions,
  };
  const combinedScheduling = combineRecurringServicesForScheduling(
    recurringServicesForConversion, combinedSchedulingOptions,
  );
  const supplementStandaloneUnits = combinedScheduling.standalone.filter((unit) => unit.fromSupplement);
  // Termite bond lines are RIDERS, not units (owner 2026-07-20): the bond
  // folds into the bait visit via its combined route, so counting it would
  // flip a bait+bond plan to "multi-unit" and null out the whole-plan
  // per-application fee/row price that the single combined visit must
  // carry ($150/application = monitoring + bond, whole plan ÷ 4).
  // (Station-rental lines are already filtered out of
  // recurringServicesForConversion above — they are never units.)
  const isTermiteBondLine = (svc) => String(recurringServiceKey(svc) || '').startsWith('termite_bond');
  const hasTermiteBondLine = recurringServicesForConversion.some(isTermiteBondLine);
  const recurringUnitCount = recurringServicesForConversion.filter((svc) => !isTermiteBondLine(svc)).length
    + supplementStandaloneUnits.length;
  return {
    supplementalCompanions, combinedSchedulingOptions, combinedScheduling,
    supplementStandaloneUnits, isTermiteBondLine, hasTermiteBondLine, recurringUnitCount,
  };
}

// The per-visit charge an accept stamps for per-application billing
// (convertEstimate; exported so the Intelligence Bar accept_estimate card
// shows the same amount, or refuses when it is unresolved).
function perApplicationChargeForAccept({
  estimate, estimateData, monthlyRate, recurringServicesForConversion, supplementStandaloneUnits, recurringUnitCount,
}) {
  const inferredFrequencyKey = estimateData.customerSelection?.frequency
    || inferFrequencyKeyFromEstimateData(estimateData);
  // Combined routing only trusts the customer's REAL accepted selection —
  // inferFrequencyKeyFromEstimateData is a guess that can derive from a
  // companion or unrelated line, and must never be treated as the pest
  // plan cadence (pre-push P1). Absent a real selection, explicit line
  // cadence decides and cadence-less pest lines don't combine.
  const acceptedPlanFrequency = estimateData.customerSelection?.frequency || null;
  const billingCadence = inferredFrequencyKey
    ? resolveBillingCadence({
        monthlyRate,
        annualRate: parseFloat(estimate.annual_total || 0),
        frequencyKey: inferredFrequencyKey,
        estimateData,
        fallbackFrequencyKey: inferredFrequencyKey,
      })
    : null;
  // True per-visit charge for per_application billing. billingCadence.amount
  // is the per-CHARGE amount at the accepted billing cadence — identical to
  // the per-visit price only when the billing interval matches the visit
  // cadence (quarterly pest). Tier plans present a monthly price but deliver
  // a different visit count (tree & shrub 6x/4x, lawn ladders, mosquito
  // seasonal); stamping the monthly rate on per-visit billing collects only
  // visits/12 of the accepted annual (T&S audit 2026-07-18 P1). Single
  // recurring unit only — the same gate the fee and estimated_price writers
  // use; a standalone supplement beside it means the plan annual isn't this
  // unit's annual, so the cadence fallback (status quo) applies.
  // Rider-aware (codex #2915 r6): the bond is carved out of the unit
  // count, so the "single unit" whose visits drive the per-application
  // division is the NON-bond line set. Without this, a raw engine-backed
  // bait+bond accept (no recurring.services for the cadence inference to
  // read → monthly fallback) would stamp the monthly total as the
  // per-visit fee ($50) instead of plan-annual ÷ visits ($600/4 = $150).
  const singleRecurringUnit = riderAwareSingleRecurringUnit(
    recurringServicesForConversion,
    supplementStandaloneUnits.length,
  );
  // Pest single-unit: the accepted selection's cadence outranks the line's
  // stale quote-time count (acceptedPestSelectionVisits doctrine above).
  const singleRecurringUnitVisits = acceptedPestSelectionVisits(singleRecurringUnit, acceptedPlanFrequency)
    ?? (singleRecurringUnit ? visitsPerYearForRecurringService(singleRecurringUnit) : null);
  const perApplicationAmount = billingCadence
    ? perApplicationChargeAmount({
        billingCadence,
        annualRate: parseFloat(estimate.annual_total || 0),
        monthlyRate,
        visitsPerYear: singleRecurringUnitVisits,
        // Family evidence for the unknown-visits case: monthly residential
        // pest bills its cadence amount per visit; monthly tier plans do not.
        serviceKey: singleRecurringUnit ? recurringServiceKey(singleRecurringUnit) : null,
      })
    : null;
  // A single SCHEDULING unit whose per-visit charge could not be derived —
  // no inferable billing cadence at all, or a monthly-billed tier plan
  // whose visit count is unknown (perApplicationChargeAmount returned
  // null): NO downstream fallback may stand in for the visit price
  // (validation audit DATA-001 / pre-push codex P0s — the cadence-less
  // case bypassed a monthly-only definition, and a supplement-only plan
  // (scalar rodent bait, whose unit comes from supplementStandaloneUnits so
  // riderAwareSingleRecurringUnit is null) bypassed a line-based one).
  // Keyed on recurringUnitCount — the count the fee stamp and the row
  // price writer use. Consumers: the first-application invoice amount
  // (allowFallback off), the customer-level fee stamp (null → park) and
  // the established-customer add-on refusal.
  const perApplicationUnresolved = recurringUnitCount === 1
    && !(Number(perApplicationAmount) > 0);
  return {
    inferredFrequencyKey, acceptedPlanFrequency, billingCadence, singleRecurringUnit,
    singleRecurringUnitVisits, perApplicationAmount, perApplicationUnresolved,
  };
}

function resolveConvertedPerApplicationFee({
  pinnedLegacyRodentOnlyPlan = false,
  preservesExistingMembership = false,
  customer = {},
  recurringUnitCount = 0,
  perApplicationAmount = null,
} = {}) {
  if (pinnedLegacyRodentOnlyPlan && !preservesExistingMembership) return null;
  if (preservesExistingMembership) return customer.per_application_fee ?? null;
  if (customer.billing_mode === 'per_application' && Number(customer.per_application_fee) > 0) {
    return Number(customer.per_application_fee);
  }
  if (recurringUnitCount === 1 && Number(perApplicationAmount) > 0) return Number(perApplicationAmount);
  return null;
}

// FAIL-CLOSED money guard (GH codex P1 on #3751): an established
// per-application customer accepting a single monthly-billed unit whose
// per-visit charge could not be derived. The resolver rightly preserves the
// account's existing fee, so the add-on's rows would carry no price and
// completion would bill the ORIGINAL plan's fee for an unrelated add-on
// (completion-charge-verdict's customer-fee fallback), while the park bell
// stays silent because the stamped fee is non-null. Refuse the conversion
// instead — the accept rolls back and the office prices the add-on.
function assertPerApplicationAddOnPriced({
  perApplicationUnresolved = false,
  customer = {},
  preservesExistingMembership = false,
  suppressRecurringConversion = false,
  pinnedLegacyRodentOnlyPlan = false,
  billingTerm = 'standard',
} = {}) {
  if (!perApplicationUnresolved || preservesExistingMembership || suppressRecurringConversion) return;
  // A pinned pre-realignment rodent-only plan bills on the monthly dues lane
  // and carries no per-application fee by design — nothing to refuse.
  if (pinnedLegacyRodentOnlyPlan) return;
  if (billingTerm === 'prepay_annual') return;
  if (!(customer.billing_mode === 'per_application' && Number(customer.per_application_fee) > 0)) return;
  // Customer-facing (the public accept route returns it verbatim): pricing
  // units say "per application", never "per visit" (AGENTS.md price copy).
  const err = new Error('This add-on\'s per-application price could not be derived from the accepted plan, and it must not bill at the account\'s existing per-application fee — nothing was booked. Please call the office to add it.');
  err.code = 'PER_APPLICATION_ADD_ON_UNPRICED';
  // Same operational-error contract as the converter's other fail-closed
  // refusals (palmRecurringLineInvalidError): the public accept route
  // translates err.status, the global handler honours isOperational.
  err.isOperational = true;
  err.status = 409;
  err.statusCode = 409;
  throw err;
}

// A legacy flat-monthly termite-monitoring unit: the ONE recurring line is
// termite bait with no visit count (pre-split payloads carry the flat
// monthly only). Its customer card still discloses "Billed $X/mo"
// (estimate-public keeps that note for exactly this shape).
// ANY count-less flat-monthly termite component refuses — a singleton or a
// bundle with pest / mosquito / anything else (pre-push codex P0 r8: a
// bundled legacy termite line would otherwise convert to per-application
// billing on a combined cadence amount while its card promises monthly
// installments). Billing riders (bond, station rental) are not components
// (riderAwareSingleRecurringUnit's rule). The line's own monthly figure is
// the evidence; a singleton also honours the estimate-level monthly rate
// (pre-split payloads sometimes carry the figure only there).
function legacyFlatMonthlyTermiteUnit(recurringServices = [], monthlyRate = 0) {
  const lines = (Array.isArray(recurringServices) ? recurringServices : [])
    .filter((svc) => svc && !isTermiteBillingRiderLine(svc));
  return lines.some((line) => {
    if (recurringServiceKey(line) !== 'termite_bait') return false;
    if (visitsPerYearForRecurringService(line)) return false;
    const lineMonthly = Number(line.mo ?? line.monthly ?? line.monthlyRate ?? 0);
    if (lineMonthly > 0) return true;
    return lines.length === 1 && Number(monthlyRate) > 0;
  });
}

// An in-flight legacy count-less termite estimate is REFUSED before any
// billing state is written (GH codex P0 r2/r3 on #3751): no per-application
// amount honours its disclosed monthly installments, and the monthly-dues
// lane may not be opened for a new conversion (owner ruling 2026-09-01:
// per application or annual prepay only) — so neither incompatible outcome
// is committed. The office re-issues it from the current estimator, whose
// termite rows carry a visit count and disclose the per-application price.
// Exemptions mirror assertPerApplicationAddOnPriced: nothing recurring is
// converted, an existing membership is preserved as-is, a pinned legacy
// rodent plan, or an annual prepay (its term covers the year).
function assertLegacyMonthlyTermiteConvertible({
  recurringServices = [],
  monthlyRate = 0,
  preservesExistingMembership = false,
  suppressRecurringConversion = false,
  pinnedLegacyRodentOnlyPlan = false,
  billingTerm = 'standard',
  // Pre-migration deploy window (GH codex P2 r5): without the billing
  // columns the customer update writes neither billing_mode nor a fee, the
  // row lands on the legacy monthly-dues lane and the monthly cron honours
  // the quote's installments — nothing to refuse there.
  billingModeColumnsExist = true,
} = {}) {
  if (!billingModeColumnsExist) return;
  if (preservesExistingMembership || suppressRecurringConversion || pinnedLegacyRodentOnlyPlan) return;
  if (billingTerm === 'prepay_annual') return;
  if (!legacyFlatMonthlyTermiteUnit(recurringServices, monthlyRate)) return;
  // Customer-facing (the public accept route returns it verbatim).
  const err = new Error('This estimate was issued with a flat monthly termite-monitoring price that our current per-application billing can\'t honor automatically — nothing was booked. Please call the office and we\'ll re-issue it with today\'s per-application pricing.');
  err.code = 'LEGACY_MONTHLY_TERMITE_UNCONVERTIBLE';
  err.isOperational = true;
  err.status = 409;
  err.statusCode = 409;
  throw err;
}

// One source of copy for the unresolved-fee bell. With a first-application
// amount invoiced by the acceptance — the converter's own standard invoice,
// or the public route's mint (it rewrites the deferred payload with its
// amount; GH codex P1 r7 on #3751) — staff are pointed at LATER
// applications only; otherwise they are told no first invoice exists.
function perApplicationFeeUnresolvedBody(estimateId, firstApplicationAmount = 0) {
  const lead = 'Estimate #' + estimateId + ' converted to per-application billing, but the per-application charge could not be derived from the accepted plan (no billing cadence or visit count on the quote). ';
  const amount = Number(firstApplicationAmount);
  if (amount > 0) {
    return lead + 'The first application ($' + amount.toFixed(2) + ') is invoiced by this acceptance; later applications will complete with no billable amount until the fee is set — set the per-application price or re-quote.';
  }
  return lead + 'No first-application invoice was created by this acceptance, and applications will complete with no billable amount until the fee is set — invoice the first application by hand and set the per-application price, or re-quote.';
}

function estimateOperatorSetupFeeWaived(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  return data?.operatorPriceAdjustment?.waiveSetupFee === true;
}

// The one place the setup-fee DOLLAR amount is resolved for charging: the
// amount the quote froze at disclosure time (estimate_data.setupFeeQuote,
// stamped by /public/quote/calculate), cents-exact, with the live constant
// only as the legacy fallback for estimates that predate the freeze. Every
// invoicing path — the converter's internal draft invoice, public
// acceptance's invoice/notes, and the acceptedSetupFeeAmount stamp — must
// price through this resolver so an in-flight quote can never display one
// fee and charge another after the constant changes.
// Kind-aware WaveGuard membership setup-fee quote parser: ignores rodent
// bait-station setup quotes (kind === 'rodent_bait_setup') so a $0 rodent
// waiver can never zero out or replace a solo pest/mosquito WaveGuard fee on
// either public display or converter/acceptance invoicing.
function waveguardFrozenSetupFeeQuote(estimateData = {}) {
  const quote = normalizeEstimateData(estimateData)?.setupFeeQuote;
  if (!quote || typeof quote !== 'object') return null;
  if (quote.kind === 'rodent_bait_setup') return null;
  const raw = Number(quote.amount);
  if (Number.isFinite(raw) && raw > 0) {
    return { waived: false, amount: Math.round(raw * 100) / 100 };
  }
  return { waived: true, amount: 0 };
}

function frozenSetupFeeAmount(estimateData = {}) {
  const frozen = waveguardFrozenSetupFeeQuote(estimateData);
  return frozen && frozen.amount > 0 ? frozen.amount : WAVEGUARD_SETUP_FEE;
}

// Disclosed rodent bait-station setup (owner 2026-08-29): a non-member's
// estimate carries a one-time rodent_bait_setup row — every charging path
// (standard accept AND annual prepay) bills exactly the STORED amount the
// customer accepted, never a live constant. 0 = no disclosed setup.
// TRUE when the estimate's rodent bait program is the COMMERCIAL key —
// its setup is never family-waived (owner ruling 2026-08-29), so the
// accept-side gained-family guard must not refuse it (codex #3591 r79 P1).
function estimateRodentBaitIsCommercial(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  const pools = [
    data?.result?.lineItems,
    data?.engineResult?.lineItems,
    data?.result?.recurring?.services,
    data?.recurring?.services,
    data?.result?.specItems,
  ];
  for (const arr of pools) {
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      if (recurringServiceKey(it) === 'commercial_rodent_bait') return true;
    }
  }
  return false;
}

function frozenRodentBaitSetupAmount(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  // A persisted ZERO decision for the rodent kind (wizard: claim already
  // queued / lookup-failure waiver) outranks any leftover engine row —
  // conversion never re-adds a setup the quote disclosed as absent (codex
  // #3591 r26 P1; kind-aware so the membership fee's waiver is untouched).
  const quote = data?.setupFeeQuote;
  if (quote && quote.kind === 'rodent_bait_setup' && !(Number(quote.amount) > 0)) return 0;
  // Quote-wizard saves persist the disclosed setup ONLY as a raw engine
  // line (engineResult.lineItems / result.lineItems) — the mapped oneTime
  // containers exist on mapper-shaped saves alone (codex #3591 r5 P1), so
  // both shapes are scanned.
  const containers = [
    data?.result?.oneTime?.items,
    data?.result?.oneTime?.specItems,
    data?.result?.specItems,
    data?.oneTime?.items,
    data?.result?.lineItems,
    data?.engineResult?.lineItems,
  ];
  for (const arr of containers) {
    if (!Array.isArray(arr)) continue;
    const row = arr.find((it) => String(it?.service || '').toLowerCase() === 'rodent_bait_setup'
      || String(it?.name || '').toLowerCase() === 'rodent_bait_setup'
      || /bait station setup/i.test(String(it?.name || '')));
    const amt = Number(row?.price ?? row?.amount);
    if (Number.isFinite(amt) && amt > 0) return Math.round(amt * 100) / 100;
  }
  return 0;
}

function shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices = [], estimateData = {} } = {}) {
  const recurring = Array.isArray(recurringServices) ? recurringServices : [];
  if (recurring.length === 0) return false;
  // Frozen wizard waiver: /public/quote/calculate persists setupFeeQuote on
  // the draft — amount 0 means the quote DISCLOSED no fee (active member at
  // quote time), and conversion must not re-add one the customer never saw.
  const frozenQuote = waveguardFrozenSetupFeeQuote(estimateData);
  if (frozenQuote?.waived) return false;
  // Existing customers never pay the WaveGuard setup again — mirrors the
  // public estimate page, which shows the fee struck through as waived.
  const data = normalizeEstimateData(estimateData);
  if (data.membershipSnapshot && data.membershipSnapshot.isExistingCustomer) return false;
  // Operator-stated waiver: removed from display and never invoiced.
  if (data?.operatorPriceAdjustment?.waiveSetupFee === true) return false;
  // A standalone-scheduling supplement (rodent bait scalar after the
  // pest+rodent route removal) makes the plan a multi-service bundle even
  // with one recurring LINE — and the owner rule says bundles carry no
  // setup fee (the bundle is the incentive). A scalar duplicating a real
  // line doesn't count (the mix check below already handles that shape).
  const recurringKeys = new Set(recurring.map(recurringServiceKey).filter(Boolean));
  const hasStandaloneSupplement = supplementalCompanionLines(data).some((supplement) => {
    const key = recurringServiceKey(supplement);
    return !!STANDALONE_SUPPLEMENT_ROUTES[key] && !recurringKeys.has(key);
  });
  if (hasStandaloneSupplement) return false;
  // Solo pest / solo mosquito plans charge the setup (no 5% stacking).
  return recurringMixHasMembershipFeeService(recurring);
}

// Annual amount of a recurring line, tolerant of both the raw engine lineItem
// shape (annual/ann) and the mapped recurring.services shape (mo/monthly only —
// saved estimates persist the mapped blob, which has no annual field).
function recurringLineAnnualAmount(item = {}) {
  const direct = Number(item.annualAfterDiscount ?? item.annualAfterCredits ?? item.annual ?? item.ann ?? 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const monthly = Number(item.mo ?? item.monthly ?? 0);
  if (Number.isFinite(monthly) && monthly > 0) return Math.round(monthly * 12 * 100) / 100;
  return 0;
}

// Per-line per-visit amounts for a slot-reserved accept that sold MORE than
// one recurring program. The reserved row (and the first-application invoice
// minted on it) carries the accept route's SAME-DAY total — every program's
// first application on one trip — so a promoted same-trip parent stays
// unpriced on purpose (the reserved row's invoice covers it; closeout reads
// that as sibling_first_application). The seeded CHILDREN of both series were
// the defect: the seeder copies the parent price, so the reserved series
// repeated the combined figure on every later visit and the promoted series
// carried NULL (prod 2026-09-04: pest children at $151.80 = $91.80 pest +
// $60.00 lawn, eight lawn children unpriced). Returns each line's own
// per-visit amount ONLY when the split reproduces the reserved price to the
// cent — a plan-credit slice, a manual discount, or an unknown visit count
// breaks the equality and returns null, and the callers keep the parent-copy
// behavior rather than invent a price (unpriced = NULL, never a guess).
// When the accept route passes its per-row first-visit amounts
// (firstApplicationRowAmounts — the figures it summed into the reserved
// price, preference credits included), those are the authority and the
// annual/visits reconstruction is not used.
// Route-rows authority for the split: one row per family (the station-rental
// rider folds into the bait share the converter bills it on), every amount
// rounded to what the children will store. Returns a resolver that hands
// each line its row once (a second ask for the same family is 0) plus an
// exhaustiveness check, or null when the rows cannot be keyed.
function routeRowLineAmounts(rowAmounts) {
  const byKey = new Map();
  for (const row of rowAmounts) {
    const key = recurringServiceKey(row || {});
    const amount = Number(row?.amount);
    if (!key || !(amount > 0) || byKey.has(key)) return null;
    byKey.set(key, amount);
  }
  for (const baitKey of ['termite_bait', 'commercial_termite_bait']) {
    if (byKey.has('termite_station_rental') && byKey.has(baitKey)) {
      byKey.set(baitKey, byKey.get(baitKey) + byKey.get('termite_station_rental'));
      byKey.delete('termite_station_rental');
    }
  }
  if (byKey.has('termite_station_rental')) return null;
  // Reconcile the amounts that will be STORED (codex #3938 r4 P2): round
  // each row first, so a sub-cent drift between the raw rows and the
  // reserved price declines rather than stamping figures that no longer
  // add up to it.
  for (const [key, amount] of byKey) byKey.set(key, roundMoney(amount));
  const used = new Set();
  return {
    amountFor(svc) {
      const key = recurringServiceKey(svc);
      if (!byKey.has(key) || used.has(key)) return 0;
      used.add(key);
      return byKey.get(key);
    },
    allRowsConsumed: () => used.size === byKey.size,
  };
}

// Line-derived per-visit amount for the split when the route passed no rows:
// the line's annual over its visits, rounded — the same per-visit rule as
// perApplicationChargeAmount (billing-cadence.js). Pest bills at the
// ACCEPTED cadence (acceptedPestSelectionVisits doctrine) — but the line's
// annual was priced at ITS cadence, so an accept that CHANGED the pest
// cadence leaves no per-service figure to split from (codex #3938 r1 P1):
// decline rather than divide a quote-time annual by the accepted count.
function lineAnnualPerVisitAmount(svc, acceptedPlanFrequency) {
  const annual = recurringLineAnnualAmount(svc);
  const lineVisits = visitsPerYearForRecurringService(svc);
  const acceptedVisits = acceptedPestSelectionVisits(svc, acceptedPlanFrequency);
  if (acceptedVisits && lineVisits && acceptedVisits !== lineVisits) return 0;
  const visits = acceptedVisits ?? lineVisits;
  if (!(annual > 0) || !(visits > 0)) return 0;
  return roundMoney(annual / visits);
}

// Pure: does this newly-inserted, plain-auto-scheduled unit's first-visit
// amount belong on the SAME combined first-application invoice as the
// anchor unit (P1-B, Codex round 13 on PR #5021)? Extracted out of
// convertEstimate's auto-schedule loop so the decision is directly unit
// testable without the full conversion integration harness. Requires: the
// unit's own row was left unpriced specifically because more than one
// recurring program is being auto-scheduled together
// (sharesCombinedInvoicePricing — see the call site for what that
// excludes).
//
// Codex r20 P1 (PR #5021): the DATE is deliberately NOT part of this
// decision any more. The combined invoice's amount
// (estimate-public.js sameDayVisitTotalForPricingFrequency) sums EVERY
// covered program's first application without knowing where the converter
// will land each first visit, so a seasonal roll that puts a companion on
// a later month does not remove that application from the invoice — the
// unit is still covered, and leaving it unstamped let its own-date
// completion mint the application a second time. Membership is therefore:
// created by this multi-program accept AND left unpriced because it shares
// the combined pricing. `unitFirstDate` / `anchorScheduledDate` are kept in
// the signature for callers/tests but ignored.
function isAutoScheduledCombinedInvoiceSibling({ sharesCombinedInvoicePricing }) {
  return !!sharesCombinedInvoicePricing;
}

function reservedAcceptPerVisitSplit({
  reservedPrice,
  reservedService,
  promotedServices = [],
  acceptedPlanFrequency = null,
  rowAmounts = null,
} = {}) {
  const target = roundMoney(reservedPrice);
  // A reserved row rewritten to a COMBINED service performs two lines
  // (combinedFrom) — its share is their sum; a promoted combo unit likewise.
  const toLines = (value) => (Array.isArray(value) ? value : [value]).filter(Boolean);
  const reservedLines = toLines(reservedService);
  const promotedLines = promotedServices.map(toLines);
  if (!(target > 0) || !reservedLines.length || !promotedLines.length
    || promotedLines.some((lines) => !lines.length)) return null;
  const routeRows = Array.isArray(rowAmounts) ? routeRowLineAmounts(rowAmounts) : null;
  if (Array.isArray(rowAmounts) && !routeRows) return null;
  const lineAmount = routeRows
    ? (svc) => routeRows.amountFor(svc)
    : (svc) => lineAnnualPerVisitAmount(svc, acceptedPlanFrequency);
  const sumLines = (lines) => lines.reduce((acc, svc) => {
    if (acc === null) return null;
    const amount = lineAmount(svc);
    return amount > 0 ? acc + amount : null;
  }, 0);
  const reserved = sumLines(reservedLines);
  const promoted = promotedLines.map(sumLines);
  if (reserved === null || promoted.some((amount) => amount === null)) return null;
  if (routeRows && !routeRows.allRowsConsumed()) return null;
  const sum = roundMoney(promoted.reduce((acc, amount) => acc + amount, reserved));
  if (sum !== target) return null;
  return { reserved: roundMoney(reserved), promoted: promoted.map(roundMoney) };
}

// Per-unit per-visit amounts for a NO-SLOT multi-program accept (B06/B17).
// The plain auto-schedule loop leaves every unit's PARENT unpriced on purpose
// (the combined first-application invoice covers each program's first visit —
// stampCombinedFirstApplicationInvoiceCoverage verifies the members are
// unpriced), but its seeded CHILDREN copied that NULL, so every later visit
// completed on the customer-level fallback: the EXISTING per_application_fee
// (an add-on bills the old plan's fee) or nothing at all (a new customer's
// whole schedule completes unbilled). The authority is the accept route's
// own firstApplicationRowAmounts — the per-service figures the customer was
// shown, that the first-application invoice summed, and that the reserved
// split already prices its children from. Returns Map<unit, amount> ONLY when
// every unit resolves to a positive amount AND every route row is consumed by
// exactly one unit (rows and units agree one-to-one); anything else returns
// null and the units stay unpriced for the office alert — never a guess, never
// an annual/visits reconstruction (a preference or plan credit would make it
// disagree with what the customer saw).
function autoScheduleUnitPerVisitAmounts({ units = [], rowAmounts = null } = {}) {
  if (!Array.isArray(rowAmounts) || !rowAmounts.length || !Array.isArray(units) || !units.length) return null;
  const routeRows = routeRowLineAmounts(rowAmounts);
  if (!routeRows) return null;
  const byUnit = new Map();
  for (const unit of units) {
    const lines = unit?.combo ? (unit.combo.combinedFrom || []) : [unit?.svc];
    if (!lines.length) return null;
    let total = 0;
    for (const line of lines) {
      const amount = line ? routeRows.amountFor(line) : 0;
      if (!(amount > 0)) return null;
      total += amount;
    }
    byUnit.set(unit, roundMoney(total));
  }
  if (!routeRows.allRowsConsumed()) return null;
  return byUnit;
}

// Office alert payload for a multi-program accept whose auto-scheduled series
// could not be priced per unit (B17: a new customer's schedule would complete
// unbilled; B06: an existing per-application customer's add-on would bill the
// old plan's fee). Composed with the canonical admin-alert helper so the row
// carries the eight structured parts; dispatched post-commit by the same
// callers that dispatch perApplicationFeeNotification (one bell per estimate —
// the single-unit and multi-unit shapes are mutually exclusive).
function unpricedMultiUnitAlertPayload({ estimateId, customerId, existingFee = null, scheduledServiceIds = [] } = {}) {
  const hasExistingFee = Number(existingFee) > 0;
  const spec = {
    area: 'Billing',
    action: hasExistingFee ? 'Added services have no price of their own' : 'New plan visits have no price set',
    why: hasExistingFee
      ? 'Their visits would bill the account\'s existing per-application fee, not what the estimate quoted.'
      : 'No per-application price is on file, so these visits would finish without an invoice.',
    severity: 'needs-you',
    who: 'person',
    subject: { type: 'estimate', id: String(estimateId) },
    doneWhen: 'per_application_price_set',
    link: `/admin/customers?customerId=${customerId}`,
  };
  const dedupeKey = `per-application-fee-unresolved:${estimateId}`;
  const options = { link: spec.link, bell: true, dedupeKey, metadata: { estimateId, customerId, scheduledServiceIds } };
  const body = `Estimate #${estimateId} was accepted with more than one recurring service and no price could be matched to each one. `
    + (hasExistingFee
      ? `Until each added service's visits are priced, they complete at the account's existing $${Number(existingFee).toFixed(2)} per-application fee — set each visit's price from the estimate before the first one.`
      : 'Until each service\'s visits are priced (or a per-application fee is set), they complete with no invoice — set each visit\'s price from the estimate before the first one, and invoice any visit already done by hand.');
  try {
    const { composeAdminAlert } = require('./admin-alert-compose');
    const composed = composeAdminAlert(spec);
    options.metadata = { ...options.metadata, ...composed.metadata };
    // why stays one sentence under the bell's length rule; the full steps ride
    // in `detail` (notification-service moves an over-length body there).
    return { type: 'billing', title: composed.headline, body: `${composed.why} ${body}`, finalBody: true, options };
  } catch (err) {
    logger.warn(`[estimate-converter] unpriced multi-unit alert compose failed (raw payload used): ${err.message}`);
    return { type: 'billing', title: `Billing — ${spec.action}`, body, finalBody: true, options };
  }
}

// FL nonresidential sales tax DEFAULT (6% state + 1% surtax). Used only as the
// fallback when the customer's effective rate can't be resolved (e.g. the
// pre-accept estimate display before the customer row exists). The actual
// invoice resolves the rate via TaxCalculator (exemptions + county) — see
// resolveCommercialPrepayBaseRate.
const FL_COMMERCIAL_TAX_RATE = 0.07;

// Commercial prepay tax rate. The single-line annual-prepay invoice can't carry
// per-service taxability, and InvoiceService taxes the whole invoice at ONE
// rate — but a commercial plan mixes TAXABLE pest (nonresidential_pest_control)
// with NON-TAXABLE lawn/tree (lawn_spraying_or_treatment). Return a BLENDED rate
// (taxAmount = invoiceTotal × rate) that taxes only the taxable share: pest-only
// → baseRate, lawn/tree-only → 0, mixed → proportional. `baseRate` is the
// customer's EFFECTIVE commercial rate (0 if tax-exempt, county rate otherwise),
// resolved by the caller via TaxCalculator — NOT hardcoded, so exemptions and
// county-rate changes flow through. Keyed off the service (commercial_pest) as
// well as the taxable flag so a dropped flag on a save-path still taxes
// correctly. Computed against POST-DISCOUNT line allocations: the prepay
// discount hits only discountable lines (a non-discountable line like
// foam_recurring stays full price), so a pre-discount ratio would mis-tax a
// mixed plan that includes one.
function resolveCommercialPrepayTaxRate(recurringServices = [], { prepayDiscountApplied = false, baseRate = FL_COMMERCIAL_TAX_RATE, taxableOneTimeAmount = 0 } = {}) {
  const rows = Array.isArray(recurringServices) ? recurringServices : [];
  const effectiveBaseRate = Number.isFinite(baseRate) ? baseRate : FL_COMMERCIAL_TAX_RATE;
  if (!(effectiveBaseRate > 0)) return 0;
  const discountRate = prepayDiscountApplied ? ANNUAL_PREPAY_DISCOUNT_PCT : 0;
  // Taxable commercial pest-FAMILY keys (pest / mosquito / termite-bait /
  // rodent-bait → nonresidential_pest_control). Keyed off the service as well as
  // the row's taxable flag so a save-path that drops the flag still taxes
  // correctly. Commercial lawn/tree are NON-taxable (lawn_spraying_or_treatment)
  // and are intentionally excluded.
  const TAXABLE_COMMERCIAL_KEYS = new Set([
    'commercial_pest', 'commercial_mosquito', 'commercial_termite_bait', 'commercial_rodent_bait',
  ]);
  const isTaxableCommercial = (svc) =>
    svc?.taxable === true || TAXABLE_COMMERCIAL_KEYS.has(recurringServiceKey(svc));
  // Each line's contribution to the post-discount invoice total: discountable
  // lines take the prepay discount, non-discountable lines stay full price.
  const postDiscount = (svc) => {
    const annual = recurringLineAnnualAmount(svc);
    return isNonDiscountableRecurringLine(svc) ? annual : annual * (1 - discountRate);
  };
  // A taxable ONE-TIME line riding the same invoice (the rodent bait-station
  // setup — codex #3591 r55 P1) joins BOTH sides of the blend, or
  // InvoiceService's whole-subtotal multiplication under-taxes it.
  const oneTime = Number(taxableOneTimeAmount) > 0 ? Number(taxableOneTimeAmount) : 0;
  const invoiceTotal = rows.reduce((sum, svc) => sum + postDiscount(svc), 0) + oneTime;
  if (!(invoiceTotal > 0)) return 0;
  const taxableTotal = rows.filter(isTaxableCommercial).reduce((sum, svc) => sum + postDiscount(svc), 0) + oneTime;
  // FULL precision — InvoiceService multiplies invoiceTotal by this rate and
  // rounds the resulting tax DOLLARS to cents. Rounding the rate here (e.g. to 4
  // dp) would drop the tax to $0 or drift by dollars when the taxable pest share
  // is small, so don't.
  return (taxableTotal * effectiveBaseRate) / invoiceTotal;
}

// Resolve a commercial customer's EFFECTIVE per-dollar tax rate for taxable
// commercial pest (0 if tax-exempt, else their county rate / FL default). Pass
// the transaction connection when resolving inside the accept trx so the
// just-written property_type='commercial' is visible. Fails soft to the FL
// default so a lookup hiccup never blocks acceptance. `strict: true` rethrows
// a lookup failure instead (the proposal builder's suggestion must not label
// an unchecked default as the customer's rate).
async function resolveCommercialPrepayBaseRate(customerId, options = {}) {
  return (await resolveCommercialPrepayTax(customerId, options)).rate;
}

// The same resolution with where the rate came from: { rate, source }. The
// proposal builder shows `source` beside the rate ("Sarasota County"), so the
// operator can see why a rate applies before overriding it. propertyId: the
// estimate's saved property; with GATE_TAX_SERVICE_COUNTY on its ZIP names the
// county, since the surtax is due where the service is delivered, and the
// source says so ("Charlotte County (property ZIP)").
async function resolveCommercialPrepayTax(customerId, { database, forceCommercial = true, strict = false, propertyId } = {}) {
  if (!customerId) return { rate: FL_COMMERCIAL_TAX_RATE, source: 'Florida commercial rate (no customer linked yet)' };
  try {
    const TaxCalculator = require('./tax-calculator');
    // forceCommercial: we KNOW this is a commercial accept; resolve the commercial
    // rate even if the customer row isn't marked commercial yet (pre-accept
    // display, or a residential→commercial upgrade), so display == invoice.
    const result = await TaxCalculator.calculateTax(customerId, 'nonresidential_pest_control', 1, { database, isCommercial: forceCommercial, propertyId });
    // exemption / non-taxable
    if (result && result.taxable === false) return { rate: 0, source: result.reason || 'Not taxable' };
    const rate = Number(result?.rate);
    if (!(Number.isFinite(rate) && rate >= 0)) return { rate: FL_COMMERCIAL_TAX_RATE, source: 'Florida commercial rate' };
    const county = result?.county && result.county !== 'unknown' ? result.county : null;
    const fromProperty = result?.countySource === 'property';
    return {
      rate,
      source: county
        ? `${county} County${fromProperty ? ' (property ZIP)' : ''}`
        : `Florida commercial rate (county not found from the ${fromProperty ? "property's" : "customer's"} ZIP)`,
    };
  } catch (err) {
    if (strict) throw err;
    return { rate: FL_COMMERCIAL_TAX_RATE, source: 'Florida commercial rate' };
  }
}

function isNonDiscountableRecurringLine(item = {}) {
  const key = recurringServiceKey(item);
  // Commercial auto-priced programs EARN the annual-prepay discount (owner
  // directive 2026-06-29: commercial prepay = 5%, same as residential lawn/tree;
  // there is no WaveGuard setup fee on commercial). They remain NON-MEMBERS —
  // excluded from the WaveGuard TIER % via excludeFromPctDiscount (see
  // recurringServiceReceivesTierDiscount), which is a separate path from this
  // prepay floor. So they are discountable HERE (return false) just like
  // lawn_care. (commercial pest/mosquito/termite/rodent are auto-priced too.)
  if (key === 'commercial_lawn' || key === 'commercial_tree_shrub' || key === 'commercial_pest'
    || key === 'commercial_mosquito' || key === 'commercial_termite_bait' || key === 'commercial_rodent_bait') return false;
  if (key === 'lawn_care') return false;
  const annual = recurringLineAnnualAmount(item);
  if (!(annual > 0)) return false;
  // foam_recurring is non-discountable by owner directive — the cadence
  // multiplier is its only discount. Engine-backed / quote-wizard save paths
  // persist the foam line without the discountable:false flag (e.g.
  // public-quote.js maps a lineItems subset), so key off the service itself so
  // annual prepay never stacks the generic 5% on foam regardless of row flags.
  if (recurringServiceKey(item) === 'foam_recurring') return true;
  return (
    item.discountable === false ||
    item.discount?.discountable === false ||
    item.discount?.policy === 'LAWN_V2_NET_55_FLOOR_PRICE'
  );
}

function nonDiscountableRecurringAnnualFloor(estimateData = {}) {
  // Saved estimates persist recurring lines under recurring.services (the mapped
  // shape), NOT lineItems — so scan both and dedupe by service key, otherwise a
  // non-discountable recurring service (e.g. foam_recurring) is invisible to the
  // floor and the annual-prepay calculator discounts it anyway.
  const lineItems = estimateLineItemsFromData(estimateData).filter(isNonDiscountableRecurringLine);
  const seen = new Set(lineItems.map((i) => recurringServiceKey(i)).filter(Boolean));
  const serviceRows = recurringServicesFromEstimateData(estimateData)
    .filter(isNonDiscountableRecurringLine)
    .filter((svc) => {
      const key = recurringServiceKey(svc);
      return !key || !seen.has(key);
    });
  return Math.round([...lineItems, ...serviceRows]
    .reduce((sum, item) => sum + recurringLineAnnualAmount(item), 0) * 100) / 100;
}

function resolveAnnualPrepayDraftAmount({ prepayInvoiceAmount, annualTotal, monthlyRate } = {}) {
  const explicit = parseFloat(prepayInvoiceAmount);
  if (Number.isFinite(explicit) && explicit > 0) return Math.round(explicit * 100) / 100;
  const annual = parseFloat(annualTotal);
  if (Number.isFinite(annual) && annual > 0) return Math.round(annual * 100) / 100;
  return calculateAnnualPrepayAmount(monthlyRate);
}

// The lawn program minimum's floor-protected annual (owner directive
// 2026-07-09): the first $50/mo × 12 of each recurring lawn line that no
// discount — including the annual-prepay % — may cut into. Scans the same
// dual sources as nonDiscountableRecurringAnnualFloor (mapped service rows +
// lineItems) and dedupes by key so a lawn line is only protected once.
// Per-estimate lawn program minimum (pre-push codex P0s, round 9 on #2827) —
// the SINGLE resolution shared by the converter's prepay protection and
// estimate-public's ladder/bundle clamps (the route delegates here), so
// billing and render can never disagree about which floor a quote carries:
// 1. pricingMetadata stamp — the engine (and client fallback engine) record
//    the RESOLVED minimum on every pricing run; a later global re-arm or
//    disarm must never re-price a sent quote (0 = priced disarmed).
// 2. Legacy row evidence — pre-stamp estimates saved while the minimum was
//    armed carry it on the stored rows: priceLawnCare stamps
//    programMinimumMonthly whenever armed (v1 mapper mirrors it at
//    prov/lawnMeta), and clamped rows carry programMinimumApplied /
//    PROGRAM_MINIMUM source (client-fallback rows are value-less — their
//    clamped monthly IS the minimum they were held at). Without this, a
//    pre-disarm $600 quote falls to the now-0 global and renders/accepts
//    below what was saved.
// 3. Live global — estimates with no stamp and no row evidence
//    (post-ruling and pre-#2540 saves): their existing behavior.
function legacyLawnProgramMinimumMonthly(estimateData = {}) {
  const result = estimateData?.result && typeof estimateData.result === 'object'
    ? estimateData.result
    : (estimateData || {});
  const rows = [];
  if (Array.isArray(result?.results?.lawn)) rows.push(...result.results.lawn);
  if (result?.lawnMeta && typeof result.lawnMeta === 'object') rows.push(result.lawnMeta);
  // v1 saves nest the selected-lawn provenance at results.lawnMeta.
  if (result?.results?.lawnMeta && typeof result.results.lawnMeta === 'object') {
    rows.push(result.results.lawnMeta);
  }
  const lineItemSources = [
    ...(Array.isArray(result?.lineItems) ? result.lineItems : []),
    // Admin V2 saves persist the raw engine result separately.
    ...(Array.isArray(estimateData?.engineResult?.lineItems) ? estimateData.engineResult.lineItems : []),
  ];
  for (const li of lineItemSources) {
    if ((li?.service || '') !== 'lawn_care') continue;
    rows.push(li);
    if (Array.isArray(li.tiers)) rows.push(...li.tiers);
  }
  // Explicit value stamps are exact — prefer them outright. Value-less
  // applied rows (client-fallback saves) only bound the minimum from above:
  // each clamped annual is ceil'd to a whole per-application multiple, so a
  // $50 minimum produces rows at $50 (6x/12x) and $50.25 (9x). The MIN over
  // applied rows recovers the tightest cadence-rounding-free estimate and
  // never raises any saved row (every applied row's own price ≥ the min, and
  // the ladder clamp only lifts below-minimum values) — max would over-infer
  // $50.25 and re-price $50 tiers (pre-push codex P0, round 9 on #2827).
  let stampedMax = null;
  let appliedMin = null;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const stampedValue = Number(row.programMinimumMonthly ?? row.prov?.programMinimumMonthly);
    if (Number.isFinite(stampedValue) && stampedValue > 0) {
      stampedMax = Math.max(stampedMax ?? 0, stampedValue);
      continue;
    }
    const applied = row.programMinimumApplied === true
      || row.prov?.programMinimumApplied === true
      || row.pricingSource === 'PROGRAM_MINIMUM'
      || row.prov?.pricingSource === 'PROGRAM_MINIMUM'
      || row.programMinimumGuardApplied === true;
    if (!applied) continue;
    let monthly = Number(row.mo ?? row.monthly);
    if (!(Number.isFinite(monthly) && monthly > 0)) {
      const annual = Number(row.annualAfterDiscount ?? row.annual ?? row.ann);
      monthly = Number.isFinite(annual) && annual > 0 ? Math.round((annual / 12) * 100) / 100 : NaN;
    }
    if (Number.isFinite(monthly) && monthly > 0) {
      appliedMin = appliedMin == null ? monthly : Math.min(appliedMin, monthly);
    }
  }
  return stampedMax ?? appliedMin;
}

// Signal-only variant: stamp → legacy row evidence → NULL (no live-global
// fallback). estimate-public's engine-input replay uses this to decide
// whether to thread a saved minimum into generateEstimate — a silent
// estimate must replay under the live global, not a frozen copy of it.
function estimateLawnProgramMinimumSignal(estimateData = {}) {
  const stamped = estimateData?.result?.pricingMetadata?.lawnProgramMinimumMonthly
    ?? estimateData?.engineResult?.pricingMetadata?.lawnProgramMinimumMonthly
    ?? estimateData?.pricingMetadata?.lawnProgramMinimumMonthly
    ?? estimateData?.result?.routingMetadata?.lawnProgramMinimumMonthly;
  const stampedN = Number(stamped);
  if (stamped != null && Number.isFinite(stampedN) && stampedN >= 0) return stampedN;
  return legacyLawnProgramMinimumMonthly(estimateData);
}

// Operator-acknowledged manual-discount floor breach (owner decision
// 2026-07-23). The engine only stamps this when a confirmed operator
// adjustment actually cut below the lawn floors; every per-estimate floor
// consumer (program-minimum resolver below, estimate-public's arm state,
// prepay protection) must treat the breach as a per-estimate disarm, or
// view/accept/billing would clamp the authorized sub-floor price back UP.
// Same stamp locations as estimateLawnProgramMinimumSignal, plus the stored
// discount summary as fallback evidence for shapes that keep summary but
// drop pricingMetadata.
function estimateManualDiscountFloorBreachAcknowledged(estimateData = {}) {
  const stamped = estimateData?.result?.pricingMetadata?.manualDiscountFloorBreach
    ?? estimateData?.engineResult?.pricingMetadata?.manualDiscountFloorBreach
    ?? estimateData?.pricingMetadata?.manualDiscountFloorBreach
    ?? estimateData?.result?.routingMetadata?.manualDiscountFloorBreach;
  if (stamped?.acknowledged === true) return true;
  const summaryDiscount = estimateData?.result?.manualDiscount
    ?? estimateData?.result?.totals?.manualDiscount
    ?? estimateData?.result?.summary?.manualDiscount
    ?? estimateData?.engineResult?.summary?.manualDiscount
    ?? estimateData?.summary?.manualDiscount;
  return summaryDiscount?.floorBreach?.acknowledged === true;
}

// Pre-breach resolution (stamp → legacy evidence → live global). The
// breach-aware resolver below layers the per-estimate disarm on top; prepay
// protection deliberately uses THIS one — see lawnProgramMinimumProtectedAnnual.
function resolveLawnProgramMinimumMonthlyIgnoringBreach(estimateData = {}) {
  const signal = estimateLawnProgramMinimumSignal(estimateData);
  if (signal != null) return signal;
  const live = Number(LAWN_PRICING_V2.programMinimumMonthly);
  return Number.isFinite(live) && live > 0 ? live : 0;
}

function resolveLawnProgramMinimumMonthlyForEstimate(estimateData = {}) {
  if (estimateManualDiscountFloorBreachAcknowledged(estimateData)) return 0;
  return resolveLawnProgramMinimumMonthlyIgnoringBreach(estimateData);
}

// Cost-floor arm state for the prepay slice. Same signal estimate-public's
// ladder/v1 paths use: the engine's resolved pricingMetadata.lawnCostFloorArmed
// stamp first (plus the other per-estimate evidence estimateLawnFloorArmed
// reads), then the live global when the estimate is silent. The floor fields
// (minimumCollectedAnnualPrice / costFloorAnnual) ride EVERY quote for margin
// reporting, so their presence alone is never evidence of arming.
function lawnCostFloorArmedForPrepay(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  const stamped = estimateLawnFloorArmed(data);
  if (typeof stamped === 'boolean') return stamped;
  // Silent legacy v1 saves: enforcement stamps on the stored results.lawn rows
  // arm them, the same fallback the public ladder and v1 pricing paths use.
  const v1LawnRows = data?.result?.results?.lawn ?? data?.results?.lawn;
  return LAWN_PRICING_V2.useLawnCostFloor === true || lawnRowsShowFloorEnforcement(v1LawnRows);
}

// The 35% collected-margin floor a stored lawn line carries (annual dollars,
// 0 when absent). Mirrors estimate-public's reader exactly: a row switched to
// another cadence carries THAT cadence's floor as lawnFloorMonthly (the
// default-cadence minimumCollectedAnnualPrice / costFloorAnnual on the same
// row go stale), so it wins; then lawnRowFloorMonthly's field order.
function lawnLineCostFloorAnnual(item = {}) {
  const raw = item.lawnFloorMonthly != null
    ? Number(item.lawnFloorMonthly) * 12
    : Number(
      item.marginFloorAnnual
      ?? item.prov?.minimumCollectedAnnualPrice
      ?? item.prov?.costFloorAnnual
      ?? item.minimumCollectedAnnualPrice
      ?? item.costFloorAnnual,
    );
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : 0;
}

// Slice P of a lawn line's annual A that the prepay % must NOT touch so the
// prepaid amount is min(A, max(A * (1 - r), F)): the prepay still takes up to
// r off the line but never lands below its cost floor F. Solving
// P + (A - P)(1 - r) = F gives P = (F - A(1 - r)) / r, clamped to [0, A]. A
// line far above F gets P = 0 (full rate); a line at or below F gets P = A
// (no cut). Rounded UP to the cent so cent rounding never lands under F.
function lawnCostFloorPrepaySlice(annual, floor, rate) {
  if (!(annual > 0) || !(floor > 0) || !(rate > 0)) return 0;
  const raw = (floor - annual * (1 - rate)) / rate;
  if (!(raw > 0)) return 0;
  const cents = Math.ceil(raw * 100 - 1e-6) / 100;
  return Math.max(0, Math.min(annual, cents));
}

// A lawn line's NET annual for the cost slice: the engine stamps
// manualFinalAnnual (post operator manual discount) on top of
// annualAfterDiscount (post WaveGuard), and the customer is billed that net.
// recurringLineAnnualAmount (shared) does not read it, so a manually
// discounted line would look like it still sits above its floor.
function lawnLineNetAnnual(item = {}) {
  if (item.manualFinalAnnual != null && item.manualFinalAnnual !== '') {
    const manual = Number(item.manualFinalAnnual);
    if (Number.isFinite(manual) && manual >= 0) return manual;
  }
  return recurringLineAnnualAmount(item);
}

// One lawn line's protected slice: the larger of the program-minimum floor
// and (when this source decides the cost slice) the armed cost-floor slice.
function lawnPrepayLineProtected(item, { floorAnnual, discountRate, withCostSlice }) {
  const listAnnual = recurringLineAnnualAmount(item);
  if (!(listAnnual > 0)) return 0;
  // Protect the FULL program floor per line, not min(annual, floor): the
  // floor is what the customer is actually billed — public render/accept
  // clamp every recurring lawn line up to the program minimum, so a stale
  // pre-floor stored annual (e.g. $408 on an outstanding link whose bundle
  // re-clamps to $600) must not leave the clamped-up slice discountable, or
  // the prepay % lands the invoice below the minimum. Over-protection is
  // the safe direction: the caller's Math.min(base, floor) cap means it can
  // only shrink the prepay discount, never raise the invoice above base.
  const costSlice = withCostSlice
    ? lawnCostFloorPrepaySlice(lawnLineNetAnnual(item), lawnLineCostFloorAnnual(item), discountRate)
    : 0;
  return Math.max(floorAnnual, costSlice);
}

// Annual-prepay protected slice for recurring lawn lines: per line, the larger
// of (a) the program-minimum floor and (b) the armed cost-floor slice. A max,
// not a sum: both protect the same line. discountRate 0 (or a disarmed cost
// floor) leaves only the program-minimum leg, exactly as before.
//
// The program leg is cadence-independent, so it keeps the max-of-sources rule.
// The cost slice depends on each row's own annual and cadence floor: when the
// stored recurring.services lawn rows carry a floor they (the accepted,
// selected-cadence rows) decide it; the engine lineItems decide it only when
// no stored row carries one. Otherwise a tier switch would over-protect from
// the stale default-cadence lineItem.
function lawnProgramMinimumProtectedAnnual(estimateData = {}, { discountRate = 0 } = {}) {
  // Deliberately IGNORES an acknowledged floor breach (codex P2 on #2947
  // round 4): the breach disarm exists so render/accept never clamp the
  // authorized sub-floor price back UP — but this protection only ever CAPS
  // the annual-prepay discount (callers Math.min against it, never raise).
  // Dropping it on a breached estimate would let a customer-selected prepay
  // % stack a further cut below the number the confirmation card authorized.
  const minMonthly = resolveLawnProgramMinimumMonthlyIgnoringBreach(estimateData);
  const floorAnnual = Number.isFinite(minMonthly) && minMonthly > 0
    ? Math.round(minMonthly * 12 * 100) / 100
    : 0;
  const costFloorArmed = discountRate > 0 && lawnCostFloorArmedForPrepay(estimateData);
  if (!(floorAnnual > 0) && !costFloorArmed) return 0;
  const isLawn = (row) => recurringServiceKey(row) === 'lawn_care';
  const storedLawn = costFloorArmed
    ? storedRecurringServicesFromEstimateData(estimateData).filter(isLawn)
    : [];
  const storedDecides = storedLawn.some((row) => lawnLineCostFloorAnnual(row) > 0);
  const protectedSum = (rows, withCostSlice) => Math.round(rows.reduce(
    (sum, item) => sum + lawnPrepayLineProtected(item, { floorAnnual, discountRate, withCostSlice }),
    0,
  ) * 100) / 100;
  // Acceptance restamps recurring.services (NOT engine lineItems), so a
  // stale source must never shrink the protection below what the accepted
  // rows warrant — take the larger of the two sources. Both protect exactly
  // the floor per line, so a source disagreement (differing line counts) can
  // only over-protect (shrinking the prepay discount), never under-protect.
  const fromLineItems = protectedSum(
    estimateLineItemsFromData(estimateData).filter(isLawn),
    costFloorArmed && !storedDecides,
  );
  const fromRecurringRows = protectedSum(
    storedDecides ? storedLawn : recurringServicesFromEstimateData(estimateData).filter(isLawn),
    storedDecides,
  );
  return Math.max(fromLineItems, fromRecurringRows);
}

// Single source of truth for the annual-prepay invoice amount, shared by the
// converter (billing), the public estimate render, and the accept response so the
// displayed/messaged total always equals the invoice the converter creates.
// Non-pest/mosquito mixes take ANNUAL_PREPAY_DISCOUNT_PCT off the recurring annual;
// the non-discountable recurring floor (margin-protected non-lawn lines) still
// clamps the result, so callers never quote a total below what is actually billed.
// The two inputs the prepay math needs for ANY base annual: the configured
// discount % for this service mix, and the floor-protected slice no discount
// may cut into. Exposed so the SSR page's client-side refresh
// (refreshBillingAmounts) can re-derive the SAME floor-aware total this
// module invoices when the annual changes — multiplying a new annual by a
// previously-computed flat "effective rate" goes stale immediately, because
// the effective rate is itself a function of the annual.
function formatAnnualPrepayInvoiceCopy({
  isTermiteAnnualPlanAccept = false,
  commercialOnlyRecurring = false,
  prepayPlanPrefix = 'WaveGuard Bronze',
  prepayDiscountApplied = false,
  prepayDiscountPctLabel = '5%',
  prepayWaivesSetupFee = false,
  estimateId = '',
  setupFeeAmount = 0,
} = {}) {
  const discountNote = `Auto-generated from accepted estimate #${estimateId}. Customer selected "Pay the year upfront" — ${prepayDiscountPctLabel} annual-prepay discount applied to the recurring annual.`;
  if (isTermiteAnnualPlanAccept) {
    return {
      prepayLineDescription: prepayDiscountApplied
        ? `${prepayPlanPrefix} — 12 months prepaid (${prepayDiscountPctLabel} prepay discount)`
        : `${prepayPlanPrefix} — 12 months prepaid`,
      prepayNotes: prepayDiscountApplied
        ? discountNote
        : `Auto-generated from accepted estimate #${estimateId}. Customer selected "Pay the year upfront" for the ${prepayPlanPrefix}.`,
    };
  }
  if (prepayDiscountApplied) {
    return {
      prepayLineDescription: commercialOnlyRecurring
        ? `${prepayPlanPrefix} — 12 months prepaid`
        : `${prepayPlanPrefix} — 12 months prepaid (${prepayDiscountPctLabel} prepay discount)`,
      prepayNotes: discountNote,
    };
  }
  if (!commercialOnlyRecurring && prepayWaivesSetupFee) {
    return {
      prepayLineDescription: 'WaveGuard Membership — 12 months prepaid (setup fee waived)',
      prepayNotes: `Auto-generated from accepted estimate #${estimateId}. Customer selected "Pay the year upfront" — $${Number(setupFeeAmount).toFixed(2)} setup fee waived per WaveGuard membership policy.`,
    };
  }
  return {
    prepayLineDescription: `${prepayPlanPrefix} — 12 months prepaid`,
    prepayNotes: `Auto-generated from accepted estimate #${estimateId}. Customer selected "Pay the year upfront" — 12 months prepaid.`,
  };
}

function estimateHasNoYear1PrepayPercent(estimateData = {}) {
  if (!estimateData || typeof estimateData !== 'object') return false;
  const carriers = [
    estimateData.result && estimateData.result.pricingMetadata,
    estimateData.engineResult && estimateData.engineResult.pricingMetadata,
    estimateData.pricingMetadata,
    estimateData.sendSnapshot,
    estimateData.sendSnapshot && estimateData.sendSnapshot.pricingBundle,
  ];
  return carriers.some((carrier) => Boolean(carrier && carrier.year1PrepayNoPercent === true));
}

function annualPrepayDiscountComponents({ recurringServices = [], estimateData = {} } = {}) {
  // Owner ruling 2026-11-05 + 2026-11-27 (GATE_NO_YEAR1_PREPAY_DISCOUNT):
  // New estimates stamped year1PrepayNoPercent = true carry 0% annual prepay
  // discount in Year 1 across monthly/quarterly/6-week mixes (unwaived solo
  // pest/mosquito keep the $99 setup waiver; setup-waived offers like
  // One-Time→Plan and multi-service bundles get 0% in Year 1; 5% starts on
  // Year 2+ renewals). Mandatory-prepay Subterranean Termite Protection annual
  // plans have no monthly alternative (TERMITE_ANNUAL_PLAN_REQUIRES_PREPAY),
  // never stack WaveGuard bundle discounts, and freeze parent.prepay_amount as
  // the legally disclosed Year 2+ renewal fee (termite-annual-renewal-charge),
  // so they stay on their annual-plan pricing contract. Pre-gate quotes without
  // the stamp keep their exact historical 5% replay math.
  const isMandatoryTermiteAnnualPlan = selectedTermiteAnnualPlanRows(estimateData).length > 0
    || (Array.isArray(recurringServices) && recurringServices.some(
      (svc) => String(svc?.service || '').toLowerCase() === 'termite_bait'
        && String(svc?.plan || '').toLowerCase() === 'annual_protection',
    ));
  if (estimateHasNoYear1PrepayPercent(estimateData) && !isMandatoryTermiteAnnualPlan) {
    return { discountRate: 0, protectedFloor: 0 };
  }
  // Solo pest/mosquito mixes normally earn NO prepay % — their incentive is
  // the fee-waived-with-prepay. Owner ruling 2026-07-23: when the operator
  // has already waived the setup fee outright, the mix converts to the
  // standard 5% prepay path (the waiver replaced the fee incentive, so
  // prepay keeps a real reward instead of disappearing).
  const discountRate = recurringMixHasMembershipFeeService(recurringServices)
    && !estimateOperatorSetupFeeWaived(estimateData)
    ? 0
    : ANNUAL_PREPAY_DISCOUNT_PCT;
  const protectedFloor = Math.round((
    nonDiscountableRecurringAnnualFloor(estimateData)
    + lawnProgramMinimumProtectedAnnual(estimateData, { discountRate })
  ) * 100) / 100;
  return { discountRate, protectedFloor };
}

function resolveAnnualPrepayInvoiceTotal({ baseAnnual, recurringServices = [], estimateData = {} } = {}) {
  const base = Math.round((Number(baseAnnual) || 0) * 100) / 100;
  if (!(base > 0)) return { amount: 0, discount: 0, rate: 0 };
  // Apply the prepay % ONLY to the discountable portion. Non-discountable
  // recurring lines (e.g. foam_recurring, whose cadence multiplier is its only
  // discount) are split out first and added back at full price — otherwise a
  // mixed plan (foam + lawn) would still bleed part of the 5% onto foam because
  // a simple max(discounted, floor) clamp only protects foam-heavy mixes.
  // The lawn program minimum's protected slice (owner directive 2026-07-09:
  // prepay is NOT exempt from the floor) joins the same non-discountable
  // floor — only lawn's above-floor headroom earns the prepay %.
  const { discountRate, protectedFloor } = annualPrepayDiscountComponents({ recurringServices, estimateData });
  const floor = Math.min(base, protectedFloor);
  const discountableBase = Math.max(0, Math.round((base - floor) * 100) / 100);
  const amount = Math.round((floor + discountableBase * (1 - discountRate)) * 100) / 100;
  const discount = Math.max(0, Math.round((base - amount) * 100) / 100);
  return { amount, discount, rate: Math.round((discount / base) * 10000) / 10000 };
}

// Human label for the EFFECTIVE annual-prepay rate on invoice copy. The lawn
// program minimum's protected floor can cap the discount well below the
// configured 5% (only above-floor headroom is discountable), so the invoice
// must never claim the configured rate. Mirrors the estimate-public SSR label
// rules — integer percent at ≥1%, one decimal below — and renders '<0.1%'
// instead of a misleading '0%' when a nonzero discount rounds away.
function annualPrepayDiscountPctLabel(rate) {
  const r = Number(rate) || 0;
  if (r >= 0.01) return `${Math.round(r * 100)}%`;
  if (r <= 0) return '0%';
  const oneDecimal = Math.round(r * 1000) / 10;
  return oneDecimal > 0 ? `${oneDecimal}%` : '<0.1%';
}

function shouldCreateDraftInvoiceForRecurring({ billingTerm = 'standard', recurringServices = [], standaloneUnitCount = 0 } = {}) {
  const hasRecurringLines = Array.isArray(recurringServices) && recurringServices.length > 0;
  if (!hasRecurringLines) {
    // A supplemental-only accept (bait scalar, no recurring lines) still
    // schedules a real recurring series — an annual prepay for it needs its
    // term + invoice or the paid prepay never stamps the visits (Codex r2
    // on the pest+rodent removal). Standard supplemental-only accepts keep
    // the pre-existing no-draft shape.
    return billingTerm === 'prepay_annual' && standaloneUnitCount > 0;
  }
  return true;
}

function recurringRowRequiresQuote(row = {}) {
  return row.quoteRequired === true
    || row.requiresCustomQuote === true
    || row.quote_required === true
    || row.requires_custom_quote === true;
}

function recurringRowHasDollarAmount(row = {}) {
  return RECURRING_DOLLAR_FIELDS.some((field) => firstPositiveNumber(row[field]) != null);
}

function recurringObjectsFromEstimateData(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  const result = data.result && typeof data.result === 'object' ? data.result : data;
  return [
    result.recurring && typeof result.recurring === 'object' ? result.recurring : {},
    result.results?.recurring && typeof result.results.recurring === 'object'
      ? result.results.recurring
      : {},
  ];
}

function recurringObjectHasDollarTotal(obj = {}) {
  return firstPositiveNumber(
    obj.monthlyTotal,
    obj.grandTotal,
    obj.annualAfterDiscount,
    obj.annualTotal,
    obj.monthly,
    obj.annual,
  ) != null;
}

function oneTimeObjectFromEstimateData(estimateData = {}) {
  const data = normalizeEstimateData(estimateData);
  const result = data.result && typeof data.result === 'object' ? data.result : data;
  return {
    oneTime: result.oneTime && typeof result.oneTime === 'object' ? result.oneTime : {},
    nestedOneTime: result.results?.oneTime && typeof result.results.oneTime === 'object'
      ? result.results.oneTime
      : {},
  };
}

function oneTimeItemHasDollarAmount(item = {}) {
  return firstPositiveNumber(
    item.price,
    item.amount,
    item.total,
    item.priceAfterDiscount,
    item.totalAfterDiscount,
  ) != null;
}

function hasOneTimeDollarEvidence({ oneTimeTotal = 0, estimateData = {} } = {}) {
  const { oneTime, nestedOneTime } = oneTimeObjectFromEstimateData(estimateData);
  return firstPositiveNumber(oneTimeTotal, oneTime.total, nestedOneTime.total) != null
    || estimateOneTimeItemsFromData(estimateData).some(oneTimeItemHasDollarAmount)
    || require('./member-free-wasp-usage').estimateHasMemberFreeWaspLine(estimateData);
}

function hasRecurringDollarCommitment({ monthlyRate, annualTotal, services, estimateData }) {
  const monthly = Number(monthlyRate);
  const annual = Number(annualTotal);
  return (Number.isFinite(monthly) && monthly > 0)
    || (Number.isFinite(annual) && annual > 0)
    || services.some(recurringRowHasDollarAmount)
    || recurringObjectsFromEstimateData(estimateData).some(recurringObjectHasDollarTotal);
}

function recurringSuppressionInputs(estimate, billingTerm, recurringServices, estimateData) {
  return {
    billingTerm,
    monthlyRate: parseFloat(estimate.monthly_total || 0),
    annualTotal: estimate.annual_total,
    oneTimeTotal: estimate.onetime_total,
    recurringServices,
    estimateData,
    acceptedServiceMode: estimate?.accepted_service_mode || null,
  };
}

function shouldSuppressRecurringConversion({
  billingTerm = 'standard',
  monthlyRate = 0,
  annualTotal = 0,
  oneTimeTotal = 0,
  recurringServices = [],
  estimateData = {},
  acceptedServiceMode = null,
} = {}) {
  if (acceptedServiceMode === 'one_time') return true;
  const services = mergeRecurringServiceLists(
    Array.isArray(recurringServices) ? recurringServices : [],
    recurringServicesFromEstimateData(estimateData),
  );
  return billingTerm !== 'prepay_annual'
    && hasOneTimeDollarEvidence({ oneTimeTotal, estimateData })
    && !hasRecurringDollarCommitment({ monthlyRate, annualTotal, services, estimateData })
    && !services.some(recurringRowRequiresQuote);
}

// True when the estimate carries a PRICED commercial scoped one-time line
// (GATE_COMMERCIAL_ONETIME_SCOPED marking: isCommercial + auto_estimate).
// Drives the commercial property_type stamp for one-time-only accepts — the
// recurring stamp never sees these rows (codex #3594 P1). A manual commercial
// QUOTE row does not count: nothing commercial was priced or accepted.
function estimateHasCommercialOneTime(estimateData = {}) {
  const isPricedCommercialRow = (item) => item
    && typeof item === 'object'
    && item.isCommercial === true
    && item.commercialPricingMode === 'auto_estimate'
    // NOT requiresManualReview: pre-slab is priced AND review-flagged by
    // design; only quoteRequired marks an unpriced manual-quote row — and a
    // requiresMeasurement row (trenching with no perimeter) carries no price.
    && item.quoteRequired !== true
    && item.requiresMeasurement !== true;
  if (estimateOneTimeItemsFromData(estimateData).some(isPricedCommercialRow)) return true;
  // Quote-wizard drafts (POST /public/quote/calculate) persist the commercial
  // markers ONLY under engineResult.lineItems — no mapped oneTime container
  // (codex #3594 r3 P1). Recurring commercial auto-pricers carry the SAME
  // markers, so a row counts here only when it is one-time: no annual amount
  // (recurringLinesFromEngineResult's own recurring signal) and not
  // estimatedPricing (the recurring commercial annual-row flag).
  const data = normalizeEstimateData(estimateData);
  const engineRows = [
    ...(Array.isArray(data.engineResult?.lineItems) ? data.engineResult.lineItems : []),
    ...(Array.isArray(data.result?.lineItems) ? data.result.lineItems : []),
  ];
  return engineRows.some((li) => isPricedCommercialRow(li)
    && !(Number(li.annual) > 0)
    && li.estimatedPricing !== true
    && (Number(li.price) > 0 || Number(li.total) > 0));
}

function firstPositiveNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function visitsPerYearForRecurringService(svc = {}) {
  // Vocabulary lives in visitCountAliasValues — the conflict check reads
  // the SAME list, so a spelling can never count for one and not the other.
  return firstPositiveNumber(...visitCountAliasValues(svc));
}

function isTermiteInstallParentForMonitoring(svc = {}, parentRow = {}) {
  const serviceKey = RecurringAppointmentSeeder.serviceKeyFor(svc);
  const parentKey = RecurringAppointmentSeeder.serviceKeyFor({ service_type: parentRow?.service_type });
  const key = serviceKey && serviceKey !== 'service' ? serviceKey : parentKey;
  if (key !== 'termite_bait') return false;
  if (firstPositiveNumber(svc.estimatedDurationMinutes, svc.estimated_duration_minutes)) return false;
  return Number(parentRow?.estimated_duration_minutes) > 60;
}

function durationMinutesForRecurringService(svc = {}, pattern = null, parentRow = {}) {
  // Termite bait Visit 1 reserves the enlarged station-installation duration
  // (>60m), while recurring follow-ups are routine quarterly monitoring checks.
  // Never copy the one-time installation allowance onto monitoring follow-ups.
  if (isTermiteInstallParentForMonitoring(svc, parentRow)) return 60;
  // A certified version-2 parent retains its accepted allowance even after
  // gate shutdown; companion parents carry their own allocated duration.
  if (parentRow.reservation_policy_version === 2) return firstPositiveNumber(parentRow.estimated_duration_minutes);
  // Combined synthetic lines carry the catalog row's duration explicitly
  // (e.g. Pest + Termite Bait at 75min) — that beats the pest-quarterly
  // default so combined follow-ups inherit the right visit length.
  const explicit = firstPositiveNumber(svc.estimatedDurationMinutes, svc.estimated_duration_minutes);
  if (explicit) return explicit;
  // Calibrated big-job duration (>60m, e.g. estate lawn or large T&S; termite
  // bait stores install duration separately so quarterly checks stay 60m).
  const calibratedOnSite = firstPositiveNumber(svc.estimatedOnSiteMinutes);
  if (calibratedOnSite && calibratedOnSite > 60) {
    const { roundToNearestHour } = require('./pricing-engine/service-duration');
    return roundToNearestHour(calibratedOnSite);
  }
  // The new policy resolves defaults from the catalog at the booking
  // boundary. Follow-ups inherit that reserved allowance, including custom
  // longer estimates, instead of reinstating the retired family-wide hour.
  if (require('./scheduling/policy').capacityEnabled()) return firstPositiveNumber(parentRow.estimated_duration_minutes);
  const serviceKey = RecurringAppointmentSeeder.serviceKeyFor(svc);
  const parentKey = RecurringAppointmentSeeder.serviceKeyFor({ service_type: parentRow.service_type });
  const key = serviceKey && serviceKey !== 'service' ? serviceKey : parentKey;
  if (key === 'pest_control' && [null, 'quarterly', 'bimonthly', 'monthly'].includes(pattern)) return 60;
  // Tree & Shrub visits book flat 60-minute slots (owner directive — the
  // same value estimate-slot-availability uses), so seeded follow-ups match
  // what a self-booked T&S slot would reserve.
  if (key === 'tree_shrub') return 60;
  // Lawn and palm book flat 60-minute slots too (the estimate-slot
  // authority for lawn; the semiannual palm catalog row's own default) —
  // seeded parents and children match what a reserved slot books on every
  // path. The catalog identity links are deliberately duration-silent
  // (IDENTITY_ONLY_CATALOG_KEYS — the lawn rows' 45-minute default
  // contradicts the slot authority), so the family default lives HERE,
  // exactly like tree_shrub's (codex #3349 duration rounds, both
  // directions: no 45-minute clobber, no null drift).
  if (key === 'lawn_care' || key === 'palm_injection') return 60;
  return null;
}

// Restamped Tree & Shrub tier rows carry their real catalog service_key
// (tree_shrub_program / tree_shrub_quarterly / tree_shrub_6week) — pass it
// through so the scheduled row links service_id and typed-profile
// resolution survives catalog renames (audit 2026-07-18 P2: converted T&S
// rows had no service_id and rode an exact name-string match). Other lines
// keep name-based resolution until their keys are verified against the
// catalog — an absent key would only add lookup-warn noise.
// Sold lawn cadence → catalog service key. Quarterly lawn is FULLY RETIRED
// (owner directive 2026-08-04, extending the 2026-07-09 no-quarterly ruling;
// public accepts 409 it as retired_lawn_cadence_selection) so it has no
// entry. Shared by identity linking, the reserved promotion, and the lock
// pre-pass so the three can never disagree.
// Tree & Shrub cadence → catalog key (reserved-accept promotion under
// GATE_SEPARATE_COMBO_VISITS; mirrors supportsConverterFollowUpSeeding's
// T&S visit rules).
// Pest cadence → catalog key (reserved-accept promotion under
// GATE_SEPARATE_COMBO_VISITS: with the pest+bait route retired, a
// reservation OWNED BY THE BAIT line leaves the pest program in
// `remaining` — pre-gate, reservedRowComboRewrites rewrote that reserved
// bait row to the combined service, which covered pest).
const PEST_CADENCE_CATALOG_KEYS = {
  quarterly: 'pest_general_quarterly',
  bimonthly: 'pest_general_bimonthly',
  monthly: 'pest_general_monthly',
  semiannual: 'pest_general_semiannual',
};

const TREE_SHRUB_CADENCE_CATALOG_KEYS = {
  every_6_weeks: 'tree_shrub_6week',
  bimonthly: 'tree_shrub_program',
  quarterly: 'tree_shrub_quarterly',
};

const LAWN_CADENCE_CATALOG_KEYS = {
  bimonthly: 'lawn_care_recurring',
  every_6_weeks: 'lawn_care_6week',
  monthly: 'lawn_care_monthly',
};

function assertPalmCatalogPresent(catalogRow, reservedCatalogKey) {
  if (!catalogRow && reservedCatalogKey === 'palm_injection_semiannual') {
    throw palmCatalogMissingError();
  }
}

function handleReservedParentRelinkError(relinkErr, { protectV2Parent, reservedCatalogKey }) {
  if (isCatalogCapacityError(relinkErr)) throw relinkErr;
  if (relinkErr.code === 'PALM_RECURRING_CATALOG_MISSING') throw relinkErr;
  if (protectV2Parent) throw require('./scheduling/arrival-route').capacityError('catalog_unavailable');
  logger.warn(`[estimate-converter] reserved-parent catalog relink failed for ${reservedCatalogKey} (existing identity kept): ${relinkErr.message}`);
  if (reservedCatalogKey === 'palm_injection_semiannual') throw palmCatalogMissingError();
}

const {
  upgradeableProgramFamilyForCatalogKey,
  sameUpgradeableProgram,
  promotedUnitDuplicatesReservedOnDate,
  shouldRenameStandardOneTimeVisit,
  isCrossProgramOneTimeRelinkMismatch,
  relinkReservedParentCatalog,
  shouldPrePassPestLock,
  resolveReservedRowIdentity,
  guardCrossProgramSeedBinding,
  canonicalGuardServiceTypeForReservedRow,
  addReservedRowsToLockPrePass,
  relinkAndSeedSecondaryReservedRows,
  adoptedChildNotesForEstimate,
  matchesReservedOrUpgradeable,
} = require('./estimate-adopted-upgrade').createAdoptedUpgradeHelpers({
  pestCadenceCatalogKeys: PEST_CADENCE_CATALOG_KEYS,
  lawnCadenceCatalogKeys: LAWN_CADENCE_CATALOG_KEYS,
  treeShrubCadenceCatalogKeys: TREE_SHRUB_CADENCE_CATALOG_KEYS,
  retiredCombinedCatalogKeys: RETIRED_COMBINED_CATALOG_KEYS,
  comboRouteFamiliesFromCatalogKey,
  seedingFamilyKey,
  scheduledDateOnly,
  isPalmInjectionFamily,
  seedFamilyForReservedIdentity,
  recurringServiceForScheduledRow,
  guardServiceTypeFor,
  converterFollowUpSeedingPattern,
  seedRecurringFollowUpsForParent,
  registerSeededFollowUpReminders,
  isCatalogCapacityError,
  assertV2CatalogAllowance,
  assertPalmCatalogPresent,
  lockCatalogForRelink: (trx) => require('./scheduling/catalog-lock').lockCatalogIdentity(trx),
  handleReservedParentRelinkError,
});

// Each sold lawn visit count maps to exactly one cadence (quarterly/4 is
// retired) — the forced-lawn resolution and its prepay mirror share this.
const LAWN_VISITS_PATTERNS = { 6: 'bimonthly', 9: 'every_6_weeks', 12: 'monthly' };

// Distinct from a null (underivable) coverage cadence: validation REFUSED
// this line (contradictory cadence/visit data or a commercial program). The
// term-creation guard fails closed on exactly this value with its own 422,
// while underivable lines keep the older COVERAGE_UNDERIVABLE path.
const PREPAY_COVERAGE_INVALID = 'prepay_coverage_invalid';

// The lawn/palm links added 2026-08-11 are IDENTITY-ONLY (codex #3349 P1):
// the catalog lookups below also copy default_duration_minutes onto the
// visit, and the lawn rows carry 45 while the estimate-slot system books
// lawn at 60 — copying would make auto-scheduled accepts shorter than
// reserved ones (path-dependent capacity, overlapping dispatch). These keys
// link the id and change nothing else; duration keeps today's derivation.
// Pest catalog defaults are also shorter than the 60-minute estimate slot.
const IDENTITY_ONLY_CATALOG_KEYS = new Set([
  ...Object.values(PEST_CADENCE_CATALOG_KEYS),
  ...Object.values(LAWN_CADENCE_CATALOG_KEYS),
  'palm_injection_semiannual',
]);

// Tree & Shrub rows store 45-minute defaults while the converter books T&S
// flat at 60 (owner directive) — the same path-dependent-duration trap as
// lawn. Scoped to GATE_SEPARATE_COMBO_VISITS (audit P1): pre-gate T&S
// units keep copying the catalog default so gate-off traffic is
// byte-identical.
const TREE_SHRUB_IDENTITY_ONLY_KEYS = new Set(Object.values(TREE_SHRUB_CADENCE_CATALOG_KEYS));
function identityOnlyCatalogKey(catalogServiceKey) {
  if (require('./scheduling/policy').capacityEnabled()) return false;
  return IDENTITY_ONLY_CATALOG_KEYS.has(catalogServiceKey)
    || (process.env.GATE_SEPARATE_COMBO_VISITS === 'true'
      && TREE_SHRUB_IDENTITY_ONLY_KEYS.has(catalogServiceKey));
}

function remainingUnitCatalogKey(svc = {}, acceptedPlanFrequency = null) {
  if (acceptedPestSelectionVisits(svc, acceptedPlanFrequency)) {
    const pattern = converterFollowUpSeedingPattern(svc, {}, undefined, acceptedPlanFrequency);
    return PEST_CADENCE_CATALOG_KEYS[pattern] || null;
  }
  const key = String(svc.serviceKey || svc.service_key || '').trim();
  if (/^tree_shrub(_program|_quarterly|_6week)$/.test(key)) return key;
  // GATE_SEPARATE_COMBO_VISITS: a legacy lawn+T&S line carries only its
  // name ("Tree & Shrub Care Program") — the combined route used to give
  // it the combo identity, and without a key here the separated auto-path
  // parent/children would carry NO catalog identity and complete under the
  // generic profile (audit P0). Derive the cadence-specific key exactly as
  // the reserved promotion does; the same pattern gate applies.
  if (!key && process.env.GATE_SEPARATE_COMBO_VISITS === 'true'
    && seedingFamilyKey(svc) === 'tree_shrub'
    && !visitCountFieldsConflict(svc) && !visitCountFieldsInvalid(svc)) {
    const pattern = converterFollowUpSeedingPattern(
      svc, { service_type: svc.name || svc.serviceName || svc.service_name || 'Tree & Shrub' }, null,
    );
    if (pattern && TREE_SHRUB_CADENCE_CATALOG_KEYS[pattern]) return TREE_SHRUB_CADENCE_CATALOG_KEYS[pattern];
  }
  // Recurring foam: key verified against the catalog 2026-08-08 — the
  // foam_recurring row ships in the same PR (20260808070000). The seeder
  // normalizer matches both the engine key (priceRecurringFoam returns
  // service 'foam_recurring') and the "Recurring Foam Treatment" display
  // name, so legacy name-only lines link too. Absent row (env not yet
  // migrated) degrades to the existing name-only warn path.
  if (RecurringAppointmentSeeder.serviceKeyFor(svc) === 'foam_recurring') return 'foam_recurring';
  // Mosquito misting service plan (misting PR 2a): the catalog row ships in migration 20261023100000. An absent row (env not yet
  // migrated) degrades to the existing name-only warn path; the plan's name equals the catalog name exactly.
  if (RecurringAppointmentSeeder.serviceKeyFor(svc) === 'mosquito_misting') return 'mosquito_misting_service';
  // Recurring palm (owner ruling 2026-08-11): the semiannual program row
  // ships in the same PR (20260811000010). Estimator palm lines carry the
  // label 'Palm Injection', which the completion resolver's short-name
  // fallback uniquely matches to the ONE-TIME palm_injection row and its
  // token_only profile — the id link routes the recurring program to its
  // own typed recurring profile instead (codex #3349 P1). Gated on the
  // SEEDING pattern, not the bare family (codex r2 P1): the builder's
  // supported one-application palm option also rides recurring services
  // (visitsPerYear 1), and that treatment's correct identity is the
  // one-time lane's name-resolved row — linking it here would give a 1x
  // treatment the recurring billing/portal posture.
  if (seedingFamilyKey(svc) === 'palm_injection') {
    // INJECTION-scoped (codex r21 pre-push P0): a legacy nutritional line
    // must never link the injection identity.
    if (!isPalmInjectionFamily(svc)) return null;
    const svcName = svc.name || svc.serviceName || svc.service_name || 'Palm Injection';
    return converterFollowUpSeedingPattern(svc, { service_type: svcName }, undefined) === 'semiannual'
      ? 'palm_injection_semiannual'
      : null;
  }
  // Recurring lawn (codex r2 P1): link each sold cadence to its catalog
  // row so parents and seeded follow-ups carry a rename-durable identity
  // and the catalog duration. Prod row names match the accepted labels
  // exactly today (verified read-only 2026-08-11), so name-resolution
  // works — the id link is durability, same rationale as the service_id
  // note below (codex 2026-08-08 r5). Pattern-gated: a legacy line that
  // resolves no sold cadence keeps the name-only path unchanged.
  if (seedingFamilyKey(svc) === 'lawn_care') {
    const svcName = svc.name || svc.serviceName || svc.service_name || 'Lawn Care';
    const lawnPattern = converterFollowUpSeedingPattern(svc, { service_type: svcName }, undefined);
    return LAWN_CADENCE_CATALOG_KEYS[lawnPattern] || null;
  }
  // NOTE (2026-08-09): trap_only_retainer deliberately has NO branch
  // here. The v1 mapper persists retainers under oneTime.specItems (not
  // RECURRING_SERVICES) and the pricer rows carry no `annual`, so this
  // function never receives them — a branch would be dead code. Making
  // the retainer a first-class recurring service (cadence, monthly_rate,
  // prepay interactions) is an owner-gated billing design queued with
  // the link-at-write lane.
  return null;
}

// The duplicate-series guard classifies its serviceType through the
// SEEDER's tree-first matcher (findActiveRecurringSeries) — pass a
// canonical palm label whenever the converter's palm-first resolver
// disagrees with the seeder on a palm row, or an adopted 'Palm Tree
// Injections' parent would family-match an unrelated ACTIVE Tree & Shrub
// series and the guard would skip the palm series as a "duplicate",
// resurrecting the billed-but-unscheduled defect this PR exists to close
// (codex r10 P1). Non-palm labels pass through untouched.
function guardServiceTypeFor(rawLabel) {
  if (!rawLabel) return rawLabel;
  const row = { service_type: rawLabel };
  if (seedingFamilyKey({}, row) === 'palm_injection'
    && RecurringAppointmentSeeder.serviceKeyFor(row) !== 'palm_injection') {
    return 'Palm Injection';
  }
  return rawLabel;
}

function recurringServiceForScheduledRow(recurringServices = [], scheduledRow = {}, identityFamily = null) {
  // Palm-first family matching (codex r9 P1): an adopted reserved row
  // labeled 'Palm Tree Injections' beside a Tree & Shrub line would
  // otherwise match the T&S line through the tree-first seeder resolver
  // and seed the WRONG cadence onto the palm parent.
  // identityFamily (GATE_SEPARATE_COMBO_VISITS): catalog-first binding —
  // the row's durable identity outranks its possibly-stale label, the
  // same authority rule the promotion dedupe applies (audit P0).
  const rowKey = identityFamily || seedingFamilyKey({}, scheduledRow);
  return recurringServices.find((svc) => seedingFamilyKey(svc) === rowKey)
    || recurringServices.find((svc) => recurringServiceKey(svc) === 'pest_control')
    || recurringServices[0]
    || { service_type: scheduledRow.service_type };
}

// Termite billing riders ride the bait visit instead of being units of
// their own: the bond via its combined route, the station rental with no
// row at all. Both must stay out of every unit count, or a bait+rider plan
// reads as multi-unit and nulls the whole-plan per-application fee.
function isTermiteStationRentalLine(svc = {}) {
  return recurringServiceKey(svc) === 'termite_station_rental';
}

function isTermiteBillingRiderLine(svc = {}) {
  const key = String(recurringServiceKey(svc) || '');
  return key.startsWith('termite_bond') || key === 'termite_station_rental';
}

// Drop the rental rider from the conversion set WITHOUT losing its money
// (codex P1, round 4). The rider is never a scheduling unit — but on a
// multi-unit plan (pest + termite) the whole-plan per_application_fee and
// row prices go per-row/manual, and a silently-dropped rental line left no
// billing carrier for the uplift: termite completions could never collect
// the hardware-recovery charge. Fold the rider's amounts into the bait
// line's billing fields FIRST (per-application, monthly, exact annual), so
// every downstream reader of the bait unit — row pricing, manual
// allocation, seeding — sees the true bait+rental amount, then drop the
// rider row. Single-unit plans are unaffected: their fee derives from the
// plan-level totals, which always included the uplift.
function foldTermiteRentalIntoBait(services = []) {
  const rental = services.find(isTermiteStationRentalLine);
  const rest = services.filter((svc) => !isTermiteStationRentalLine(svc));
  if (!rental) return rest;
  const round2 = (n) => Math.round(Number(n) * 100) / 100;
  const upliftPerApp = Number(rental.perTreatment ?? rental.perApp) || 0;
  const upliftAnnual = Number(rental.annual)
    || round2(upliftPerApp * (Number(rental.visitsPerYear) || 4));
  const upliftMonthly = Number(rental.mo ?? rental.monthly) || 0;
  return rest.map((svc) => {
    if (recurringServiceKey(svc) !== 'termite_bait') return svc;
    return {
      ...svc,
      perTreatment: round2((Number(svc.perTreatment) || 0) + upliftPerApp),
      mo: round2((Number(svc.mo ?? svc.monthly) || 0) + upliftMonthly),
      monthly: round2((Number(svc.monthly ?? svc.mo) || 0) + upliftMonthly),
      // Exact-annual sum (the rider's annual is exact even when its rounded
      // monthly is not — same drift the mapper's annualTotal fix addresses).
      annual: round2((Number(svc.annual) || 0) + upliftAnnual),
      // Audit breadcrumb: how much of this line is hardware recovery.
      termiteStationRentalFoldedPerApp: upliftPerApp,
    };
  });
}

// The customers.termite_stations_rented patch for an accept (owner
// 2026-07-26; codex P1 rounds 1+2). Three-way, evidence-driven:
//   rental line present        → true  (the accepted agreement is the only
//                                place that knows Waves keeps title; the
//                                install visit that creates the pins can't
//                                see it)
//   purchased bait, no rental  → false (a former renter buying outright must
//                                not keep the renter flag — new pins would
//                                stamp owned_by='waves' and mark customer
//                                hardware for "recovery")
//   no termite line at all     → {}    (an unrelated accept is not an owner
//                                action on station title)
// Read from the UNfiltered recurring lines — conversion drops the rental
// rider from its service set before scheduling, so this must run first.
function isWavesOwnedTermiteBaitLine(svc, estimateData = null) {
  if (recurringServiceKey(svc) !== 'termite_bait') return false;
  if (String(svc?.stationsOwnedBy || '').toLowerCase() === 'waves') return true;
  if (String(svc?.plan || '').toLowerCase() === 'annual_monitoring') return true;
  const tmBait = estimateData?.result?.results?.tmBait || estimateData?.results?.tmBait;
  if (!tmBait || typeof tmBait !== 'object') return false;
  return String(tmBait.stationsOwnedBy || '').toLowerCase() === 'waves'
    || String(tmBait.plan || '').toLowerCase() === 'annual_monitoring';
}

function termiteStationsRentedUpdate(recurringServices = [], { suppressRecurringConversion = false, estimateData = null } = {}) {
  if (suppressRecurringConversion) return {};
  if (recurringServices.some((svc) => isTermiteStationRentalLine(svc) || isWavesOwnedTermiteBaitLine(svc, estimateData))) {
    return { termite_stations_rented: true };
  }
  if (recurringServices.some((svc) => recurringServiceKey(svc) === 'termite_bait')) {
    return { termite_stations_rented: false };
  }
  return {};
}

// The per-application charge divides the plan annual by the SINGLE unit's
// visit count. Termite riders are unit-count-exempt, so the single unit is
// the non-rider line set (codex #2915 r6) — bait+bond derives 4 from the
// bait line; true multi-unit plans still return null.
function riderAwareSingleRecurringUnit(recurringLines = [], supplementUnitCount = 0) {
  const nonRider = (Array.isArray(recurringLines) ? recurringLines : [])
    .filter((svc) => !isTermiteBillingRiderLine(svc));
  if (nonRider.length !== 1 || supplementUnitCount !== 0) return null;
  return nonRider[0];
}

function riderAwareSingleUnitVisits(recurringLines = [], supplementUnitCount = 0) {
  const unit = riderAwareSingleRecurringUnit(recurringLines, supplementUnitCount);
  return unit ? visitsPerYearForRecurringService(unit) : null;
}

// Stale-debris doctrine at the FEE choke point — the same pest-primary rule
// combineRecurringServicesForScheduling applies to cadence: the accepted plan
// selection (customerSelection.frequency, written only inside the accept
// transaction) is the customer's FINAL visit-cadence choice for a PEST plan,
// and the persisted line can carry stale quote-time visitsPerYear. The accept
// flow rewrites the plan totals to the selected cadence but not the pest
// line, so a quarterly-built quote switched to monthly at accept kept
// `visitsPerYear: 4` — plan-annual ÷ 4 then stamped a 3× per_application_fee
// and the membership email quoted it (incident 2026-08-18). RESIDENTIAL PEST
// ONLY: pest bills per visit at the accepted billing cadence, so billing
// interval == visit interval (12/6/4). Tier plans (T&S/lawn/mosquito) store
// the BILLING cadence in customerSelection.frequency while delivering a
// different visit count, and commercial pest programs are flat/office-managed
// — both keep the line-count derivation. Returns null whenever the doctrine
// doesn't apply so the caller falls back to the line's own count.
function acceptedPestSelectionVisits(singleUnit, acceptedPlanFrequency) {
  if (!singleUnit || !acceptedPlanFrequency) return null;
  if (recurringServiceKey(singleUnit) !== 'pest_control') return null;
  const key = normalizeFrequencyKey(acceptedPlanFrequency);
  if (!key) return null;
  return 12 / billingIntervalMonthsForFrequencyKey(key);
}

// A recurring line (or its parent row) that reads as COMMERCIAL — the
// seeder's serviceKeyFor collapses any /lawn/ or /palm/ text to the
// residential family, but commercial recurring programs are intentionally
// office-scheduled (the accept fires the commercial-schedule bell), so the
// residential lawn/palm seeding paths must reject them (codex #3349 r6 P1).
// Text-based, mirroring recurringServiceKey's own commercial detection.
function isCommercialRecurringLine(svc = {}, parentRow = {}) {
  return [svc.service, svc.serviceKey, svc.service_key, svc.name, svc.label, svc.displayName, svc.serviceName, svc.service_name, parentRow?.service_type]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .includes('commercial');
}

// Family resolution with palm-first correction (codex r8 P1): the seeder's
// serviceKeyFor checks tree tokens before palm, so persisted aliases like
// 'Palm Tree Injections' — which estimate-public explicitly supports during
// adoption — misfile as tree_shrub and would never seed, promote, or link.
// The converter's recurringServiceKey puts palm first; prefer its palm
// verdict whenever the seeder says tree_shrub. Every seeding surface (the
// gate, the forced rules, the promotion, the lock pre-pass, the identity
// link) resolves through THIS helper so they can never disagree.
function seedingFamilyKey(svc = {}, parentRow = {}) {
  const serviceKey = RecurringAppointmentSeeder.serviceKeyFor(svc);
  const parentKey = RecurringAppointmentSeeder.serviceKeyFor({ service_type: parentRow?.service_type });
  const fromLine = serviceKey && serviceKey !== 'service';
  let key = fromLine ? serviceKey : parentKey;
  const palmFirst = fromLine
    ? recurringServiceKey(svc)
    : recurringServiceKey({ name: parentRow?.service_type || '' });
  if (key === 'tree_shrub' && palmFirst === 'palm_injection') {
    key = 'palm_injection';
  } else if (key === 'palm_injection' && palmFirst !== 'palm_injection') {
    // Reverse guard (codex r8 P1): the seeder's bare /palm/ substring also
    // matches 'Palmetto' (pest_initial_palmetto_knockdown), while the
    // converter's word-boundary detection (\bpalm(s)?\b / palm injection /
    // palm tree) does not. A substring-only palm hit is NOT palm — return
    // a sentinel no family branch matches, preserving the pre-existing
    // decline outcome on every seeding surface (never remap to the
    // converter's guess: 'pest_initial_…' text-resolves pest_control and
    // would suddenly seed a quarterly pest series).
    key = 'palm_substring_mismatch';
  }
  return key;
}

function isAnnualMonitoringTermiteLine(svc = {}, parentRow = {}) {
  return seedingFamilyKey(svc, parentRow) === 'termite_bait'
    && String(svc?.plan || '').toLowerCase() === 'annual_monitoring'
    && visitsPerYearForRecurringService(svc) === 1;
}

function supportsTermiteBaitSeeding(svc, parentRow, pattern) {
  if (pattern === 'quarterly' && visitsPerYearForRecurringService(svc) === 4) return true;
  return pattern === 'annual' && isAnnualMonitoringTermiteLine(svc, parentRow);
}

function supportsConverterFollowUpSeeding(svc = {}, parentRow = {}, pattern = null, acceptedPlanFrequency = null) {
  const key = seedingFamilyKey(svc, parentRow);
  if (key === 'pest_control') {
    if (svc.isCommercial || isCommercialRecurringLine(svc, parentRow)) return false;
    if (pattern === 'quarterly') return true;
    if (!['bimonthly', 'monthly'].includes(pattern)) return false;
    if (acceptedPestSelectionVisits(svc, acceptedPlanFrequency)) return true;
    const visits = visitsPerYearForRecurringService(svc);
    return !visitCountFieldsConflict(svc) && !visitCountFieldsInvalid(svc)
      && (visits == null || visits === visitsPerYearForCadence(pattern));
  }
  // Recurring foam is offered on all three cadences (quarterly/bimonthly/
  // monthly), so seed follow-ups for whichever pattern the customer accepted —
  // otherwise the accepted plan would stop after the first visit.
  if (key === 'foam_recurring') return ['quarterly', 'bimonthly', 'monthly'].includes(pattern);
  // Standalone rodent bait (owner 2026-07-12, pest+rodent combined route
  // removed): the quarterly bait-station program seeds its own series — the
  // old combined row keyed as pest_control and seeded; a standalone row
  // keying rodent_bait must not stop after the first check (Codex P1).
  if (key === 'rodent_bait') return pattern === 'quarterly';
  // Standalone termite bait (owner 2026-07-20, billed per application):
  // new estimates persist visitsPerYear=4, so the line infers quarterly and
  // must seed its series — per-application billing on one lone visit would
  // collect a quarter of the accepted annual. The explicit-visits check is
  // the legacy gate (codex P2): a legacy row can still reach here with
  // pattern 'quarterly' inherited from the accept flow's selected/inferred
  // frequency (not from the row), and seeding those would break the
  // legacy-preservation contract — no visitsPerYear, no series; office
  // schedules follow-ups and the flat-monthly-derived fee stands.
  // Annual monitoring (owner 2026-12-02) has 1 annual inspection/year and
  // seeds an annual follow-up inspection ~12 months after install.
  if (key === 'termite_bait') return supportsTermiteBaitSeeding(svc, parentRow, pattern);
  // Tree & Shrub programs (owner six-visit mandate; T&S audit 2026-07-18 P1:
  // a sold program produced ONE visit and no series). The 6x Standard accept
  // restamps to the bi-monthly catalog row and the 4x Light downsell to
  // quarterly — seed those. The un-retired 9x Enhanced (2026-07-24) restamps
  // frequency 'every_6_weeks' + visitsPerYear 9 and seeds 42-day gaps; the
  // explicit-visits check keeps LEGACY 9-visit rows (no every_6_weeks
  // frequency text — they infer bimonthly and would seed 2-month gaps) with
  // office scheduling exactly as before.
  if (key === 'tree_shrub') {
    const visits = visitsPerYearForRecurringService(svc);
    if (pattern === 'every_6_weeks') return visits === 9;
    if (pattern === 'bimonthly') return visits == null || visits === 6;
    if (pattern === 'quarterly') return visits == null || visits === 4;
    return false;
  }
  // Lawn Care programs (owner GO 2026-08-10 — the last recurring family with
  // the sold-a-series-got-one-visit defect the T&S audit and the mosquito fix
  // below each closed for their own families; found live via two accepted
  // lawn plans whose reserved first visit stayed unstamped and seeded
  // nothing, leaving the customers invisible to every recurring-lawn
  // surface). The three SOLD tiers (pricing-engine LAWN_TIERS — quarterly
  // lawn is fully retired per the owner's 2026-08-04 directive and public
  // accepts 409 it, so it deliberately has no branch): standard/bi-monthly
  // 6 · enhanced/every-6-weeks 9 · premium/monthly 12 — each gated on its
  // explicit visit count, so LEGACY lawn rows without explicit visits keep
  // office scheduling exactly as before (same shape as tree_shrub above).
  if (key === 'lawn_care') {
    // Commercial lawn never collapses into the residential allowlist
    // (codex r6 P1): custom commercial proposals can carry 6/9/12 visit
    // counts, but their scheduling stays office-managed via the
    // commercial-schedule bell — rejecting here also keeps the catalog
    // identity link and the reserved promotion from treating them as
    // residential (both gate on this pattern resolving).
    if (isCommercialRecurringLine(svc, parentRow)) return false;
    if (visitCountFieldsConflict(svc)) return false;
    // Populated-but-invalid aliases fail closed too (codex r18 P1):
    // { visitsPerYear: 6, visits: 0 } must not pass the exact-count check
    // off its first valid alias.
    if (visitCountFieldsInvalid(svc)) return false;
    // A cadence FIELD that disagrees with the resolved pattern declines
    // (pre-push r12 P1, mirroring the palm gate): the conflict and
    // unrecognized-field sentinels never equal a real pattern, and a
    // cadence-only spelling inference can't read (r7's `cadence`/
    // `planFrequency`) must not lose to a first-read alias — with a null
    // plan fallback, inference seeds straight from the visit count.
    const lawnCadenceField = lawnCadenceFieldForService(svc);
    if (lawnCadenceField && lawnCadenceField !== pattern) return false;
    const visits = visitsPerYearForRecurringService(svc);
    if (pattern === 'bimonthly') return visits === 6;
    if (pattern === 'every_6_weeks') return visits === 9;
    if (pattern === 'monthly') return visits === 12;
    return false;
  }
  // Palm Injection (owner ruling 2026-08-11): sold as a semiannual recurring
  // program — 2 visits/year — or as a one-time (one-time lines never reach
  // recurring seeding). Semiannual is unambiguous by definition (unlike the
  // lawn monthly-billing trap above), so a quote-based line without an
  // explicit visit count may still seed; any other cadence on the row is a
  // stray and declines to office scheduling. Palm stays excluded from
  // WaveGuard tier counting (see determineTier) — that is a separate rule.
  if (key === 'palm_injection') {
    // INJECTION identity required (codex r21 pre-push P0): the seeder's
    // family collapse also captures the legacy nutritional program — its
    // rows keep office scheduling, never the injection series.
    if (!isPalmInjectionFamily(svc, parentRow)) return false;
    // Same commercial rejection as lawn above (codex r6 P1) — a
    // commercial-property palm program stays office-scheduled.
    if (isCommercialRecurringLine(svc, parentRow)) return false;
    // A cadence FIELD that disagrees with semiannual is contradictory
    // data and declines HERE (codex r7 P1): inferRecurringPattern never
    // reads `cadence`/`planFrequency`, so a { cadence: 'monthly',
    // visitsPerYear: 2 } line still reaches this gate as 'semiannual'
    // via visit-count inference — the gate is the only place the
    // disagreement is visible.
    const cadenceField = explicitCadenceFieldForService(svc);
    if (cadenceField && cadenceField !== 'semiannual') return false;
    if (visitCountFieldsConflict(svc)) return false;
    // Same populated-invalid rule as the lawn gate (codex r18 P1):
    // { visitsPerYear: 2, visits: 0 } is malformed, not a valid 2-visit.
    if (visitCountFieldsInvalid(svc)) return false;
    const visits = visitsPerYearForRecurringService(svc);
    // The count-less compatibility case is for genuinely ABSENT counts
    // (quote-based lines) — a populated-but-invalid count (0, text) is
    // malformed data and declines (codex r18 P1).
    if (pattern === 'semiannual') return (visits == null && !visitCountFieldsInvalid(svc)) || visits === 2;
    return false;
  }
  // Mosquito misting service plan (misting PR 2a): 12 monthly applications a year. The only supported cadence is monthly with
  // 12 (or an unstated count, like the barrier monthly program); any other cadence or count keeps office scheduling.
  if (key === 'mosquito_misting') {
    if (isCommercialRecurringLine(svc, parentRow)) return false;
    if (visitCountFieldsConflict(svc) || visitCountFieldsInvalid(svc)) return false;
    const visits = visitsPerYearForRecurringService(svc);
    return pattern === 'monthly' && (visits == null || visits === 12);
  }
  // Mosquito (owner 2026-07-27). Neither program seeded before this, so a sold
  // plan booked its FIRST visit and never created the rest — the customer was
  // billed monthly for a series they did not get. Same failure the T&S audit
  // found; monthly mosquito was already live and bookable when this shipped.
  //
  // Seasonal is gated on the EXPLICIT seasonal cadence, never on a bare
  // 9-visit count: numeric 9-visit inference resolves to 'bimonthly', and
  // seeding a 9-visit seasonal plan at 2-month gaps would be the wrong cadence
  // AND the wrong dates. A legacy row that reaches here as bimonthly keeps
  // office scheduling, exactly as before.
  if (key === 'mosquito') {
    const visits = visitsPerYearForRecurringService(svc);
    if (pattern === RecurringAppointmentSeeder.SEASONAL_FEB_OCT) return visits === 9;
    if (pattern === 'monthly') return visits == null || visits === 12;
    return false;
  }
  return false;
}

// FAIL-CLOSED palm scheduling requirement (codex #3349 r15 pre-push P0):
// the semiannual palm program bills per-application against the RECURRING
// catalog row. A palm series scheduled by bare name resolves the ONE-TIME
// palm_injection row at completion (unique short-name match), whose typed
// completion invoices work the plan already billed — a money bug. When
// palm_injection_semiannual is absent (rolled-back migration, broken env)
// the series must NOT be created; the unit routes to manual scheduling
// with an admin bell. Fire-and-forget, never blocks the accept.
// The reserved-slot path ABORTS the acceptance instead (codex r17 pre-push
// P0): there a palm parent row already exists — skip+bell would leave a
// completable visit whose (possibly stale one-time) identity invoices
// against the billed recurring plan. Same operational-422 shape as the
// ANNUAL_PREPAY_* refusals; the caller's transaction rolls the whole
// acceptance back.
// Recurring EVIDENCE on a palm line (codex r18 pre-push P0; mirrors the
// admin-customers matching rule): a palm line whose data says "recurring"
// but which resolved NO valid semiannual program must never proceed as a
// name-only 'Palm Injection' row — that label completion-resolves the
// ONE-TIME profile and bills recurring-plan work with one-time posture.
// Definitively one-time lines (1 visit, cadence-less+count-less, explicit
// one-time spellings) carry no evidence and keep their one-time lane.
// COMMERCIAL palm is deliberately excluded: commercial recurring keeps
// its owner-designed office lane (r6 bell), like every commercial family.
// The palm FAMILY resolver deliberately captures every palm-worded label
// (alias durability), but the legacy `palm_treatment` service — "Palm
// Tree Nutritional Treatment", the archived quarterly nutritional-fert
// program — is a DISTINCT identity the injection doctrine must not touch
// (codex r20 pre-push P0): its lines keep their prior office-scheduled
// path, its admin matching keeps the palm_treatment row, and its prepay
// terms keep gap-filling. Every INJECTION-specific gate asks here instead
// of the raw family resolver.
const PALM_NUTRITIONAL_RE = /nutritional|fertil/i;
// 'Semiannual Palm' is the recurring catalog row's SHORT NAME (codex r26
// P1) — positive injection evidence even without the injection token.
const PALM_INJECTION_TOKEN_RE = /injection|semiannual\s*palm/i;
function isPalmInjectionFamily(svc = {}, parentRow = {}) {
  if (seedingFamilyKey(svc, parentRow) !== 'palm_injection') return false;
  const labels = [
    svc.service, svc.serviceKey, svc.service_key, svc.key,
    svc.name, svc.serviceName, svc.service_name, svc.displayName, svc.label,
    parentRow?.service_type,
  ].map((value) => String(value || ''));
  // An explicit palm_treatment identity (or any nutritional spelling)
  // outranks injection-looking labels on the same line (codex r22
  // pre-push P1).
  if (labels.some((value) => value === 'palm_treatment' || PALM_NUTRITIONAL_RE.test(value))) return false;
  // POSITIVE injection evidence required (codex r21 P0): legacy prepay
  // terms and service rows store the bare historical labels 'Palm' /
  // 'Palm Treatment' (the service-library migration maps them to
  // palm_treatment) with neither the underscored key nor a nutritional
  // keyword — a palm-family label WITHOUT the injection token is the
  // nutritional lane, never the injection program.
  return labels.some((value) => value === 'palm_injection'
    || value === 'palm_injection_semiannual'
    || PALM_INJECTION_TOKEN_RE.test(value));
}

function palmRecurringEvidence(svc = {}, parentRow = {}) {
  if (isCommercialRecurringLine(svc, parentRow)) return false;
  const visits = visitsPerYearForRecurringService(svc);
  return visitCountFieldsConflict(svc)
    || visitCountFieldsInvalid(svc)
    || (visits != null && visits > 1)
    || (!!explicitCadenceFieldForService(svc) && !explicitlyOneTimeCadence(svc));
}

// Reserved-path refusal for the same case (same contract as the
// off-season and catalog-missing refusals): the reserved parent already
// exists, so skip+bell would leave a completable one-time-posture visit.
function palmRecurringLineInvalidError() {
  const err = new Error(
    'This palm line carries contradictory recurring data (cadence and visit count disagree), so it cannot be scheduled or billed correctly — correct the estimate line and retry, or convert manually.'
  );
  err.code = 'PALM_RECURRING_LINE_INVALID';
  err.isOperational = true;
  err.status = 422;
  err.statusCode = 422;
  return err;
}

function palmCatalogMissingError() {
  const err = new Error(
    'The recurring palm catalog row (palm_injection_semiannual) is unavailable, so this palm program cannot be scheduled or billed correctly — restore the catalog row (migration 20260811000010) and retry, or convert manually.'
  );
  err.code = 'PALM_RECURRING_CATALOG_MISSING';
  err.isOperational = true;
  err.status = 422;
  err.statusCode = 422;
  return err;
}

// HH:MM window-end arithmetic for promoted rows (codex r20 P1). Returns
// null (caller keeps the copied end) when the start is unparseable or the
// block would cross midnight.
function windowEndFromStart(windowStart, durationMinutes) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(windowStart || ''));
  if (!m) return null;
  const total = (Number(m[1]) * 60) + Number(m[2]) + Number(durationMinutes);
  if (!Number.isFinite(total) || total >= 24 * 60) return null;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function notifyPalmCatalogMissing(estimateId, customerId, context, bodyOverride) {
  logger.error(`[estimate-converter] palm scheduling failed closed — ${context} for estimate ${estimateId} routed to manual scheduling`);
  try {
    const NotificationService = require('./notification-service');
    void NotificationService.notifyAdmin(
      'estimate_converted',
      'Palm program needs manual scheduling',
      bodyOverride
        || `Accepted estimate #${estimateId} sold a semiannual palm program, but the recurring palm catalog row (palm_injection_semiannual) is unavailable — no palm series was auto-scheduled. Restore the catalog row (migration 20260811000010), then schedule the program manually.`,
      { icon: '\u{1F334}', link: '/admin/dispatch', bell: true, metadata: { estimateId, customerId } },
    ).catch((err) => logger.warn(`[estimate-converter] palm catalog-missing notify failed: ${err.message}`));
  } catch (err) {
    logger.warn(`[estimate-converter] palm catalog-missing notify setup failed: ${err.message}`);
  }
}

function scheduledDateOnly(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

async function registerSeededFollowUpReminders(rows = [], customerId) {
  const followUps = Array.isArray(rows) ? rows.filter((row) => row?.id) : [];
  if (!followUps.length || !customerId) return;
  try {
    const AppointmentReminders = require('./appointment-reminders');
    for (const row of followUps) {
      const scheduledDate = scheduledDateOnly(row.scheduled_date);
      if (!scheduledDate || !row.window_start) continue;
      const windowStart = String(row.window_start).slice(0, 5);
      await AppointmentReminders.registerAppointment(
        row.id,
        customerId,
        `${scheduledDate}T${windowStart}`,
        row.service_type || 'Quarterly Pest Control',
        'estimate_followup',
        { sendConfirmation: false, fromCommittedRow: true },
      );
    }
  } catch (err) {
    logger.error(`[estimate-converter] Failed to register follow-up reminders: ${err.message}`);
  }
}

// Acceptance is successful only when the sold recurring cadence has a
// complete persisted series. Keep this as an admin-facing audit signal: a
// missing child must never be hidden by a successful invoice/acceptance.
async function verifyAcceptedRecurringSchedule(database, { estimateId, customerId, bookedAppointmentIds = [] }) {
  const estimate = await database('estimates').where({ id: estimateId, customer_id: customerId })
    .select('id', 'customer_id', 'property_id', 'estimate_data', 'accepted_at', 'accepted_service_mode', 'monthly_total', 'annual_total', 'onetime_total')
    .first();
  if (!estimate) return { ok: true, gaps: [] };
  const retainedEvents = await database('activity_log')
    .where({ customer_id: customerId, action: 'recurring_series_skipped' })
    .select('metadata');
  const retained = retainedEvents.map((event) => {
    try { return typeof event.metadata === 'string' ? JSON.parse(event.metadata) : event.metadata; } catch { return null; }
  }).filter((metadata) => String(metadata?.estimateId) === String(estimateId) && metadata?.existingParentId);
  const retainedParentIds = retained.map((metadata) => metadata.existingParentId);
  const rows = await database('scheduled_services as s')
    .leftJoin('services as catalog', 'catalog.id', 's.service_id')
    .where({ 's.customer_id': customerId })
    .where(function linkedToEstimate() {
      this.where('s.source_estimate_id', estimateId).orWhereIn('s.recurring_parent_id', function linkedParents() {
        this.select('id').from('scheduled_services').where({ source_estimate_id: estimateId, customer_id: customerId });
      }).orWhereIn('s.id', retainedParentIds).orWhereIn('s.recurring_parent_id', retainedParentIds)
        .orWhereIn('s.id', bookedAppointmentIds);
    })
    .select('s.id', 's.customer_id', 's.property_id', 's.source_estimate_id', 's.recurring_parent_id',
      's.service_type', 's.service_key_snapshot', 's.is_callback', 's.followup_included', 's.status', 's.scheduled_date',
      's.is_recurring', 's.recurring_pattern', 's.recurring_ongoing', 's.recurring_interval_days',
      's.recurring_nth', 's.recurring_weekday', 's.skip_weekends', 's.weekend_shift', 's.date_exception',
      's.date_exception_cadence_date', 's.property_id',
      'catalog.service_key as catalog_service_key', 'catalog.billing_type as catalog_billing_type');
  const { acceptedScheduleFindings, formatDateOnly, isStandaloneReservation, readActiveFamilyHolds, readStoppedRecurringRoots } = require('./recurring-schedule-audit');
  const todayET = etDateString();
  const holds = await readActiveFamilyHolds(database, [customerId], todayET);
  const stoppedRoots = await readStoppedRecurringRoots(database, [customerId]);
  const reservedServiceIds = new Set(retained.map((metadata) => metadata.reservedServiceId).filter(Boolean));
  const acceptedDay = estimate.accepted_at ? etDateString(estimate.accepted_at) : null;
  const retainedRootSet = new Set(retainedParentIds);
  // Property linkage runs after the caller commits this transaction. Avoid
  // reporting that known post-commit invariant in the immediate check.
  const auditRows = rows.filter((row) => {
    // Same predicate as the scheduled reader: an adopted appointment that is
    // already recurring is a plan visit, not a standalone reservation.
    if (isStandaloneReservation(row, reservedServiceIds)) return false;
    // Keep stopped roots as evidence for the classifier's explicit exemption,
    // even when all their visits precede this acceptance.
    if (stoppedRoots.has(row.recurring_parent_id || row.id)) return true;
    const isRetained = row.source_estimate_id !== estimateId
      && (retainedRootSet.has(row.id) || retainedRootSet.has(row.recurring_parent_id));
    return !isRetained || !acceptedDay || formatDateOnly(row.scheduled_date) >= acceptedDay;
  });
  const gaps = acceptedScheduleFindings({ ...estimate, property_id: null }, auditRows, stoppedRoots, {
    todayET,
    heldFamilies: new Set(holds.map((hold) => hold.family_key)),
  }).map((finding) => ({
    ...finding,
    estimateId,
    customerId,
  }));
  if (!gaps.length) return { ok: true, gaps: [] };
  const metadata = { estimateId, customerId, gaps };
  await database('activity_log').insert({
    customer_id: customerId,
    estimate_id: estimateId,
    action: 'recurring_schedule_missing_followups',
    description: `Accepted estimate #${estimateId} has an incomplete recurring schedule (${gaps.map((gap) => `${gap.pattern || gap.serviceFamily}: ${gap.recordedVisits ?? 0}/${gap.expectedVisits ?? '?'}`).join(', ')}). Review before dispatch.`,
    metadata: JSON.stringify(metadata),
  });
  logger.error(`[estimate-converter] accepted estimate ${estimateId} has incomplete recurring schedule: ${JSON.stringify(metadata)}`);
  return { ok: false, gaps };
}

// The pattern seedRecurringFollowUpsForParent would actually seed for this
// service/parent pair, or null when seeding would no-op. The guarded seeding
// paths use it to decide whether the duplicate-series lock + re-check is
// warranted at all — running the guard for a row that would never seed a
// series would write misleading "series skipped" notes (and take a lock) for
// nothing.
// Termite bait rows carry their cadence ONLY as explicit visitsPerYear (no
// frequency text), and inferRecurringPattern checks text candidates —
// including the plan-level fallback — BEFORE it reads visits. A monthly or
// bimonthly plan cadence would therefore win over the row's own quarterly
// visits, and the billed-per-application termite program would seed nothing
// (codex #2911 r3 P1). Suppress the fallback when the row's own visits
// speak; every other service keeps the fallback semantics unchanged.
function cadenceFallbackForSeeding(svc = {}, fallbackFrequency) {
  if (RecurringAppointmentSeeder.serviceKeyFor(svc) === 'termite_bait'
    && visitsPerYearForRecurringService(svc)) {
    return null;
  }
  return fallbackFrequency;
}

function converterFollowUpSeedingPattern(svc = {}, parentRow = {}, fallbackFrequency, acceptedPlanFrequency = null) {
  // Residential pest's accepted selection is its service cadence. The line
  // and reserved label can still carry the quote's earlier cadence.
  if (acceptedPestSelectionVisits(svc, acceptedPlanFrequency)) {
    const acceptedPattern = RecurringAppointmentSeeder.normalizeRecurringPattern(acceptedPlanFrequency);
    return supportsConverterFollowUpSeeding(svc, parentRow, acceptedPattern, acceptedPlanFrequency) ? acceptedPattern : null;
  }
  // A 9-visit mosquito line has exactly ONE valid cadence, so resolve it before
  // generic inference rather than as a fallback. Inference reads cadence FIELDS
  // and display text first, so any stray or legacy frequency on the row —
  // 'bimonthly' from the numeric rule, an every_6_weeks copied from the T&S
  // restamp, anything — would otherwise win and then be rejected by the gate
  // below, silently leaving the plan with no series at all. Nine visits at any
  // other cadence is wrong by construction, so there is nothing to preserve.
  if (RecurringAppointmentSeeder.serviceKeyFor(svc) === 'mosquito'
    && visitsPerYearForRecurringService(svc) === 9) {
    return RecurringAppointmentSeeder.SEASONAL_FEB_OCT;
  }
  // Mosquito misting service plan (misting PR 2a): 12 applications a year has exactly ONE cadence, monthly. Resolve it before
  // generic inference, which would otherwise take the accepted PLAN's fallback cadence (a misting line beside a quarterly pest plan
  // inherits quarterly) and the monthly gate would decline it, silently leaving the plan with no series. Same shape as the
  // forced seasonal mosquito rule above; any other count falls through to the gate and keeps office scheduling.
  if (seedingFamilyKey(svc, parentRow) === 'mosquito_misting'
    && !isCommercialRecurringLine(svc, parentRow)
    && !visitCountFieldsConflict(svc) && !visitCountFieldsInvalid(svc)
    && visitsPerYearForRecurringService(svc) === 12) {
    return 'monthly';
  }
  // Palm Injection (owner ruling 2026-08-11): the estimate builder's palm
  // supplement carries visitsPerYear 2 but NO frequency field
  // (estimate-public upsertSupplement 'palm_injection'), so generic
  // inference would resolve the accepted PLAN's fallback frequency
  // (quarterly/monthly/…) and the semiannual gate would reject it —
  // seeding nothing (codex #3349 P1). Force semiannual ONLY when the line
  // carries no cadence field of its own (codex r4 P1): an explicit
  // frequency — semiannual included — takes the normal inference +
  // validation path, so contradictory data (monthly + 2 visits) declines
  // to office scheduling instead of being overridden.
  if (isPalmInjectionFamily(svc, parentRow)
    && visitsPerYearForRecurringService(svc) === 2
    && !visitCountFieldsConflict(svc)
    && !visitCountFieldsInvalid(svc)
    && [null, 'semiannual'].includes(explicitCadenceFieldForService(svc))
    && !isCommercialRecurringLine(svc, parentRow)) {
    // Cadence-less OR semiannual-agreeing field both force (codex r9 P1):
    // a line whose cadence lives only in `cadence`/`planFrequency` —
    // spellings inferRecurringPattern never reads — would otherwise
    // resolve the plan fallback and the gate would decline a VALID
    // semiannual palm line. A disagreeing field still falls through and
    // declines via the gate's contradiction check.
    return 'semiannual';
  }
  // Lawn visit-count-only lines (codex r11 P1): a supported legacy lawn
  // row carrying only visitsPerYear beside a pest plan resolves the PEST
  // fallback cadence (inference checks fallbackFrequency before the visit
  // count) and the gate declines it. Each sold count maps to exactly one
  // cadence — force it when the line has no cadence field, or when its
  // field AGREES (spellings inference can't read); a disagreeing count
  // still declines through the gate's exact-visits check.
  if (seedingFamilyKey(svc, parentRow) === 'lawn_care'
    && !isCommercialRecurringLine(svc, parentRow)
    && !visitCountFieldsConflict(svc)
    && !visitCountFieldsInvalid(svc)) {
    const mapped = LAWN_VISITS_PATTERNS[visitsPerYearForRecurringService(svc)];
    const lawnField = lawnCadenceFieldForService(svc);
    if (mapped && (lawnField == null || lawnField === mapped)) return mapped;
  }
  // The existing service resolver distinguishes a numeric-nine ornamental
  // program from legacy nine-application mosquito/count-only rows.
  if (seedingFamilyKey(svc, parentRow) === 'tree_shrub'
    && explicitServiceCadence(svc) === 'every_6_weeks') {
    if (visitCountFieldsConflict(svc) || visitCountFieldsInvalid(svc)
      || svc.isCommercial === true || isCommercialRecurringLine(svc, parentRow)) return null;
    return supportsConverterFollowUpSeeding(svc, parentRow, 'every_6_weeks') ? 'every_6_weeks' : null;
  }
  const pattern = RecurringAppointmentSeeder.inferRecurringPattern({
    service: { ...svc, service_type: parentRow?.service_type },
    fallbackFrequency: cadenceFallbackForSeeding(svc, fallbackFrequency),
  });
  if (!pattern || !supportsConverterFollowUpSeeding(svc, parentRow, pattern)) return null;
  return pattern;
}

// The cadence an annual-prepay term would record for its coverage. MUST apply
// the same forced-mosquito rule as converterFollowUpSeedingPattern above:
// seasonal quote rows carry frequencyKey 'every_6_weeks' (the estimate-public
// tier map), which raw inference would return — a cadence the prepay layer
// SUPPORTS — while the actual series seeds seasonal_feb_oct. The term would
// then hold a 42-day cadence and the payment-time coverage refresh would seed
// mismatched winter visits over the real series. The caller rejects
// SEASONAL_FEB_OCT (annual-prepay renewal doesn't support the season walk yet)
// so seasonal prepay fails closed on every acceptance path, matching the
// prepay-on-book and /secure lanes (prepayCoverageCadenceForPattern → null).
//
// Lawn 9x rounds: the term must also record the pattern
// the series is WRITTEN with. A residential lawn 9x series seeds as
// lawn_rounds_9, so the cadence derived below comes back as lawn_rounds_9 (via
// the seeder's lawnRoundsSeriesPattern, the same decision the seeder makes
// for the series). Gate off, or any other line: the derived cadence is
// returned unchanged.
function annualPrepayCoverageCadence(svc = {}, fallbackFrequency, acceptedPlanFrequency = null) {
  if (isAnnualMonitoringTermiteLine(svc)) return 'annual';
  const derived = derivedAnnualPrepayCoverageCadence(svc, fallbackFrequency, acceptedPlanFrequency);
  if (derived !== 'every_6_weeks') return derived;
  return RecurringAppointmentSeeder.lawnRoundsSeriesPattern({ ...svc, pattern: derived, intervalDays: null }).pattern;
}

function derivedAnnualPrepayCoverageCadence(svc = {}, fallbackFrequency, acceptedPlanFrequency = null) {
  // Coverage and the recurring series must use the same accepted pest cadence.
  if (acceptedPestSelectionVisits(svc, acceptedPlanFrequency)
    && !svc.isCommercial && !isCommercialRecurringLine(svc)) {
    return RecurringAppointmentSeeder.normalizeRecurringPattern(acceptedPlanFrequency);
  }
  if (RecurringAppointmentSeeder.serviceKeyFor(svc) === 'mosquito'
    && visitsPerYearForRecurringService(svc) === 9) {
    return RecurringAppointmentSeeder.SEASONAL_FEB_OCT;
  }
  // Mirror of the forced monthly misting rule in converterFollowUpSeedingPattern (the prepay term must record the cadence the
  // series actually seeds).
  if (seedingFamilyKey(svc) === 'mosquito_misting'
    && !isCommercialRecurringLine(svc)
    && !visitCountFieldsConflict(svc) && !visitCountFieldsInvalid(svc)
    && visitsPerYearForRecurringService(svc) === 12) {
    return 'monthly';
  }
  // Same forced-palm rule as converterFollowUpSeedingPattern above (owner
  // ruling 2026-08-11): a builder palm line has no frequency field, so raw
  // inference would record the plan's fallback cadence on the prepay term
  // while the actual series seeds semiannual — the payment-time coverage
  // refresh would then seed mismatched visits over the real series. Same
  // cadence-field restriction as the seeding rule (codex r4 P1).
  if (isPalmInjectionFamily(svc)
    && visitsPerYearForRecurringService(svc) === 2
    && !visitCountFieldsConflict(svc)
    && !visitCountFieldsInvalid(svc)
    && [null, 'semiannual'].includes(explicitCadenceFieldForService(svc))
    && !isCommercialRecurringLine(svc)) {
    return 'semiannual';
  }
  // Forced-lawn mirror (codex r11 P1): the prepay term must record the
  // cadence the series will actually seed, not the plan fallback a
  // visit-count-only lawn row would otherwise inherit.
  if (seedingFamilyKey(svc) === 'lawn_care'
    && !isCommercialRecurringLine(svc)
    && !visitCountFieldsConflict(svc)
    && !visitCountFieldsInvalid(svc)) {
    const mapped = LAWN_VISITS_PATTERNS[visitsPerYearForRecurringService(svc)];
    const lawnField = lawnCadenceFieldForService(svc);
    if (mapped && (lawnField == null || lawnField === mapped)) return mapped;
  }
  if (seedingFamilyKey(svc) === 'tree_shrub'
    && explicitServiceCadence(svc) === 'every_6_weeks') {
    if (visitCountFieldsConflict(svc) || visitCountFieldsInvalid(svc)
      || visitsPerYearForRecurringService(svc) !== 9
      || svc.isCommercial === true || isCommercialRecurringLine(svc)) return PREPAY_COVERAGE_INVALID;
    return 'every_6_weeks';
  }
  const inferred = RecurringAppointmentSeeder.inferRecurringPattern({
    service: svc,
    fallbackFrequency,
  }) || null;
  if (seedingFamilyKey(svc) === 'pest_control'
    && ['monthly', 'bimonthly'].includes(inferred)
    && !supportsConverterFollowUpSeeding(svc, {}, inferred)) return PREPAY_COVERAGE_INVALID;
  if (seedingFamilyKey(svc) === 'tree_shrub') {
    const visits = visitsPerYearForRecurringService(svc);
    if (CADENCE_FIELD_SENTINELS.has(explicitServiceCadence(svc))
      || visitCountFieldsConflict(svc) || visitCountFieldsInvalid(svc)
      || (visits != null && visitsPerYearForCadence(inferred) !== visits)) return PREPAY_COVERAGE_INVALID;
  }
  // Palm validation mirror (pre-push P1): the seeding gate refuses any
  // non-semiannual palm cadence, contradictory visit counts, and
  // commercial lines — the prepay term must not record a cadence the
  // converter refused (e.g. monthly + 2 visits), or the payment-time
  // coverage refresh would seed monthly-spaced visits over a program the
  // office schedules. Fail closed to no coverage cadence instead.
  if (isPalmInjectionFamily(svc)) {
    const visits = visitsPerYearForRecurringService(svc);
    const cadenceField = explicitCadenceFieldForService(svc);
    if (inferred !== 'semiannual'
      || !((visits == null && !visitCountFieldsInvalid(svc)) || visits === 2)
      || visitCountFieldsInvalid(svc)
      || visitCountFieldsConflict(svc)
      || (cadenceField && cadenceField !== 'semiannual')
      || isCommercialRecurringLine(svc)) return PREPAY_COVERAGE_INVALID;
  }
  // Lawn contradiction mirror (codex r11 P1): { frequency: 'monthly',
  // visitsPerYear: 6 } seeds no series but would record 'monthly'
  // coverage, and payment-time coverage would create six monthly visits.
  // Reject CONTRADICTORY or commercial shapes only — a legacy row without
  // explicit visits keeps its inferred cadence (pre-existing behavior,
  // office scheduling unaffected).
  if (seedingFamilyKey(svc) === 'lawn_care') {
    const visits = visitsPerYearForRecurringService(svc);
    const cadenceField = lawnCadenceFieldForService(svc);
    if (isCommercialRecurringLine(svc)
      || visitCountFieldsConflict(svc)
      // Populated-but-invalid counts are malformed data, not legacy
      // count-less rows (codex r18 pre-push P1, matching the palm guard):
      // { frequency: 'bi_monthly', visitsPerYear: 0 } seeds no series but
      // would record bimonthly coverage and payment-time seeds 6 visits.
      || visitCountFieldsInvalid(svc)
      || (visits != null && LAWN_VISITS_PATTERNS[visits] !== inferred)
      || (cadenceField && cadenceField !== inferred)) return PREPAY_COVERAGE_INVALID;
  }
  return inferred;
}

// Visits/year the derived annual-prepay coverage records. Cadence→count goes
// through the shared prepay-cadence authority (the same mapping
// annual-prepay-renewals points to) so coverage aligns with the seeded
// series. A residential-pest accepted selection outranks the
// line's stale quote-time count (the acceptedPestSelectionVisits doctrine
// above — the fee choke point got that fix after incident 2026-08-18; this
// derivation didn't, so a quarterly-built quote accepted bi-monthly minted a
// bimonthly term covering only 4 visits and payment-time coverage would seed
// an 8-month series inside the 12-month term). The accepted count applies
// only when it matches the cadence the series will actually seed. Callers
// without an accepted selection retain the line-count derivation.
function annualPrepayCoverageVisits(svc = {}, cadence, acceptedPlanFrequency) {
  const cadenceVisits = visitsPerYearForCadence(cadence);
  const acceptedVisits = acceptedPestSelectionVisits(svc, acceptedPlanFrequency);
  if (acceptedVisits && acceptedVisits === cadenceVisits) return acceptedVisits;
  return visitsPerYearForRecurringService(svc) || cadenceVisits || null;
}

// Roll a seasonal first visit into Feb–Oct and re-nudge it off closed days
// and weekends (bounded, fail-open — codex r8 P2). Shared by the
// auto-schedule loop and the reserved-bundle mosquito promotion; in-season
// bases pass through untouched.
async function rolledSeasonalFirstDate(baseDateStr) {
  let out = RecurringAppointmentSeeder.firstInSeasonDate(baseDateStr);
  if (out === baseDateStr) return out;
  try {
    const { isBlackoutDate } = require('./scheduling/blackout-dates');
    const { parseETDateTime, etParts, addETDays } = require('../utils/datetime-et');
    for (let nudge = 0; nudge < 14; nudge++) {
      const at = parseETDateTime(`${out}T12:00`);
      const { dayOfWeek } = etParts(at);
      const closed = dayOfWeek === 0 || dayOfWeek === 6 || (await isBlackoutDate(out));
      if (!closed) break;
      out = etDateString(addETDays(at, 1));
    }
  } catch (nudgeErr) {
    logger.warn(`[estimate-converter] rolled-date closed-day nudge failed (failing open): ${nudgeErr.message}`);
  }
  return out;
}

const annualMonitoringSeedOpts = (svc, parentRow, pattern) => (
  pattern === 'annual' && isAnnualMonitoringTermiteLine(svc, parentRow) ? { plannedCount: 2 } : {}
);

async function seedRecurringFollowUpsForParent(database, parentRow, svc = {}, opts = {}) {
  const pattern = converterFollowUpSeedingPattern(svc, parentRow, opts.fallbackFrequency, opts.acceptedPlanFrequency);
  if (!pattern) return { pattern: null, insertedCount: 0, insertedRows: [] };
  const visitsPerYear = annualPrepayCoverageVisits(svc, pattern, opts.acceptedPlanFrequency);
  let serviceDurationMinutes = durationMinutesForRecurringService(svc, pattern, parentRow);
  let childWindowEnd;
  if (isTermiteInstallParentForMonitoring(svc, parentRow)) {
    try {
      const catalogRow = typeof database === 'function'
        ? await database('services')
          .where({ service_key: 'termite_bait' })
          .first('service_key', 'default_duration_minutes', 'min_duration_minutes', 'scheduling_duration_policy')
        : null;
      if (catalogRow) {
        const { serviceDurationMinutes: catalogDurationMinutes } = require('./service-library');
        serviceDurationMinutes = catalogDurationMinutes(catalogRow, 60, {
          preserveCapacity: parentRow?.reservation_policy_version === 2,
        }) || 60;
      }
    } catch (_) { /* keep 60m fallback when services catalog is unavailable */ }
    if (parentRow?.window_start && serviceDurationMinutes) {
      childWindowEnd = windowEndFromStart(parentRow.window_start, serviceDurationMinutes) || undefined;
    }
  }
  const seedResult = await RecurringAppointmentSeeder.seedFollowUpsForParent(database, parentRow, {
    pattern,
    // Lawn 9x rounds: the seeder writes a residential
    // lawn 9x series as lawn_rounds_9 (parent mark and every child); an accept
    // with annual prepay mints a lawn_rounds_9 term for it
    // (annualPrepayCoverageCadence).
    visitsPerYear,
    // Annual termite monitoring runs 1 standalone inspection per year (~12 months
    // after station installation), so pass plannedCount=2 to seed the Month-12 check.
    ...annualMonitoringSeedOpts(svc, parentRow, pattern),
    skipWeekends: true,
    weekendShift: 'forward',
    durationMinutes: serviceDurationMinutes || parentRow?.estimated_duration_minutes || undefined,
    ...(childWindowEnd ? { windowEnd: childWindowEnd } : {}),
    childNotes: opts.childNotes,
    // undefined = the seeder's parent-copy price (every caller but the
    // multi-program reserved accept).
    estimatedPrice: opts.estimatedPrice,
  });
  if (opts.registerReminders !== false) {
    await registerSeededFollowUpReminders(seedResult.insertedRows, parentRow.customer_id);
  }
  return seedResult;
}

function converterInvoiceLockRetry(message, code) {
  const err = new Error(message);
  // Public accept reads `status`; manual acceptance preserves operational
  // `statusCode` errors. Set both so every caller rolls its transaction back
  // and presents the same retryable conflict instead of an opaque 500.
  err.status = 409;
  err.statusCode = 409;
  err.code = code;
  err.isOperational = true;
  err.retryableAcceptInvoiceLock = true;
  return err;
}

// A converter running inside its caller's transaction may already own the
// estimate (and sometimes customer / visit) row. Deposit receipts take the
// ledger key before their estimate FK check, so blocking on that key here can
// form an ABBA deadlock. In that situation mirror estimate-public's invoice
// prelocks: every possibly-contended lock is nonblocking and the whole caller
// transaction retries. Pool-owned conversions keep their established blocking
// order because they do not enter with earlier row locks.
async function acquireConverterInvoiceDepositLocks(trx, {
  estimateId,
  customerId,
  scheduledServiceId = null,
  nonblocking = false,
}) {
  const retry = (message, code) => { throw converterInvoiceLockRetry(message, code); };
  if (!nonblocking) {
    if (scheduledServiceId) {
      await require('./scheduled-invoice-mint')
        .acquireScheduledInvoiceMintLock(trx, scheduledServiceId);
    }
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [
      `unminted_setup_fee_manual_billing:${estimateId}`,
    ]);
    await trx.raw('SELECT id FROM customers WHERE id = ? FOR KEY SHARE', [customerId]);
    if (scheduledServiceId) {
      await trx('scheduled_services').where({ id: scheduledServiceId }).forUpdate().first('id');
    }
    const { acquireEstimateDepositLedgerLock } = require('./estimate-deposits');
    await acquireEstimateDepositLedgerLock(trx, estimateId);
    return;
  }

  if (scheduledServiceId) {
    const { SCHEDULED_SERVICE_INVOICE_MINT_LOCK } = require('./scheduled-invoice-mint');
    const mint = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS acquired', [
      SCHEDULED_SERVICE_INVOICE_MINT_LOCK, String(scheduledServiceId),
    ]);
    if (!mint.rows?.[0]?.acquired) {
      retry('This visit invoice is being prepared. Please try again in a moment.', 'ACCEPT_INVOICE_BUSY_RETRY');
    }
  }
  const setup = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?)) AS acquired', [
    `unminted_setup_fee_manual_billing:${estimateId}`,
  ]);
  if (!setup.rows?.[0]?.acquired) {
    retry('This estimate invoice is being prepared. Please try again in a moment.', 'ACCEPT_INVOICE_BUSY_RETRY');
  }
  try {
    await trx.raw('SELECT id FROM customers WHERE id = ? FOR KEY SHARE NOWAIT', [customerId]);
    if (scheduledServiceId) {
      // Preserve the converter's existing visit serialization strength while
      // refusing immediately if another transaction already owns the row.
      await trx.raw('SELECT id FROM scheduled_services WHERE id = ? FOR UPDATE NOWAIT', [scheduledServiceId]);
    }
  } catch (err) {
    if (err.code === '55P03') {
      retry('This invoice is being updated. Please try accepting again in a moment.', 'ACCEPT_INVOICE_BUSY_RETRY');
    }
    throw err;
  }
  const ledger = await trx.raw('SELECT pg_try_advisory_xact_lock(hashtext(?), hashtext(?::text)) AS acquired', [
    'estimate.deposit.ledger', String(estimateId),
  ]);
  if (!ledger.rows?.[0]?.acquired) {
    retry('Your deposit is being recorded. Please try accepting again in a moment.', 'DEPOSIT_LEDGER_BUSY_RETRY');
  }
}

// Termite annual-plan sign-before-pay: the ONE rule for "is this accept a
// Subterranean Termite Protection annual plan that must sign before it
// pays" — shared by convertEstimate (below) and estimate-public.js (the
// 402 in-lane-charge quote bypass and the accept-payload nextStep
// derivation), so the rule can never drift between where money is decided
// and where the customer-facing flow reacts to that decision.
// annual_prepay_terms.plan_label is varchar(120) and the term label is
// "<plan label> Annual Prepay" (14 more characters).
const TERMITE_ANNUAL_PLAN_LABEL_MAX = 120 - ' Annual Prepay'.length;

function annualPlanRowsFor(estimateData, billingTerm) {
  return billingTerm === 'prepay_annual' ? selectedTermiteAnnualPlanRows(estimateData) : [];
}

// The live gate alone governs a FRESH selection, but an offer already
// delivered to the customer before the gate flipped off must still honor
// sign-before-pay — annualPlanHasDeliveredOffer reads the persisted
// delivery/fingerprint stamp estimate-offer-version.js already writes at
// send time, the same evidence annualPlanPublicReplayBlocked uses to keep
// such an offer viewable and acceptable.
const PERSISTED_SIGN_BEFORE_PAY_STAMPS = ['awaiting_signature', 'activated', 'signature_expired'];

function isTermiteAnnualSignBeforePayAccept(estimate, estimateData, billingTerm) {
  // A persisted stamp is checked BEFORE the billing-term row filter: it
  // proves this estimate already entered sign-before-pay, whatever
  // billingTerm a later caller passes. A retry that omits billingTerm
  // (default 'standard' selects no annual-plan rows) must still reach
  // parkTermiteAnnualPlanAccept's no-op for a parked / activated / closed
  // estimate — never an ordinary conversion that mints services or an
  // invoice beside it.
  if (PERSISTED_SIGN_BEFORE_PAY_STAMPS.includes(estimate?.annual_plan_activation_status)) return true;
  const rows = annualPlanRowsFor(estimateData, billingTerm);
  if (rows.length === 0) return false;
  // Codex round-3 P0: once an estimate has actually parked, the PERSISTED
  // stamp is authoritative over re-evaluating the live gate/delivered-offer
  // rule — a gate disabled between accept and signature must never un-park
  // an in-flight signed agreement. Without this, activationRun's own read of
  // this same estimate (annual_plan_activation_status === 'awaiting_signature'
  // by construction, since termite-annual-activation.js only ever calls in
  // under that exact status) could resolve isTermiteAnnualPlanAccept=false
  // with the gate off, running the ordinary conversion WITHOUT ever setting
  // annualPlanActivationStatus='activated' — and
  // termite-annual-activation.js's own defense-in-depth check then throws
  // and rolls back a signed contract's conversion forever.
  // Slice 3b: 'signature_expired' is ALSO a persisted, authoritative stamp
  // (the customer never signed within the abandon window) — it must route
  // here exactly like 'awaiting_signature' / 'activated' rather than fall
  // through to the live-gate/delivered-offer check below. Without this, a
  // gate disabled after the plan expired (or an estimate with no delivered-
  // offer stamp) would let a re-run of convertEstimate treat the row as an
  // ORDINARY accept and run the full standard conversion against a plan
  // that already closed — never the intended outcome. parkTermiteAnnualPlanAccept
  // (below) is what actually decides what a re-run of a 'signature_expired'
  // estimate does; this only ensures every re-run reaches that decision.
  // (All three stamps are checked at the top of this function.)
  return termiteAnnualPlanSelectionEnabled() || annualPlanHasDeliveredOffer(estimate);
}

// Codex round-3 P1: "never reprice" a signed agreement. Everything the
// customer accepted is frozen at park time — the annual fee NET of the
// prepay discount, every one-time setup line, the tax rate AND tax dollars,
// and the pre-credit invoice total — and activation bills exactly these
// figures instead of re-deriving them (ANNUAL_PREPAY_DISCOUNT_PCT is an env
// value and a commercial tax rate is a live county/exemption lookup; either
// can move between accept and signature). Mirrors the ordinary
// prepay_annual branch's own math call-for-call (same resolvers, same
// cents rounding InvoiceService.create applies), so a frozen bill is
// byte-identical to what an immediate prepay accept would have minted.
async function computeTermiteAnnualFrozenFinancials({
  database, estimate, estimateData, opts,
}) {
  const monthlyRate = parseFloat(estimate.monthly_total || 0);
  const recurringServices = recurringServicesFromEstimateData(estimateData);
  const suppressRecurringConversion = shouldSuppressRecurringConversion({
    billingTerm: 'prepay_annual',
    monthlyRate,
    annualTotal: estimate.annual_total,
    oneTimeTotal: estimate.onetime_total,
    recurringServices,
    estimateData,
    acceptedServiceMode: estimate?.accepted_service_mode || null,
  });
  const isLegacyRodentRow = legacyRodentRowPredicateFor(estimateData);
  const recurringServicesForConversion = suppressRecurringConversion
    ? []
    : foldTermiteRentalIntoBait(recurringServices).filter((svc) => !isLegacyRodentRow(svc));
  const hasCommercialRecurring = recurringServicesForConversion.some(
    (svc) => String(recurringServiceKey(svc) || '').startsWith('commercial_'),
  );
  const annualPrepayBase = resolveAnnualPrepayDraftAmount({
    prepayInvoiceAmount: opts.prepayInvoiceAmount,
    annualTotal: estimate.annual_total,
    monthlyRate,
  });
  const prepayResolved = resolveAnnualPrepayInvoiceTotal({
    baseAnnual: annualPrepayBase,
    recurringServices: recurringServicesForConversion,
    estimateData,
  });
  const prepayDiscountApplied = prepayResolved.discount > 0;
  const rodentSetupAmount = frozenRodentBaitSetupAmount(estimateData);
  const setupRow = annualPlanRowsFor(estimateData, 'prepay_annual').find(
    (row) => row && (row.kind === 'setup' || row.service === 'termite_bait_installation'),
  );
  const annualPlanSetup = Number(setupRow?.price) > 0
    ? { description: setupRow.name || 'Station Setup', amount: roundCents(Number(setupRow.price)) }
    : null;
  // Commercial-only, exactly like the ordinary branch: residential prepay
  // is untaxed. Codex round-4 P1: the residential zero is frozen as an
  // EXPLICIT 0 and replayed as 0 — a null here became `undefined` at
  // InvoiceService.create, which then recomputed tax from the customer's
  // CURRENT classification, so an account reclassified commercial between
  // accept and signature minted tax above the frozen zero and the snapshot
  // guard wedged the signed agreement in awaiting_signature forever.
  let taxRate = 0;
  if (hasCommercialRecurring) {
    const baseRate = await resolveCommercialPrepayBaseRate(estimate.customer_id, { database, propertyId: estimate.property_id || undefined });
    taxRate = resolveCommercialPrepayTaxRate(recurringServicesForConversion, {
      prepayDiscountApplied,
      baseRate,
      taxableOneTimeAmount: rodentSetupAmount,
    });
  }
  const subtotal = roundCents(prepayResolved.amount + rodentSetupAmount + (annualPlanSetup?.amount || 0));
  const firstVisitDiscountAmount = require('./estimate-first-visit-discount')
    .appliedFirstVisitDiscountAmount(estimateData, subtotal);
  const taxableSubtotal = Math.max(0, roundCents(subtotal - firstVisitDiscountAmount));
  const taxAmount = taxRate ? roundCents(taxableSubtotal * taxRate) : 0;
  return {
    version: 1,
    annualPrepayAmount: prepayResolved.amount,
    prepayDiscountApplied,
    prepayDiscountRate: prepayResolved.rate,
    rodentSetupAmount,
    annualPlanSetup,
    ...(firstVisitDiscountAmount > 0 ? { firstVisitDiscountAmount } : {}),
    taxRate,
    subtotal,
    taxAmount,
    total: roundCents(taxableSubtotal + taxAmount),
  };
}

function roundCents(value) {
  return Math.round(Number(value) * 100) / 100;
}

// Activation reads the frozen snapshot back and FAILS CLOSED on anything
// missing or malformed (the caller bells and the estimate stays
// awaiting_signature) — never a silent fallback to live repricing.
const isFiniteNonNegative = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const toCents = (v) => Math.round(v * 100);

function isValidFrozenTermiteAnnualFinancials(frozen) {
  if (!frozen || frozen.version !== 1 || typeof frozen.prepayDiscountApplied !== 'boolean') return false;
  const setup = frozen.annualPlanSetup;
  if (setup != null && !(isFiniteNonNegative(setup.amount) && typeof setup.description === 'string')) return false;
  if (frozen.taxRate != null && !isFiniteNonNegative(frozen.taxRate)) return false;
  const fvdAmt = frozen.firstVisitDiscountAmount != null ? frozen.firstVisitDiscountAmount : 0;
  if (!isFiniteNonNegative(fvdAmt)) return false;
  const money = [frozen.annualPrepayAmount, frozen.rodentSetupAmount, frozen.subtotal, frozen.taxAmount, frozen.total];
  if (!money.every(isFiniteNonNegative) || !(frozen.annualPrepayAmount > 0)) return false;
  const lineSum = frozen.annualPrepayAmount + frozen.rodentSetupAmount + (setup?.amount || 0);
  const netSubtotal = Math.max(0, roundCents(frozen.subtotal - fvdAmt));
  return toCents(frozen.subtotal) === toCents(lineSum)
    && toCents(frozen.total) === toCents(netSubtotal + frozen.taxAmount);
}

function frozenTermiteAnnualFinancialsFor(estimate) {
  let context = estimate?.annual_plan_deferred_invoice;
  if (typeof context === 'string') {
    try { context = JSON.parse(context); } catch { context = null; }
  }
  const frozen = context && typeof context === 'object' ? context.frozenFinancials : null;
  const valid = isValidFrozenTermiteAnnualFinancials(frozen);
  if (!valid) {
    const err = new Error(`Termite annual plan for estimate ${estimate?.id} has no valid frozen accepted-price snapshot — refusing to reprice at signature`);
    err.code = 'TERMITE_ANNUAL_FROZEN_FINANCIALS_INVALID';
    throw err;
  }
  return frozen;
}

// Termite annual-plan sign-before-pay (slice 3a restructure): parks the
// accept. Stamps awaiting_signature and persists exactly the whitelisted
// opts a later activation call needs to re-run the FULL conversion — no
// tier, pipeline, scheduling, invoice, or term work happens here or
// anywhere above this call in convertEstimate for this product; every one
// of those happens only once the customer signs, via
// termite-annual-activation.js re-invoking convertEstimate with
// activationRun:true and this same persisted context spread back in as
// opts. Idempotent by construction: a retried accept while still
// 'awaiting_signature' keeps the FIRST parked context (never re-parks at a
// later/edited acceptance), and a retry once already 'activated' is a
// no-op that reports the terminal status rather than overwriting it.
// The accepted total the park FROZE (frozenFinancials.total — every line
// incl. the annual-plan Station Setup, plus tax), reported with every park
// outcome so the accept response and the acceptance notification quote the
// same figure the signature-time invoice will bill (codex #4819 r6 P2) —
// never a re-derived display amount. Null when no snapshot is readable.
function parkedDeferredTotal(context) {
  let parsed = context;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { parsed = null; }
  }
  const total = Number(parsed?.frozenFinancials?.total);
  return Number.isFinite(total) && total > 0 ? total : null;
}

async function parkTermiteAnnualPlanAccept({
  database, estimateId, estimate, estimateData, opts,
}) {
  if (estimate.annual_plan_activation_status === 'activated') {
    return { annualPlanActivationStatus: 'activated', annualPlanDeferredTotal: parkedDeferredTotal(estimate.annual_plan_deferred_invoice) };
  }
  if (estimate.annual_plan_activation_status === 'awaiting_signature' && estimate.annual_plan_deferred_invoice) {
    return { annualPlanActivationStatus: 'awaiting_signature', annualPlanDeferredTotal: parkedDeferredTotal(estimate.annual_plan_deferred_invoice) };
  }
  // Slice 3b, deliberate decision: a 'signature_expired' estimate NEVER
  // silently re-parks or re-opens here, no matter how many times
  // convertEstimate is re-run against it (a stray retry, a webhook replay,
  // an operator re-triggering acceptance). The 45-day close is meant to be
  // final — "re-quote if the customer still wants it" (a NEW estimate),
  // never "re-accept the same one and the clock resets". Re-opening THIS
  // exact estimate is not offered as a path in this slice; if the owner
  // later wants a deliberate staff "reinstate" action, it should be an
  // explicit endpoint that clears annual_plan_activation_status back to
  // NULL (not routed through this accept-time park helper) so it can carry
  // its own audit trail and can't be triggered by an ordinary retry.
  if (estimate.annual_plan_activation_status === 'signature_expired') {
    return { annualPlanActivationStatus: 'signature_expired', annualPlanDeferredTotal: null };
  }
  // Codex round-3 P1: freeze the customer-accepted pricing NOW, before any
  // tier/pipeline work runs — never park without it. A failure here fails
  // the accept itself (retryable) rather than parking an agreement whose
  // signature-time bill could silently drift from what was quoted.
  const frozenFinancials = await computeTermiteAnnualFrozenFinancials({
    database, estimate, estimateData, opts,
  });
  // Whitelisted accept-time opts only — never the whole `opts` object,
  // which can carry a live `database`/transaction handle that must never
  // be serialized. This is everything the ordinary prepay_annual branch
  // reads from opts, reused unchanged when activation replays it.
  const acceptContext = {
    version: 1,
    parkedAt: new Date().toISOString(),
    frozenFinancials,
    prepayInvoiceAmount: opts.prepayInvoiceAmount != null ? Number(opts.prepayInvoiceAmount) : null,
    firstApplicationAmount: opts.firstApplicationAmount != null ? Number(opts.firstApplicationAmount) : null,
    allowFirstApplicationFallback: opts.allowFirstApplicationFallback !== false,
    manualDiscountItemization: opts.manualDiscountItemization || null,
    adoptedExistingAppointmentId: opts.adoptedExistingAppointmentId || null,
    // Identity of the customer this accept minted (see holdsExistingMembership);
    // a legacy boolean key is deliberately not persisted or replayed.
    createdCustomerId: opts.createdCustomerId ? String(opts.createdCustomerId) : null,
    // "Start date raw" — the caller's own booked-first-date override, if
    // any (prepay-on-book / manual accept with a booked appointment). Never
    // derived from a scheduled visit here, since none exists yet.
    annualPrepayTermStart: opts.annualPrepayTermStart || null,
    coverageServiceType: opts.coverageServiceType || null,
    coverageVisitCount: Number.isInteger(opts.coverageVisitCount) ? opts.coverageVisitCount : null,
    coverageCadence: opts.coverageCadence || null,
    // The slot the customer picked at accept — a scheduling preference for
    // staff only; nothing is booked before signature.
    requestedFirstVisit: opts.requestedFirstVisit && typeof opts.requestedFirstVisit === 'object'
      ? opts.requestedFirstVisit
      : null,
    deferFollowUpReminderRegistration: opts.deferFollowUpReminderRegistration === true,
    deferCommercialScheduleNotification: opts.deferCommercialScheduleNotification === true,
    skipMembershipEmail: opts.skipMembershipEmail === true,
    skipWelcomeSms: opts.skipWelcomeSms === true,
  };
  try {
    // Guarded UPDATE (belt + braces beside the in-memory checks above):
    // never overwrite a row that reached 'activated', or that already
    // parked a first context, between the read at the top of
    // convertEstimate and this write.
    const stampedCount = await database('estimates')
      .where({ id: estimateId })
      .where(function guardFirstParkOnly() {
        this.whereNull('annual_plan_activation_status')
          .orWhereNot('annual_plan_activation_status', 'activated');
      })
      .whereNull('annual_plan_deferred_invoice')
      .update({
        annual_plan_activation_status: 'awaiting_signature',
        annual_plan_deferred_invoice: JSON.stringify(acceptContext),
      });
    if (stampedCount > 0) {
      return { annualPlanActivationStatus: 'awaiting_signature', annualPlanDeferredTotal: parkedDeferredTotal(acceptContext) };
    }
    // The guard matched ZERO rows — a concurrent write (another accept
    // attempt, or activation) landed between the read at the top of
    // convertEstimate and this UPDATE. Report what the row ACTUALLY holds
    // now rather than a blind guess.
    const freshRow = await database('estimates').where({ id: estimateId }).first('annual_plan_activation_status', 'annual_plan_deferred_invoice');
    return {
      annualPlanActivationStatus: freshRow?.annual_plan_activation_status || null,
      annualPlanDeferredTotal: parkedDeferredTotal(freshRow?.annual_plan_deferred_invoice),
    };
  } catch (stampErr) {
    logger.error(`[estimate-converter] annual-plan awaiting-signature stamp failed for estimate ${estimateId}: ${stampErr.message}`);
    throw stampErr;
  }
}

// The plan-rate ledger write of an accept (owner ruling 2026-08-06): applies
// this accept's slices and returns the scalar the ledger decided, the advisory
// echo and the review flag. Under scalar authority a failure aborts the accept.
async function applyPlanRateLedgerForAccept(database, {
  customerId, estimateId, estimateData, monthlyRate, effectiveCustomer, addOnContext, addOnPreservedRateBase,
  ledgerScalar, ledgerAdvisoryScalar, planRateReviewNeeded,
}) {
  try {
    const PlanRateLedger = require('./plan-rate-ledger');
    const slices = PlanRateLedger.estimateFamilySlices({ estimateData, monthlyRate });
    // The customer row lock was taken BEFORE classification above
    // (codex r3/r5) — it serializes concurrent accepts and the
    // pre-flip backfill, and every derived figure below reads the
    // LOCKED snapshot (effectiveCustomer), never the pre-lock row.
    const ledgerOutcome = await database.transaction((sp) => PlanRateLedger.applyAcceptToLedger(sp, {
      customerId,
      estimateId,
      slices,
      previousScalar: Number(effectiveCustomer.monthly_rate) || 0,
      addOnBase: addOnPreservedRateBase,
      hadOtherLiveFamilies: addOnContext.hadOtherLiveFamilies,
      customerIsLive: ['active_customer', 'won', 'at_risk'].includes(effectiveCustomer.pipeline_stage),
    }));
    // ZERO is a legitimate authoritative scalar (codex #3245 r8): a
    // fully comped recurring accept deletes every component and must
    // write 0, not fall back to a legacy figure over live components.
    // But NULL is the no-slices sentinel, not a zero (codex #3245 r22
    // — Number(null) coerces to 0): treating it as authoritative would
    // clear the scalar while stale components survive, AND its
    // non-null advisory echo would block the unsliced_accept ledger
    // reset below from reconciling them.
    if (ledgerOutcome && ledgerOutcome.scalar != null && Number.isFinite(Number(ledgerOutcome.scalar))) {
      ledgerAdvisoryScalar = Math.round(Number(ledgerOutcome.scalar) * 100) / 100;
    }
    if (PlanRateLedger.planRateLedgerEnabled() && ledgerAdvisoryScalar != null && ledgerAdvisoryScalar >= 0) {
      ledgerScalar = ledgerAdvisoryScalar;
      planRateReviewNeeded = ledgerOutcome.reviewNeeded === true;
    }
  } catch (ledgerErr) {
    ledgerScalar = null;
    // With the gate ON the ledger has scalar authority — the ACCEPT
    // ABORTS (codex #3245 r12): falling back to legacy whole-scalar
    // replacement for a seeded multi-plan customer is the exact
    // underbilling the ledger exists to prevent, and it would commit
    // with no review signal. The customer gets a retryable error.
    // Gate OFF, the write is advisory — log and proceed.
    const PlanRateLedger = require('./plan-rate-ledger');
    if (PlanRateLedger.planRateLedgerEnabled()) {
      logger.error(`[estimate-converter] plan-rate ledger apply failed for customer ${customerId} under scalar authority — aborting acceptance: ${ledgerErr.message}`);
      throw ledgerErr;
    }
    logger.warn(`[estimate-converter] advisory plan-rate ledger apply failed for customer ${customerId}: ${ledgerErr.message}`);
  }
  return { ledgerScalar, ledgerAdvisoryScalar, planRateReviewNeeded };
}

// The lawn facts an accept saves on the customer's turf profile, so the visit's
// plan has them: the grass type, then the lawn size. Called by convertEstimate
// and by the two one-time accepts that never convert (owner 2026-12-21): the
// customer's (estimate-public.js) and the office's (estimate-manual-acceptance.js).
// Both writes are fail-soft: a skipped or failed one never breaks the accept.
async function saveLawnProfileFromEstimate(database, {
  customerId, estimate, estimateData, recurringServices = [],
}) {
  if (!customerId) return;
  const { grass, writesLawnSize } = lawnProfileWrites(recurringServices, estimateData);
  // Grass: fill-only (COALESCE), never over an admin-set value, so lawn reports
  // use the real turf instead of the St. Augustine default.
  try {
    if (grass) {
      // Customer-lock fence (#3391): a first-profile insert must not race
      // the click-to-estimate mint's turf revalidation. `database` may
      // already be the acceptance transaction — the fence then runs as a
      // savepoint and the re-lock is a no-op.
      const { withTurfProfileFence } = require('./customer-pricing-ai');
      await withTurfProfileFence(database, customerId, async (trx) => {
        // The profile is the customer's own lawn: a one-time job at another address leaves it alone, like its size.
        if (!sellsLawnPlan(recurringServices) && !(await require('./lawn-size-sync').readEstimateTarget(trx, customerId, estimate)).match) return;
        await trx('customer_turf_profiles')
          .insert({ customer_id: customerId, grass_type: grass, grass_type_source: GRASS_SOURCE.ESTIMATE })
          .onConflict('customer_id')
          .merge({
            grass_type: trx.raw('COALESCE(customer_turf_profiles.grass_type, ?)', [grass]),
            // The source follows the value: stamped only when this fill set it.
            grass_type_source: trx.raw('CASE WHEN customer_turf_profiles.grass_type IS NULL THEN ? ELSE customer_turf_profiles.grass_type_source END', [GRASS_SOURCE.ESTIMATE]),
            updated_at: new Date(),
          });
      });
    }
  } catch (grassErr) {
    logger.warn?.(`[estimate-converter] grass-type persist skipped for customer ${customerId}: ${grassErr.message}`);
  }
  // Size: the estimate is the source of the customer's treatable lawn size
  // (owner ruling 2026-10-04), on the customer's PRIMARY property only. It
  // reprices no one: it writes the size plus an audit row and nothing else.
  await syncLawnSizeFromEstimate(database, { writesLawnSize, customerId, estimate, estimateData, estimateId: estimate.id });
}

// The size half: the estimate's confirmed lawn size wins over a stored one,
// and an in-bounds (500..20,000 sq ft) AI/satellite estimate fills an EMPTY
// profile so new lawn customers never start without a lawn size (owner
// 2026-12-03; lawn-size-sync decides and refuses to overwrite any stored size
// with an unconfirmed figure). Fail-soft: a skipped or failed write never
// breaks the acceptance.
async function syncLawnSizeFromEstimate(database, {
  writesLawnSize, customerId, estimate, estimateData, estimateId,
}) {
  try {
    if (writesLawnSize) {
      const lawnSize = await require('./lawn-size-sync').applyEstimateLawnSqft(database, {
        customerId, estimate, estimateData, trigger: 'acceptance', allowUnconfirmedWhenEmpty: true,
      });
      if (lawnSize.status === 'written') {
        logger.info?.(`[estimate-converter] lawn size ${lawnSize.before.turf_lawn_sqft ?? 'none'} -> ${lawnSize.sqft} sq ft set from estimate ${estimateId} for customer ${customerId}`);
      } else if (lawnSize.status === 'skipped' && lawnSize.reason === 'other_property') {
        logger.info?.(`[estimate-converter] lawn size ${lawnSize.sqft} sq ft NOT written for customer ${customerId}: estimate ${estimateId} is for another property (target property ${lawnSize.targetPropertyId || 'unlinked'}, its property_sqft ${lawnSize.targetPropertySqft ?? 'none'})`);
      }
    }
  } catch (lawnErr) {
    logger.warn?.(`[estimate-converter] lawn size from estimate skipped for customer ${customerId}: ${lawnErr.message}`);
  }
}

// An admin bell of the accept, through the side-effect gate. Never throws: a
// failed send or setup is logged with the caller's label.
// The one post for an accept bell: the notification row, or null when it was
// not written. notification-service swallows its insert and dedupe errors and
// resolves null, so a falsy result is a failure, not a success; a throw is
// logged and reads the same. The deferred post-commit caller
// (estimate-accept-effects, after a manual or carded accept) turns null into
// a result warning the office finishes by hand.
async function sendAcceptBell(payload, failLabel) {
  try {
    const NotificationService = require('./notification-service');
    const row = await NotificationService.notifyAdmin(payload.type, payload.title, payload.body, payload.options);
    if (!row) logger.warn(`[estimate-converter] ${failLabel} wrote no notification`);
    return row || null;
  } catch (err) {
    logger.warn(`[estimate-converter] ${failLabel} failed: ${err.message}`);
    return null;
  }
}

function dispatchAcceptBell(fx, { target, payload, failLabel }) {
  try {
    void fx.run({ type: 'admin_bell', target, detail: payload.title }, () => sendAcceptBell(payload, failLabel));
  } catch (err) {
    logger.warn(`[estimate-converter] ${failLabel} setup failed: ${err.message}`);
  }
}

// Dispatch-or-defer: an in-transaction caller (opts.deferCommercialScheduleNotification)
// gets the payload back and sends it after commit, so a rolled-back accept
// cannot page staff; every other caller sends now and gets null.
function dispatchOrDeferAcceptBell(fx, opts, bell) {
  if (opts.deferCommercialScheduleNotification === true) return bell.payload;
  dispatchAcceptBell(fx, bell);
  return null;
}

// The office bell for a combined-tier upgrade (owner case 2026-08-05) or an
// applied/parked existing-service extension: the title, the body and the
// metadata, from the accept's figures. Pure.
function buildTierReviewPayload({
  customer, customerId, estimateId, tier, discount, extension, extensionApplied, effectiveCustomer,
  estimateQualifyingKeys, priorQualifyingKeys, combinedServiceCount,
}) {
  const discountPct = Math.round((discount || 0) * 100);
  const appliedClauses = extensionApplied
    ? [
      extension.familyLines.length ? `Applied automatically: ${extension.familyLines.join('; ')}.` : '',
      extension.creditLines.length ? `Prepaid-term credit issued: ${extension.creditLines.join('; ')}.` : '',
      extension.monthlyRateReviewNeeded
        ? `Monthly-billed member — extend the ${discountPct}% to their monthly rate manually (current rate $${(Number(effectiveCustomer.monthly_rate) || 0).toFixed(2)}/mo).`
        : '',
      [...extension.reviewFamilies, ...extension.skippedFamilies].length
        ? `Still needs review: ${[...extension.reviewFamilies, ...extension.skippedFamilies].join(', ')}.`
        : '',
    ].filter(Boolean)
    : [];
  // Review copy names the SPECIFIC parked work when a frozen plan
  // produced any (codex #3338 r10 sibling) — "review whether to
  // extend" alone would undersell an accept whose card already
  // promised the extension.
  const reviewClauses = !extensionApplied && extension
    ? [...extension.reviewFamilies, ...extension.skippedFamilies]
    : [];
  const tierReviewPayload = {
    type: 'estimate_converted',
    title: extensionApplied
      ? `WaveGuard ${tier} activated: existing services extended`
      : `WaveGuard ${tier} activated: review existing plan rates`,
    body: extensionApplied
      ? `${customer.first_name} ${customer.last_name} reached WaveGuard ${tier} (${discountPct}% tier) by adding ${estimateQualifyingKeys.join(', ') || 'a plan'} to existing ${priorQualifyingKeys.join(', ')}. ${appliedClauses.join(' ')}`
      : `${customer.first_name} ${customer.last_name} reached WaveGuard ${tier} (${discountPct}% tier) by adding ${estimateQualifyingKeys.join(', ') || 'a plan'} to existing ${priorQualifyingKeys.join(', ')}. Existing series keep their contracted per-application prices — review whether to extend the ${discountPct}% tier discount to them.${reviewClauses.length ? ` Needs manual attention: ${reviewClauses.join('; ')}.` : ''}`,
    options: {
      icon: '⭐',
      link: `/admin/customers?customerId=${customerId}`,
      bell: true,
      metadata: {
        estimateId,
        customerId,
        tier,
        priorQualifyingKeys,
        combinedServiceCount,
        ...(extensionApplied
          ? {
            extensionApplied: true,
            extensionFamilies: extension.families,
            extensionRepricedRowCount: extension.repricedRowCount,
            extensionCreditAmount: extension.creditAmount,
          }
          : {}),
      },
    },
  };
  return tierReviewPayload;
}

// The office bell for a re-quote on the un-splittable plan-rate path (owner
// ruling 2026-08-06). Pure.
function buildPlanRateReviewPayload({ customer, customerId, estimateId, convertedMonthlyRate, effectiveCustomer }) {
  return {
    type: 'estimate_converted',
    title: 'Multi-plan rate needs review after re-quote',
    body: `${customer.first_name} ${customer.last_name} accepted a re-quote at $${convertedMonthlyRate.toFixed(2)}/mo, but they carry other live plans whose pre-ledger amounts could not be attributed — verify their total monthly rate (previous: $${(Number(effectiveCustomer.monthly_rate) || 0).toFixed(2)}/mo).`,
    options: {
      icon: '💵',
      link: `/admin/customers?customerId=${customerId}`,
      bell: true,
      metadata: { estimateId, customerId, convertedMonthlyRate },
    },
  };
}

// The new-recurring welcome text of an accept, or null when it is not sent. Pure.
function buildWelcomeSmsPayload({ send, customerId, customer, firstScheduledServiceId, recurringPattern }) {
  if (!send) return null;
  return {
    customer: {
      id: customerId,
      first_name: customer.first_name,
      last_name: customer.last_name,
      phone: customer.phone,
    },
    scheduledServiceId: firstScheduledServiceId,
    recurringPattern,
    entryPoint: 'estimate_converter_welcome',
  };
}

// The office bell for a commercial recurring accept whose cadence the seeder
// does not schedule. Pure.
function buildCommercialSchedulePayload({ customer, customerId, estimateId, scheduleNote }) {
  return {
    type: 'estimate_converted',
    title: `Commercial schedule needed: ${customer.first_name} ${customer.last_name}`,
    body: `Accepted commercial recurring estimate #${estimateId} — ${scheduleNote} (auto-scheduling for commercial cadences is pending).`,
    // bell: true — an accepted estimate needing a commercial schedule must
    // ring even under GATE_ADMIN_BELL_POLICY. Covers both dispatch paths:
    // the direct notify below and the deferred post-commit send in
    // estimate-manual-acceptance (both pass these options through).
    options: { icon: '\u{1F4C5}', link: '/admin/dispatch', bell: true, metadata: { estimateId, customerId } },
  };
}

// Service-line map shadow (GATE_SERVICE_LINE_MAP=shadow, owner 2026-10-25): log the
// technician the map would pick beside the one this accept left on a visit. `database`
// is the caller's transaction: the write waits for its OUTERMOST commit and is dropped
// on rollback. Never awaited, never throws; gate off = returns at once.
function recordEstimateLinePick(database, visit) {
  if (!visit) return;
  void require('./scheduling/line-technician').recordLinePickShadow({
    source: 'estimate_accept', trx: database, scheduledServiceId: visit.id, customerId: visit.customer_id,
    date: visit.scheduled_date, windowStart: visit.window_start, windowEnd: visit.window_end,
    serviceId: visit.service_id, serviceKey: visit.service_key_snapshot, serviceType: visit.service_type,
    durationMinutes: visit.estimated_duration_minutes, actualTechnicianId: visit.technician_id,
  });
}

function assertMoveEstimateNotAnnualPrepay(billingTerm, estimateData) {
  if (billingTerm !== 'prepay_annual' || !estimateData?.move?.moveId) return;
  const err = new Error(
    'Annual prepay is not supported for moving new-home estimates — convert this estimate as per-application billing.'
  );
  err.code = 'ANNUAL_PREPAY_MOVE_ESTIMATE_UNSUPPORTED';
  err.isOperational = true;
  err.status = 422;
  err.statusCode = 422;
  throw err;
}

function isPromotableTermiteLine(line = {}) {
  const key = String(recurringServiceKey(line) || '');
  if (key !== 'termite_bait' && !key.startsWith('termite_bond')) return false;
  return visitsPerYearForRecurringService(line) === 4 || (key === 'termite_bait' && isAnnualMonitoringTermiteLine(line));
}

function buildPromotedTermiteUnit(line = {}) {
  const isBond = String(recurringServiceKey(line) || '').startsWith('termite_bond');
  const isAnnual = !isBond && isAnnualMonitoringTermiteLine(line);
  return {
    service: {
      name: line.name || line.serviceName || line.service_name || (isBond ? 'Termite Bond' : 'Termite Bait'),
      ...(isAnnual
        ? { plan: 'annual_monitoring', frequency: 'annual', visitsPerYear: 1 }
        : { frequency: 'quarterly', visitsPerYear: 4 }),
      ...(line.estimatedOnSiteMinutes != null ? { estimatedOnSiteMinutes: line.estimatedOnSiteMinutes } : {}),
    },
    // Bond rows resolve their own catalog identity (internal-only
    // billing-rider completion profile); bait resolves the station
    // service.
    catalogServiceKey: isBond ? (line.service || null) : 'termite_bait',
    // The scheduling shape above is name/cadence only; the split
    // below prices from the accepted LINE (codex #3938 r1 P1).
    pricingLine: line,
  };
}

const EstimateConverter = {
  /**
   * Convert an accepted estimate into an active customer with scheduled services.
   * @param {number} estimateId - The ID of the accepted estimate
   * @param {object} [opts]
   * @param {'standard'|'prepay_annual'} [opts.billingTerm='standard'] — when
   *   'prepay_annual', an invoice is created for the accepted annual total and
   *   the $99 WaveGuard setup fee is WAIVED. When 'standard', an invoice is
   *   created for the setup fee plus the accepted first application amount.
   *   Public accepts auto-send the invoice unless opts.autoSendInvoice is false.
   * @returns {object} Conversion result summary
   */
  async convertEstimate(estimateId, opts = {}) {
    const billingTerm = opts.billingTerm === 'prepay_annual' ? 'prepay_annual' : 'standard';
    const skipSetupInvoice = opts.skipSetupInvoice === true;
    const autoSendInvoice = opts.autoSendInvoice !== false;
    // Manual Mark Won path passes skipAutoSchedule=true — Adam wants to
    // schedule the visit himself on the calendar rather than have the
    // converter auto-pick the next feasible zone date. Self-accept paths
    // still auto-schedule when there's no reservation row.
    const skipAutoSchedule = opts.skipAutoSchedule === true;
    // The Intelligence Bar card's side-effect context (estimate-accept-
    // effects.js). Absent for every other caller: gate.run() then just calls
    // the function. Present on a carded accept, dry or real: every email,
    // text, bell and tech notification below goes through it, and the
    // paths that reach helpers that take no context are refused up front.
    const fx = AcceptEffects.gateFrom(opts);
    AcceptEffects.assertCardedPath(fx, { skipAutoSchedule, skipSetupInvoice, billingTerm });
    // Prepay-on-book (admin-schedule accept-on-book): the caller books the
    // first visit itself under skipAutoSchedule, so the converter can't see
    // that row and would otherwise anchor the renewal term to today — a
    // future-dated booking could then renew before its first service. The
    // caller passes the booked first date here (date-only 'YYYY-MM-DD').
    const annualPrepayTermStart = typeof opts.annualPrepayTermStart === 'string' && opts.annualPrepayTermStart
      ? opts.annualPrepayTermStart
      : null;
    const verifyAnnualPrepayTermStart = typeof opts.verifyAnnualPrepayTermStart === 'function'
      ? opts.verifyAnnualPrepayTermStart
      : null;
    // Coverage override for a prepay accept made WHILE booking: the booked
    // scheduled_services rows are the coverage series, so the term's
    // coverage_service_type must equal the BOOKED service_type (and the visit
    // count/cadence the booked series') for attach/stamp to find them. Only
    // honored as a pair — a service type without a positive visit count would
    // create a term applyPrepaidCoverageForTerm can't stamp, so an incomplete
    // override falls back to the converter's own derivation instead.
    const annualPrepayCoverageOverride = (
      typeof opts.coverageServiceType === 'string' && opts.coverageServiceType
      && Number.isInteger(opts.coverageVisitCount) && opts.coverageVisitCount > 0
    )
      ? {
        serviceType: opts.coverageServiceType,
        visitCount: opts.coverageVisitCount,
        cadence: typeof opts.coverageCadence === 'string' && opts.coverageCadence ? opts.coverageCadence : undefined,
      }
      : null;
    const deferFollowUpReminderRegistration = opts.deferFollowUpReminderRegistration === true;
    const usingCallerDatabase = !!opts.database;
    const database = opts.database || db;
    const nonblockingInvoiceLocks = database.isTransaction === true;
    const estimate = await database('estimates').where({ id: estimateId }).first();
    // Catalog SHARE lock BEFORE any scheduled_services row lock in this
    // transaction (codex #4369 r3 P1): the version-2 protected catalog
    // reads below take it late, after family/prepaid/reserved visit rows
    // are FOR UPDATE'd, while catalog migrations lock `services` first and
    // then update scheduled_services rows (20260902000010) — an ABBA cycle.
    // Unlocked pre-read of the hold's policy version; the lock is a no-op
    // when re-issued by those reads.
    if (database.isTransaction && (require('./scheduling/policy').capacityEnabled() || await database('scheduled_services')
      .where({ source_estimate_id: estimateId, reservation_policy_version: 2 }).first('id'))) {
      try {
        await require('./scheduling/catalog-lock').lockCatalogIdentity(database);
      } catch (lockErr) {
        // A lock timeout here is the catalog being unavailable for a
        // capacity-certified conversion: the same recoverable 409 the
        // protected reads raise, never an unmapped 500.
        const unavailable = require('./scheduling/arrival-route').capacityError('catalog_unavailable');
        unavailable.cause = lockErr;
        throw unavailable;
      }
    }
    if (!estimate) throw new Error(`Estimate ${estimateId} not found`);
    if (estimate.status !== 'accepted') throw new Error(`Estimate ${estimateId} is not accepted (status: ${estimate.status})`);
    if (!estimate.customer_id) throw new Error(`Estimate ${estimateId} has no linked customer`);

    const customerId = estimate.customer_id;
    const customer = await database('customers').where({ id: customerId }).first();
    if (!customer) throw new Error(`Customer ${customerId} not found`);

    // Snapshot new-recurring candidacy BEFORE the conversion creates
    // scheduled_services rows. isNewRecurringSignupCandidate checks for any
    // prior recurring series, so once this conversion inserts its rows the
    // check would always return false. Captured here, it gates the welcome
    // SMS to genuinely new recurring signups (no prior series, and no
    // serviced visit older than its new-customer window) — existing customers
    // accepting an add-on estimate don't re-trigger the welcome. Reads
    // committed prior state via the shared db.
    const wasNewRecurringSignup = await isNewRecurringSignupCandidate(customerId);

    // Parse estimate data
    let estimateData = estimate.estimate_data;
    if (typeof estimateData === 'string') {
      try { estimateData = JSON.parse(estimateData); } catch { estimateData = {}; }
    }
    // Moving PR B1: a new-home estimate converts only while its move still
    // stands behind it. Every accept path converts inside its own
    // transaction, so the move row is share-locked through that commit.
    const newHomeMove = await require('./customer-moves').lockMoveForConversion(database, estimateData);
    estimateData = estimateData || {};
    // FAIL-CLOSED: moving new-home estimates never convert as annual prepay
    // (runs before termite signature parking so move-linked termite estimates
    // never enter awaiting_signature only to fail on activation).
    assertMoveEstimateNotAnnualPrepay(billingTerm, estimateData);

    // Termite annual-plan sign-before-pay (slice 3a restructure, owner
    // ruling 2026-09-24): detected as early as possible — right after
    // estimateData is parsed, before ANY tier/pipeline/billing decision
    // below runs — so a sign-before-pay accept does NONE of that work at
    // accept time, only at signature. annualPlanRowsForDeferral /
    // isTermiteAnnualPlanAccept are computed ONCE here and reused later in
    // this same function (the ordinary prepay_annual invoice branch, only
    // ever reached for this product when opts.activationRun is true, needs
    // the same rows to bill the plan's own setup line).
    const annualPlanRowsForDeferral = annualPlanRowsFor(estimateData, billingTerm);
    const isTermiteAnnualPlanAccept = isTermiteAnnualSignBeforePayAccept(estimate, estimateData, billingTerm);
    // Prepay-only enforcement (slice 4, owner ruling 2026-09-24): the
    // Subterranean Termite Protection annual plan has no per-visit/monthly
    // billing shape at all (one inspection a year, a flat prepaid annual
    // fee) — it is billed prepay_annual ONLY. The two lines above already
    // detect "is THIS call a termite annual accept", but BOTH are gated on
    // the CALLER'S OWN billingTerm (annualPlanRowsFor returns [] whenever
    // billingTerm !== 'prepay_annual', by construction) — so a caller that
    // reaches here with billingTerm 'standard' for a termite-annual estimate
    // (a stray default, an old/buggy UI choice, a crafted request) sees
    // isTermiteAnnualPlanAccept=false and falls straight through to the
    // ordinary per-application conversion below, which this product cannot
    // support. Probe with billingTerm FORCED to 'prepay_annual' — the same
    // idiom estimate-manual-acceptance.js already uses
    // (isTermiteAnnualSignBeforePayAccept(estimate, data, 'prepay_annual'))
    // to ask "is this FUNDAMENTALLY a termite annual plan" independent of
    // what this specific call's billingTerm is — so a mismatched call is
    // refused outright (422) instead of silently mis-billing or under-
    // billing the plan. A no-op for every other program: a quarterly
    // termite line, or any non-termite estimate, always resolves
    // selectedTermiteAnnualPlanRows to [] regardless of billingTerm.
    //
    // Detected from the estimate's own rows (selectedTermiteAnnualPlanRows),
    // NOT the sign-before-pay eligibility helper: that helper also requires
    // the live gate / a delivery witness / an activation stamp, so with
    // GATE_TERMITE_ANNUAL_PLAN off an annual-plan draft marked won with
    // standard billing slipped past (Codex #4937 r1 P1). The product has no
    // per-application shape whatever the gate says.
    // An estimate that already entered sign-before-pay (a persisted
    // parked / activated / closed stamp) is NOT refused here: a retry that
    // omits billingTerm must still reach parkTermiteAnnualPlanAccept's
    // idempotent no-op below (isTermiteAnnualPlanAccept is true for it) —
    // refusing it would 422 a harmless replay of an accept that already
    // happened. The refusal is for a FRESH accept only.
    if (billingTerm !== 'prepay_annual'
      && !PERSISTED_SIGN_BEFORE_PAY_STAMPS.includes(estimate?.annual_plan_activation_status)
      && selectedTermiteAnnualPlanRows(estimateData).length > 0) {
      const err = new Error(
        'The Subterranean Termite Protection annual plan can only be accepted with annual prepay ("Pay the year upfront") — pick that option to continue.',
      );
      err.code = 'TERMITE_ANNUAL_PLAN_REQUIRES_PREPAY';
      err.isOperational = true;
      err.status = 422;
      err.statusCode = 422;
      throw err;
    }
    // Set true ONLY by termite-annual-activation.js, itself only ever after
    // the customer's signature has committed, under the estimate row's own
    // FOR UPDATE lock + awaiting_signature idempotency check. Every other
    // caller (a fresh accept, or a retry of one) leaves this false.
    const activationRun = opts.activationRun === true;
    if (isTermiteAnnualPlanAccept && !activationRun) {
      // Park: stamp awaiting_signature and persist exactly the opts this
      // call would need to re-run the FULL conversion later — no tier,
      // pipeline, scheduling, invoice, or term work happens for this
      // product until the customer signs (round-2 P1: "defer service
      // creation until signed"). termite-annual-activation.js re-invokes
      // this same function with activationRun:true and these persisted
      // opts spread back in once the signature commits.
      return parkTermiteAnnualPlanAccept({
        database, estimateId, estimate, estimateData, opts,
      });
    }

    // Count recurring services for scheduling, but only tier-qualifying rows
    // for WaveGuard tier activation. Palm Injection and Rodent Bait Stations
    // are recurring services, but they are excluded from WaveGuard tier count
    // and percentage discounts in the pricing engine.
    // V2 pricing-engine estimates store services at estimate_data.result.recurring.services,
    // while older shapes use estimate_data.recurring.services or a flat estimate_data.services.
    // Without the result.* fallback, V2 estimates resolved to 0 services → tier='none' →
    // CHECK constraint violation on customers.waveguard_tier and the whole accept rolled back.
    const recurringServices = recurringServicesFromEstimateData(estimateData);
    const monthlyRate = parseFloat(estimate.monthly_total || 0);
    const suppressRecurringConversion = shouldSuppressRecurringConversion(
      recurringSuppressionInputs(estimate, billingTerm, recurringServices, estimateData),
    );
    // Station rental (owner 2026-07-26) is a pure BILLING rider, and unlike
    // the bond rider it is NOT a scheduling unit under any route. The bond
    // needs a visit identity — its "%Termite Bond% (N-Year Term)" name is
    // the termite_bonds lifecycle-sync contract — so it rides a combined
    // route. The rental has no lifecycle table and no name contract: the
    // stations it pays for are checked on the bait visit that already
    // exists, so there is nothing for a second row to do.
    //
    // Leaving the line in the conversion set breaks billing three ways
    // (codex P0 on this PR): scheduling turns it into a phantom "Termite
    // Station Rental" appointment, the plan reads as multi-unit so
    // riderAwareSingleUnitVisits returns null, and per_application_fee +
    // both rows' estimated_price go null — completion then invoices
    // NOTHING, monitoring included. But a bare drop loses the uplift on
    // MULTI-unit plans (codex P1 round 4), so the rider's amounts are
    // folded into the bait line's billing fields before the row goes —
    // single-unit fees still derive from the rental-inclusive plan totals.
    // Pinned legacy rodent rows leave the conversion line set and ride as
    // the legacy supplement instead (supplementalCompanionLines) — same
    // monthly lane the pre-realignment scalar took (codex #3591 r19 P0).
    // Stored-signal-aware legacy predicate (codex #3591 r37 P0): a manual
    // "mark as won" hands the STORED shape here without either replay path,
    // so a pre-realignment quote-wizard row carries no pin — the stored
    // estimate's own legacy signal classifies it instead.
    const isLegacyRodentRow = legacyRodentRowPredicateFor(estimateData);
    const recurringServicesForConversion = suppressRecurringConversion
      ? []
      : foldTermiteRentalIntoBait(recurringServices).filter((svc) => !isLegacyRodentRow(svc));
    const pinnedLegacyRodentOnlyPlan = !suppressRecurringConversion && isPinnedLegacyRodentOnlyPlan(recurringServices, isLegacyRodentRow);
    // Read BEFORE the filter drops the line — this is the only signal that
    // the sold program rents its stations, and it has to outlive conversion
    // (see the customers.termite_stations_rented stamp below).
    const stationsRentedPatch = termiteStationsRentedUpdate(recurringServices, { suppressRecurringConversion, estimateData });
    // FAIL-CLOSED money guard: annual-prepay coverage is a per-TERM fact and an
    // annual_prepay_terms row carries exactly ONE coverage service
    // (coverage_service_type / coverage_visit_count / coverage_cadence). A
    // multi-recurring-service annual prepay cannot stamp prepaid_amount for every
    // covered service, so the un-stamped services' visits complete-bill again
    // (double bill). This counts BOTH the recurring.services lines AND any
    // supplemental companion (e.g. rodentBaitMo) that rides OUTSIDE
    // recurring.services yet combines with a matching primary into ONE visit
    // relabelled combo.route.name (e.g. "Pest & Rodent Control"): single-service
    // coverage keyed on the raw primary name ("Pest Control") can't match that
    // combined service_type, so the combined visit would go unstamped (and a
    // duplicate primary series would be seeded) → the same double bill. Refuse the
    // automatic conversion up front — BEFORE any customer/visit/term/invoice write
    // — and route to manual until the price-free coverage redesign (Phase 2)
    // supports multi-service. Blocking here (not at the term-creation site
    // downstream) guarantees no partial rows are created; all three convertEstimate
    // entrypoints run inside a transaction, so a throw rolls back cleanly.
    const acceptUnits = recurringUnitsForAccept(recurringServicesForConversion, estimateData);
    const {
      combinedSchedulingOptions, supplementStandaloneUnits, hasTermiteBondLine, recurringUnitCount,
    } = acceptUnits;
    let { combinedScheduling } = acceptUnits;
    // FAIL-CLOSED (same posture as the multi-service prepay guard below): an
    // annual_prepay_terms row carries ONE coverage service keyed on the
    // primary name — the combined "…+ Termite Bond Service" service_type
    // can't be stamped, so its completions would bill again on top of the
    // prepaid amount. Route bond + annual-prepay to manual conversion.
    if (billingTerm === 'prepay_annual' && hasTermiteBondLine) {
      const err = new Error(
        'Annual prepay isn\'t supported with a termite bond rider yet — convert this estimate as per-application billing, or bill the prepay manually.'
      );
      err.code = 'ANNUAL_PREPAY_TERMITE_BOND_UNSUPPORTED';
      err.isOperational = true;
      err.status = 422;
      err.statusCode = 422;
      throw err;
    }
    if (billingTerm === 'prepay_annual' && recurringUnitCount > 1) {
      const err = new Error(
        `Annual prepay isn't supported for multi-service plans (${recurringUnitCount} recurring services) yet — convert this estimate as monthly, or bill the annual prepay manually.`
      );
      err.code = 'ANNUAL_PREPAY_MULTI_SERVICE_UNSUPPORTED';
      err.isOperational = true;
      err.status = 422;
      err.statusCode = 422;
      throw err;
    }
    const estimateQualifyingKeys = tierQualifyingRecurringServiceKeys(recurringServicesForConversion);
    const serviceCount = estimateQualifyingKeys.length;
    // Combined-tier activation (owner case 2026-08-05): the QUOTE prices and
    // advertises an add-on estimate at the COMBINED tier — the customer's
    // existing qualifying plans plus this estimate's additions — but
    // activation counted only THIS estimate's lines, so an existing
    // quarterly-pest customer accepting a tree & shrub add-on activated
    // Bronze/0% instead of the quoted Silver/10%. Load the same shared prior
    // keys the quote side uses. Fail-soft to the estimate-only count: a
    // lookup error must not block the acceptance — it just reverts to the
    // old (under-counting) tier for this accept. Savepoint-confined (codex
    // #3228 r1): `database` is the caller's acceptance transaction on the
    // public/manual accept paths, and a failed SQL statement would leave
    // that transaction aborted — the JS catch alone couldn't deliver the
    // advertised fallback because every later conversion query would fail.
    // The nested transaction rolls back only the savepoint.
    let priorQualifyingKeys = [];
    if (!suppressRecurringConversion && serviceCount > 0) {
      // The FROZEN snapshot wins (codex r6) — activation must match what the
      // quote priced and displayed; the live lookup covers only legacy
      // estimates saved before snapshots existed.
      const snapshotKeys = priorQualifyingKeysFromSnapshot(estimateData);
      if (snapshotKeys) {
        priorQualifyingKeys = snapshotKeys;
      } else {
        try {
          priorQualifyingKeys = await database.transaction(
            (sp) => loadExistingQualifyingServiceKeys(sp, customerId),
          );
        } catch (priorErr) {
          logger.warn(`[estimate-converter] prior qualifying-services lookup failed for customer ${customerId} (tier falls back to estimate-only count): ${priorErr.message}`);
          priorQualifyingKeys = [];
        }
      }
    }
    const combinedServiceCount = combinedTierQualifyingCount(estimateQualifyingKeys, priorQualifyingKeys);
    // Commercial auto-priced programs are FLAT and never a WaveGuard membership.
    // Used both to flag manual scheduling (the follow-up seeder doesn't support
    // their cadence) and to keep them off the Bronze tier fallback.
    const hasCommercialRecurring = hasCommercialRecurringLine(recurringServicesForConversion);
    // Scoped one-time commercial lines (GATE_COMMERCIAL_ONETIME_SCOPED) carry
    // commercial identity on ONE-TIME rows only — a commercial estimate with
    // no recurring line (the motivating pre-slab case) must still stamp the
    // customer commercial, or InvoiceService reads the customer as residential
    // and zeroes the FL tax on a taxable accepted line (codex #3594 P1).
    const hasCommercialOneTime = estimateHasCommercialOneTime(estimateData);
    // A plan is commercial-only (non-member) when it has a commercial recurring
    // line and NO WaveGuard-qualifying recurring service. Commercial keys are
    // never qualifying, so serviceCount===0 means there is no qualifying
    // non-commercial service — and a flat non-qualifying add-on (e.g. recurring
    // foam) must NOT promote the flat commercial plan to a Bronze membership.
    const commercialOnlyRecurring = hasCommercialRecurring && serviceCount === 0;
    const shouldCreateDraftInvoice = shouldCreateDraftInvoiceForRecurring({
      billingTerm,
      recurringServices: recurringServicesForConversion,
      standaloneUnitCount: supplementStandaloneUnits.length,
    });

    // Determine tier
    const { tier, discount } = suppressRecurringConversion
      ? { tier: 'One-Time', discount: 0 }
      : commercialOnlyRecurring
        ? { tier: 'none', discount: 0 } // written as the non-member 'Commercial' sentinel below
        : determineTier(combinedServiceCount, recurringServicesForConversion.length > 0);
    // A legacy count-less termite row (pre-split payload: flat monthly only)
    // infers NO cadence on purpose: its card discloses monthly installments
    // that no per-application amount honours, and no monthly lane may be
    // opened for it (owner ruling 2026-09-01) — its conversion is REFUSED
    // before any billing state is written (assertLegacyMonthlyTermite-
    // Convertible; GH codex P0 r2/r3 on #3751).
    const {
      inferredFrequencyKey, acceptedPlanFrequency, billingCadence, perApplicationAmount, perApplicationUnresolved,
    } = perApplicationChargeForAccept({
      estimate, estimateData, monthlyRate, recurringServicesForConversion, supplementStandaloneUnits, recurringUnitCount,
    });

    // A CURRENT monthly member accepting an add-on/upgrade estimate keeps
    // their membership model — an unconditional per_application stamp would
    // stop the monthly cron for them and start billing every completion per
    // visit (Codex round-7 P1). "Current member" = live pipeline stage + a
    // positive monthly_rate + not already an estimate-flow mode. Everyone
    // else (new signups, leads, churned/dormant re-signups) converts to
    // per-visit billing per the owner ruling; annual-prepay accepts are
    // re-stamped at the term choke point either way.
    // Shared predicate (billing-cadence.js) — the estimate display surfaces
    // read the same function so the "Billed $X/mo" disclosure can never
    // drift from the billing behavior decided here.
    // Re-derived from the LOCKED customer snapshot once it is taken below
    // (pre-push codex P1): a billing-mode change committing before the lock
    // must not bypass the unpriced-add-on refusal or reject a now-monthly
    // member on a stale pre-lock read.
    // A profile minted by THIS accept (opts.createdCustomerId = its id, set only
    // by the public accept route's own customer insert) is never an existing
    // member: the insert's column defaults (pipeline_stage 'active_customer')
    // plus the quoted monthly_rate satisfy the predicate, but nothing was
    // billed before this accept. It converts exactly like a pre-existing
    // non-member. The exemption is by IDENTITY, not a boolean, because a
    // termite-annual accept parks and replays this opt at activation up to
    // 45 days later: it holds only for that same customer row while its
    // billing lane is still unstamped (billing_mode NULL). A merge that
    // repointed the estimate to another customer, or a lane stamped since
    // (e.g. monthly_membership), falls back to the normal predicate. Every
    // other caller leaves the option unset (status quo).
    const createdCustomerId = opts.createdCustomerId ? String(opts.createdCustomerId) : null;
    const holdsExistingMembership = (row) => {
      const mintedByThisAccept = createdCustomerId != null
        && row != null
        && String(row.id) === createdCustomerId
        && row.billing_mode == null;
      return !mintedByThisAccept && customerPreservesMonthlyMembership(row);
    };
    let preservesExistingMembership = holdsExistingMembership(customer);
    // An ADD-ON accept (existing recurring customer buying a NEW service
    // family) must not clobber monthly_rate with just the add-on's monthly:
    // for a monthly member the cron charges monthly_rate directly, so the
    // overwrite silently swaps their whole bill for the add-on's slice; for
    // per-application customers the rate feeds MRR, LTV, and every
    // membership predicate. The customer's total becomes existing + add-on
    // (the combined-tier quote card promises exactly that: additions are
    // discounted "without repricing current service"). A SAME-family accept
    // (re-quote/reprice — the #3228 adoption path, which stamps
    // source_estimate_id on the adopted row before conversion runs) keeps
    // the replace semantic: the new quote IS that plan's new price.
    // Fail-safe: any classification doubt → 0 → replace (status quo).
    // Lock BEFORE reading the rate the classification and ledger derive
    // from (codex #3245 r5): an admin rate clear committing mid-accept
    // could otherwise be read stale, parked as unattributed, and undone.
    // The same lock serializes concurrent accepts and the pre-flip
    // backfill (which takes customers FOR UPDATE). Locks taken here
    // persist to the end of the caller's transaction.
    let effectiveCustomer = customer;
    if (!suppressRecurringConversion && database.isTransaction) {
      // Property-preferences advisory lock BEFORE the customer row lock
      // (global order — codex #3565 gh-r39): the grass-type persist below
      // runs under withTurfProfileFence, which takes this advisory lock;
      // row-then-advisory inside the same acceptance transaction deadlocks
      // against executeMerge / address saves.
      await database.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['property-preferences', String(customerId)],
      );
      // Rung 6 (customer-comms) BEFORE the customer row lock and the ledger
      // writes below — the order the scoped cancellation wind-down uses
      // (comms → row); taking it later in this transaction would deadlock
      // against a wind-down holding comms and waiting on this row.
      await lockCustomerComms(database, customerId);
      const lockedCustomerRow = await database('customers')
        .where({ id: customerId })
        .forUpdate()
        .first();
      if (lockedCustomerRow) {
        effectiveCustomer = lockedCustomerRow;
        preservesExistingMembership = holdsExistingMembership(effectiveCustomer);
      }
    }
    const addOnContext = suppressRecurringConversion
      ? { addOnBase: 0, hadOtherLiveFamilies: false, sameFamilyAtOtherProperty: null }
      : await classifyAddOnAcceptContext({
        database, estimateId, estimate, estimateData, customer: effectiveCustomer,
        adoptedExistingAppointmentId: opts.adoptedExistingAppointmentId || null,
        strict: opts.strictAddOnClassification === true,
      });
    const addOnPreservedRateBase = addOnContext.addOnBase;
    // Plan-rate ledger (owner ruling 2026-08-06, GATE_PLAN_RATE_LEDGER):
    // per-family slices of this accept. With the gate ON and a seeded
    // ledger, the scalar becomes the LEDGER SUM — a same-family re-quote
    // replaces only its own family's slice and every other plan's slice
    // survives (the multi-plan fix). Gate OFF (or any ledger failure): the
    // legacy #3241 scalar semantics below stand byte-for-byte and the
    // ledger only dual-writes advisorily. Savepoint-confined + fail-soft:
    // a ledger defect must never block an acceptance.
    let ledgerScalar = null;
    let ledgerAdvisoryScalar = null;
    let planRateReviewNeeded = false;
    // GROUPED estimates (#3244 multi-property) bypass ledger ATTRIBUTION
    // entirely (codex #3245 r12): same-family plans at different properties
    // share one (customer, family) component key, and no marker scheme can
    // split a merged component when one property later re-quotes. The
    // SCALAR keeps #3244's correct legacy math (property-scoped add-on sum
    // / replace); the ledger resets to a single unattributed component
    // matching the committed scalar after the update below, with the
    // review alert when attribution existed. Per-property components are
    // the follow-up build gated on multi-property going live.
    // Cross-property detection for UNGROUPED accepts (codex #3431 r1 P1):
    // the widened adoption/series scope means an ordinary estimate can now
    // legitimately accept a second same-family plan at another property —
    // the same shape that made grouped accepts bypass ledger attribution
    // (same-family plans at different properties share one
    // (customer, family) component key). Detected by the same
    // unit-aware locality-qualified street compare the other property-scope
    // consumers use (codex #3431 r2: a unitless estimate at the customer's
    // unit-bearing primary is NOT cross-property), against the LOCKED
    // customer snapshot; unknown either side → not cross-property (legacy
    // single-property semantics).
    const { makeEstimateScopeKeys: acceptScopeKeysOf, sameScopeKey: acceptSameScope } = require('./estimate-property-linkage');
    const acceptScopeKeys = estimate?.address ? acceptScopeKeysOf(estimate.address) : null;
    const acceptEstimateStreet = acceptScopeKeys ? acceptScopeKeys.estimateKey : '';
    const acceptPrimaryStreet = acceptScopeKeys
      ? acceptScopeKeys.primaryKey(
        effectiveCustomer?.address_line1, effectiveCustomer?.address_line2,
        effectiveCustomer?.city, effectiveCustomer?.zip,
      )
      : '';
    const crossPropertyAccept = !!(acceptEstimateStreet && acceptPrimaryStreet
      && !acceptSameScope(acceptEstimateStreet, acceptPrimaryStreet));
    // The attribution bypass is only for the MERGED-COMPONENT hazard —
    // same-family plans at different properties sharing one (customer,
    // family) key. A cross-property accept whose families are provably
    // disjoint from every other property's live plans goes THROUGH
    // applyAcceptToLedger instead (codex #3431 r2 P1): the sliced apply
    // touches only this accept's own family slices, so an unrelated
    // family's slice at another property survives — the bypass's
    // scalar-reset below would collapse the ledger to just this accept's
    // math and drop it. Unknown classification (null) keeps the
    // conservative bypass.
    // PROVEN same-family-elsewhere is the hazard by itself (codex #3431 r4:
    // a property_id-linked estimate with a blank/rejected address never
    // sets crossPropertyAccept, but the pid-aware classifier can still
    // prove the merged-component shape) — bypass on proof, and on a
    // cross-property accept whose classification is unknown.
    const groupedEstimateAccept = !!estimate?.estimate_group_id
      || addOnContext.sameFamilyAtOtherProperty === true
      || (crossPropertyAccept && addOnContext.sameFamilyAtOtherProperty !== false);
    // The Intelligence Bar card pins the classification this accept used and
    // whether the bill was split by service (opts.effectLog, display only).
    if (Array.isArray(opts.effectLog) && !suppressRecurringConversion) {
      opts.effectLog.push({
        kind: 'add_on_classification',
        add_on_base: roundMoney(addOnContext.addOnBase),
        had_other_live_families: addOnContext.hadOtherLiveFamilies === true,
        same_family_at_other_property: addOnContext.sameFamilyAtOtherProperty,
        split_by_service: !groupedEstimateAccept,
      });
    }
    const prepayPriorRateSnapshot = await require('./plan-rate-ledger').capturePrepayPriorRateSnapshot(database, {
      customerId, effectiveCustomer, createdCustomerId, estimateData, billingTerm, suppressRecurringConversion, groupedEstimateAccept,
    });
    if (!suppressRecurringConversion && !groupedEstimateAccept) {
      ({ ledgerScalar, ledgerAdvisoryScalar, planRateReviewNeeded } = await applyPlanRateLedgerForAccept(database, {
        customerId, estimateId, estimateData, monthlyRate, effectiveCustomer, addOnContext, addOnPreservedRateBase,
        ledgerScalar, ledgerAdvisoryScalar, planRateReviewNeeded,
      }));
    }
    // Provisional figure for the audit outputs below — the WRITE itself is
    // ledger-derived (gate on) or an atomic in-database increment (legacy
    // add-on path), and the actual post-update value is re-read after the
    // update for logs/email/return.
    let convertedMonthlyRate = ledgerScalar != null
      ? ledgerScalar
      : (addOnPreservedRateBase > 0
        ? Math.round((addOnPreservedRateBase + monthlyRate) * 100) / 100
        : monthlyRate);
    // Pre-migration compatibility (Codex round-8): billing_mode +
    // per_application_fee ship in migration 20260709000010 — on a database
    // that hasn't run it (preview env, deploy window) the update keys would
    // fail the whole acceptance with "column does not exist". One probe
    // covers both columns (same migration).
    let billingModeColumnsExist = false;
    try {
      billingModeColumnsExist = await database.schema.hasColumn('customers', 'billing_mode');
    } catch { /* keep false — legacy update shape */ }
    // Exact per-visit charge at the accepted billing cadence (quarterly
    // derives from the exact annual: $98.00, not 3 x rounded-monthly
    // $98.01 — resolveBillingCadence). SINGLE-recurring-service accepts
    // only — the same gate the scheduled-row estimated_price writer
    // uses: a multi-service plan creates one row per service, and a
    // customer-level whole-plan fee would bill the full package on
    // EVERY row's completion (Codex P1). Multi-service plans leave the
    // fee NULL so completion keeps its existing per-row precedence.
    // An already-per_application customer accepting an ADD-ON keeps
    // their established fee (Codex round-10): the customer-level fee
    // is the fallback for EVERY per-app visit without a row price,
    // so overwriting it with the add-on's cadence amount would
    // re-price the ORIGINAL series; the add-on's own rows carry
    // their explicit estimated_price (single-service writer).
    // recurringUnitCount, not raw line count (Codex P1 on the
    // pest+rodent removal): a standalone-scheduling supplement
    // (rodent bait) makes the plan multi-row even with ONE
    // recurring line — a customer-level whole-plan fee would bill
    // the full package on BOTH rows' completions.
    // CUSTOMER-LEVEL fee only (the completion-billing fallback). The
    // membership.started email quotes THIS acceptance's own amount instead
    // (emailPerApplicationAmountForConversion, codex #3271 r2): for an
    // established per-application customer's add-on accept the two
    // deliberately differ — the stamp preserves the original series' fee,
    // the email prices what was just accepted.
    // A pinned pre-realignment rodent-only plan lands on the monthly dues
    // lane (billing_mode monthly_membership below — codex #3591 r21 P0):
    // no per-application fee exists for it. The customers-row stamp stays
    // the ONE fallback authority, so the legacy branch lives here.
    // Both read the LOCKED customer snapshot (effectiveCustomer), never the
    // pre-lock row — the file's customer-lock contract.
    assertPerApplicationAddOnPriced({
      perApplicationUnresolved,
      customer: effectiveCustomer,
      preservesExistingMembership,
      suppressRecurringConversion,
      pinnedLegacyRodentOnlyPlan,
      billingTerm,
    });
    // An in-flight legacy count-less termite link is refused here, before
    // the customer update below would stamp billing_mode='per_application'
    // with no fee against its disclosed monthly installments (GH codex P0
    // r3 on #3751).
    assertLegacyMonthlyTermiteConvertible({
      recurringServices: recurringServicesForConversion,
      monthlyRate,
      preservesExistingMembership,
      suppressRecurringConversion,
      pinnedLegacyRodentOnlyPlan,
      billingTerm,
      billingModeColumnsExist,
    });
    const stampedPerApplicationFee = resolveConvertedPerApplicationFee({
      pinnedLegacyRodentOnlyPlan,
      preservesExistingMembership,
      customer: effectiveCustomer,
      recurringUnitCount,
      perApplicationAmount,
    });
    // Fail closed (validation audit DATA-001, 2026-09-02): when the single
    // recurring unit's per-visit charge cannot be derived — no inferable
    // billing cadence, or a monthly-billed tier plan whose visit count is
    // unknown — the fee stays NULL and completion reports "no billable
    // amount on file — invoice manually" instead of silently collecting the
    // MONTHLY figure on every visit. The owner hears about it post-commit,
    // deferred exactly like the commercial-schedule bell so a rolled-back
    // accept never pages. Annual prepay is covered by its term, not this fee.
    // Only once the billing columns exist (GH codex P1 r2 on #3751): in the
    // pre-migration deploy window the update below stamps neither
    // billing_mode nor the fee, the row stays on the legacy monthly-dues
    // lane and the monthly cron keeps collecting — a "converted to
    // per-application, invoice by hand" bell would then be false and invite
    // a duplicate manual invoice on top of monthly billing.
    let perApplicationFeeNotification = null;
    if (billingModeColumnsExist
      && !suppressRecurringConversion && billingTerm !== 'prepay_annual'
      && !pinnedLegacyRodentOnlyPlan && !preservesExistingMembership
      && recurringUnitCount === 1 && stampedPerApplicationFee == null) {
      logger.warn(`[estimate-converter] per-application fee unresolved for estimate ${estimateId} (customer ${customerId}) — left NULL; completions bill nothing until it is set`);
      perApplicationFeeNotification = {
        type: 'billing',
        title: 'Per-application fee not set on a new per-application customer',
        body: perApplicationFeeUnresolvedBody(estimateId),
        options: {
          icon: '\u{1F4B3}',
          link: '/admin/customers',
          bell: true,
          // One bell per estimate across retries and dispatch paths.
          dedupeKey: `per-application-fee-unresolved:${estimateId}`,
          metadata: { estimateId, customerId },
        },
      };
    }
    // 1. Update customer to active. Clear deleted_at: admin screens filter
    //    on whereNull('deleted_at'), so reactivating a soft-deleted customer
    //    without clearing it would create an actively-billed customer no
    //    admin screen can display.
    const customerUpdates = suppressRecurringConversion
      ? {
          waveguard_tier: 'One-Time',
          monthly_rate: null,
          deleted_at: null,
        }
      : {
          pipeline_stage: 'active_customer',
          pipeline_stage_changed_at: new Date(),
          // member_since = the conversion date. If the row was already a
          // customer (or a former one), keep its real start; if it was a lead,
          // overwrite the lead-intake date with today. Uses the already-loaded
          // row, not database.raw, to stay mock-friendly.
          member_since: ['active_customer', 'won', 'at_risk', ...FORMER_CUSTOMER_STAGES].includes(effectiveCustomer.pipeline_stage)
            ? (effectiveCustomer.member_since || etDateString())
            : etDateString(),
          // An all-commercial recurring plan is NOT a WaveGuard membership. Store
          // the explicit non-member 'Commercial' tier (in the CHECK + every
          // membership predicate's NON_MEMBERSHIP set) rather than NULL — a NULL
          // tier with a positive monthly_rate falls through those predicates'
          // legacy rate>0 fallback and would be treated/rendered as Bronze.
          waveguard_tier: commercialOnlyRecurring ? 'Commercial' : (tier === 'none' ? null : tier),
          // A commercial recurring plan OR a priced commercial scoped one-time
          // means the property is commercial — mark it so InvoiceService
          // applies FL sales tax to taxable commercial services (e.g.
          // commercial pest = nonresidential_pest_control 7%). Without this
          // the customer reads residential and tax is forced to $0.
          // Only SET it for commercial; never downgrade a residential customer.
          ...(hasCommercialRecurring || hasCommercialOneTime ? { property_type: 'commercial' } : {}),
          // Ledger authority (gate on + seeded): the scalar is the ledger
          // SUM — a same-family re-quote touches only its own family's
          // slice (the customer row lock above serializes concurrent
          // accepts). Legacy path: add-on accepts SUM via an atomic
          // in-database increment (codex #3241 r2 P1 — two concurrent
          // add-on accepts each computing old + own slice in JS would lose
          // one increment); everything else replaces.
          monthly_rate: ledgerScalar != null
            ? ledgerScalar
            : (addOnPreservedRateBase > 0
              ? database.raw('COALESCE(monthly_rate, 0) + ?', [monthlyRate])
              : convertedMonthlyRate),
          // Estimate-flow recurring customers bill PER VISIT (owner ruling
          // 2026-07-09), never as a monthly membership subscription: the
          // monthly billing cron skips non-membership modes and completion
          // collects per_application_fee each visit. Annual-prepay accepts are
          // re-stamped 'annual_prepay' at their term choke point
          // (createTermForAnnualPrepay), which every prepay path runs through.
          // CURRENT monthly members accepting an add-on keep their existing
          // model (see preservesExistingMembership above). Column-guarded —
          // pre-migration accepts keep the legacy update shape.
          ...(billingModeColumnsExist ? {
            // A pinned pre-realignment rodent-only plan is the legacy monthly
            // dues product: explicit monthly_membership so the monthly cron
            // charges the disclosed $/mo and completions are dues-covered
            // (codex #3591 r21 P0).
            // LOCKED snapshot, never the pre-lock row (pre-push codex P0): a
            // mode change committing before the customer lock must be the
            // mode this stamp preserves, or the classification and the
            // written rail disagree.
            billing_mode: preservesExistingMembership
              ? (effectiveCustomer.billing_mode || null)
              : (pinnedLegacyRodentOnlyPlan ? 'monthly_membership' : 'per_application'),
            // Fee semantics documented on stampedPerApplicationFee above —
            // shared with the membership.started email payload.
            per_application_fee: stampedPerApplicationFee,
          } : {}),
          active: true,
          deleted_at: null,
          // Station rental (owner 2026-07-26): the accepted agreement is the
          // only place that knows Waves keeps title to the hardware, and the
          // stations themselves are not created until the install visit — a
          // completion-sync/office code path with no view of this estimate.
          // Stamping the customer here is what lets upsertStationsForCustomer
          // default new stations to owned_by='waves' (codex P1). See
          // termiteStationsRentedUpdate for the three-way rule (rental →
          // true, purchased bait → false, no termite line → untouched).
          ...stationsRentedPatch,
          // Reactivating to active_customer — clear any churn stamp so a former
          // (churned/dormant) customer who accepts a recurring estimate isn't
          // still counted as churned by churned_at-based queries (e.g. MRR trend).
          churned_at: null,
          churn_reason: null,
          churn_episode_id: null,
        };
    // Rung 6 (scheduling/occupancy.js ORDERING CONTRACT) — BEFORE this
    // customers-row write, preserving the #3011 customer-row →
    // series-advisory order relative to admin-schedule. Reentrant: the
    // recurring path already took it ahead of its row lock above. Only
    // meaningful inside a caller transaction (public accept); the standalone
    // path's seeding steps take it per-step in runSeedingStep below.
    if (database.isTransaction) await lockCustomerComms(database, customerId);
    // RETURNING carries the atomic increment's actual result for the audit
    // outputs below (activity log, converter log, membership email, return
    // value) — a separate follow-up read could raise on the caller's accept
    // transaction and leave it aborted despite a catch (codex #3241 r3),
    // and the provisional JS sum can be stale under the concurrent-accept
    // race the increment exists to survive. Fakes/mocks that ignore the
    // returning arg fall through to the provisional figure.
    const customerUpdateResult = await database('customers')
      .where({ id: customerId })
      .update(customerUpdates, ['monthly_rate']);
    // Consultation-outcomes reconciliation: this accept is a real close for
    // the customer — settle any open warm/cold consultation outcome within
    // its 90-day window. Best-effort, savepoint-isolated inside
    // markWonForCustomer (waves-db §5b); never blocks the accept.
    await require('./consultation-outcomes')
      .markWonForCustomer(customerId, { via: 'estimate_accept', trx: database });
    // Ledger-authority writes are plain values (row-lock serialized), so
    // RETURNING reconciliation is only needed on the legacy atomic-increment
    // path.
    if (ledgerScalar == null && addOnPreservedRateBase > 0 && Array.isArray(customerUpdateResult)) {
      const returnedRate = Number(customerUpdateResult[0]?.monthly_rate);
      if (Number.isFinite(returnedRate) && returnedRate > 0) {
        convertedMonthlyRate = Math.round(returnedRate * 100) / 100;
      }
    }
    await require('./plan-rate-ledger').persistPrepayPriorRateSnapshot(database, {
      estimateId, snapshot: prepayPriorRateSnapshot, writtenMonthlyRate: convertedMonthlyRate,
    });
    // Kill-switch consistency (codex #3245 r8): a GATE-OFF accept whose
    // dual-written component sum diverges from the committed legacy scalar
    // (a seeded multi-plan re-quote under legacy replace semantics) must
    // reset the ledger to match — otherwise re-enabling the gate jumps the
    // next bill to the divergent component sum. Attribution collapses to a
    // single unattributed component equal to the billed figure; fail-soft
    // (advisory mode by definition).
    if (ledgerScalar == null && !suppressRecurringConversion && !groupedEstimateAccept
      && ledgerAdvisoryScalar != null
      && Math.round(ledgerAdvisoryScalar * 100) !== Math.round(convertedMonthlyRate * 100)) {
      try {
        const PlanRateLedger = require('./plan-rate-ledger');
        await database.transaction(async (sp) => {
          // Rung 6 when this opens the outermost transaction (standalone
          // path); a caller transaction already holds it (taken above).
          if (!database.isTransaction) await lockCustomerComms(sp, customerId);
          return PlanRateLedger.resetLedgerToScalar(sp, customerId, convertedMonthlyRate, { source: 'gate_off_divergence', estimateId });
        });
      } catch (divergenceErr) {
        logger.warn(`[estimate-converter] gate-off ledger divergence reset failed for customer ${customerId}: ${divergenceErr.message}`);
      }
    }
    // UNSLICED authoritative accepts (codex #3245 r16): a recurring accept
    // whose estimate carries a positive total but NO priced recurring rows
    // yields empty slices — applyAcceptToLedger returned null and the
    // legacy scalar committed above. Under the gate that scalar must not
    // disagree with surviving components: reset the ledger to match
    // (single unattributed component; the helper THROWS on failure under
    // authority, failing the accept).
    if (!suppressRecurringConversion && !groupedEstimateAccept
      && ledgerScalar == null && ledgerAdvisoryScalar == null) {
      const PlanRateLedger = require('./plan-rate-ledger');
      if (PlanRateLedger.planRateLedgerEnabled()) {
        await PlanRateLedger.syncScalarWriteToLedger(database, customerId, convertedMonthlyRate, { source: 'unsliced_accept', estimateId });
      }
    }
    // Grouped accepts (bypassed above): the committed scalar is #3244's
    // legacy math; the ledger resets to a single unattributed component
    // matching it, and the owner reviews once when finer attribution
    // existed (codex #3245 r12). Gate-aware policy: authoritative reset
    // failure fails the accept (the helper throws); advisory warns.
    if (groupedEstimateAccept && !suppressRecurringConversion) {
      const PlanRateLedger = require('./plan-rate-ledger');
      let hadComponents = false;
      try {
        const existingComponents = await database.transaction((sp) => PlanRateLedger.loadComponents(sp, customerId));
        hadComponents = existingComponents.some((row) => row.family_key !== PlanRateLedger.UNATTRIBUTED);
      } catch { hadComponents = false; }
      await PlanRateLedger.syncScalarWriteToLedger(database, customerId, convertedMonthlyRate, { source: 'grouped_accept', estimateId });
      if (PlanRateLedger.planRateLedgerEnabled() && hadComponents) {
        planRateReviewNeeded = true;
      }
    }
    // A one-time accept CLEARS the scalar (waveguard_tier 'One-Time',
    // monthly_rate null) — the attribution clears with it (codex #3245 r8),
    // or a later recurring accept would sum obsolete components back in.
    // Gate-aware error policy lives in the helper. (`=== true` keeps this
    // branch textually distinct from the unit-processing branch the
    // series-lock pre-pass source guard anchors on.)
    if (suppressRecurringConversion === true) {
      await require('./plan-rate-ledger')
        .syncScalarWriteToLedger(database, customerId, null, { source: 'one_time_accept' });
    }

    // Commercial identity persistence for one-time-only accepts (codex #3594
    // P1): the recurring customer-update block below only runs when recurring
    // conversion happens, so a commercial estimate whose only lines are priced
    // scoped one-times (the motivating pre-slab case) would leave the customer
    // residential and InvoiceService would zero the FL tax on the accepted
    // taxable line. Same one-way rule as the recurring stamp: only ever SET
    // commercial — the WHERE makes this a no-op when the customer already
    // reads commercial (including a stamp from the recurring block on mixed
    // estimates), and a residential customer is never downgraded elsewhere.
    if (hasCommercialOneTime) {
      await database('customers')
        .where({ id: customerId })
        .whereRaw("coalesce(property_type, '') <> 'commercial'")
        .update({ property_type: 'commercial' });
    }

    // 1b. The grass type and lawn size this estimate was priced on.
    await saveLawnProfileFromEstimate(database, { customerId, estimate, estimateData, recurringServices });

    // 2. Create scheduled_services for recurring services — but ONLY if
    //    the accept path didn't already create one via slot reservation
    //    (PR B.1). The reservation path commits a scheduled_services row
    //    inside the accept transaction with source_estimate_id set to
    //    this estimate. When that row exists, the customer has already
    //    picked + committed a specific slot — overwriting with our
    //    auto-picked "first available date" would destroy their choice
    //    and silently re-slot them.
    //
    //    All recurring services for this new customer bundle onto the same
    //    first date — they'll be done on one visit. Pick a date where a tech
    //    is already working the zone (falls back safely if we can't resolve).
    let scheduledCount = 0;
    let termStartDate = null;
    let firstScheduledServiceId = null;
    // Earliest date actually inserted by the auto-schedule loop (a seasonal
    // unit can roll to February while a later-inserted unit lands sooner).
    // firstScheduledServiceId is the first INSERTED unit, not the earliest;
    // callers that tell the customer or staff the first-visit date read this.
    let earliestScheduledUnitDate = null;
    // Ids of same-trip top-level recurring parents this accept ACTUALLY
    // CREATED whose first-visit amount is covered by the combined
    // first-application invoice — never a same-day reconstruction that
    // could also catch an unrelated, separately accepted/priced program
    // that merely landed on the same date. Carried into
    // stampCombinedFirstApplicationInvoiceCoverage as memberIds so the
    // stamp covers exactly what this accept inserted. Populated from TWO
    // places, each at the exact moment of insertion:
    //   - the reserved-accept promotion branch below (Codex round-12 P2,
    //     PR #5021) — a promoted same-trip sibling parent;
    //   - the plain auto-schedule branch (P1-B, Codex round 13 on #5021,
    //     this same PR) — a second-or-later top-level recurring parent the
    //     unit loop inserts on the SAME date as the first (anchor) unit,
    //     when recurringUnitCount > 1 left it unpriced for the shared
    //     combined invoice exactly like the reserved-accept siblings are.
    // Stays empty for a genuine single-program accept either way (nothing
    // to stamp as a pair).
    const combinedInvoiceMemberIds = [];
    // Top-level parents the plain auto-schedule loop inserted for a
    // multi-program accept WITHOUT a per-unit price (B06/B17) — their later
    // visits complete on the customer-level fallback. Feeds the post-commit
    // office alert below; empty for single-program accepts and whenever every
    // unit was priced from the route's per-service amounts.
    const unpricedAutoScheduledParentIds = [];
    const deferredFollowUpReminderRows = [];
    // Per-property duplicate-series scope (codex #3244 r1): an accept that
    // resolves to a customer who already runs a series would read that
    // series as a duplicate under the customer+family guard alone and skip
    // seeding this estimate's schedule. Armed for EVERY estimate with an
    // address (originally grouped-only; widened after the 08-15
    // cross-property accept incident — an ungrouped new-property accept
    // matched the OLD property's series and the new property's series never
    // seeded). Single-property accepts are unaffected: the existing series
    // resolves to the customer's primary street, the estimate address is
    // that same street, and the duplicate still suppresses. An unparseable
    // address leaves the scope null — the exact legacy customer+family
    // guard. Keys are unit-aware (codex #3431 r2): the scope carries its
    // own candidate-key builders so the seeder compares parents in the
    // same mode the estimate key was built in.
    const seriesAddressScope = await buildSeriesAddressScope(database, estimate, customerId);
    // Series-seeding transaction wrapper (P0: check-then-insert race). Every
    // converter path that can CREATE a recurring series runs its duplicate-
    // series re-check (checkActiveSeriesLocked — advisory lock per
    // customer + service family) and its series inserts inside ONE
    // transaction, so a concurrent creator blocks on the lock and then sees
    // the committed series. A caller-provided transaction (public accept,
    // manual Mark Won) is reused as-is — the lock then holds until THEIR
    // commit; otherwise a transaction is opened per seeding step.
    //
    // Reminder registration goes through a SEPARATE connection
    // (appointment-reminders), which cannot see rows this transaction hasn't
    // committed — so when we open our own transaction the seed calls pass
    // registerReminders:false and the wrapper's caller registers post-commit.
    // Inside a caller transaction the pre-existing registerReminders
    // semantics are preserved unchanged (those callers defer registration).
    const seedsInOwnTransaction = !database.isTransaction;
    // Rung 6 first in each per-step transaction (a caller trx took it before
    // the customers-row write above): every step inserts scheduled_services,
    // and the comms lock precedes the series advisory lock everywhere
    // (scheduling/occupancy.js ORDERING CONTRACT). Customer row lock SECOND,
    // still BEFORE fn(trx) runs its checkActiveSeriesLocked call (Codex
    // #4716 r1 follow-up P1): a caller-provided transaction already took
    // this row lock above (database.isTransaction branch, before this
    // wrapper is even reached), so it is only missing here on the
    // standalone (no caller transaction) path, where each step opens its
    // OWN fresh transaction and previously went straight from the comms
    // lock to the advisory lock with no row lock between them — the same
    // gap booking.js's post-commit follow-up seeding had. executeMerge
    // (customer-dedupe.js) holds this customer's row FOR UPDATE while
    // waiting on the recurring-series-create advisory lock; this step's own
    // scheduled_services insert takes a key-share lock on that same
    // customer row via its customer_id FK. Locking the row here, before the
    // advisory lock, keeps every seeding step on the customer ->
    // series-advisory order.
    const runSeedingStep = (fn) => (seedsInOwnTransaction
      ? database.transaction(async (trx) => {
        await lockCustomerComms(trx, customerId);
        await trx('customers').where({ id: customerId }).forUpdate().first('id');
        return fn(trx);
      })
      : fn(database));
    const registerSeededRowsInline = !seedsInOwnTransaction && !deferFollowUpReminderRegistration;
    const existingFromReservation = await database('scheduled_services')
      .where({ source_estimate_id: estimateId })
      .whereNotNull('customer_id')
      .whereNull('reservation_expires_at')
      .count('id as count')
      .first();
    const linkedVisitCount = Number(existingFromReservation?.count || 0);
    // The Intelligence Bar card promised no visit linked to this estimate
    // (opts.refuseLinkedVisits, set by markEstimateManuallyAccepted from the
    // card's pin): a row linked since — booking.js can link one outside the
    // accept's locks — rolls the whole accept back instead of taking the
    // reservation path the card did not show. Counts EVERY stamped row,
    // assessments included: the card's pin did.
    if (opts.refuseLinkedVisits === true && linkedVisitCount > 0) throw linkedVisitsAfterCardError();
    // Loaded here rather than inside the reservation branch so the multi-unit
    // lock pre-pass below can read the reserved row's service identity before
    // any seeding unit processes. A Waves Assessment stamped to this estimate
    // (adopted by an older build) is a free consultation, never the plan's
    // first paid application: it is dropped here so it cannot set the series
    // start nor be priced as a plan visit, and the normal auto-schedule path
    // runs when it was the only stamped row. The same paid-visit rule
    // (paidEstimateVisitsQuery) drops callbacks, re-services and retained
    // history, and the accept-time overlap check reads it too, so the date it
    // guards is the date the term starts on.
    const reservedRows = linkedVisitCount > 0
      ? await paidEstimateVisitsQuery(database, { estimateId, customerId })
      : [];
    const reservationRowsExist = reservedRows.length > 0;
    const capacitySnapshot = VisitCapacity.capacityFromReservation(reservedRows[0]);
    const combinedCapacity = capacitySnapshot && !capacitySnapshot.allocatedServiceIds ? capacitySnapshot : null;
    if (combinedCapacity && !database.isTransaction) throw VisitCapacity.capacityUnavailable();
    // A version-2 reservation without a combined allocation certified only
    // its primary program. Retire true two-program routes for this conversion
    // even while the broader separate-visits gate is off, so a companion is
    // created independently instead of being added to the certified visit.
    const primaryOnlyCapacityReservation = reservedRows[0]?.reservation_policy_version === 2 && !combinedCapacity;
    // A persisted version-2 COMBINED allocation was certified under the
    // separate-visits gate with one member row per program; its retired
    // two-program routes must stay separated at conversion even after that
    // gate is disabled, or the anchor is rewritten into one combined row and
    // the persisted mix no longer matches its members (codex #4351 P0).
    const persistedCapacitySeparation = primaryOnlyCapacityReservation
      || combinedCapacity?.version === 2
      || opts.separateFirstVisitServices === true
      || opts.singleFirstVisitBilling === true;
    const separateReservedPrograms = persistedCapacitySeparation
      || process.env.GATE_SEPARATE_COMBO_VISITS === 'true';
    if (persistedCapacitySeparation) {
      combinedScheduling = combineRecurringServicesForScheduling(recurringServicesForConversion, {
        ...combinedSchedulingOptions,
        forceSeparateRetiredRoutes: true,
      });
    }

    // ——— Multi-unit lock-order pre-pass (P1: cross-conversion deadlock) ———
    // Only the CALLER-TRANSACTION path needs it: with a caller-provided trx
    // every runSeedingStep reuses that trx, so each unit's series-create
    // advisory locks are held to the OUTER commit — two concurrent
    // multi-service conversions processing the same families in different
    // unit order each hold one family's locks while waiting on the other's,
    // and Postgres aborts one acceptance (deadlock detected). The fix is the
    // total-order discipline: collect every unit's lock keys up front and
    // acquire the sorted union (same canonical sort checkActiveSeriesLocked
    // applies within a unit) before any unit processes; the per-unit guard
    // calls then merely re-acquire held keys, which pg advisory xact locks
    // allow without waiting (re-entrant within the owning transaction — see
    // acquireSeriesCreateLocks).
    //
    // When seedsInOwnTransaction, each seeding step opens and COMMITS its own
    // transaction, releasing its locks before the next unit starts — no step
    // ever waits while holding another unit's locks, so the sequential
    // acquisition is already deadlock-free AND a pre-pass would be inert
    // anyway (its xact locks would die with whichever step transaction ran
    // it). The pre-pass therefore applies to the caller-trx path only.
    //
    // The collected union is a SUPERSET of what the units will lock: reserved
    // rows contribute their current identity plus every combo-route rewrite
    // target, and catalog ids resolve through the same services.service_key
    // lookups the units run. Extra keys only over-serialize a touch; a MISSED
    // key is what would reopen a mid-hold wait. Single-service conversions
    // (<2 units) skip the pre-pass entirely — their one sorted key-pair
    // already conforms to the global order — keeping them behaviorally
    // identical. Fail-open like the guard: a pre-pass failure degrades to
    // today's per-unit locking and never blocks the acceptance.
    if (!seedsInOwnTransaction && !suppressRecurringConversion && !skipAutoSchedule) {
      try {
        // SAVEPOINT (knex nested transaction): a pre-pass failure must not
        // abort the caller's accept transaction, and the advisory xact locks
        // taken inside survive savepoint release and hold to the outer
        // commit — the same isolation trick checkActiveSeriesLocked uses.
        await database.transaction(async (lockTrx) => {
          const lockUnits = [];
          const catalogIdByKey = new Map();
          const catalogIdFor = async (serviceKey) => {
            if (!serviceKey) return null;
            if (!catalogIdByKey.has(serviceKey)) {
              const catalogRow = await lockTrx('services').where({ service_key: serviceKey }).first('id');
              catalogIdByKey.set(serviceKey, catalogRow?.id || null);
            }
            return catalogIdByKey.get(serviceKey);
          };
          const addUnit = async (serviceType, catalogServiceKey, knownServiceId = null) => {
            const serviceId = knownServiceId != null ? knownServiceId : await catalogIdFor(catalogServiceKey);
            if (!serviceType && serviceId == null) return;
            // Canonicalize palm-alias labels AT THE DEFINITION so every
            // pre-pass entry locks the same family bucket the actual
            // guards lock (they all pass guardServiceTypeFor now) — a raw
            // 'Palm Tree Injections' here would pre-acquire the tree
            // bucket while the guard later takes palm, reopening the
            // cross-conversion deadlock the sorted pre-pass exists to
            // prevent (codex r11 P1).
            lockUnits.push({ customerId, serviceType: guardServiceTypeFor(serviceType) || null, serviceId });
          };
          const { remaining, combos, standalone } = combinedScheduling;
          if (reservationRowsExist) {
            for (const unit of standalone) await addUnit(unit.service.name, unit.catalogServiceKey);
            await addReservedRowsToLockPrePass({
              lockTrx, reservedRows, combos, recurringServices: recurringServicesForConversion,
              inferredFrequencyKey, acceptedPlanFrequency, addUnit,
            });
            // Promoted `remaining` units (termite/bond + mosquito) take their
            // series locks inside the reservation loop — they must join this
            // sorted pre-pass union or two concurrent accepts can invert
            // family lock order and deadlock (codex r17 P2: one reserves
            // termite and promotes mosquito while the other does the
            // reverse). Mirrors the loop's own name/key derivations.
            const prePassRetiredPestPair = separateReservedPrograms
              && (standalone.some((unit) => unit.catalogServiceKey === 'termite_bait')
                || combos.some((combo) => combo.route.primaryKey === 'termite_bait'));
            for (const svc of remaining) {
              const key = String(recurringServiceKey(svc) || '');
              // Mirrors promotedRetiredPestUnits below (audit P0): the
              // promoted pest program takes its series lock in the sorted
              // pre-pass union like every other promotion.
              if (shouldPrePassPestLock({ key, prePassRetiredPestPair, combinedCapacity, opts })) {
                const svcName = svc.name || svc.serviceName || svc.service_name || 'Pest Control';
                const pestPattern = converterFollowUpSeedingPattern(
                  svc, { service_type: svcName }, inferredFrequencyKey, acceptedPlanFrequency,
                );
                if (pestPattern) {
                  await addUnit(svcName, PEST_CADENCE_CATALOG_KEYS[pestPattern] || null);
                }
                continue;
              }
              if (isPromotableTermiteLine(svc)) {
                const unit = buildPromotedTermiteUnit(svc);
                await addUnit(unit.service.name, unit.catalogServiceKey);
                continue;
              }
              if (RecurringAppointmentSeeder.serviceKeyFor(svc) === 'mosquito') {
                const svcName = svc.name || svc.serviceName || svc.service_name || 'Mosquito';
                const mosquitoPattern = converterFollowUpSeedingPattern(
                  svc, { service_type: svcName }, inferredFrequencyKey, acceptedPlanFrequency,
                );
                if (mosquitoPattern) {
                  await addUnit(
                    svcName,
                    mosquitoPattern === RecurringAppointmentSeeder.SEASONAL_FEB_OCT
                      ? 'mosquito_seasonal'
                      : 'mosquito_monthly',
                  );
                }
                continue;
              }
              // Promoted lawn/palm units (owner rulings 2026-08-10/11) join
              // the same sorted pre-pass — same inversion risk as the
              // termite/mosquito promotions above. Mirrors the promotion's
              // own name/pattern/key derivations exactly.
              const fam = seedingFamilyKey(svc);
              const treeShrubPromotable = fam === 'tree_shrub'
                && separateReservedPrograms
                && (() => {
                  if (visitCountFieldsConflict(svc) || visitCountFieldsInvalid(svc)) return false;
                  if (combinedCapacity) return true;
                  const tsVisits = visitsPerYearForRecurringService(svc);
                  return !!tsVisits && remaining.some(
                    (other) => seedingFamilyKey(other) === 'lawn_care'
                      && visitsPerYearForRecurringService(other) === tsVisits,
                  );
                })();
              if (fam === 'lawn_care' || fam === 'palm_injection' || treeShrubPromotable) {
                const svcName = svc.name || svc.serviceName || svc.service_name
                  || (fam === 'lawn_care' ? 'Lawn Care' : fam === 'tree_shrub' ? 'Tree & Shrub' : 'Palm Injection');
                const pattern = converterFollowUpSeedingPattern(
                  svc, { service_type: svcName }, inferredFrequencyKey, acceptedPlanFrequency,
                );
                if (pattern) {
                  await addUnit(
                    svcName,
                    (fam === 'palm_injection' && isPalmInjectionFamily(svc)) ? 'palm_injection_semiannual'
                      : fam === 'tree_shrub' ? (TREE_SHRUB_CADENCE_CATALOG_KEYS[pattern] || null)
                        : (LAWN_CADENCE_CATALOG_KEYS[pattern] || null),
                  );
                }
              }
            }
          } else {
            for (const combo of combos) await addUnit(combo.route.name, combo.route.catalogServiceKey);
            for (const unit of standalone) await addUnit(unit.service.name, unit.catalogServiceKey);
            for (const svc of remaining) {
              await addUnit(svc.name || svc.serviceName || svc.service_name || 'Service', remainingUnitCatalogKey(svc, acceptedPlanFrequency));
            }
          }
          if (lockUnits.length > 1) {
            await RecurringAppointmentSeeder.acquireSeriesCreateLocks(lockTrx, lockUnits);
          }
        });
      } catch (preLockErr) {
        logger.warn(`[estimate-converter] series-lock pre-pass failed (per-unit locking still applies): ${preLockErr.message}`);
      }
    }

    if (suppressRecurringConversion) {
      logger.info(
        `[estimate-converter] Skipping recurring conversion for estimate ${estimateId} — ` +
        `$${monthlyRate}/mo standard accept is treated as one-time fallback`
      );
    } else if (reservationRowsExist) {
      logger.info(
        `[estimate-converter] Skipping auto-schedule for estimate ${estimateId} — ` +
        `reservation path already created ${reservedRows.length} scheduled_services row(s)`
      );
      // reservedRows hoisted above the branch (lock pre-pass needs it).
      const reservedStart = reservedRows[0] || null;
      const capacityMembers = combinedCapacity ? [reservedStart] : [];
      termStartDate = reservedStart?.scheduled_date || null;
      firstScheduledServiceId = reservedStart?.id || null;
      scheduledCount = reservedRows.length;
      // Service-line map shadow (GATE_SERVICE_LINE_MAP=shadow): one row per reserved line,
      // written after the accept commits. Gate off = returns at once.
      for (const reservedRow of reservedRows) recordEstimateLinePick(database, reservedRow);

      // Combined routing reaches reserved rows too: rewrite the slot row to
      // the combined service (type/service_id/duration — the customer's
      // picked date and window are untouched) so the first visit and every
      // follow-up it seeds resolve the companion profile.
      //
      // ADJUDICATED (pre-push P1, 2026-06-12): non-combined `remaining`
      // lines are NOT scheduled here. The reservation branch has never
      // auto-scheduled lines beyond the reserved row (see the "Skipping
      // auto-schedule" log above — established platform semantic predating
      // combined routing); combining strictly improves coverage by making
      // the rewritten row span two lines. Aligning multi-service reserved
      // accepts with the auto-schedule path is a separate owner decision.
      let reservedSeedSvc = null;
      // Per-line per-visit amounts for a multi-program reserved accept
      // (reservedAcceptPerVisitSplit) — computed beside the promotions, read
      // by both seeding calls. null = keep the seeder's parent-copy price.
      let reservedPerVisitSplit = null;
      // Hoisted so the seed binding below the promotion try can read the
      // same authoritative identities (audit P0).
      let reservedServiceKeyById = new Map();
      // A separately-sold ONE-TIME palm injection item claims a
      // one-time-keyed reserved row (codex r23 P1): with BOTH palm
      // programs sold, the reserved one-time visit keeps its own
      // schedule/billing and the recurring program promotes its own
      // parent — the accepted-line association disambiguates. Shared by
      // the promotion recognition and the reserved binding below.
      let estimateHasOneTimePalmItem = false;
      try {
        estimateHasOneTimePalmItem = estimateOneTimeItemsFromData(estimateData)
          .some((item) => isPalmInjectionFamily(item));
      } catch { estimateHasOneTimePalmItem = false; }
      try {
        const { combos, standalone: reservedStandalone, remaining } = combinedScheduling;
        // Standalone units (sold rodent bait) must schedule in reserved
        // accepts too (Codex P1): before the pest+rodent route removal the
        // combo REWRITE covered the bait on the reserved row; now the bait
        // is its own visit, so insert it (anchored to the reserved date —
        // same-trip check) and seed its quarterly series. This preserves
        // the coverage the rewrite used to provide; it does NOT auto-
        // schedule other `remaining` lines (adjudicated semantic intact) —
        // EXCEPT promoted termite below.
        //
        // Termite promotion (codex #2911 r3 P1): a quarterly termite line
        // beside a monthly/bimonthly plan can't combine, and per the owner
        // 2026-07-20 directive it is a billed-per-application program — an
        // accept that billed it while scheduling nothing would sell a
        // program that silently doesn't exist. Same remedy shape as the
        // rodent promotion above; all other remaining lines keep the
        // adjudicated 2026-06-12 semantic (owner decision).
        const promotedTermiteUnits = (remaining || [])
          .filter(isPromotableTermiteLine)
          .map(buildPromotedTermiteUnit);
        // Mosquito promotion (codex r16 P1): a recurring mosquito line beside
        // a non-combining plan (pest + mosquito share no cadence route) sits
        // in `remaining` and — per the adjudicated 2026-06-12 semantic — was
        // never scheduled on the reservation path, even though the plan
        // bills it monthly. Same remedy shape as the termite/bond
        // promotions: a billed program must schedule. Monthly rides the
        // reserved visit's slot (same trip); seasonal anchors its own first
        // visit rolled into Feb–Oct — a reserved winter pest date must not
        // seed a winter mosquito treatment.
        const promotedMosquitoUnits = (remaining || [])
          .filter((line) => {
            if (RecurringAppointmentSeeder.serviceKeyFor(line) !== 'mosquito') return false;
            const lineName = line.name || line.serviceName || line.service_name || 'Mosquito';
            return !!converterFollowUpSeedingPattern(line, { service_type: lineName }, inferredFrequencyKey, acceptedPlanFrequency);
          })
          .map((line) => {
            const lineName = line.name || line.serviceName || line.service_name || 'Mosquito';
            const seasonal = converterFollowUpSeedingPattern(line, { service_type: lineName }, inferredFrequencyKey, acceptedPlanFrequency)
              === RecurringAppointmentSeeder.SEASONAL_FEB_OCT;
            return {
              // Normalized name ON the unit (codex r17 P1): the insert below
              // reads only unit.service.name, and a line carrying its label in
              // serviceName/service_name would insert a NULL service_type —
              // an error the per-unit catch swallows, completing an accept
              // that bills mosquito while scheduling nothing.
              service: { ...line, name: lineName },
              catalogServiceKey: seasonal ? 'mosquito_seasonal' : 'mosquito_monthly',
              seasonalMosquito: seasonal,
              noteKind: 'mosquito program',
            };
          });
        // Lawn/palm promotion (codex #3349 P1, owner rulings 2026-08-10/11):
        // with lawn and palm now in the seeding allowlist, a lawn or palm
        // line beside a non-combining reserved plan (e.g. quarterly pest +
        // 9-visit lawn) sits in `remaining` and — per the adjudicated
        // 2026-06-12 semantic — was never scheduled on the reservation
        // path, even though the accept bills the program. Same remedy
        // shape as the termite/bond and mosquito promotions above: a
        // billed program must schedule. The pattern gate reuses the
        // allowlist end-to-end, so a legacy line that would not seed does
        // not promote either (office scheduling keeps its semantics).
        // Catalog identities of the reserved rows (codex r20 P1): an
        // adopted appointment can carry a STALE label with the CORRECT
        // catalog id — estimate-public classifies adoption catalog-first —
        // so a label-only alreadyReserved check would promote a duplicate
        // parent + series beside it. Fail-soft: a failed lookup leaves the
        // map empty and the label check still applies.
        reservedServiceKeyById = new Map();
        try {
          const reservedIds = [...new Set((reservedRows || []).map((row) => row.service_id).filter(Boolean))];
          if (reservedIds.length) {
            const idRows = await database('services').whereIn('id', reservedIds).select('id', 'service_key');
            for (const idRow of idRows) reservedServiceKeyById.set(idRow.id, idRow.service_key);
          }
        } catch (idErr) {
          // One retry, then PROPAGATE (codex r27 P1): palm units match by
          // identity ONLY and catalog-first adoptions are invisible to
          // labels — an empty map after a transient failure would promote
          // a duplicate parent beside the reserved program row. Unknown
          // identity state fails the conversion instead.
          try {
            const retryIds = [...new Set((reservedRows || []).map((row) => row.service_id).filter(Boolean))];
            if (retryIds.length) {
              const retryRows = await database('services').whereIn('id', retryIds).select('id', 'service_key');
              for (const idRow of retryRows) reservedServiceKeyById.set(idRow.id, idRow.service_key);
            }
          } catch (retryErr) {
            logger.error(`[estimate-converter] reserved catalog-key prefetch failed twice: ${retryErr.message}`);
            // A bare database error would be swallowed by the fail-soft
            // comboErr catch below (it rethrows recognized codes only), so
            // the abort must carry one — same operational contract as the
            // palm refusals: 422, convert manually.
            const abort = new Error(
              'Catalog identities for the reserved rows could not be resolved (database lookup failed twice), so this acceptance cannot verify what is already scheduled — retry, or convert manually.'
            );
            abort.code = 'RESERVED_CATALOG_IDENTITY_UNKNOWN';
            abort.isOperational = true;
            abort.status = 422;
            abort.statusCode = 422;
            throw abort;
          }
        }
        // The rewrite pairing is computed HERE, before the unit loop, so
        // suppression can read each reserved row's POST-rewrite identity
        // (audit P0): an adopted row still identified as a retired
        // combined key (pest_termite_bait_quarterly) that the kept
        // bait+bond route will rewrite covers bait+bond AFTER the rewrite
        // — not pest — so the pest promotion must not be suppressed by the
        // pre-rewrite combined identity. Under the gate the pairing uses
        // the same identity-aware classification as the zero-match
        // promotion; pre-gate keeps label-only reservedRowComboRewrites.
        const comboRewritePairs = separateReservedPrograms
          ? (combos || []).flatMap((combo) => {
            const matching = identityAwareComboMatches(reservedRows, combo, reservedServiceKeyById);
            return matching.length === 1 ? [{ row: matching[0], combo }] : [];
          })
          : reservedRowComboRewrites(reservedRows, combos);
        const pendingRewriteKeyByRowId = new Map(
          comboRewritePairs.map(({ row, combo }) => [row.id, combo.route.catalogServiceKey]),
        );
        // Unmatched COMBOS promote alongside the reserved visit under
        // GATE_SEPARATE_COMBO_VISITS (audit P0): with the pest+bait route
        // retired, a PEST-owned reservation leaves the (kept) bait+bond
        // combo with no reserved row to rewrite — pre-gate, the pest+bait
        // combine consumed the bait and the reserved pest row was rewritten
        // to the combined service, which covered it. Zero-match only: a
        // both-halves-reserved combo is already covered by its two reserved
        // rows (reservedRowComboRewrites' exactly-one-match contract), and
        // a one-match combo rewrites the reserved row below as always.
        const promotedComboUnits = !separateReservedPrograms ? [] : (combos || [])
          .filter((combo) => identityAwareComboMatches(reservedRows, combo, reservedServiceKeyById).length === 0)
          .map((combo) => ({
            service: combo.service,
            catalogServiceKey: combo.route.catalogServiceKey,
            noteKind: 'combined program',
            // The synthetic combined line has no money fields; the split
            // prices the two accepted lines it performs.
            pricingLines: combo.combinedFrom,
          }));
        // Pest promotes ONLY under GATE_SEPARATE_COMBO_VISITS and only in
        // the retired pest+bait pair shape (a standalone bait unit exists):
        // when the reservation is owned by the BAIT line, alreadyReserved
        // suppresses the bait insert and nothing else would schedule the
        // billed pest program (audit P0). A pest-owned reservation dedups
        // via alreadyReserved exactly like every other promotion.
        const retiredPestPairPresent = separateReservedPrograms
          && ((reservedStandalone || []).some((unit) => unit.catalogServiceKey === 'termite_bait')
            || (combos || []).some((combo) => combo.route.primaryKey === 'termite_bait'));
        const separatePestPromotion = opts.separateFirstVisitServices === true || opts.singleFirstVisitBilling === true;
        const promotedRetiredPestUnits = !retiredPestPairPresent && !combinedCapacity && !separatePestPromotion ? [] : (remaining || [])
          .filter((line) => {
            if (String(recurringServiceKey(line) || '') !== 'pest_control') return false;
            const lineName = line.name || line.serviceName || line.service_name || 'Pest Control';
            return !!converterFollowUpSeedingPattern(line, { service_type: lineName }, inferredFrequencyKey, acceptedPlanFrequency);
          })
          .map((line) => {
            const lineName = line.name || line.serviceName || line.service_name || 'Pest Control';
            const pattern = converterFollowUpSeedingPattern(line, { service_type: lineName }, inferredFrequencyKey, acceptedPlanFrequency);
            return {
              service: { ...line, name: lineName, frequency: pattern },
              catalogServiceKey: PEST_CADENCE_CATALOG_KEYS[pattern] || null,
              noteKind: 'pest program',
            };
          });
        // Tree & Shrub promotes ONLY under GATE_SEPARATE_COMBO_VISITS
        // (codex P0 on the route retirement): with the lawn+T&S combined
        // route retired, a reserved lawn accept leaves the sold T&S line in
        // `remaining` — billed but never scheduled without a promotion. The
        // same pattern gate applies, so a legacy line that would not seed
        // does not promote either.
        const promotableFamilies = ['lawn_care', 'palm_injection',
          ...(separateReservedPrograms ? ['tree_shrub'] : [])];
        const promotedLawnPalmUnits = (remaining || [])
          .filter((line) => {
            const fam = seedingFamilyKey(line);
            if (!promotableFamilies.includes(fam)) return false;
            if (fam === 'tree_shrub' && !combinedCapacity) {
              // Only the retired lawn+T&S PAIR promotes (audit P1): an
              // unrelated pest+T&S estimate never used the retired route,
              // and its T&S line keeps the adjudicated office-scheduled
              // semantic. Parity with the route's requireVisitsMatch —
              // both halves carry explicit, EQUAL visits.
              // Conflicted/invalid count aliases decline exactly as the
              // retired combined route did — those legacy rows stay
              // office-scheduled (audit P0).
              if (visitCountFieldsConflict(line) || visitCountFieldsInvalid(line)) return false;
              const tsVisits = visitsPerYearForRecurringService(line);
              const lawnMatch = !!tsVisits && (remaining || []).some(
                (other) => seedingFamilyKey(other) === 'lawn_care'
                  && visitsPerYearForRecurringService(other) === tsVisits,
              );
              if (!lawnMatch) return false;
            }
            const lineName = line.name || line.serviceName || line.service_name
              || (fam === 'lawn_care' ? 'Lawn Care' : fam === 'tree_shrub' ? 'Tree & Shrub' : 'Palm Injection');
            return !!converterFollowUpSeedingPattern(line, { service_type: lineName }, inferredFrequencyKey, acceptedPlanFrequency);
          })
          .map((line) => {
            const fam = seedingFamilyKey(line);
            const lineName = line.name || line.serviceName || line.service_name
              || (fam === 'lawn_care' ? 'Lawn Care' : fam === 'tree_shrub' ? 'Tree & Shrub' : 'Palm Injection');
            const pattern = converterFollowUpSeedingPattern(line, { service_type: lineName }, inferredFrequencyKey, acceptedPlanFrequency);
            return {
              // Normalized name ON the unit (same rule as the mosquito
              // promotion): the insert below reads only unit.service.name.
              // The computed pattern rides frequency too (codex r3 P2): a
              // builder palm line has none, and the note builder below
              // would fall back to "Frequency: recurring" on every child
              // while the series actually seeds semiannual.
              service: { ...line, name: lineName, frequency: line.frequency || pattern },
              catalogServiceKey: (fam === 'palm_injection' && isPalmInjectionFamily(line))
                ? 'palm_injection_semiannual'
                : fam === 'palm_injection' ? null
                  : fam === 'tree_shrub' ? (TREE_SHRUB_CADENCE_CATALOG_KEYS[pattern] || null)
                    : (LAWN_CADENCE_CATALOG_KEYS[pattern] || null),
              noteKind: fam === 'palm_injection' ? 'palm injection program'
                : fam === 'tree_shrub' ? 'tree & shrub program' : 'lawn program',
            };
          });
        const unitAlreadyReserved = (unit) => {
          // A reserved row already covering this program means nothing to
          // add — matched by LABEL or by CATALOG IDENTITY (id-resolved key
          // or snapshot), codex r20 P1.
          const unitKey = recurringServiceKey({ name: unit.service.name });
          // For PALM units the label clause is unsafe (codex r21 pre-push
          // P0): recurringServiceKey collapses one-time injection,
          // nutritional, and semiannual labels into one key, so a reserved
          // one-time/nutritional palm visit would suppress the sold
          // recurring series (billed but unscheduled). Palm promotions
          // match by CATALOG IDENTITY only; every other family keeps
          // label-or-identity.
          const unitIsPalmInjection = unit.catalogServiceKey === 'palm_injection_semiannual';
          return reservedRows.some((row) => {
            // POST-rewrite identity under the gate: a row the rider route
            // is about to rewrite covers what it will BECOME (audit P0).
            const reservedKey = (separateReservedPrograms
              && pendingRewriteKeyByRowId.get(row.id))
              || reservedServiceKeyById.get(row.service_id)
              || String(row.service_key_snapshot || '')
              || null;
            // A reserved/adopted row still carrying a RETIRED combined
            // identity (pest_termite_bait_quarterly / lawn_tree_shrub_combo)
            // covers BOTH constituents (audit P0): the gate disables the
            // combo rewrite, but the adopted legacy row will perform the
            // companion work at completion — inserting a standalone bait or
            // T&S series beside it would double-schedule. Family overlap is
            // gate-scoped; pre-gate identity stays exact-key.
            // ONLY the two retired combined identities cover both
            // constituent families (audit P0): an ordinary stale
            // cadence-specific identity (pest_general_monthly on a
            // quarterly accept) must not suppress the correctly-cadenced
            // promoted unit — those rows need exact identity or a relink.
            const retiredComboCover = separateReservedPrograms
              && !!unit.catalogServiceKey && !!reservedKey
              && RETIRED_COMBINED_CATALOG_KEYS.has(reservedKey)
              && comboRouteFamiliesFromCatalogKey(reservedKey)
                .some((famKey) => comboRouteFamiliesFromCatalogKey(unit.catalogServiceKey).includes(famKey));
            const identityMatch = !!unit.catalogServiceKey
              && (reservedKey === unit.catalogServiceKey || retiredComboCover);
            if (unitIsPalmInjection) {
              // The reserved PROGRAM row can still carry the ONE-TIME palm
              // identity — commitReservation resolves engine keys to the
              // one-time catalog row (the semiannual row has no engine_keys
              // entry) and adoption preserves stale ids — or a bare
              // injection label pre-relink (codex r22 P1). The reserved
              // seeding branch relinks it to the semiannual identity, so it
              // IS the program's first visit; promoting beside it would put
              // two first visits in the same slot. Nutritional labels stay
              // excluded (isPalmInjectionFamily). EXCEPT: with a
              // separately-sold one-time palm item (codex r23 P1), a
              // one-time-keyed reserved row is THAT item's visit — only the
              // exact semiannual identity suppresses the promotion then.
              // With a one-time item sold, ANY non-semiannual palm shape
              // (one-time key OR name-only label — legacy adoptions can
              // carry neither id nor snapshot, codex r24 P0) may be that
              // item's visit: only the exact semiannual identity
              // suppresses the promotion.
              if (estimateHasOneTimePalmItem) return identityMatch;
              return identityMatch
                || reservedKey === 'palm_injection'
                || isPalmInjectionFamily({}, { service_type: row.service_type });
            }
            // Catalog-first under GATE_SEPARATE_COMBO_VISITS (audit P0): a
            // row WITH durable identity IS what its identity says — its
            // possibly-stale label must not ALSO suppress a different
            // program (an adopted bait-identified row labeled pest would
            // otherwise suppress the bait unit by identity AND the pest
            // promotion by label, stranding the sold pest program; same
            // for lawn/T&S). The label stays the fallback for
            // identity-less legacy rows; pre-gate keeps the r20
            // label-or-identity contract byte-for-byte.
            const coveredByIdentity = matchesReservedOrUpgradeable(
              identityMatch, reservedKey, unit.catalogServiceKey,
            );
            if (separateReservedPrograms && reservedKey) {
              return coveredByIdentity;
            }
            return coveredByIdentity || recurringServiceKey({ name: row.service_type }) === unitKey;
          });
        };
        const promotedUnits = [...(reservedStandalone || []), ...promotedComboUnits, ...promotedTermiteUnits, ...promotedMosquitoUnits, ...promotedLawnPalmUnits, ...promotedRetiredPestUnits];
        // One reserved row with a stamped price: it stands for exactly one
        // accepted line — or, when the combined route is about to rewrite it,
        // for the pair it will perform (codex #3938 r2 P1) — and its price is
        // the route's same-day total. Split it back into per-line per-visit
        // amounts for the CHILDREN of every series seeded below.
        const reservedRewrite = reservedStart
          ? comboRewritePairs.find(({ row }) => row.id === reservedStart.id) || null
          : null;
        if (reservedStart && reservedRows.length === 1
          && comboRewritePairs.length === (reservedRewrite ? 1 : 0)
          && Number(reservedStart.estimated_price) > 0 && promotedUnits.length) {
          const { reservedKeyForSeed: splitKey, reservedIdentityFamily: splitFamily } = resolveReservedRowIdentity({
            reservedStart, reservedServiceKeyById, separateReservedPrograms,
          });
          const reservedLinesForSplit = reservedRewrite
            ? (reservedRewrite.combo.combinedFrom || [])
            : [guardCrossProgramSeedBinding(
              recurringServiceForScheduledRow(recurringServicesForConversion, reservedStart, splitFamily),
              reservedStart,
              splitKey,
            )].filter(Boolean);
          // The units that will insert below — the same verdict the loop
          // takes, so a promotion the reserved row already covers never
          // counts as a second line (codex #3938 r1 P1: a family heuristic
          // dropped the recurring palm program beside a reserved ONE-TIME
          // palm row). With a one-time palm item sold, a palm-family
          // reserved row may be THAT item's visit (the binding below
          // decides) — no split then.
          const splitUnits = (reservedLinesForSplit.length
            && !(estimateHasOneTimePalmItem
              && reservedLinesForSplit.some((line) => isPalmInjectionFamily(line, reservedStart))))
            ? promotedUnits.filter((unit) => !unitAlreadyReserved(unit))
            : [];
          const split = reservedAcceptPerVisitSplit({
            reservedPrice: reservedStart.estimated_price,
            reservedService: reservedLinesForSplit,
            promotedServices: splitUnits.map((unit) => unit.pricingLines || unit.pricingLine || unit.service),
            acceptedPlanFrequency,
            rowAmounts: Array.isArray(opts.firstApplicationRowAmounts) ? opts.firstApplicationRowAmounts : null,
          });
          if (split) {
            reservedPerVisitSplit = {
              reserved: split.reserved,
              byUnit: new Map(splitUnits.map((unit, index) => [unit, split.promoted[index]])),
            };
          }
        }
        const directUnitRowAmount = (unit) => {
          if (opts.singleFirstVisitBilling !== true || !Array.isArray(opts.firstApplicationRowAmounts)) return undefined;
          const unitKey = RecurringAppointmentSeeder.serviceKeyFor({
            service_key: unit?.catalogServiceKey || unit?.service?.serviceKey || unit?.service?.service,
            service_type: unit?.service?.name,
          });
          if (!unitKey) return undefined;
          const matches = opts.firstApplicationRowAmounts.filter((r) => (
            RecurringAppointmentSeeder.serviceKeyFor({ service: r?.service, service_type: r?.name }) === unitKey
          ));
          if (!matches.length) return undefined;
          let sum = 0;
          for (const r of matches) {
            const amt = Number(r?.amount);
            if (!Number.isFinite(amt) || amt < 0) return undefined;
            sum += amt;
          }
          return Math.round(sum * 100) / 100;
        };
        for (const unit of promotedUnits) {
          if (!reservedStart?.scheduled_date) break;
          if (unitAlreadyReserved(unit)) continue;
          try {
            // Copy the customer's picked slot onto the added row (Codex r2):
            // same trip, same window, same tech/zone — otherwise dispatch
            // sees an un-slotted job floating on that day. A SEASONAL
            // mosquito unit whose first visit rolled into Feb–Oct is a
            // different day, so it keeps only the zone and books unslotted
            // (office assigns the window when February routing exists).
            const unitDate = unit.seasonalMosquito
              ? await rolledSeasonalFirstDate(scheduledDateOnly(reservedStart.scheduled_date))
              : scheduledDateOnly(reservedStart.scheduled_date);
            // Hard same-date duplicate stop: never insert a promoted unit
            // whose program family already has a reserved row on unitDate
            // (distinct programs and explicitly-sold one-time+recurring palm
            // disambiguation still proceed).
            if (promotedUnitDuplicatesReservedOnDate({
              unit,
              unitDate,
              reservedRows,
              reservedServiceKeyById,
              pendingRewriteKeyByRowId,
              separateReservedPrograms,
              estimateHasOneTimePalmItem,
            })) {
              logger.warn(`[estimate-converter] skipped duplicate same-day promotion "${unit.service.name}" on ${unitDate} — already covered by reserved visit`);
              continue;
            }
            // A primary-only capacity hold certifies no companion work.
            // Keep those programs unassigned and without a promised window
            // until an independent scheduling writer certifies their route.
            const capacityReservation = reservedStart.reservation_policy_version === 2
              || require('./scheduling/policy').capacityEnabled();
            const sameTrip = unitDate === scheduledDateOnly(reservedStart.scheduled_date)
              && (!!combinedCapacity || !capacityReservation);
            // Row notes are customer-visible — a seasonal line's raw
            // every_6_weeks frequency must not leak into them.
            const unitFrequencyLabel = unit.seasonalMosquito
              ? 'seasonal (Feb–Oct)'
              : (unit.service.frequency || 'recurring');
            const standaloneRow = {
              customer_id: customerId,
              // Property identity must match the reserved start or the
              // same-trip rows can never group (visit-group join keys on
              // property_id; codex #3590 r4).
              ...(reservedStart.property_id ? { property_id: reservedStart.property_id } : {}),
              scheduled_date: unitDate,
              ...(sameTrip && reservedStart.window_start ? { window_start: reservedStart.window_start } : {}),
              ...(sameTrip && reservedStart.window_end ? { window_end: reservedStart.window_end } : {}),
              ...(sameTrip && reservedStart.technician_id ? { technician_id: reservedStart.technician_id } : {}),
              ...(reservedStart.zone ? { zone: reservedStart.zone } : {}),
              service_type: unit.service.name,
              status: 'pending',
              notes: `Auto-scheduled from estimate #${estimateId} (${unit.noteKind || 'standalone bait program'} alongside reserved visit). Frequency: ${unitFrequencyLabel}.`,
              source_estimate_id: estimateId,
            };
            const protectV2Member = combinedCapacity?.version === 2 && sameTrip;
            try {
              const catalogQuery = database('services').where({ service_key: unit.catalogServiceKey });
              // Table SHARE lock instead of FOR SHARE (scheduling/catalog-lock.js):
              // a row lock here deadlocks against the SHARE lock the same accept
              // transaction holds through commitReservation (codex #4369 r2).
              if (protectV2Member) await require('./scheduling/catalog-lock').lockCatalogIdentity(database);
              const catalogRow = await catalogQuery.first('id', 'name', 'default_duration_minutes', 'min_duration_minutes',
                  'max_duration_minutes', 'scheduling_duration_policy');
              if (catalogRow) {
                const protectedDuration = protectV2Member
                  ? assertV2CatalogAllowance(catalogRow,
                    v2CapacityMinutesForCatalog(combinedCapacity, unit.catalogServiceKey))
                  : null;
                standaloneRow.service_id = catalogRow.id;
                standaloneRow.service_type = Object.values(PEST_CADENCE_CATALOG_KEYS).includes(unit.catalogServiceKey)
                  ? (catalogRow.name || standaloneRow.service_type) : standaloneRow.service_type;
                unit.service.name = standaloneRow.service_type;
                if (catalogRow.default_duration_minutes && !identityOnlyCatalogKey(unit.catalogServiceKey)) {
                  const bigJobMinutes = firstPositiveNumber(unit.service.estimatedOnSiteMinutes);
                  const bigJobSlot = bigJobMinutes && bigJobMinutes > 60
                    ? require('./pricing-engine/service-duration').roundToNearestHour(bigJobMinutes)
                    : 0;
                  standaloneRow.estimated_duration_minutes = Math.max(
                    protectedDuration || serviceDurationMinutes(catalogRow),
                    bigJobSlot,
                    (protectV2Member || require('./scheduling/policy').capacityEnabled())
                      ? firstPositiveNumber(unit.service.estimatedDurationMinutes, unit.service.estimated_duration_minutes) || 0 : 0);
                }
              }
            } catch (lookupErr) {
              if (isCatalogCapacityError(lookupErr)) throw lookupErr;
              if (protectV2Member) throw require('./scheduling/arrival-route').capacityError('catalog_unavailable');
              logger.warn(`[estimate-converter] catalog lookup failed for ${unit.catalogServiceKey}: ${lookupErr.message}`);
              // Same abort as the auto-schedule path (codex r21 pre-push
              // P1): an errored palm lookup is unknown state, not a
              // knowable missing-row env.
              if (unit.catalogServiceKey === 'palm_injection_semiannual') {
                throw palmCatalogMissingError();
              }
            }
            // A MISSING catalog row aborts here too (codex r22 pre-push
            // P0) — same contract as the auto-schedule path above; the
            // promotion catch rethrows the code.
            if (!standaloneRow.service_id && unit.catalogServiceKey === 'palm_injection_semiannual') {
              throw palmCatalogMissingError();
            }
            // LIVE line map: a same-trip program whose line has its own technician does
            // not copy the reserved visit's hour or technician (a combined capacity
            // member keeps today's copy: its offer already needed one technician on
            // every line). Same day, no time: never one slot for two programs. The
            // note is customer-visible, so it says it in plain words.
            const separateCompanion = opts.singleFirstVisitBilling === true || opts.separateFirstVisitServices === true;
            const companionUnitPrice = directUnitRowAmount(unit) ?? reservedPerVisitSplit?.byUnit.get(unit);
            if (opts.singleFirstVisitBilling === true && !combinedCapacity && companionUnitPrice !== undefined) {
              standaloneRow.estimated_price = companionUnitPrice;
            }
            if (sameTrip && !combinedCapacity) {
              if (separateCompanion) {
                delete standaloneRow.window_start;
                delete standaloneRow.window_end;
                delete standaloneRow.technician_id;
                standaloneRow.notes = `${standaloneRow.notes} We will set the time for this program separately.`;
              } else {
                const quotedZip = estimate?.address ? (require('../utils/address-normalizer').parseRawAddress(estimate.address).zip || null) : null;
                const own = await require('./scheduling/promoted-unit-line').ownLineTechnicianForPromotedUnit(database, { row: standaloneRow, unit, unitDate, reservedStart, quotedZip });
                if (own) {
                  delete standaloneRow.window_start;
                  delete standaloneRow.window_end;
                  delete standaloneRow.technician_id;
                  if (own.technicianId) standaloneRow.technician_id = own.technicianId;
                  standaloneRow.notes = `${standaloneRow.notes} ${own.technicianId
                    ? 'This program has its own technician, so we will set its time separately.'
                    : 'We will set the time for this program separately.'}`;
                }
              }
            }
            // Promoted lawn/palm parents get the converter FAMILY duration
            // (codex r7 P2): the identity-only skip above correctly refuses
            // the lawn catalog's contradictory 45-minute default, but a
            // null parent duration makes scheduling/dispatch readers
            // disagree (30/45/window-span) while the seeded children get 60
            // via seedRecurringFollowUpsForParent. Fill-only — an explicit
            // duration already on the row wins.
            if (!standaloneRow.estimated_duration_minutes) {
              const familyDuration = durationMinutesForRecurringService(
                unit.service, null, { service_type: standaloneRow.service_type },
              );
              if (familyDuration) standaloneRow.estimated_duration_minutes = familyDuration;
            }
            // The promoted row's window reflects ITS OWN duration (codex
            // r20 P1): window_end was copied from the reserved visit, so a
            // 90-minute reserved block would read as 90 minutes of this
            // 60-minute job to overlap/dispatch consumers. Only overwrite
            // when the recompute parses — otherwise the copied end stands.
            if (standaloneRow.window_start && standaloneRow.window_end && standaloneRow.estimated_duration_minutes) {
              const recomputedEnd = windowEndFromStart(standaloneRow.window_start, standaloneRow.estimated_duration_minutes);
              if (recomputedEnd) standaloneRow.window_end = recomputedEnd;
            }
            if (combinedCapacity && sameTrip) {
              Object.assign(standaloneRow, VisitCapacity.windowForCapacityService(reservedStart, capacityMembers.length, unit.catalogServiceKey));
              standaloneRow.service_key_snapshot = unit.catalogServiceKey;
              if (combinedCapacity.version === 2) standaloneRow.reservation_policy_version = 2;
            }
            // Duplicate-series guard (P0): this standalone creator was the
            // third unguarded converter seeding path — a customer already
            // holding an active bait-station series would get a second
            // parent + quarterly series. Guard + insert + seed share one
            // locked transaction (runSeedingStep); a hit skips the WHOLE
            // unit (no orphan first visit) with the standard skip note.
            const outcome = await runSeedingStep(async (trx) => {
              const { matches, guardError } = await RecurringAppointmentSeeder.checkActiveSeriesLocked(trx, {
                customerId,
                serviceId: standaloneRow.service_id || null,
                serviceType: guardServiceTypeFor(standaloneRow.service_type),
                serviceAddressScope: seriesAddressScope,
              });
              if (guardError) logger.warn(`[estimate-converter] duplicate-series guard failed (scheduling proceeds): ${guardError.message}`);
              if (matches.length > 0) return { kept: matches[0] };
              // The same-trip parent inherits the reserved start's technician. If
              // that tech can no longer take work (offboarded / office-only since
              // the reserve), insert it unassigned; FOR SHARE on this trx so the
              // change cannot commit underneath. Insert line below is frozen by
              // the booking insert-site contract and stays untouched.
              // GATE_TECH_SHIFT_HOURS (D4): the accept judged the reserved visit's own block
              // (slot-reservation.js). This program copies that visit's hour and technician and
              // runs for its own length (its window end, set above), so it can end after that
              // technician's shift (a copied time the check cannot read exactly, one with seconds,
              // is a block no shift holds, as for the movers: shiftBlockMinutes). A shift that
              // does not hold its block never assigns: the
              // program is inserted unassigned at the same hour, for the office to place, as
              // for a technician who cannot take work. The read has its own savepoint: a failed
              // read must not abort this transaction and lose the program, and hours that cannot
              // be read never assign. Gate off: nothing runs (no savepoint, no read). A combined
              // visit's member is not judged here: the accept judged the whole block, and a
              // member without the anchor's technician refuses the accept (assertCapacityServices).
              if (standaloneRow.technician_id) {
                const parentTech = await trx('technicians').where({ id: standaloneRow.technician_id }).forShare()
                  .first('id', 'employment_status', 'field_dispatchable');
                if (!isAssignable(parentTech)) {
                  logger.warn(`[estimate-converter] technician ${standaloneRow.technician_id} is not assignable; inserting standalone parent unassigned`);
                  delete standaloneRow.technician_id;
                } else if (!combinedCapacity && require('../config/feature-gates').techShiftHoursLive?.() && await trx.transaction((shiftSp) => require('./technician-eligibility')
                  .shiftExcluding(shiftSp, standaloneRow.technician_id, unitDate, require('./scheduling/window-rules').shiftBlockMinutes(standaloneRow)))
                  .catch((shiftErr) => {
                    logger.warn(`[estimate-converter] shift hours read failed for technician ${standaloneRow.technician_id}: ${shiftErr.message}`);
                    return true;
                  })) {
                  logger.warn(`[estimate-converter] technician ${standaloneRow.technician_id} is outside the shift for this program on ${unitDate}, or its hours are unread; inserting standalone parent unassigned`);
                  delete standaloneRow.technician_id;
                }
              }
              const inserted = await trx('scheduled_services').insert(standaloneRow).returning('*');
              const parentRow = Array.isArray(inserted) && typeof inserted[0] === 'object'
                ? inserted[0]
                : { ...standaloneRow, id: Array.isArray(inserted) ? inserted[0] : inserted };
              // Route check on saves: the same-trip parent copies the
              // reserved start's technician and window and was never numbered;
              // number it here, inside `trx` (always a transaction). Arrival-window
              // routing off: touches nothing. Never throws.
              if (sameTrip) await require('./scheduling/staff-save-route-check').placeAcceptedVisit(trx, { visit: parentRow });
              // Tech-facing "new visit" card (tech-visit-notifications.js,
              // codex r9 P1): this promoted same-trip parent inherits the
              // reserved start's technician and is inserted directly — no
              // assignment write follows, and the reserved row's own
              // graduation card names only itself. Rides `trx` so it waits
              // for the enclosing commit; gate-dark, never awaited. Its
              // seeded children stay silent (series fan-out, by design).
              if (parentRow.technician_id) {
                void fx.run({ type: 'tech_notification', target: 'visit_assigned' }, () => require('./tech-visit-notifications').notifyTechVisitChange({
                  visitId: parentRow.id, kind: 'assigned', technicianId: parentRow.technician_id, actorId: 'customer_estimate_accept',
                  snapshot: { date: parentRow.scheduled_date, windowStart: parentRow.window_start || null, windowEnd: parentRow.window_end || null },
                  trx,
                }));
              }
              // Held-slot acceptance is a booking too (Codex #3178 r3 P1)
              // — the auto-schedule path below is not the only way an
              // accepted estimate becomes an appointment.
              try {
                await require('./inspection-credit').markBookingForInspectionCredit(trx, {
                  customerId: standaloneRow.customer_id,
                  scheduledServiceId: parentRow.id,
                  source: 'estimate_accept',
                });
              } catch { /* never blocks a conversion */ }
              let seedResult = null;
              try {
                seedResult = await seedRecurringFollowUpsForParent(trx, parentRow, unit.service, {
                  fallbackFrequency: unit.service.frequency,
                  acceptedPlanFrequency,
                  registerReminders: registerSeededRowsInline,
                  // The promoted parent is deliberately unpriced (the reserved
                  // row's first-application invoice covers the shared trip);
                  // its follow-ups bill this line's own per-visit amount.
                  estimatedPrice: companionUnitPrice,
                  annualPrepay: billingTerm === 'prepay_annual',
                });
              } catch (seedErr) {
                if (combinedCapacity) throw seedErr;
                logger.error(`[estimate-converter] standalone bait follow-up seeding failed for estimate ${estimateId}: ${seedErr.message}`);
              }
              return { parentRow, seedResult };
            });
            if (outcome.kept) {
              logger.warn(`[estimate-converter] Estimate ${estimateId}: existing active recurring series kept for "${unit.service.name}" (series ${outcome.kept.id}) — skipped scheduling a duplicate standalone series`);
              try {
                await database('activity_log').insert({
                  customer_id: customerId,
                  action: 'recurring_series_skipped',
                  description: `Estimate #${estimateId}: existing recurring series kept (${outcome.kept.service_type}, series #${outcome.kept.id}${outcome.kept.next_upcoming_date ? `, next visit ${outcome.kept.next_upcoming_date}` : ''}) — no duplicate ${unit.service.name} series was scheduled. Review the existing series against the new agreement.`,
                  metadata: JSON.stringify({ estimateId, existingParentId: outcome.kept.id, skippedService: unit.service.name }),
                });
              } catch (noteErr) {
                logger.warn(`[estimate-converter] duplicate-series skip note failed: ${noteErr.message}`);
              }
              continue;
            }
            const { parentRow, seedResult } = outcome;
            recordEstimateLinePick(database, parentRow);
            if (combinedCapacity && sameTrip) capacityMembers.push(parentRow);
            // Same-day promoted sibling: this is exactly the membership
            // the combined first-application invoice's stamp should cover
            // (Codex round-12 P2) — the id is collected here, at the
            // moment of promotion, rather than reconstructed later by date.
            // Codex r20 P1: the combined first-application invoice's amount is
            // sameDayVisitTotalForPricingFrequency — the SUM of every covered
            // program's first application, with no knowledge of dates — so a
            // promoted companion the converter lands on a different day (a
            // seasonal roll, a unit outside the capacity reservation) is
            // still billed by that invoice. Every promoted parent is a
            // member; the stamper itself re-verifies each is top-level,
            // recurring and unpriced (a priced unit bills itself and is not
            // covered). A designed off-date member raises one advisory
            // divergence alert the office dismisses once.
            if (parentRow?.id && opts.singleFirstVisitBilling !== true) combinedInvoiceMemberIds.push(parentRow.id);
            scheduledCount += 1;
            // The reserved row's reminders were registered by the public
            // accept route; this added row needs its own (Codex r2) —
            // same fail-soft registration the seeded follow-ups use.
            // Post-commit relative to the seeding transaction above: the
            // reminder writer must only ever see a committed visit row.
            if (!deferFollowUpReminderRegistration && parentRow.id && standaloneRow.window_start) {
              await registerSeededFollowUpReminders([parentRow], customerId);
            } else if (deferFollowUpReminderRegistration && parentRow.id) {
              deferredFollowUpReminderRows.push(parentRow);
            }
            if (seedResult) {
              if (deferFollowUpReminderRegistration && Array.isArray(seedResult.insertedRows)) {
                deferredFollowUpReminderRows.push(...seedResult.insertedRows);
              } else if (seedsInOwnTransaction) {
                await registerSeededFollowUpReminders(seedResult.insertedRows, customerId);
              }
              scheduledCount += seedResult.insertedCount || 0;
            }
            logger.info(`[estimate-converter] standalone "${unit.service.name}" scheduled alongside reserved accept for estimate ${estimateId}`);
          } catch (standaloneErr) {
            // The palm identity abort must surface (codex r22 pre-push P0)
            // — swallowing it would complete acceptance/billing without
            // scheduling the sold palm program, exactly what the throw
            // exists to prevent (same contract as the follow-up catch).
            if (combinedCapacity) throw standaloneErr;
            if (standaloneErr.code === 'PALM_RECURRING_CATALOG_MISSING'
              || standaloneErr.code === 'PALM_RECURRING_LINE_INVALID') throw standaloneErr;
            logger.error(`[estimate-converter] standalone bait scheduling failed for estimate ${estimateId}: ${standaloneErr.message}`);
          }
        }
        // (comboRewritePairs computed above the unit loop — see the
        // post-rewrite-coverage note there.)
        for (const { row, combo } of comboRewritePairs) {
          // Identity contract lives in combinedRewriteUpdate (pre-push P1:
          // a missing row / failed lookup CLEARS the standalone identity).
          let catalogRow = null;
          let protectedDuration = null;
          const protectV2Rewrite = row.reservation_policy_version === 2 && capacitySnapshot?.version !== 1;
          try {
            const catalogQuery = database('services').where({ service_key: combo.route.catalogServiceKey });
            // Table SHARE lock instead of FOR SHARE (scheduling/catalog-lock.js):
            // a row lock here deadlocks against the SHARE lock the same accept
            // transaction holds through commitReservation (codex #4369 r2).
            if (protectV2Rewrite) await require('./scheduling/catalog-lock').lockCatalogIdentity(database);
            catalogRow = await catalogQuery.first('id', 'default_duration_minutes', 'min_duration_minutes',
                'max_duration_minutes', 'scheduling_duration_policy');
            if (protectV2Rewrite) {
              protectedDuration = assertV2CatalogAllowance(catalogRow,
                combinedCapacity?.version === 2
                  ? v2CapacityMinutesForCatalog(combinedCapacity, combo.route.catalogServiceKey)
                  : row.estimated_duration_minutes);
            }
          } catch (lookupErr) {
            if (isCatalogCapacityError(lookupErr)) throw lookupErr;
            if (protectV2Rewrite) throw require('./scheduling/arrival-route').capacityError('catalog_unavailable');
            logger.warn(`[estimate-converter] combined catalog lookup failed for ${combo.route.catalogServiceKey}: ${lookupErr.message}`);
          }
          const update = combinedRewriteUpdate(combo, catalogRow, protectedDuration);
          if (update.estimated_duration_minutes) {
            combo.service.estimatedDurationMinutes = update.estimated_duration_minutes;
          }
          await database('scheduled_services').where({ id: row.id }).update(update);
          // The public accept route registers the 72h/24h reminder BEFORE
          // convertEstimate runs and appointment_reminders persists its own
          // service_type — relabel it too or the reminder texts the
          // standalone name (pre-push P1). Fail-soft: a reminder row may
          // legitimately not exist yet.
          try {
            await database('appointment_reminders')
              .where({ scheduled_service_id: row.id })
              .update({ service_type: combo.route.name, updated_at: new Date() });
          } catch (reminderErr) {
            logger.warn(`[estimate-converter] reminder relabel failed for reserved row ${row.id}: ${reminderErr.message}`);
          }
          // Mirror EVERY rewritten field onto the in-memory row —
          // follow-up seeding copies service_id and duration from the
          // parent OBJECT, not the DB (pre-push P1). reservedStart is the
          // same object reference when ids match.
          row.service_type = combo.route.name;
          // Mirror includes the CLEARED identity on the failure path —
          // follow-up seeding copies these from the parent object.
          row.service_id = update.service_id;
          row.service_key_snapshot = update.service_key_snapshot;
          if (update.estimated_duration_minutes) row.estimated_duration_minutes = update.estimated_duration_minutes;
          if (reservedStart && row.id === reservedStart.id) {
            reservedSeedSvc = combo.service;
          }
          logger.info(`[estimate-converter] reserved row ${row.id} combined → "${combo.route.name}" (picked slot preserved)`);
        }
      } catch (comboErr) {
        // Palm identity aborts must reach the caller (codex r24 pre-push
        // P0): this fail-soft catch would otherwise complete
        // acceptance/billing without the sold palm series.
        if (combinedCapacity) throw comboErr;
        if (isCatalogCapacityError(comboErr)) throw comboErr;
        if (comboErr.code === 'PALM_RECURRING_CATALOG_MISSING'
          || comboErr.code === 'PALM_RECURRING_LINE_INVALID'
          || comboErr.code === 'RESERVED_CATALOG_IDENTITY_UNKNOWN') throw comboErr;
        logger.warn(`[estimate-converter] combined routing on reserved rows failed: ${comboErr.message}`);
      }

      if (combinedCapacity) {
        VisitCapacity.assertCapacityServices(reservedStart, capacityMembers);
        const allocation = {
          ...VisitCapacity.windowForCapacityService(reservedStart, 0, reservedStart.service_key_snapshot),
          reservation_service_mix: {
            ...combinedCapacity,
            scheduledDate: scheduledDateOnly(reservedStart.scheduled_date),
            // Two stop groups (owner ruling 2026-10-05): each group has its own
            // arrival hour, so a stopGroups hold stamps no arrivalWindowStart and
            // each member's own window_start is its arrival. A hold stamped
            // before the change keeps its shared arrival and member order.
            ...(combinedCapacity.stopGroups === true ? {}
              : { arrivalWindowStart: String(reservedStart.window_start).slice(0, 5) }),
            allocatedServiceIds: VisitCapacity.orderMembersByStopGroup(reservedStart, capacityMembers, combinedCapacity)
              .map((row) => row.id),
          },
        };
        await database('scheduled_services').whereIn('id', allocation.reservation_service_mix.allocatedServiceIds)
          .update({ reservation_service_mix: allocation.reservation_service_mix,
            ...(combinedCapacity.version === 2 ? { reservation_policy_version: 2 } : {}) });
        await database('scheduled_services').where({ id: reservedStart.id }).update(
          VisitCapacity.windowForCapacityService(reservedStart, 0, reservedStart.service_key_snapshot),
        );
        if (combinedCapacity.version === 2) await require('./scheduling/arrival-route').persistCapacityAllocation(
          database, reservedStart, allocation.reservation_service_mix.allocatedServiceIds);
        Object.assign(reservedStart, allocation);
      }

      if (reservedStart) {
        // Codex r8 P1 (last hole in the class): the slot list and reserve
        // are season-filtered for seasonal selections, but the reservation
        // is not re-validated when the FREQUENCY changes after reserving —
        // a slot held under monthly12 (winter dates legitimately offered)
        // then accepted as seasonal9 would seed the series from a Nov–Jan
        // parent, counting a prohibited winter visit toward the nine.
        // Refuse and roll the accept back; the customer re-picks a date
        // (the hold expires on its own). Office/admin bookings never come
        // through the reservation path. OUTSIDE the seeding try below — its
        // catch is deliberately fail-soft (log and keep the acceptance),
        // which would swallow this refusal and complete the accept anyway
        // (pre-push P0 r9).
        // Catalog-first binding under the gate (audit P0): an adopted row
        // whose durable identity names exactly one route family seeds from
        // THAT family's line, not its stale label — a pest-identified row
        // labeled bait would otherwise bind the bait line, termite seeding
        // declines, and the sold pest series stops after one visit.
        const { reservedKeyForSeed, reservedIdentityFamily } = resolveReservedRowIdentity({
          reservedStart,
          reservedServiceKeyById,
          separateReservedPrograms,
        });
        let reservedGuardSvc = guardCrossProgramSeedBinding(
          reservedSeedSvc
            || recurringServiceForScheduledRow(recurringServicesForConversion, reservedStart, reservedIdentityFamily),
          reservedStart,
          reservedKeyForSeed,
        );
        // With a separately-sold one-time palm item, a one-time-keyed
        // reserved row is the ONE-TIME item's visit (codex r23 P1) — the
        // recurring palm line must not bind to it (no relink, no seeding
        // onto it); the promotion above creates the program's own parent.
        // Fail-soft: an errored lookup keeps the binding (prior behavior).
        if (estimateHasOneTimePalmItem
          && reservedGuardSvc && isPalmInjectionFamily(reservedGuardSvc, reservedStart)) {
          try {
            const reservedRowKey = reservedStart.service_id
              ? (await database('services').where({ id: reservedStart.service_id }).first('service_key'))?.service_key
              : (String(reservedStart.service_key_snapshot || '') || null);
            // Name-only rows (no id, no snapshot — legacy adoption) are
            // just as ambiguous as one-time-keyed rows (codex r24 P0):
            // only the exact semiannual identity keeps the binding.
            if (reservedRowKey !== 'palm_injection_semiannual') reservedGuardSvc = null;
          } catch (bindErr) {
            logger.warn(`[estimate-converter] reserved palm binding check failed (binding kept): ${bindErr.message}`);
          }
        }
        const reservedSeedingPattern = converterFollowUpSeedingPattern(
          reservedGuardSvc || {}, reservedStart, inferredFrequencyKey, acceptedPlanFrequency,
        );
        if (reservedSeedingPattern === RecurringAppointmentSeeder.SEASONAL_FEB_OCT) {
          const reservedMonth = Number(String(scheduledDateOnly(reservedStart.scheduled_date) || '').slice(5, 7));
          if (reservedMonth < 2 || reservedMonth > 10) {
            const err = new Error('This seasonal program runs February through October — pick an in-season visit date to finish accepting.');
            err.code = 'SEASONAL_RESERVATION_OFF_SEASON';
            err.isOperational = true;
            err.status = 409;
            err.statusCode = 409;
            throw err;
          }
        }
        // A reserved PALM accept whose line carries recurring EVIDENCE but
        // resolved NO seeding pattern (contradictory/conflicting/invalid
        // data — declined by design) must not complete (codex r18 pre-push
        // P0): the `if (reservedSeedingPattern)` block below would be
        // skipped entirely, leaving the reserved parent name-only or on a
        // stale one-time id to complete with one-time billing posture.
        // Same refusal contract as the off-season check above — OUTSIDE
        // the fail-soft seeding try, so the acceptance rolls back.
        if (!reservedSeedingPattern
          && isPalmInjectionFamily(reservedGuardSvc || {}, reservedStart)
          && palmRecurringEvidence(reservedGuardSvc || {}, reservedStart)) {
          throw palmRecurringLineInvalidError();
        }
        try {
          const seedSvc = reservedGuardSvc;
          // Duplicate-series guard on the RESERVED-slot path (P0): this
          // branch — the common public-accept path — seeded with NO guard,
          // so a customer already holding an active series of the family
          // still got a second one minted here. Same skip-with-note behavior
          // as the auto-schedule guard below; the reserved row itself (the
          // visit the customer picked and committed) is excluded from
          // matching and is always kept — only the follow-up series is
          // skipped. Gated on the seeding pattern so accepts that would
          // never seed a series don't take the lock or write skip notes.
          // Guard re-check + seeding share one locked transaction
          // (runSeedingStep) so concurrent creators serialize.
          if (reservedSeedingPattern) {
            const outcome = await runSeedingStep(async (trx) => {
              // Reserved lawn/palm parents carry no service_id (the
              // reservation resolver stamps only engine-keyed ONE-TIME
              // rows) — or a STALE one: an ADOPTED existing appointment
              // can already carry the one-time palm_injection id, which
              // estimate-public intentionally preserves on adoption, and
              // every seeded child copies the parent's id (pre-push P0).
              // Relink to the cadence-specific catalog row BEFORE seeding
              // whenever the parent's id differs from it — for palm this
              // is what routes completion to the recurring typed profile
              // instead of the one-time posture (codex #3349 r2 P1).
              // Fail-open: an absent row (env not yet migrated) keeps
              // today's behavior, id included.
              await relinkReservedParentCatalog(trx, {
                reservedStart,
                seedSvc,
                reservedSeedingPattern,
                reservedKeyForSeed,
                capacitySnapshot,
              });
              const { matches, guardError } = await RecurringAppointmentSeeder.checkActiveSeriesLocked(trx, {
                customerId,
                serviceId: reservedStart.service_id || null,
                serviceType: canonicalGuardServiceTypeForReservedRow({
                  seedSvc, reservedRow: reservedStart, resolvedFamily: reservedIdentityFamily,
                }),
                excludeParentId: reservedStart.id,
                serviceAddressScope: seriesAddressScope,
              });
              if (guardError) logger.warn(`[estimate-converter] duplicate-series guard failed (scheduling proceeds): ${guardError.message}`);
              if (matches.length > 0) return { kept: matches[0] };
              const seedResult = await seedRecurringFollowUpsForParent(trx, reservedStart, seedSvc, {
                fallbackFrequency: inferredFrequencyKey,
                acceptedPlanFrequency,
                registerReminders: registerSeededRowsInline,
                // The reserved row keeps the same-day total it was accepted
                // and invoiced at; its follow-ups bill only this line.
                estimatedPrice: reservedPerVisitSplit?.reserved,
                annualPrepay: billingTerm === 'prepay_annual',
                childNotes: adoptedChildNotesForEstimate(opts, reservedStart, estimateId),
              });
              return { seedResult };
            });
            if (outcome.kept) {
              logger.warn(`[estimate-converter] Estimate ${estimateId}: existing active recurring series kept for "${reservedStart.service_type}" (series ${outcome.kept.id}) — reserved visit ${reservedStart.id} kept, duplicate follow-up series skipped`);
              try {
                await database('activity_log').insert({
                  customer_id: customerId,
                  action: 'recurring_series_skipped',
                  description: `Estimate #${estimateId}: existing recurring series kept (${outcome.kept.service_type}, series #${outcome.kept.id}${outcome.kept.next_upcoming_date ? `, next visit ${outcome.kept.next_upcoming_date}` : ''}) — the reserved visit stays, but no duplicate ${reservedStart.service_type} follow-up series was seeded. Review the existing series against the new agreement.`,
                  metadata: JSON.stringify({ estimateId, existingParentId: outcome.kept.id, skippedService: reservedStart.service_type, reservedServiceId: reservedStart.id }),
                });
              } catch (noteErr) {
                logger.warn(`[estimate-converter] duplicate-series skip note failed: ${noteErr.message}`);
              }
            } else {
              const seedResult = outcome.seedResult;
              if (deferFollowUpReminderRegistration && Array.isArray(seedResult.insertedRows)) {
                deferredFollowUpReminderRows.push(...seedResult.insertedRows);
              } else if (seedsInOwnTransaction) {
                await registerSeededFollowUpReminders(seedResult.insertedRows, customerId);
              }
              scheduledCount += seedResult.insertedCount || 0;
            }
          }
        } catch (seedErr) {
          if (combinedCapacity) throw seedErr;
          if (isCatalogCapacityError(seedErr)) throw seedErr;
          // The palm identity abort must surface — swallowing it would
          // complete the acceptance around the very rollback it exists to
          // force (codex r17 pre-push P0).
          if (seedErr.code === 'PALM_RECURRING_CATALOG_MISSING') throw seedErr;
          logger.error(`[estimate-converter] Failed to seed recurring follow-ups for estimate ${estimateId}: ${seedErr.message}`);
        }
        scheduledCount += await relinkAndSeedSecondaryReservedRows({
          reservedRows, reservedStart, recurringServicesForConversion, reservedServiceKeyById,
          separateReservedPrograms, inferredFrequencyKey, acceptedPlanFrequency, customerId,
          seriesAddressScope, runSeedingStep, registerSeededRowsInline, deferFollowUpReminderRegistration,
          deferredFollowUpReminderRows, seedsInOwnTransaction, billingTerm, estimateId, opts,
        });
      }
    } else if (skipAutoSchedule) {
      logger.info(
        `[estimate-converter] Skipping auto-schedule for estimate ${estimateId} — ` +
        `skipAutoSchedule=true (manual Mark Won)`,
      );
      // Prepay-on-book: the caller booked the first visit itself — align the
      // annual-prepay renewal term to that booked date (else it defaults to
      // today in createTermForAnnualPrepay).
      if (annualPrepayTermStart) termStartDate = annualPrepayTermStart;
    } else {
      const firstVisitServiceKey = multiTechTextTimesLive() ? funnelKeyForEstimate(recurringServicesForConversion, estimate) : '';
      // Moving PR B1: a new-home estimate places its first visit at the new house.
      const firstServiceDate = newHomeMove
        ? await moveFirstServiceDate(newHomeMove, estimateId, { serviceKey: firstVisitServiceKey })
        : await pickFirstServiceDate(customer, estimateId, { serviceKey: firstVisitServiceKey });
      termStartDate = firstServiceDate;
      // Earliest date actually inserted by the loop below (declared at the
      // function top and returned) — replaces the picked date when a seasonal
      // roll moved the real first visit.
      // The ANCHOR's own scheduled date — the exact date of whichever unit
      // becomes firstScheduledServiceId below (P1-B) — kept separate from
      // earliestScheduledUnitDate above (which tracks the MINIMUM across
      // every inserted unit, including a seasonal roll that can land
      // earlier OR later than the anchor). combinedInvoiceMemberIds below
      // needs the anchor's own date specifically: "shares the anchor's
      // date", not "is the earliest".
      let anchorScheduledDate = null;

      // Combined-service routing: matching-cadence pairs schedule as ONE
      // combined service; standalone rewrites (e.g. rodent bait) schedule
      // as their own catalog visit; everything else flows through unchanged.
      // Shares the hoisted combinedScheduling so scheduling can never
      // disagree with the unit count / prepay coverage derivation.
      const { remaining, combos, standalone } = combinedScheduling;
      const scheduleUnits = [
        ...combos.map((combo) => ({ svc: combo.service, combo, catalogServiceKey: combo.route.catalogServiceKey })),
        ...standalone.map((unit) => ({ svc: unit.service, catalogServiceKey: unit.catalogServiceKey })),
        ...remaining.map((svc) => ({ svc, catalogServiceKey: remainingUnitCatalogKey(svc, acceptedPlanFrequency) })),
      ];
      // B06/B17: price every unit's seeded follow-ups from the accept route's
      // per-service amounts (see autoScheduleUnitPerVisitAmounts). Null when a
      // single-program accept (nothing to split — its one row already carries
      // the plan amount), when the route sent no rows, or when rows and units
      // do not agree exactly — those units stay unpriced and alert below.
      const autoSchedulePerVisit = recurringUnitCount > 1
        ? autoScheduleUnitPerVisitAmounts({
          units: scheduleUnits,
          rowAmounts: Array.isArray(opts.firstApplicationRowAmounts) ? opts.firstApplicationRowAmounts : null,
        })
        : null;
      for (const unit of scheduleUnits) {
        const svc = unit.svc;
        const unitPerVisit = autoSchedulePerVisit?.get(unit) ?? undefined;
        let combinedServiceId = null;
        let acceptedPestServiceName = null;
        if (unit.catalogServiceKey) {
          // service_id makes profile resolution sturdy against later
          // renames; name-based resolution still works without it, so a
          // missing catalog row (env not yet migrated) degrades safely.
          try {
            // Deliberately NOT filtered on is_active/is_archived (codex
            // 2026-08-08 r5): this link is identity durability, not
            // activation policy. An accepted estimate must schedule, and
            // completion's name fallback resolves the SAME row (inactive
            // or not — cf. termite_inspection, inactive in prod with
            // name-resolved typed completions), so skipping the id here
            // would only sever rename-safety while changing nothing else.
            // Deactivation posture is governed where it's enforceable:
            // the completion profile's own active flag and delivery_mode
            // kill switches, and the booking/picker catalog filters.
            const catalogRow = await database('services')
              .where({ service_key: unit.catalogServiceKey })
              .first('id', 'name', 'default_duration_minutes', 'scheduling_duration_policy');
            if (catalogRow) {
              combinedServiceId = catalogRow.id;
              if (Object.values(PEST_CADENCE_CATALOG_KEYS).includes(unit.catalogServiceKey)) {
                acceptedPestServiceName = catalogRow.name;
              }
              if (catalogRow.default_duration_minutes && !identityOnlyCatalogKey(unit.catalogServiceKey)) {
                const bigJobMinutes = firstPositiveNumber(svc.estimatedOnSiteMinutes);
                const bigJobSlot = bigJobMinutes && bigJobMinutes > 60
                  ? require('./pricing-engine/service-duration').roundToNearestHour(bigJobMinutes)
                  : 0;
                svc.estimatedDurationMinutes = Math.max(serviceDurationMinutes(catalogRow),
                  bigJobSlot,
                  require('./scheduling/policy').capacityEnabled()
                    ? firstPositiveNumber(svc.estimatedDurationMinutes, svc.estimated_duration_minutes) || 0 : 0);
              }
            } else {
              logger.warn(`[estimate-converter] catalog row ${unit.catalogServiceKey} absent — scheduling by name only`);
            }
          } catch (lookupErr) {
            logger.warn(`[estimate-converter] catalog lookup failed for ${unit.catalogServiceKey}: ${lookupErr.message}`);
            // A lookup ERROR on the palm identity ABORTS the conversion
            // (codex r21 pre-push P1): skip+bell would let billing
            // complete without the sold appointment on a fire-and-forget
            // notification — a MISSING row is a knowable env state, but an
            // errored lookup is unknown and must fail closed.
            if (unit.catalogServiceKey === 'palm_injection_semiannual') {
              throw palmCatalogMissingError();
            }
          }
          // Palm never schedules by name, and a MISSING catalog row now
          // ABORTS like the errored-lookup and reserved paths (codex r22
          // pre-push P0): skip+bell completed billing without the sold
          // program on a best-effort notification. Lawn keeps the name
          // fallback — lawn line names equal their catalog names exactly,
          // so name resolution cannot misfile them.
          if (!combinedServiceId && unit.catalogServiceKey === 'palm_injection_semiannual') {
            throw palmCatalogMissingError();
          }
        }
        const serviceName = acceptedPestServiceName || svc.name || svc.serviceName || svc.service_name || 'Service';
        // A palm unit with recurring EVIDENCE that did NOT resolve the
        // semiannual catalog identity (contradictory/conflicting/invalid
        // data declines seeding by design, leaving catalogServiceKey null)
        // must not insert a name-only parent (codex r18 pre-push P0) —
        // skip to manual scheduling with the bell. Definitively one-time
        // palm lines carry no evidence and proceed as before; commercial
        // keeps its own bell lane (see palmRecurringEvidence).
        if (unit.catalogServiceKey !== 'palm_injection_semiannual'
          && isPalmInjectionFamily(svc)
          && palmRecurringEvidence(svc)) {
          notifyPalmCatalogMissing(estimateId, customerId, 'auto-schedule palm unit (invalid recurring data)',
            `Accepted estimate #${estimateId} has a palm line with contradictory recurring data (cadence and visit count disagree), so it was not auto-scheduled — review the line and schedule the palm program manually.`);
          continue;
        }
        const pattern = RecurringAppointmentSeeder.inferRecurringPattern({
          service: svc,
          // Same explicit-visits override as the seeding path: a termite row
          // beside a monthly/bimonthly plan must schedule quarterly, not at
          // the plan cadence (codex #2911 r3 P1).
          fallbackFrequency: cadenceFallbackForSeeding(svc, inferredFrequencyKey),
        });
        // The pattern the seeder will ACTUALLY use — for seasonal mosquito the
        // forced rule diverges from raw inference (the row carries
        // every_6_weeks). Resolved against the prospective parent's
        // service_type, which is exactly what seedRecurringFollowUpsForParent
        // sees after the insert below.
        const seedingPattern = converterFollowUpSeedingPattern(
          svc, { service_type: serviceName }, inferredFrequencyKey, acceptedPlanFrequency,
        );
        const seasonalUnit = seedingPattern === RecurringAppointmentSeeder.SEASONAL_FEB_OCT;
        // Row notes are customer-visible — say "seasonal (Feb–Oct)", not the
        // raw every_6_weeks the quote row carries or the internal token.
        // When a series will actually seed, the SEEDING pattern is the truth
        // (codex #3349 r2 P2): a builder palm line has no frequency field,
        // so raw inference echoes the accepted plan's cadence
        // (quarterly/monthly) while the forced rule seeds semiannual — the
        // note must agree with recurring_pattern and the real dates.
        const frequency = seasonalUnit
          ? 'seasonal (Feb–Oct)'
          : (seedingPattern || svc.frequency || pattern || 'monthly');
        // recurringUnitCount, not raw line count (Codex P1): with a
        // standalone bait unit beside one pest line, stamping the whole
        // plan amount on BOTH rows would double-charge at completion.
        // Multi-unit plans leave rows unpriced for manual allocation.
        const estimatedPrice = billingCadence && recurringUnitCount === 1
          ? perApplicationAmount
          : null;
        // P1-B: this unit's row is left unpriced specifically BECAUSE more
        // than one recurring program is being auto-scheduled together —
        // the same condition (recurringUnitCount > 1) that makes its
        // first-visit amount part of the combined first-application
        // invoice the public route mints for the whole accept
        // (estimate-public.js sameDayVisitTotalForPricingFrequency sums
        // every recurring service's first-visit amount into ONE invoice
        // attached to only the first unit's row). A genuine single-program
        // accept has nothing to combine with and never contributes here,
        // even though estimatedPrice can independently be null for it too
        // (no resolvable billingCadence).
        const sharesCombinedInvoicePricing = recurringUnitCount > 1 && !estimatedPrice;
        const durationMinutes = durationMinutesForRecurringService(svc, pattern);

        try {
          const combinedNote = unit.combo
            ? ` Combined service: ${unit.combo.combinedFrom
              .map((s) => s.name || s.serviceName || s.service_name || recurringServiceKey(s))
              .join(' + ')} — one visit, one report.`
            : '';
          // Codex r5 P1: an auto-picked Nov–Jan first date on a seasonal plan
          // would put a winter treatment on a Feb–Oct program AND count toward
          // the nine, leaving only eight in-season visits. Roll it to February;
          // every other unit keeps the picked date. (Office-booked off-season
          // parents are the operator's choice and are not moved.) Codex r8 P2:
          // pickFirstServiceDate's blackout/weekday validation ran on the
          // ORIGINAL date, so re-nudge the rolled date off closed days and
          // weekends — bounded and fail-open like the fallback nudge, and a
          // February date + 14 days can never leave the season.
          const unitFirstDate = seasonalUnit
            ? await rolledSeasonalFirstDate(firstServiceDate)
            : firstServiceDate;
          const row = {
            customer_id: customerId,
            scheduled_date: unitFirstDate,
            service_type: serviceName,
            status: 'pending',
            notes: `Auto-scheduled from estimate #${estimateId}. Frequency: ${frequency}.${combinedNote}`,
            source_estimate_id: estimateId,
          };
          if (combinedServiceId) row.service_id = combinedServiceId;
          if (estimatedPrice) row.estimated_price = estimatedPrice;
          if (durationMinutes) row.estimated_duration_minutes = durationMinutes;
          // Duplicate-series guard: the customer may ALREADY hold an active
          // recurring series of this service family (a prior estimate, a
          // self-booking, an admin booking). Seeding another parent+children
          // here is the verified cause of customers carrying two live
          // series — keep the existing series and surface the skip to the
          // office instead. Fail-open: a guard failure must not block the
          // conversion (checkActiveSeriesLocked never throws). The guard
          // re-check runs INSIDE the same locked transaction as the parent
          // insert + follow-up seeding (P0: check-then-insert race), so two
          // concurrent accepts serialize per customer + service family and
          // the loser skips instead of minting a second series.
          const outcome = await runSeedingStep(async (trx) => {
            // The guard runs whenever a series would seed (seedingPattern)
            // OR the unit still reads as recurring (raw pattern) — with
            // exactly ONE bypass: the builder's one-application palm line
            // (visitsPerYear 1, inferring 'annual'/the plan fallback while
            // seedingPattern is null). Family-matching that against an
            // existing semiannual palm series would swallow a legitimate
            // one-time appointment (codex #3349 P1). The bypass must NOT
            // widen to every non-seeding recurring unit (codex r4 P1): a
            // commercial-lawn line (8 visits) also resolves no seeding
            // pattern, and skipping its duplicate check would insert a
            // second appointment beside an active commercial-lawn series
            // the previous raw-pattern gate correctly caught.
            // ...and the bypass requires NON-CONFLICTING visit fields
            // (codex r13 P1): { visitsPerYear: 1, visits: 2 } first-alias
            // reads as 1, but an ambiguous row is not DEFINITIVELY
            // one-time — it stands down to the guard like any other
            // recurring-reading unit.
            const oneApplicationPalm = isPalmInjectionFamily(svc)
              && !visitCountFieldsConflict(svc)
              && visitsPerYearForRecurringService(svc) === 1;
            if (seedingPattern || (pattern && !oneApplicationPalm)) {
              const { matches, guardError } = await RecurringAppointmentSeeder.checkActiveSeriesLocked(trx, {
                customerId,
                serviceId: combinedServiceId,
                serviceType: guardServiceTypeFor(serviceName),
                serviceAddressScope: seriesAddressScope,
              });
              if (guardError) logger.warn(`[estimate-converter] duplicate-series guard failed (scheduling proceeds): ${guardError.message}`);
              if (matches.length > 0) return { kept: matches[0] };
            }
            const inserted = await trx('scheduled_services').insert(row).returning('*');
            const insertedId = Array.isArray(inserted)
              ? (typeof inserted[0] === 'object' ? inserted[0]?.id : inserted[0])
              : (typeof inserted === 'object' ? inserted?.id : inserted);
            // Accepting an estimate IS a real customer booking, so it
            // qualifies for an open inspection-credit promise. Marked
            // in-transaction (dark behind the gate): the marker commits
            // with the booking, and the hourly sweep turns it into credit.
            try {
              await require('./inspection-credit').markBookingForInspectionCredit(trx, {
                customerId: row.customer_id,
                scheduledServiceId: insertedId,
                source: 'estimate_accept',
              });
            } catch { /* never blocks a conversion */ }
            const parentRow = Array.isArray(inserted) && typeof inserted[0] === 'object'
              ? inserted[0]
              : { ...row, id: insertedId };
            let seedResult = null;
            try {
              seedResult = await seedRecurringFollowUpsForParent(trx, parentRow, svc, {
                fallbackFrequency: inferredFrequencyKey,
                acceptedPlanFrequency,
                registerReminders: registerSeededRowsInline,
                // Multi-program accept: the PARENT stays unpriced (the combined
                // first-application invoice covers its first visit) while the
                // follow-ups bill this unit's own quoted per-visit amount, the
                // same split the reserved-slot path applies. undefined = the
                // seeder's parent-copy price (single-program accepts).
                estimatedPrice: unitPerVisit,
                annualPrepay: billingTerm === 'prepay_annual',
              });
            } catch (seedErr) {
              logger.error(`[estimate-converter] Failed to seed recurring follow-ups for estimate ${estimateId}: ${seedErr.message}`);
            }
            return { insertedId, seedResult };
          });
          if (outcome.kept) {
            const kept = outcome.kept;
            logger.warn(`[estimate-converter] Estimate ${estimateId}: existing active recurring series kept for "${serviceName}" (series ${kept.id}) — skipped scheduling a duplicate series`);
            try {
              await database('activity_log').insert({
                customer_id: customerId,
                action: 'recurring_series_skipped',
                description: `Estimate #${estimateId}: existing recurring series kept (${kept.service_type}, series #${kept.id}${kept.next_upcoming_date ? `, next visit ${kept.next_upcoming_date}` : ''}) — no duplicate ${serviceName} series was scheduled. Review the existing series against the new agreement.`,
                metadata: JSON.stringify({ estimateId, existingParentId: kept.id, skippedService: serviceName }),
              });
            } catch (noteErr) {
              logger.warn(`[estimate-converter] duplicate-series skip note failed: ${noteErr.message}`);
            }
            continue;
          }
          if (outcome.insertedId) recordEstimateLinePick(database, { ...row, id: outcome.insertedId });
          if (outcome.insertedId && recurringUnitCount > 1 && unitPerVisit == null) {
            unpricedAutoScheduledParentIds.push(outcome.insertedId);
          }
          if (outcome.insertedId && !firstScheduledServiceId) {
            firstScheduledServiceId = outcome.insertedId;
            anchorScheduledDate = unitFirstDate || null;
          } else if (outcome.insertedId && opts.singleFirstVisitBilling !== true && isAutoScheduledCombinedInvoiceSibling({
            sharesCombinedInvoicePricing, unitFirstDate, anchorScheduledDate,
          })) {
            // P1-B: a second-or-later top-level recurring parent this loop
            // just inserted, left unpriced because it shares the combined
            // first-application invoice with the anchor (whatever date the
            // converter landed it on — Codex r20 P1) — collected at the
            // exact moment of insertion
            // (never a later date query, which could also catch an
            // unrelated program that merely happens to land on the same
            // day). estimate-public.js's stamp call site now covers it
            // alongside the anchor instead of leaving it invisible to the
            // sibling-split sweep.
            combinedInvoiceMemberIds.push(outcome.insertedId);
          }
          if (outcome.insertedId && unitFirstDate
            && (!earliestScheduledUnitDate || unitFirstDate < earliestScheduledUnitDate)) {
            earliestScheduledUnitDate = unitFirstDate;
          }
          let insertedFollowUps = 0;
          if (outcome.seedResult) {
            if (deferFollowUpReminderRegistration && Array.isArray(outcome.seedResult.insertedRows)) {
              deferredFollowUpReminderRows.push(...outcome.seedResult.insertedRows);
            } else if (seedsInOwnTransaction) {
              await registerSeededFollowUpReminders(outcome.seedResult.insertedRows, customerId);
            }
            insertedFollowUps = outcome.seedResult.insertedCount || 0;
          }
          scheduledCount += 1 + insertedFollowUps;
        } catch (e) {
          logger.error(`[estimate-converter] Failed to create scheduled_service: ${e.message}`);
        }
      }
      // The membership term/email start must reflect what was ACTUALLY
      // scheduled: a solo seasonal plan accepted in Nov–Jan rolls its first
      // visit to February, so the pre-roll firstServiceDate would tell the
      // customer their membership starts on a winter date with no service
      // (codex r15 P2). A mixed plan keeps its earliest real visit date;
      // if nothing inserted (duplicate-series keeps), the picked date stands.
      if (earliestScheduledUnitDate) termStartDate = earliestScheduledUnitDate;
    }

    // Mosquito misting install (misting PR 2a, GATE_MOSQUITO_MISTING): the install is billed on the acceptance invoice; the office
    // gets ONE bell to book the install day (no install visit row is created). Bell eligibility is separate from auto scheduling:
    // the CALLER says explicitly (opts.mistingInstallBilled) that this acceptance bills the install (the public standard accept,
    // invoice-mode and annual-prepay accepts, a manual annual-prepay accept). A manual Mark Won that bills nothing, and a one-tap
    // purchase, pass nothing and raise nothing. A one-time selection (suppressRecurringConversion) bills no install. In-transaction
    // callers get the payload back and dispatch it after commit. A failure is logged and never blocks the accept.
    const mistingInstallNotification = (opts.mistingInstallBilled === true && !suppressRecurringConversion)
      ? await raiseMistingInstallBell(database, fx, opts, {
        estimateId, customerId, customer, estimateData, firstPlanDate: earliestScheduledUnitDate || termStartDate || null,
      })
      : null;

    // B06/B17 office alert: a multi-program accept whose auto-scheduled series
    // could not be priced per unit. The single-unit park bell above needs
    // recurringUnitCount === 1 and the route's completeness alert only reads
    // reserved/adopted appointments, so this shape alerted nobody — a new
    // customer's schedule completed unbilled and an existing per-application
    // customer's add-on silently billed the old plan's fee. Rides the same
    // deferred field every accept path already dispatches post-commit (a
    // rolled-back accept never pages). Same eligibility as the single-unit
    // bell: columns present, standard billing, not a monthly member whose dues
    // cover the visits, no pinned dues-lane rodent plan.
    if (unpricedAutoScheduledParentIds.length && !perApplicationFeeNotification
      && billingModeColumnsExist && !suppressRecurringConversion && billingTerm !== 'prepay_annual'
      && !pinnedLegacyRodentOnlyPlan && !preservesExistingMembership) {
      logger.warn(`[estimate-converter] multi-program accept ${estimateId} (customer ${customerId}) scheduled ${unpricedAutoScheduledParentIds.length} unit(s) with no per-unit price — office alerted`);
      perApplicationFeeNotification = unpricedMultiUnitAlertPayload({
        estimateId,
        customerId,
        existingFee: effectiveCustomer.billing_mode === 'per_application' ? effectiveCustomer.per_application_fee : null,
        scheduledServiceIds: unpricedAutoScheduledParentIds,
      });
    }

    // 3. Log conversion in activity_log
    await database('activity_log').insert({
      customer_id: customerId,
      action: 'estimate_converted',
      // Combined count in the operator-visible line (codex #3228 r2): the
      // tier is activated from prior + added families, and the timeline
      // reads this description without the metadata — an estimate-only
      // count beside a combined tier reads as a contradiction.
      // Post-conversion CUSTOMER rate, not just this estimate's slice
      // (codex #3241 r1): an add-on accept sums onto the existing rate, and
      // staff reading the timeline must see the figure the customer is
      // actually billed. The estimate's own slice stays in the metadata.
      description: `Estimate #${estimateId} converted: ${customer.first_name} ${customer.last_name} → WaveGuard ${tier} at $${convertedMonthlyRate.toFixed(2)}/mo (${combinedServiceCount} combined qualifying services, ${serviceCount} from this estimate, ${scheduledCount} scheduled)`,
      metadata: JSON.stringify({
        estimateId, tier, discount, monthlyRate, serviceCount, scheduledCount, firstScheduledServiceId,
        priorQualifyingKeys, combinedServiceCount,
        convertedMonthlyRate, addOnPreservedRateBase,
      }),
    });

    // Inspection credit: redeem after the bookings above committed and
    // BEFORE the setup/prepay invoice mints (pre-push P0), so the credit
    // sits in the balance and the invoice machinery auto-applies it —
    // otherwise the customer can receive or pay the full invoice before
    // the promised $75 exists. Global-pool conversions only: when this
    // conversion rides a caller's transaction (the public accept), the
    // booking is not yet visible to the redeemer's own transaction — that
    // path redeems post-commit in estimate-public, before delivery.
    if (firstScheduledServiceId && !usingCallerDatabase) {
      try {
        await require('./inspection-credit').redeemInspectionCreditForBooking({
          customerId,
          scheduledServiceId: firstScheduledServiceId,
          createdBy: 'system:inspection_credit_estimate_accept',
        });
      } catch (creditErr) {
        logger.warn(`[estimate-converter] inspection credit redemption deferred to sweep: ${creditErr.message}`);
      }
    }

    // 4. Create the setup/prepay invoice. Public accepts auto-send it and
    //    return the pay URL; admin/manual conversion can disable auto-send.
    //    Standard pay-per-application invoices include first app and the
    //    setup line only when the public estimate displayed that setup fee.
    let draftInvoiceId = null;
    let draftInvoiceAmount = null;
    let draftInvoicePayUrl = null;
    let invoiceDelivery = null;
    let annualPrepayTermId = null;
    // Set by createTermForAnnualPrepay when THIS accept inserted the term.
    const prepayVisitPriceRecord = {};
    // Set below when this accept is a termite-annual-plan sign-before-pay
    // deferral — surfaced on the return value so callers (and the estimate
    // detail API) can tell the accept succeeded but money is on hold for a
    // signature, distinct from a normal prepay accept.
    let annualPlanActivationStatus = null;
    try {
      // Base recurring annual (undiscounted): resolveAnnualPrepayInvoiceAmount never
      // applies the prepay discount, so this is always the pre-discount figure.
      const annualPrepayBase = resolveAnnualPrepayDraftAmount({
        prepayInvoiceAmount: opts.prepayInvoiceAmount,
        annualTotal: estimate.annual_total,
        monthlyRate,
      });
      // Mixes without a WaveGuard setup fee (lawn/termite/rodent/tree/palm) take
      // the prepay discount off the recurring annual instead of the setup waiver;
      // pest/mosquito keep the waiver and no extra discount. Shared with the public
      // render + accept response so all three quote the same (floor-clamped) total.
      const prepayResolved = resolveAnnualPrepayInvoiceTotal({
        baseAnnual: annualPrepayBase,
        recurringServices: recurringServicesForConversion,
        estimateData,
      });
      // Codex round-3 P1 (never reprice): a termite annual-plan activation
      // bills EXACTLY the figures frozen when the customer accepted —
      // fail-closed (throws → the activation bells, estimate stays
      // awaiting_signature) when that snapshot is missing or malformed.
      const frozenAnnualPlanFinancials = isTermiteAnnualPlanAccept && activationRun && billingTerm === 'prepay_annual'
        ? frozenTermiteAnnualFinancialsFor(estimate)
        : null;
      const annualPrepayAmount = frozenAnnualPlanFinancials
        ? frozenAnnualPlanFinancials.annualPrepayAmount
        : billingTerm === 'prepay_annual'
          ? prepayResolved.amount
          : annualPrepayBase;
      const prepayDiscountApplied = frozenAnnualPlanFinancials
        ? frozenAnnualPlanFinancials.prepayDiscountApplied
        : prepayResolved.discount > 0;
      const standardFirstApplicationAmount = billingTerm === 'standard'
        ? resolveFirstApplicationAmount({
          firstApplicationAmount: opts.firstApplicationAmount,
          billingCadence,
          perApplicationAmount,
          monthlyRate,
          // An unresolved per-visit charge must not fall back to the cadence
          // / monthly amount either — the first invoice would otherwise bill
          // the display rate the fee stamp just refused (DATA-001).
          allowFallback: opts.allowFirstApplicationFallback !== false && !perApplicationUnresolved,
        })
        : 0;
      // The unresolved-fee bell (built above, dispatched post-commit) must
      // not tell staff to invoice a first application this acceptance is
      // about to invoice itself (pre-push codex P1): with an explicit
      // first-application amount on the way, point them at LATER
      // applications only.
      if (perApplicationFeeNotification && !perApplicationFeeNotification.finalBody && Number(standardFirstApplicationAmount) > 0) {
        perApplicationFeeNotification.body = perApplicationFeeUnresolvedBody(estimateId, standardFirstApplicationAmount);
      }
      const setupFeeApplies = billingTerm === 'standard'
        ? shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices: recurringServicesForConversion, estimateData })
        : false;
      // Frozen wizard disclosure — single resolver shared with public
      // acceptance (frozenSetupFeeAmount below), so every charging path
      // bills exactly what the quote disclosed.
      const setupFeeAmount = frozenSetupFeeAmount(estimateData);
      // Mosquito misting system install (misting PR 2a): billed on the acceptance invoice, standard and annual prepay alike,
      // from the frozen one-time row. Null for every estimate without a priced misting install.
      const mistingInstall = frozenMistingInstall(estimateData);
      const palmLabTest = frozenPalmLabTestFee(estimateData);
      const hasUpfrontOneTimeLine = Boolean(mistingInstall || palmLabTest);
      const hasDraftAmount = billingTerm === 'prepay_annual'
        ? annualPrepayAmount > 0 || hasUpfrontOneTimeLine
        : setupFeeApplies || standardFirstApplicationAmount > 0 || hasUpfrontOneTimeLine;
      // Sign-before-pay (slice 3a restructure, owner ruling 2026-09-24, dark
      // behind GATE_TERMITE_ANNUAL_PLAN): an accepted Subterranean Termite
      // Protection annual plan never reaches this point at accept time at
      // all — the early park check above this function's tier/scheduling
      // logic returns before we get here. The ONLY way isTermiteAnnualPlanAccept
      // is true down here is opts.activationRun === true (termite-annual-
      // activation.js, right after the customer's signature commits, under
      // the estimate row's own lock) — so the branch below runs the SAME
      // ordinary prepay_annual invoice+term creation every other program
      // gets, just later, with the annual plan's own setup line added in.
      // Every other program (lawn/rodent/pest/mosquito/quarterly-termite
      // prepay) is unaffected — selectedTermiteAnnualPlanRows only matches
      // an accepted plan==='annual_protection' termite line.
      if (hasDraftAmount && !skipSetupInvoice && shouldCreateDraftInvoice) {
        const InvoiceService = require('./invoice');
        if (billingTerm === 'prepay_annual') {
          const annualAmount = annualPrepayAmount;
          const termMonthlyRate = monthlyRate > 0
            ? monthlyRate
            : Math.round((annualAmount / 12) * 100) / 100;
          // Label the EFFECTIVE prepay rate, not the configured 5% — the lawn
          // program minimum's protected floor can cap the discount to a sliver
          // of the annual, and the invoice must claim the same rate the public
          // page showed at approval.
          const prepayDiscountPctLabel = annualPrepayDiscountPctLabel(
            frozenAnnualPlanFinancials ? frozenAnnualPlanFinancials.prepayDiscountRate : prepayResolved.rate,
          );
          // Termite annual-plan naming (slice 4): this product is not a
          // WaveGuard tier membership at all — it never waives a setup fee
          // (its OWN Station Setup line, annualPlanSetupFeeAmount below,
          // rides this very invoice), so it must never borrow WaveGuard's
          // name or "setup fee waived" copy. Read the SAME label the estimate
          // stamped at quote time (service-pricing.js TERMITE.annualPlan.label,
          // carried onto the mapped/raw termite_bait row's planLabel field by
          // resolveTermiteProgram's planFields / v1-legacy-mapper) — the
          // catalog's own canonical name, never invented here — falling back
          // to the catalog default only for a legacy/malformed row that
          // predates the stamp.
          // Capped so the persisted term label ("<label> Annual Prepay") fits
          // annual_prepay_terms.plan_label varchar(120) — an over-long stamp
          // falls back to the catalog name rather than failing the term
          // insert after the customer has signed (Codex #4937 r1 P2).
          const stampedTermiteLabel = isTermiteAnnualPlanAccept
            ? annualPlanRowsForDeferral.find(
              (row) => row && typeof row.planLabel === 'string' && row.planLabel.trim(),
            )?.planLabel.trim()
            : null;
          const termiteAnnualPlanLabel = isTermiteAnnualPlanAccept
            ? (stampedTermiteLabel && stampedTermiteLabel.length <= TERMITE_ANNUAL_PLAN_LABEL_MAX
              ? stampedTermiteLabel
              : 'Subterranean Termite Protection')
            : null;
          // Commercial plans are not a WaveGuard membership and tier is the
          // non-member 'none'; label them 'Commercial' rather than letting the
          // truthy 'none' render as "WaveGuard none".
          const prepayPlanPrefix = isTermiteAnnualPlanAccept
            ? termiteAnnualPlanLabel
            : commercialOnlyRecurring
              ? 'Commercial'
              : `WaveGuard ${tier && tier !== 'none' ? tier : 'Bronze'}`;
          // Never claim "setup fee waived" unless prepayment actually waives a
          // WaveGuard setup fee that would have been billed on standard terms.
          const prepayWaivesSetupFee = !isTermiteAnnualPlanAccept
            && !commercialOnlyRecurring
            && shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices: recurringServicesForConversion, estimateData })
            && setupFeeAmount > 0;
          const { prepayLineDescription, prepayNotes } = formatAnnualPrepayInvoiceCopy({
            isTermiteAnnualPlanAccept,
            commercialOnlyRecurring,
            prepayPlanPrefix,
            prepayDiscountApplied,
            prepayDiscountPctLabel,
            prepayWaivesSetupFee,
            estimateId,
            setupFeeAmount,
          });
          // Commercial prepay tax: pass an explicit BLENDED rate (see
          // resolveCommercialPrepayTaxRate) so only the taxable pest share of a
          // mixed commercial plan is taxed. Non-commercial prepay passes no rate
          // → stays residential-exempt ($0). The customer was marked
          // property_type='commercial' above, so InvoiceService honors this rate.
          // Resolve the customer's EFFECTIVE commercial tax rate (exemptions +
          // county) on the SAME connection so the just-written
          // property_type='commercial' is visible — then blend by the taxable
          // pest share. Never hardcode 7%.
          const prepayRodentSetupForTax = frozenRodentBaitSetupAmount(estimateData);
          const prepayCommercialBaseRate = hasCommercialRecurring && !frozenAnnualPlanFinancials
            ? await resolveCommercialPrepayBaseRate(customerId, { database, propertyId: estimate.property_id || undefined })
            : 0;
          const liveCommercialPrepayTaxRate = hasCommercialRecurring && !frozenAnnualPlanFinancials
            ? resolveCommercialPrepayTaxRate(recurringServicesForConversion, {
              prepayDiscountApplied,
              baseRate: prepayCommercialBaseRate,
              // The taxable bait-station setup rides this same invoice —
              // it must sit in the blend or it is under-taxed (r55 P1).
              taxableOneTimeAmount: prepayRodentSetupForTax,
            })
            : undefined;
          // A frozen snapshot always replays an explicit rate (codex
          // round-4 P1): residential is frozen as 0, and a legacy snapshot
          // parked with a null rate carried a frozen $0 tax, so it replays
          // 0 too — never `undefined`, which would let InvoiceService.create
          // recompute tax from the customer's current classification.
          const prepayTaxRate = frozenAnnualPlanFinancials
            ? (frozenAnnualPlanFinancials.taxRate ?? 0)
            : liveCommercialPrepayTaxRate;
          // Acceptance deposit credits against this prepay invoice through
          // create()'s depositCredit param, exactly like the standard branch
          // below — prepay-annual accepts owe the $49 deposit (owner decision
          // 2026-07-05), and this invoice is the only one a prepay estimate
          // ever mints, so a credit missed here would strand on the ledger
          // (covered visits invoice nothing at completion, and the
          // required-path sweep never refunds it). That is also why the
          // ledger read fails CLOSED: the accept gate may have just verified
          // a real deposit, so a read error must abort the accept
          // (retryable) rather than mint the year with the credit silently
          // dropped. A clean null read is the legitimate no-deposit path
          // (legacy/manual conversions). The ledger read, invoice insert,
          // and exact consumption share a transaction even when the exported
          // converter receives the bare DB; for public accepts this is a
          // savepoint inside the caller's transaction.
          let appliedPrepayDepositCredit = 0;
          const { pendingDepositCredit, consumeDepositCredit } = require('./estimate-deposits');
          // Labeled manual discount on the prepay invoice (owner 2026-07-11):
          // DESCRIPTION-level only — the prepay line stays at the NET
          // annualAmount because annual-prepay-renewals seeds each covered
          // visit's fallback estimated_price from invoices.subtotal
          // (annual-prepay-renewals.js ~375-379); a grossed subtotal would
          // rebill voided/refunded prepay visits at the pre-credit rate
          // (codex 2652 r1). The prepay % discount is already communicated
          // the same way (in the line description), so the manual credit
          // rides beside it. The standard (per-application) leg keeps the
          // real labeled discount line — its invoice subtotal feeds nothing.
          const prepayManualLabel = opts.manualDiscountItemization
            && Number(opts.manualDiscountItemization.annualAmount) > 0
            ? String(opts.manualDiscountItemization.label || '').trim()
            : '';
          // Disclosed rodent bait-station setup (owner 2026-08-29; codex
          // #3591 r4 P1): a non-member's prepay accept must collect the
          // one-time setup the estimate disclosed — the prepay invoice is
          // the ONLY invoice a prepay estimate ever mints. Rides as its own
          // line; annual-prepay-renewals' seeded-visit fallback subtracts
          // setup lines before dividing by visits (setup is not per-visit
          // coverage money).
          const prepayRodentSetupAmount = frozenAnnualPlanFinancials
            ? frozenAnnualPlanFinancials.rodentSetupAmount
            : frozenRodentBaitSetupAmount(estimateData);
          // Termite annual-plan's OWN one-time setup fee (service
          // 'termite_bait_installation', name 'Station Setup', kind 'setup'
          // — v1-legacy-mapper.js ~1173) rides as its own invoice line here,
          // exactly as the sign-before-pay deferral this replaces resolved
          // it (codex P1, slice 3a restructure): the rodent resolver above
          // always reads 0 for a termite estimate, so without this the
          // annual plan's disclosed setup fee would be silently dropped
          // from the ONLY invoice this estimate ever mints. Only ever
          // non-empty when isTermiteAnnualPlanAccept (i.e. this is an
          // activation run for that product) — every other prepay_annual
          // accept keeps prepayRodentSetupAmount as its one setup line,
          // unaffected.
          const annualPlanSetupRow = isTermiteAnnualPlanAccept
            ? annualPlanRowsForDeferral.find(
              (row) => row && (row.kind === 'setup' || row.service === 'termite_bait_installation'),
            )
            : null;
          const annualPlanSetupFeeAmount = frozenAnnualPlanFinancials
            ? (frozenAnnualPlanFinancials.annualPlanSetup?.amount || 0)
            : Number(annualPlanSetupRow?.price) > 0
              ? Math.round(Number(annualPlanSetupRow.price) * 100) / 100
              : 0;
          const annualPlanSetupDescription = frozenAnnualPlanFinancials?.annualPlanSetup?.description
            || annualPlanSetupRow?.name || 'Station Setup';
          let appliedPrepayFvd = 0;
          let appliedPrepayFvdTaxDelta = 0;
          {
          const inv = await database.transaction(async (invoiceTrx) => {
            await acquireConverterInvoiceDepositLocks(invoiceTrx, {
              estimateId, customerId, nonblocking: nonblockingInvoiceLocks,
            });
            let prepayDepositCredit;
            try {
              prepayDepositCredit = await pendingDepositCredit(estimateId, invoiceTrx);
            } catch (ledgerErr) {
              throw new Error(`deposit ledger read failed for annual prepay invoice (estimate ${estimateId}): ${ledgerErr.message}`);
            }
            const requestedPrepayDepositCredit = prepayDepositCredit ? Number(prepayDepositCredit.amount) : 0;
            const FirstVisitDiscount = require('./estimate-first-visit-discount');
            const pendingPrepayFvd = frozenAnnualPlanFinancials
              ? (Number(frozenAnnualPlanFinancials.firstVisitDiscountAmount) > 0
                ? await FirstVisitDiscount.pendingFirstVisitDiscount(
                  estimateId,
                  invoiceTrx,
                  {
                    estimateData: {
                      firstVisitDiscount: {
                        amount: frozenAnnualPlanFinancials.firstVisitDiscountAmount,
                        label: FirstVisitDiscount.publicFirstVisitDiscountView(estimateData)?.label
                          || FirstVisitDiscount.DEFAULT_FIRST_VISIT_DISCOUNT_LABEL,
                      },
                    },
                  },
                )
                : null)
              : await FirstVisitDiscount.pendingFirstVisitDiscount(
                estimateId,
                invoiceTrx,
                { estimateData },
              );
            const prepayDraft = {
              lineItems: [{
                description: prepayManualLabel
                  ? `${prepayLineDescription} — ${prepayManualLabel} applied`
                  : prepayLineDescription,
                quantity: 1,
                unit_price: annualAmount,
                // Durable identity of the coverage line: the readers that slice this invoice across the covered visits
                // (seededVisitPriceForTerm) take the per-visit basis from it, never from description text.
                kind: ANNUAL_PREPAY_COVERAGE_LINE_KIND,
              },
              ...(prepayRodentSetupAmount > 0 ? [{
                description: 'Bait Station Setup — one-time setup fee',
                quantity: 1,
                unit_price: prepayRodentSetupAmount,
              }] : []),
              ...(annualPlanSetupFeeAmount > 0 ? [{
                description: annualPlanSetupDescription,
                quantity: 1,
                unit_price: annualPlanSetupFeeAmount,
              }] : []),
              ...palmLabTestInvoiceLines(palmLabTest),
              ...mistingInstallInvoiceLines(mistingInstall)],
            };
            const prepayFvdLine = pendingPrepayFvd
              ? FirstVisitDiscount.firstVisitDiscountLine(
                pendingPrepayFvd,
                FirstVisitDiscount.lineItemsNetSubtotal(prepayDraft.lineItems),
                estimateId,
              )
              : null;
            if (prepayFvdLine) prepayDraft.lineItems.push(prepayFvdLine);
            const created = await InvoiceService.create({
              database: invoiceTrx,
              customerId,
              title: `${prepayPlanPrefix} — Annual Prepay (12 months)`,
              serviceTypeLabel: 'Annual prepay',
              lineItems: prepayDraft.lineItems,
              notes: prepayNotes,
              dueDate: etDateString(),
              ...(prepayTaxRate !== undefined ? { taxRate: prepayTaxRate } : {}),
              ...(requestedPrepayDepositCredit > 0
                ? { depositCredit: { amount: requestedPrepayDepositCredit, estimateId } }
                : {}),
            });
            if (created?.id && prepayFvdLine) {
              appliedPrepayFvd = Math.abs(prepayFvdLine.unit_price);
              const undiscountedSub = Number(created.subtotal || 0);
              const appliedTaxRate = Number(created.tax_rate || 0);
              const undiscountedTax = appliedTaxRate > 0 ? Math.round(undiscountedSub * appliedTaxRate * 100) / 100 : 0;
              appliedPrepayFvdTaxDelta = Math.max(0, Math.round((undiscountedTax - Number(created.tax_amount || 0)) * 100) / 100);
              await FirstVisitDiscount.claimFirstVisitDiscount({
                estimateId,
                invoiceId: created.id,
                amount: appliedPrepayFvd,
                label: prepayFvdLine.description,
                trx: invoiceTrx,
              });
            }
            appliedPrepayDepositCredit = Number(created?.applied_deposit_credit) || 0;
            // Frozen-price enforcement (codex round-3 P1): the minted bill
            // must be the accepted one — the same subtotal to the cent, and
            // never MORE tax than was accepted (a verified exemption may
            // only lower it). Throwing rolls the invoice back.
            if (frozenAnnualPlanFinancials && created?.id) {
              const mintedSubtotalCents = Math.round(Number(created.subtotal) * 100);
              const mintedDiscountCents = Math.round(Number(created.discount_amount || 0) * 100);
              const expectedFvdCents = Math.round(Number(frozenAnnualPlanFinancials.firstVisitDiscountAmount || 0) * 100);
              const mintedTaxCents = Math.round(Number(created.tax_amount || 0) * 100);
              if (mintedSubtotalCents !== Math.round(frozenAnnualPlanFinancials.subtotal * 100)
                || mintedDiscountCents !== expectedFvdCents
                || mintedTaxCents > Math.round(frozenAnnualPlanFinancials.taxAmount * 100)) {
                throw new Error(`termite annual invoice for estimate ${estimateId} does not match the accepted price snapshot (subtotal ${created.subtotal} vs ${frozenAnnualPlanFinancials.subtotal}, discount ${created.discount_amount || 0} vs ${frozenAnnualPlanFinancials.firstVisitDiscountAmount || 0}, tax ${created.tax_amount} vs ${frozenAnnualPlanFinancials.taxAmount})`);
              }
            }
            if (created?.id && appliedPrepayDepositCredit > 0) {
              const allocated = await consumeDepositCredit({
                estimateId,
                amount: appliedPrepayDepositCredit,
                invoiceId: created.id,
                trx: invoiceTrx,
              });
              if (Math.round(allocated * 100) !== Math.round(appliedPrepayDepositCredit * 100)) {
                throw new Error(`deposit allocation mismatch on annual prepay invoice (applied ${appliedPrepayDepositCredit}, allocated ${allocated})`);
              }
            }
            return created;
          });
          // A mismatch rolled back the invoice with its ledger writes. Once
          // committed, keep the id for the existing term-failure void path.
          draftInvoiceId = inv?.id || null;
          // Quote the amount actually invoiced/charged (tax-inclusive, net of
          // the deposit credit) so the customer/admin messaging matches what
          // the pay link collects. For residential (untaxed, no deposit)
          // inv.total === annualAmount, so this is a no-op there.
          draftInvoiceAmount = inv?.total != null ? Number(inv.total) : annualAmount;
          draftInvoicePayUrl = inv?.token ? `/pay/${inv.token}` : null;

          // Coverage config so the paid-invoice → webhook → refreshTermSnapshot
          // pipeline STAMPS the recurring visits prepaid (prevents the completion
          // double-bill). A term carries ONE coverage service, so only derive it
          // for a single recurring service; multi-service prepay coverage is
          // Phase 2 (left legacy, warned). Derive from the SAME svc / cadence /
          // visit-count the recurring series is built from (serviceName below at
          // the series loop, inferRecurringPattern, visitsPerYearForRecurringService)
          // so ensureCoverageRowsForTerm attaches the EXISTING visits instead of
          // seeding a duplicate series.
          let coverageServiceType;
          let coverageVisitCount;
          let coverageCadence;
          let seasonalPrepayCoverageUnsupported = false;
          let recurringPrepayCoverageInvalid = false;
          if (annualPrepayCoverageOverride && recurringServicesForConversion.length === 1) {
            // Prepay-on-book: the caller (admin-schedule accept-on-book) already
            // created the coverage series with the BOOKED service_type/cadence
            // and the operator's visit count — those rows, not a derived label,
            // are what attach/stamp must match, so the override wins. Gated to
            // the single-recurring case like the derivation below, so the
            // (0-recurring) prepay edge keeps its no-coverage/no-seeding shape
            // and can't grow phantom seeded visits from an override.
            // The override does NOT bypass the palm/lawn validation mirrors
            // (codex r27 P1): a contradictory palm quote or commercial line
            // must not mint the annual invoice just because the booking
            // path supplied explicit coverage values — the ordinary
            // acceptance path rejects the same line.
            const overrideValidation = annualPrepayCoverageCadence(
              recurringServicesForConversion[0], inferredFrequencyKey, acceptedPlanFrequency,
            );
            if (overrideValidation === PREPAY_COVERAGE_INVALID) {
              recurringPrepayCoverageInvalid = true;
            } else {
              coverageServiceType = annualPrepayCoverageOverride.serviceType;
              coverageVisitCount = annualPrepayCoverageOverride.visitCount;
              coverageCadence = annualPrepayCoverageOverride.cadence;
              // Lawn 9x rounds: this accept writes the
              // series as lawn_rounds_9, so a caller's 9-visit every-6-weeks
              // (or unspecified, which infers every_6_weeks from 9 visits)
              // coverage cadence is the same plan under the quote's name. The
              // term records the pattern the series is written with.
              if (overrideValidation === 'lawn_rounds_9'
                && (!coverageCadence || prepayCoverageCadenceForPattern(coverageCadence) === 'every_6_weeks')) {
                coverageCadence = 'lawn_rounds_9';
              }
            }
          } else if (recurringServicesForConversion.length === 1) {
            const coverageSvc = recurringServicesForConversion[0];
            const svcType = coverageSvc.name || coverageSvc.serviceName || coverageSvc.service_name || null;
            const cadence = annualPrepayCoverageCadence(coverageSvc, inferredFrequencyKey, acceptedPlanFrequency);
            if (cadence === RecurringAppointmentSeeder.SEASONAL_FEB_OCT) {
              // seasonal_feb_oct is UNSUPPORTED as a prepay coverage cadence
              // (see prepayCoverageCadenceForPattern): the coverage seeder fills
              // remaining visits with same-day-of-month math from one stored
              // cadence and would place prepaid visits in Nov–Jan, which then
              // complete-bill again. The seeded series meanwhile IS seasonal
              // (converterFollowUpSeedingPattern forces it), so recording the
              // raw inferred cadence here would diverge from the real series.
              // Fail closed via the guard in the term-creation try below.
              seasonalPrepayCoverageUnsupported = true;
            } else if (cadence === PREPAY_COVERAGE_INVALID) {
              // Palm validation refused the cadence (contradictory visit
              // count or a commercial line). Falling through would set
              // coverageVisitCount with an undefined cadence, and
              // annual-prepay-renewals' inferCoverageCadence would turn the
              // 2-visit count back into semiannual — seeding the very
              // series the validation rejected (codex #3349 r7 P1). Fail
              // closed like the seasonal case.
              recurringPrepayCoverageInvalid = true;
            } else {
              const visits = annualPrepayCoverageVisits(coverageSvc, cadence, acceptedPlanFrequency);
              if (svcType && visits > 0) {
                coverageServiceType = svcType;
                coverageVisitCount = visits;
                coverageCadence = cadence || undefined; // absent → applyPrepaidCoverageForTerm infers from visit count
              } else {
                // Coverage service type / visit count could not be derived (e.g. a
                // sparse line with no name/serviceName/service_name — the seeded
                // visits then fall back to the generic 'Service' label). We must NOT
                // create an unstampable term; the guard at the top of the
                // term-creation try fails closed (routes to manual).
                logger.warn(`[estimate-converter] annual-prepay coverage underivable for estimate ${estimateId} (serviceType=${svcType}, visits=${visits}) — will fail closed`);
              }
            }
          } else if (recurringServicesForConversion.length === 0 && supplementStandaloneUnits.length === 1) {
            // Supplemental-only accept (Codex r2 on the pest+rodent removal):
            // a server-priced bait-only estimate carries just the scalar —
            // the standalone unit schedules a real quarterly series (the
            // auto-schedule loop uses this same combinedScheduling), so the
            // prepay term MUST carry its coverage or those visits complete-
            // bill again on top of the prepaid amount. The unit's catalog
            // name is exactly the scheduled rows' service_type, so
            // ensureCoverageRowsForTerm attaches the existing visits.
            const unit = supplementStandaloneUnits[0];
            const CADENCE_VISITS = {
              monthly: 12, bimonthly: 6, every_6_weeks: 9, quarterly: 4, triannual: 3, semiannual: 2, annual: 1,
            };
            coverageServiceType = unit.service.name;
            coverageCadence = unit.service.frequency || undefined;
            coverageVisitCount = CADENCE_VISITS[unit.service.frequency] || 4;
          } else if (recurringServicesForConversion.length > 1) {
            // Unreachable — multi-service prepay_annual is hard-blocked at the top
            // of convertEstimate. Re-assert fail-closed so a future refactor that
            // moves or drops that guard can never silently create an under-stamped
            // (double-billing) multi-service prepay term + invoice here.
            const err = new Error(
              `Annual prepay isn't supported for multi-service plans (${recurringServicesForConversion.length} recurring services) yet — convert as monthly or bill manually.`
            );
            err.code = 'ANNUAL_PREPAY_MULTI_SERVICE_UNSUPPORTED';
            err.isOperational = true;
            err.status = 422;
            err.statusCode = 422;
            throw err;
          }

          try {
            // FAIL-CLOSED: a single-service annual prepay whose coverage service
            // type couldn't be derived (a sparse line → its seeded visits fall
            // back to the generic 'Service' label) would create a term + invoice
            // that refreshTermSnapshot can't stamp → the visits complete-bill
            // again (double bill). coverage_service_type is derived from the SAME
            // name expression the recurring visits use for service_type, so when
            // it IS set stamping matches; when it can't be, refuse and route to
            // manual rather than ship an unstampable term. The catch below voids
            // the draft invoice; the enclosing transaction rolls back the rest.
            if (seasonalPrepayCoverageUnsupported) {
              const err = new Error(
                `Annual prepay isn't supported for the seasonal (Feb–Oct) mosquito program yet — the renewal seeder can't represent its cadence and would place prepaid visits in winter. Convert as monthly or bill the prepay manually.`
              );
              err.code = 'ANNUAL_PREPAY_SEASONAL_CADENCE_UNSUPPORTED';
              err.isOperational = true;
              err.status = 422;
              err.statusCode = 422;
              throw err;
            }
            if (recurringPrepayCoverageInvalid) {
              const err = new Error(
                'Annual prepay can\'t be created for this recurring program — its cadence and visit data disagree (or it is a commercial line), so the converter refused to seed it. Fix the line\'s cadence or bill the prepay manually.'
              );
              err.code = 'ANNUAL_PREPAY_COVERAGE_CADENCE_INVALID';
              err.isOperational = true;
              err.status = 422;
              err.statusCode = 422;
              throw err;
            }
            if ((recurringServicesForConversion.length === 1
              || (recurringServicesForConversion.length === 0 && supplementStandaloneUnits.length === 1))
              && !coverageServiceType) {
              const err = new Error(
                `Couldn't derive annual-prepay coverage for estimate ${estimateId} (the recurring service line has no resolvable name) — convert as monthly or bill the prepay manually.`
              );
              err.code = 'ANNUAL_PREPAY_COVERAGE_UNDERIVABLE';
              err.isOperational = true;
              err.status = 422;
              err.statusCode = 422;
              throw err;
            }
            const AnnualPrepayRenewals = require('./annual-prepay-renewals');
            const annualPrepayTerm = await AnnualPrepayRenewals.createTermForAnnualPrepay({
              customerId,
              sourceEstimateId: estimateId,
              // Recorded below, after the existing-service extension has
              // written its prices.
              deferVisitPriceRecord: prepayVisitPriceRecord,
              prepayInvoiceId: draftInvoiceId,
              planLabel: `${prepayPlanPrefix} Annual Prepay`,
              monthlyRate: termMonthlyRate,
              // The GROSS tax-inclusive prepay value (what the customer pays in
              // total for the year): the net invoice total PLUS the acceptance
              // deposit already collected and credited against it. Admin/portal
              // read the term's prepayAmount as the paid amount and coverage
              // stamping splits it across visits — recording the net would
              // understate the year by the deposit. Residential with no deposit
              // is untaxed so this stays === annualAmount there.
              // The one-time bait-station setup rides the INVOICE but is not
              // annual coverage money (codex #3591 r5 P1): prepay_amount is
              // the coverage-slicing basis (renewals split it across covered
              // visits), so the setup share is excluded — otherwise every
              // covered visit is over-credited by setup/visits during the
              // payment-pending window. TAX-INCLUSIVE subtraction (codex r7
              // P1): a taxable commercial prepay taxes the setup line too,
              // so the coverage basis drops the setup's gross share — the
              // blended prepayTaxRate is exactly the rate create() applies
              // to the whole subtotal. Residential passes no rate (gross ==
              // face), keeping the r5 behavior byte-identical there.
              // The setup's gross share leaves at its FULL effective rate
              // (codex #3591 r56 P1): the blend collects each taxable line
              // at the base county rate, so the fully-taxable setup carries
              // setup × baseRate of the invoice's tax — a blended-rate
              // subtraction left part of that tax inside the coverage
              // basis. Residential (no rate) stays byte-identical.
              // The termite annual plan's OWN setup line (annualPlanSetupFeeAmount)
              // is the SAME kind of one-time, non-coverage money as the
              // rodent bait-station setup above — it rides the invoice but
              // is excluded from the coverage-slicing basis the same way,
              // at its own full effective tax rate (mutually exclusive with
              // prepayRodentSetupAmount by construction — a termite annual
              // estimate is never also a rodent bait estimate).
              // Keep the term's renewal/coverage basis (prepay_amount) at the
              // regular undiscounted annual fee — a first-visit-only discount
              // lowers ONLY the Year-1 invoice total (draftInvoiceAmount) and
              // must never reduce Year-2 termite renewals (termite-annual-
              // renewal-charge.js reads parent.prepay_amount) or visit slicing.
              prepayAmount: draftInvoiceAmount != null
                ? Math.max(0, Math.round((draftInvoiceAmount + appliedPrepayDepositCredit + appliedPrepayFvd + appliedPrepayFvdTaxDelta
                  - (prepayRodentSetupAmount + annualPlanSetupFeeAmount + (mistingInstall ? mistingInstall.amount : 0))
                    * (1 + (hasCommercialRecurring ? (Number(prepayCommercialBaseRate) || 0) : 0))
                  - palmLabTestAmount(palmLabTest)) * 100) / 100)
                : draftInvoiceAmount,
              termStart: termStartDate || null,
              ...(verifyAnnualPrepayTermStart ? { verifyNormalizedStart: verifyAnnualPrepayTermStart } : {}),
              // Coverage config for the single recurring service → visits get
              // stamped on payment. A single service that couldn't be derived
              // fails closed above, so a single-service term always ships WITH
              // coverage; these are undefined only for the (0-recurring) prepay
              // edge, which seeds no visits to double-bill.
              coverageServiceType,
              coverageVisitCount,
              coverageCadence,
              // Sign-before-pay activation: the plan marker lands WITH the
              // term so its first refresh already defers coverage seeding
              // until installation (codex #4819 r7 P1).
              annualPlanVersion: isTermiteAnnualPlanAccept && activationRun
                ? (opts.annualPlanVersion || undefined)
                : undefined,
              conn: database,
            });
            if (!annualPrepayTerm?.id) {
              throw new Error('Annual prepay term was not created');
            }
            annualPrepayTermId = annualPrepayTerm.id;
            if (isTermiteAnnualPlanAccept) {
              // Activation (slice 3a restructure): the ordinary path just
              // minted the real invoice + term for this signed agreement —
              // stamp the terminal 'activated' status in the SAME
              // transaction termite-annual-activation.js is holding the
              // estimate row's lock in, so a concurrent re-drive of
              // activation sees 'activated' the instant this commits and
              // never mints a second invoice/term for the same signature.
              await database('estimates').where({ id: estimateId }).update({
                annual_plan_activation_status: 'activated',
                annual_plan_activated_at: new Date(),
              });
              annualPlanActivationStatus = 'activated';
            }
          } catch (termErr) {
            logger.error(`[estimate-converter] Annual prepay term creation failed for estimate ${estimateId}: ${termErr.message}`);
            if (draftInvoiceId && !usingCallerDatabase) {
              try {
                await InvoiceService.voidInvoice(draftInvoiceId);
              } catch (voidErr) {
                logger.error(`[estimate-converter] Annual prepay invoice void failed for estimate ${estimateId}: ${voidErr.message}`);
              }
            }
            draftInvoiceId = null;
            draftInvoiceAmount = null;
            draftInvoicePayUrl = null;
            throw termErr;
          }
          }
        } else {
          const firstApplicationAmount = standardFirstApplicationAmount;
          const includesFirstApplicationLine = firstApplicationAmount > 0;
          const scheduledServiceId = shouldAttachScheduledServiceToStandardDraftInvoice({
            firstApplicationAmount,
            firstScheduledServiceId,
          }) ? firstScheduledServiceId : undefined;
          const lineItems = [];
          if (setupFeeApplies) {
            lineItems.push({
              description: 'WaveGuard Membership — one-time setup fee',
              quantity: 1,
              unit_price: setupFeeAmount,
            });
          }
          lineItems.push(...mistingInstallInvoiceLines(mistingInstall));
          lineItems.push(...palmLabTestInvoiceLines(palmLabTest));
          if (firstApplicationAmount > 0) {
            // GATE_INVOICE_ESTIMATE_DISCOUNT_LINES: the WaveGuard tier and the
            // estimate's own discount as their own lines (same total).
            lineItems.push(...await require('./estimate-first-application-invoice').itemizeFirstApplicationDiscounts({
              estimateId, customerId, scheduledServiceId: firstScheduledServiceId,
              lines: [{
                description: 'First service application',
                quantity: 1,
                unit_price: firstApplicationAmount,
              }],
            }, database));
          }
          // Acceptance deposit credits against this first invoice through
          // create()'s depositCredit param — create() caps the request
          // against its own post-discount, after-tax total (a pre-tax cap
          // here under-applied the credit on taxed or discounted invoices
          // and stranded the difference on the ledger) and reports the
          // effective amount back; any remainder stays on the deposit
          // ledger. ATOMIC: the credit line exists IFF the ledger consumed
          // exactly that amount in the same transaction — a consumption
          // failure or an allocation mismatch (a refund landed between read
          // and consume) rolls the invoice back, and one retry re-reads the
          // fresh, possibly shrunken balance. Never a discounted invoice
          // beside an unconsumed deposit row.
          const { pendingDepositCredit, consumeDepositCredit } = require('./estimate-deposits');
          const invoiceSubtotal = (setupFeeApplies ? setupFeeAmount : 0) + (mistingInstall ? mistingInstall.amount : 0) + palmLabTestAmount(palmLabTest) + firstApplicationAmount;
          const invoiceTitle = mistingInstall
            ? (includesFirstApplicationLine ? 'Mosquito Misting System Installation + First Application' : 'Mosquito Misting System Installation')
            : setupFeeApplies && includesFirstApplicationLine
            ? 'WaveGuard Membership Setup + First Application'
            : (setupFeeApplies ? 'WaveGuard Membership Setup' : 'First Service Application');
          const invoiceNotes = mistingInstall
            ? `Auto-generated from accepted estimate #${estimateId}. Customer selected pay per application — $${mistingInstall.amount.toFixed(2)} system installation${includesFirstApplicationLine ? ' plus first application' : ''}${setupFeeApplies ? ` plus $${setupFeeAmount.toFixed(2)} setup fee` : ''}.`
            : setupFeeApplies && includesFirstApplicationLine
            ? `Auto-generated from accepted estimate #${estimateId}. Customer selected pay per application — $${setupFeeAmount.toFixed(2)} setup fee plus first application.`
            : (setupFeeApplies
                ? `Auto-generated from accepted estimate #${estimateId}. Customer selected pay per application — $${setupFeeAmount.toFixed(2)} setup fee only.`
                : `Auto-generated from accepted estimate #${estimateId}. Customer selected pay per application — first application only.`);
          let inv = null;
          let appliedDepositCredit = 0;
          for (let attempt = 0; attempt < 2 && !inv; attempt += 1) {
            let requestedDepositCredit = 0;
            let depositLedgerReadFailed = false;
            try {
              inv = await database.transaction(async (trx) => {
                await acquireConverterInvoiceDepositLocks(trx, {
                  estimateId, customerId, scheduledServiceId,
                  nonblocking: nonblockingInvoiceLocks,
                });
                let depositCredit;
                try {
                  depositCredit = await pendingDepositCredit(estimateId, trx);
                } catch (ledgerErr) {
                  depositLedgerReadFailed = true;
                  throw new Error(`deposit ledger read failed for standard invoice (estimate ${estimateId}): ${ledgerErr.message}`);
                }
                requestedDepositCredit = depositCredit ? Number(depositCredit.amount) : 0;
                const FirstVisitDiscount = require('./estimate-first-visit-discount');
                const pendingStandardFvd = await FirstVisitDiscount.pendingFirstVisitDiscount(
                  estimateId,
                  trx,
                  { estimateData },
                );
                const standardLineItems = [...lineItems];
                const standardFvdLine = pendingStandardFvd
                  ? FirstVisitDiscount.firstVisitDiscountLine(
                    pendingStandardFvd,
                    FirstVisitDiscount.lineItemsNetSubtotal(standardLineItems),
                    estimateId,
                  )
                  : null;
                if (standardFvdLine) standardLineItems.push(standardFvdLine);
                const created = await InvoiceService.create({
                  database: trx,
                  customerId,
                  scheduledServiceId,
                  title: invoiceTitle,
                  lineItems: standardLineItems,
                  notes: invoiceNotes,
                  dueDate: etDateString(),
                  ...(requestedDepositCredit > 0
                    ? { depositCredit: { amount: requestedDepositCredit, estimateId } }
                    : {}),
                });
                if (created?.id && standardFvdLine) {
                  await FirstVisitDiscount.claimFirstVisitDiscount({
                    estimateId,
                    invoiceId: created.id,
                    amount: Math.abs(standardFvdLine.unit_price),
                    label: standardFvdLine.description,
                    trx,
                  });
                }
                const effectiveDepositCredit = Number(created?.applied_deposit_credit) || 0;
                if (created?.id && effectiveDepositCredit > 0) {
                  const allocated = await consumeDepositCredit({
                    estimateId,
                    amount: effectiveDepositCredit,
                    invoiceId: created.id,
                    trx,
                  });
                  if (Math.round(allocated * 100) !== Math.round(effectiveDepositCredit * 100)) {
                    throw new Error(`deposit allocation mismatch (applied ${effectiveDepositCredit}, allocated ${allocated})`);
                  }
                }
                appliedDepositCredit = effectiveDepositCredit;
                // Durable combined-invoice provenance (Codex P1, PR #5021
                // pre-push; owner ruling 2026-09-27) — same transaction,
                // so a failure here rolls the whole invoice mint back
                // rather than leaving an unstamped combined invoice.
                if (created?.id && scheduledServiceId) {
                  await stampCombinedFirstApplicationInvoiceCoverage(trx, {
                    invoiceId: created.id, anchorId: scheduledServiceId, memberIds: combinedInvoiceMemberIds,
                  });
                }
                return created;
              });
              if (inv && appliedDepositCredit > 0 && appliedDepositCredit < requestedDepositCredit) {
                logger.warn(`[estimate-converter] deposit partially applied for estimate ${estimateId}`, {
                  applied: appliedDepositCredit,
                  remainder: Math.round((requestedDepositCredit - appliedDepositCredit) * 100) / 100,
                });
              }
            } catch (err) {
              appliedDepositCredit = 0;
              if (err?.retryableAcceptInvoiceLock) throw err;
              if (attempt === 0) {
                logger.warn(`[estimate-converter] invoice+deposit transaction failed for estimate ${estimateId} — retrying with a fresh ledger read: ${err.message}`);
              } else {
                // The surrounding invoice block is best-effort (its outer
                // catch logs and continues), so a paid deposit could end up
                // accepted with no credit and no signal. Gate on the ledger
                // balance (not the applied amount — create() may have thrown
                // before reporting one) and raise an explicit reconciliation
                // hold for a human before this throw is swallowed.
                if (requestedDepositCredit > 0 || depositLedgerReadFailed) {
                  try {
                    const { triggerNotification } = require('./notification-triggers');
                    await triggerNotification('estimate_deposit_reconcile_needed', { estimateId });
                  } catch (notifyErr) {
                    logger.error(`[estimate-converter] failed to raise deposit reconciliation alert for estimate ${estimateId}: ${notifyErr.message}`);
                  }
                }
                throw err;
              }
            }
          }
          draftInvoiceId = inv?.id || null;
          // The customer-facing amount is the invoice's actual after-tax,
          // after-credit total — the same figure the /pay page collects.
          draftInvoiceAmount = inv ? (Number(inv.total) || 0) : invoiceSubtotal;
          draftInvoicePayUrl = inv?.token ? `/pay/${inv.token}` : null;
        }
      }
      // An estimate-accept ANNUAL PREPAY billed the non-member rodent setup as
      // its own line (frozenRodentBaitSetupAmount). Ledger it against the
      // prepay on the rodent series root the scheduling above created
      // (codex #3591 r37 P1) — the same setup_fee_claims record the switch /
      // secure / prepay-on-book mints write — so a later void/refund of this
      // prepay re-stamps the per-application claim
      // (InvoiceService.restoreRetiredSetupFeeClaimForPrepay) instead of
      // silently forgiving the setup. Fail closed: inside the accept
      // transaction, a ledger failure fails the accept rather than minting a
      // prepay whose setup could never be restored.
      if (billingTerm === 'prepay_annual' && draftInvoiceId && frozenRodentBaitSetupAmount(estimateData) > 0) {
        const { authoritativeServiceKey, recordSetupFeeClaimForInvoice, assertFrozenRodentSetupStillOwed } = require('./secure-appointment-plans');
        // Gained-family recheck under the customer-row lock (codex #3591
        // r79 P1): a qualifying booking that committed since the unlocked
        // pre-accept reconciliation waives a RESIDENTIAL setup — refuse
        // retryably so a refresh reprices the quote without it. Commercial
        // bait is never family-waived, so it is exempt.
        if (!estimateRodentBaitIsCommercial(estimateData)) {
          await assertFrozenRodentSetupStillOwed(database, customerId);
        }
        const roots = await database('scheduled_services')
          .where({ source_estimate_id: estimateId, customer_id: customerId })
          .whereNull('recurring_parent_id')
          .whereNotIn('status', ['cancelled', 'canceled', 'rescheduled'])
          .select('id', 'service_type', 'service_id');
        let rodentRoot = null;
        for (const root of roots || []) {
          if ((await authoritativeServiceKey(database, root)) === 'rodent_bait') { rodentRoot = root; break; }
        }
        // No root yet (manual Mark Won runs skipAutoSchedule — the series is
        // seeded by the operator afterwards): the record is still written,
        // anchor-less, keyed to the prepay invoice (codex #3591 r39 P1). The
        // term-cancel restore resolves the anchor THEN, from the term's
        // source estimate, so a refund of this prepay can still put the
        // setup obligation back on the series that was booked later.
        await recordSetupFeeClaimForInvoice(database, {
          invoiceId: draftInvoiceId,
          anchorId: rodentRoot ? rodentRoot.id : null,
          amount: frozenRodentBaitSetupAmount(estimateData),
          estimateId,
        });
        if (!rodentRoot) {
          logger.info(`[estimate-converter] Estimate ${estimateId}: prepay billed the rodent setup before any series root exists — claim ledgered anchor-less; the restore resolves the root from the estimate`);
        }
      }
      if (draftInvoiceId && autoSendInvoice && canAutoSendDraftInvoice({ billingTerm, annualPrepayTermId })) {
        try {
          const InvoiceService = require('./invoice');
          invoiceDelivery = await InvoiceService.sendViaSMSAndEmail(draftInvoiceId, {
            // Estimate accept: the customer asked for this invoice (dispute-hold exempt).
            holdExempt: 'customer',
            payUrlParams: {
              source: 'estimate',
              saveCard: '1',
              // Recurring accepts require a method on file — keeps this
              // inline param set in lockstep with estimateInvoicePayUrlParams
              // (Codex #2507 P1). Display hint only: the pay endpoints
              // enforce the requirement server-side from billing_mode.
              saveRequired: '1',
              billingTerm,
            },
          });
        } catch (deliveryErr) {
          invoiceDelivery = {
            ok: false,
            sms: { ok: false },
            email: { ok: false },
            error: deliveryErr.message,
          };
          logger.error(`[estimate-converter] Draft invoice delivery failed for estimate ${estimateId}: ${deliveryErr.message}`);
        }
      }
    } catch (err) {
      if (err?.retryableAcceptInvoiceLock) throw err;
      if (billingTerm === 'prepay_annual') {
        logger.error(`[estimate-converter] Annual prepay invoice/term creation failed for estimate ${estimateId}: ${err.message}`);
        if (draftInvoiceId && !usingCallerDatabase) {
          try {
            const InvoiceService = require('./invoice');
            await InvoiceService.voidInvoice(draftInvoiceId);
          } catch (voidErr) {
            logger.error(`[estimate-converter] Failed to void incomplete annual prepay invoice ${draftInvoiceId}: ${voidErr.message}`);
          }
        }
        throw err;
      }
      // Don't let standard setup invoice creation block the conversion.
      // Virginia can manually draft the setup invoice if this misfires.
      logger.error(`[estimate-converter] Draft invoice creation failed for estimate ${estimateId}: ${err.message}`);
    }

    let recurringScheduleCheck = { ok: true, gaps: [] };
    try {
      // A nested Knex transaction uses a savepoint when acceptance owns the
      // transaction, so an audit SQL error cannot poison later acceptance writes.
      recurringScheduleCheck = await database.transaction((auditTrx) =>
        verifyAcceptedRecurringSchedule(auditTrx, { estimateId, customerId, bookedAppointmentIds: opts.bookedAppointmentIds }));
    } catch (err) {
      recurringScheduleCheck = { ok: false, gaps: [], error: 'verification_failed' };
      logger.warn(`[estimate-converter] recurring schedule verification failed for estimate ${estimateId}: ${err.message}`);
    }
    // A carded preview runs this inside a rolled-back transaction: its log
    // line says so, so production logs never claim a conversion that was
    // never committed (codex #6113 r60).
    const dryRunLabel = opts.sideEffects && opts.sideEffects.dryRun === true ? 'DRY RUN (rolled back, nothing converted): ' : '';
    logger.info(`[estimate-converter] ${dryRunLabel}Estimate ${estimateId} converted: customer ${customerId} → ${tier} tier, $${convertedMonthlyRate}/mo customer rate ($${monthlyRate}/mo from this estimate), ${scheduledCount} services scheduled, recurringScheduleOk=${recurringScheduleCheck.ok}, billingTerm=${billingTerm}, draftInvoiceId=${draftInvoiceId || 'none'}`);

    const membershipEmail = {
      customerId,
      effectiveDate: termStartDate || new Date(),
      sourceId: `estimate:${estimateId}`,
      membershipTier: tier,
      // The email describes the customer's membership — the post-conversion
      // customer rate (summed on add-on accepts), not this estimate's slice.
      monthlyRate: convertedMonthlyRate,
      billingCadence: billingCadence?.periodLabel || (billingTerm === 'prepay_annual' ? 'annual prepay' : 'monthly'),
      // Explicit lane + fee (#3140): sendMembershipStarted gates its rate
      // rows on the lane, and the explicit params are REQUIRED here — this
      // send can race the uncommitted accept transaction, so the email
      // service's row-fallback could resolve the stale pre-accept lane.
      // The fee is THIS acceptance's per-application amount (codex #3271
      // r2), which may deliberately differ from the preserved customer-level
      // stamp on an add-on accept — see
      // emailPerApplicationAmountForConversion. NULL on multi-service
      // accepts (the email row blanks and drops).
      billingLane: acceptedBillingLaneForConversion({
        billingTerm,
        preservesExistingMembership,
        customerBillingMode: effectiveCustomer.billing_mode || null,
        waveguardTier: commercialOnlyRecurring ? 'Commercial' : (tier === 'none' ? null : tier),
        monthlyRate: convertedMonthlyRate,
      }),
      perApplicationAmount: emailPerApplicationAmountForConversion({
        recurringUnitCount,
        perApplicationAmount,
      }),
      includedServices: recurringServicesForConversion
        .map((svc) => svc.name || svc.serviceName || svc.service_name || svc.label)
        .filter(Boolean)
        .join(', '),
    };

    if (opts.skipMembershipEmail !== true && !suppressRecurringConversion && !commercialOnlyRecurring) {
      void fx.run({ type: 'customer_email', target: 'membership_started' }, () => AccountMembershipEmail.sendMembershipStarted(membershipEmail)
        .catch((err) => logger.warn(`[estimate-converter] membership.started email failed for customer ${customerId}: ${err.message}`)));
    }

    // Commercial recurring follow-ups aren't auto-scheduled yet — surface it so
    // the team sets up the schedule manually (fire-and-forget; never blocks the
    // accept). Only the initial visit was scheduled above.
    let commercialScheduleNotification = null;
    if (hasCommercialRecurring && !suppressRecurringConversion) {
      // skipAutoSchedule (manual Mark Won) schedules NOTHING; the normal path
      // schedules only the initial visit. Reflect what actually happened so
      // dispatch knows whether the first appointment also needs creating.
      const nothingScheduled = skipAutoSchedule || scheduledCount === 0;
      const scheduleNote = nothingScheduled
        ? 'No visits were auto-scheduled — set up the full commercial visit schedule (including the first visit) manually.'
        : 'Initial visit scheduled — set up the remaining recurring commercial visits manually.';
      logger.warn(`[estimate-converter] Commercial recurring estimate ${estimateId} (customer ${customerId}) accepted — ${scheduleNote} (commercial cadence auto-scheduling not yet supported).`);
      const notificationPayload = buildCommercialSchedulePayload({ customer, customerId, estimateId, scheduleNote });
      // In-transaction callers (public accept, manual Mark Won) dispatch this
      // post-commit from the returned payload — notifyAdmin writes through the
      // GLOBAL pool, so firing it here would alert staff about a commercial
      // schedule even when the outer transaction rolls the acceptance back.
      commercialScheduleNotification = dispatchOrDeferAcceptBell(fx, opts, {
        target: 'commercial_schedule', payload: notificationPayload, failLabel: 'commercial-schedule admin notify',
      });
    }

    // Per-application fee park (DATA-001) — same dispatch-or-defer contract
    // as the commercial-schedule bell above.
    if (perApplicationFeeNotification && opts.deferCommercialScheduleNotification !== true) {
      dispatchAcceptBell(fx, {
        target: 'per_application_fee', payload: perApplicationFeeNotification, failLabel: 'per-application fee admin notify',
      });
      perApplicationFeeNotification = null; // fired — nothing to defer
    }

    // Combined-tier upgrade review (owner case 2026-08-05): when this
    // accept RAISED the customer's membership tier by combining with existing
    // plans, staff must decide whether the new tier's discount also extends
    // to the EXISTING series' contracted per-visit rates. The quote card
    // promises the combined tier "discounts additions without repricing
    // current service", so nothing here reprices automatically — the owner
    // rules per customer. Same deferral contract as the commercial-schedule
    // notification: in-transaction callers dispatch post-commit so a
    // rolled-back accept can't page staff.
    let tierUpgradeNotification = null;
    // Existing-service extension (owner 2026-08-10): apply the frozen
    // snapshot plan the estimate displayed. Runs on SNAPSHOT/ACTIVATED tier
    // agreement, NOT on the persisted-tier upgrade check below (codex #3338
    // r2): a stale-stamped Silver customer whose rows only re-earn Silver
    // still displayed the extension card, and gating the apply on the
    // stored tier rising would leave that advertised discount unapplied.
    // The helper itself no-ops without a tier-matching frozen plan, so
    // legacy estimates and non-upgrades stay untouched. Savepoint-confined
    // — a failed extension rolls back only itself (writes + audit
    // together) and the accept falls back to the 2026-08-05 review copy;
    // the accepted plan is never lost to its discount extension.
    let extension = null;
    if (!suppressRecurringConversion && !commercialOnlyRecurring
      && priorQualifyingKeys.length > 0
      && tier && tier !== 'none') {
      try {
        extension = await database.transaction((sp) => applyFrozenExistingServiceExtension({
          database: sp,
          customerId,
          estimateId,
          estimateData,
          activatedTier: tier,
          monthlyLaneMember: preservesExistingMembership === true,
          priorQualifyingKeys,
        }));
      } catch (extErr) {
        logger.warn(`[estimate-converter] existing-service tier extension failed (falling back to review notice): ${extErr.message}`);
        // A throw here means the gate/plan/tier preconditions all passed
        // (the plan-less paths return before the first await), so the
        // customer accepted an ADVERTISED extension — a failed apply must
        // page staff, never vanish with the rolled-back savepoint (codex
        // #3338 r16: on a tier-equal customer neither notification operand
        // would otherwise be true).
        extension = {
          applied: false,
          repricedRowCount: 0,
          families: [],
          familyLines: [],
          creditAmount: 0,
          creditLines: [],
          skippedFamilies: [],
          reviewFamilies: ['existing-service extension failed at accept — apply manually'],
          dirtyFamilies: [],
          monthlyRateReviewNeeded: false,
        };
      }
    }
    // Stamp-time price check baseline for the year this accept created: the
    // covered visits' prices as the accept leaves them (the extension above is
    // the accept's last visit price write). Never for a term this accept only
    // reused: its baseline is the one from its own mint.
    if (annualPrepayTermId && prepayVisitPriceRecord.termCreated) {
      await require('./annual-prepay-renewals').recordMintVisitPrices(annualPrepayTermId, database);
    }
    const extensionApplied = extension?.applied === true;
    // A frozen plan that applied NOTHING but parked work (all rows drifted,
    // monthly-lane snapshot, missing identities) must still page staff
    // (codex #3338 r10 sibling): the customer accepted a card that
    // advertised automatic application, so silence is not an option even
    // when the persisted tier didn't move.
    const extensionNeedsReview = !!extension && !extensionApplied
      && (extension.reviewFamilies.length > 0
        || extension.skippedFamilies.length > 0
        || extension.monthlyRateReviewNeeded === true);
    // Upgrade REVIEW alert = the activated tier outranks the customer's
    // PERSISTED tier (codex #3228 r2) — not the tier the prior rows alone
    // would derive. A stale-stamped Gold customer whose rows only support
    // Silver is a downgrade (no "upgrade" alert), while a Bronze-stamped
    // legacy customer whose existing rows already supported Silver gets the
    // review alert the moment an accept actually moves the stored tier up.
    // An APPLIED extension always notifies, upgrade or not — money moved;
    // so does a frozen plan that parked for review.
    // Staff kept every current service at its price on the estimate: the
    // upgrade itself leaves nothing to review.
    const everyPriorKept = extension?.keptFamilies?.length === priorQualifyingKeys.length;
    if (!suppressRecurringConversion && !commercialOnlyRecurring
      && priorQualifyingKeys.length > 0
      && tier && tier !== 'none'
      && (extensionApplied || extensionNeedsReview
        || (isMembershipTierUpgrade(effectiveCustomer.waveguard_tier, tier) && !everyPriorKept))) {
      const tierReviewPayload = buildTierReviewPayload({
        customer, customerId, estimateId, tier, discount, extension, extensionApplied, effectiveCustomer,
        estimateQualifyingKeys, priorQualifyingKeys, combinedServiceCount,
      });
      tierUpgradeNotification = dispatchOrDeferAcceptBell(fx, opts, {
        target: 'tier_upgrade', payload: tierReviewPayload, failLabel: 'tier-upgrade admin notify',
      });
    }

    // Persist the extension OUTCOME onto the frozen snapshot (codex #3338
    // r19): the accepted read-only recap keeps showing the extension ONLY
    // when it actually applied — an accept whose plan parked for review
    // moved no money and must not read as repriced. Stamped HERE, the
    // single choke point every conversion entrypoint passes through;
    // read-modify-write inside the caller's transaction, so the accept
    // path's own estimate_data write (which lands before conversion) is
    // extended, never clobbered. Outcome is written only when a frozen
    // plan was actually in play — legacy/plan-less accepts stay untouched.
    // Never blocks the accept.
    const extensionHadPlanInPlay = !!extension
      && (extension.applied === true
        || extension.reviewFamilies.length > 0
        || extension.skippedFamilies.length > 0
        || extension.monthlyRateReviewNeeded === true);
    if (extensionHadPlanInPlay) {
      try {
        const outcomeRow = await database('estimates').where({ id: estimateId }).first('estimate_data');
        const outcomeIsString = typeof outcomeRow?.estimate_data === 'string';
        const outcomeData = outcomeIsString
          ? JSON.parse(outcomeRow.estimate_data)
          : (outcomeRow?.estimate_data || null);
        if (outcomeData?.membershipSnapshot) {
          outcomeData.membershipSnapshot.extensionOutcome = {
            applied: extension.applied === true,
            // Families whose frozen plan was honored IN FULL — the
            // committed recap projects only these (codex #3338 r26: a
            // partially-applied accept must not display parked families or
            // appointments as repriced).
            appliedFamilies: extension.families.filter(
              (key) => !extension.dirtyFamilies.includes(key),
            ),
            repricedRowCount: extension.repricedRowCount,
            creditAmount: extension.creditAmount,
            familyLines: extension.familyLines,
            creditLines: extension.creditLines,
            reviewFamilies: extension.reviewFamilies,
            skippedFamilies: extension.skippedFamilies,
            monthlyRateReviewNeeded: extension.monthlyRateReviewNeeded === true,
          };
          await database('estimates').where({ id: estimateId }).update({
            estimate_data: outcomeIsString ? JSON.stringify(outcomeData) : outcomeData,
          });
        }
      } catch (outcomeErr) {
        logger.warn(`[estimate-converter] extension outcome stamp skipped: ${outcomeErr.message}`);
      }
    }

    // Plan-rate review alert (owner ruling 2026-08-06): a legacy multi-plan
    // customer's re-quote landed on the un-splittable path — their scalar
    // was REPLACED with this accept's slices while other live plan families
    // exist, and the pre-ledger amounts could not be attributed. This is
    // the exact case the owner previously discovered by hand; the ledger
    // records this accept's slices so the NEXT re-quote splits correctly,
    // and this alert asks the owner to eyeball the rate once. Same deferred
    // post-commit mechanics as the tier alert above.
    let planRateReviewNotification = null;
    if (planRateReviewNeeded) {
      const planReviewPayload = buildPlanRateReviewPayload({ customer, customerId, estimateId, convertedMonthlyRate, effectiveCustomer });
      planRateReviewNotification = dispatchOrDeferAcceptBell(fx, opts, {
        target: 'plan_rate_review', payload: planReviewPayload, failLabel: 'plan-rate review notify',
      });
    }

    // Welcome SMS for new recurring signups — unified across every accept
    // path (public self-accept, manual Mark Won, annual prepay). Previously
    // this text only fired when an admin scheduled the recurring appointment,
    // so customers who self-accepted online got the membership email but no
    // welcome text. sendNewRecurringWelcome is idempotent (sms_sequences
    // guard), so it won't double-send if the admin-schedule path also runs.
    // wasNewRecurringSignup gates it to genuinely new customers; all tiers are
    // included (Bronze too).
    const welcomeSms = buildWelcomeSmsPayload({
      send: opts.skipWelcomeSms !== true && !suppressRecurringConversion && wasNewRecurringSignup && !commercialOnlyRecurring,
      customerId, customer, firstScheduledServiceId, recurringPattern: acceptedPlanFrequency || inferredFrequencyKey || null,
    });

    // Only send inline when we own the connection. When a caller runs the
    // conversion inside its own transaction (opts.database), the customer /
    // notification_prefs rows may be uncommitted — sendCustomerMessage reads
    // them through the global pool and would block as NO_CONSENT_RECORD, and a
    // later rollback would strand the SMS + audit side effects. Those callers
    // get `welcomeSms` back in the result and fire it after commit.
    if (welcomeSms && !usingCallerDatabase) {
      void fx.run({ type: 'customer_sms', target: 'new_recurring_welcome', recipient: AcceptEffects.maskPhone(welcomeSms.customer?.phone) }, () => sendNewRecurringWelcome(welcomeSms)
        .catch((err) => logger.warn(`[estimate-converter] welcome SMS failed for customer ${customerId}: ${err.message}`)));
    }

    return {
      customerId,
      tier,
      discount,
      // Post-conversion customer rate (summed on add-on accepts). The
      // estimate's own slice rides beside it for callers that need it.
      monthlyRate: convertedMonthlyRate,
      estimateMonthlyRate: monthlyRate,
      serviceCount,
      scheduledCount,
      recurringScheduleCheck,
      requiresManualRecurringScheduling: hasCommercialRecurring,
      firstScheduledServiceId,
      // Additive (Codex r2 on #6412): the earliest date among the units this
      // conversion auto-scheduled; null when none was inserted.
      earliestScheduledUnitDate,
      // Additive (Codex round-12 P2, PR #5021): ids of same-trip sibling
      // parents actually promoted for THIS accept's reserved slot — empty
      // for every non-reservation or single-program accept. Callers that
      // mint their OWN combined first-application invoice after
      // convertEstimate returns (estimate-public.js) pass this straight
      // through to stampCombinedFirstApplicationInvoiceCoverage's
      // memberIds instead of guessing membership by date.
      combinedInvoiceMemberIds,
      billingTerm,
      draftInvoiceId,
      draftInvoiceAmount,
      draftInvoicePayUrl,
      invoiceDelivery,
      // The just-created (or, for a standard prepay_annual accept, the
      // regular) annual_prepay_terms id — null whenever no term was
      // created (standard billingTerm, or a termite annual-plan accept
      // parked awaiting signature). termite-annual-activation.js reads
      // this to stamp the signed agreement's consent onto the right term.
      annualPrepayTermId,
      // 'awaiting_signature' when this accept parked the termite annual
      // plan pending e-signature (slice 3a); 'activated' once a later
      // activation run has billed it; null for every other accept. Mirrors
      // estimates.annual_plan_activation_status.
      annualPlanActivationStatus,
      // A flat commercial-only plan is NOT a WaveGuard membership — don't hand
      // back a membership-started payload (callers like manual Mark Won fire the
      // returned email post-commit, which would send WaveGuard copy with a
      // non-member 'none'/'Commercial' tier).
      membershipEmail: commercialOnlyRecurring ? null : membershipEmail,
      welcomeSms,
      // Non-null ONLY when opts.deferCommercialScheduleNotification asked for
      // it (dispatched inline otherwise) — so callers can dispatch whatever
      // comes back without double-send risk.
      commercialScheduleNotification,
      // Same deferral contract as commercialScheduleNotification (DATA-001).
      perApplicationFeeNotification,
      // Misting install office bell: same deferral contract as commercialScheduleNotification.
      mistingInstallNotification,
      // Same deferral contract as commercialScheduleNotification.
      tierUpgradeNotification,
      planRateReviewNotification,
      deferredFollowUpReminderRows,
      serviceMode: suppressRecurringConversion ? 'one_time' : 'recurring',
      recurringConversionSkipped: suppressRecurringConversion,
    };
  },
};

// Per-property duplicate-series scope for checkActiveSeriesLocked /
// findActiveRecurringSeries — shared by conversion AND the wizard
// self-book series activation (codex #3504 r4: the booking guard without
// this scope reads a customer's property-A series as a duplicate of the
// property-B plan and strips the new parent's pricing). Unparseable /
// absent address AND no property link → null → the exact legacy
// customer+family guard. Keys are unit-aware (codex #3431 r2): the scope
// carries its own candidate-key builders so the seeder compares parents
// in the same mode the estimate key was built in; makeEstimateScopeKeys
// keeps the whole street portion (unit lines survive — codex #3244 r5)
// and a property_id-linked estimate scopes even with a blank/rejected
// address (codex #3431 r4).
async function buildSeriesAddressScope(database, estimate, customerId) {
  if (!estimate?.address && !estimate?.property_id) return null;
  const { makeEstimateScopeKeys } = require('./estimate-property-linkage');
  const scopeKeys = estimate?.address ? makeEstimateScopeKeys(estimate.address) : null;
  const estimateStreet = scopeKeys ? scopeKeys.estimateKey : '';
  let customerPrimaryStreet = '';
  let customerPrimaryBlind = '';
  let customerPrimaryRetained = '';
  if (scopeKeys) {
    try {
      const custRow = await database('customers').where({ id: customerId }).first('address_line1', 'address_line2', 'city', 'zip');
      customerPrimaryStreet = scopeKeys.primaryKey(custRow?.address_line1, custRow?.address_line2, custRow?.city, custRow?.zip);
      customerPrimaryBlind = scopeKeys.blindKey(custRow?.address_line1, custRow?.address_line2, custRow?.city, custRow?.zip);
      customerPrimaryRetained = scopeKeys.candidateKey(custRow?.address_line1, custRow?.address_line2, custRow?.city, custRow?.zip);
    } catch { /* scope falls back to stamped addresses only */ }
  }
  if (!estimateStreet && !estimate?.property_id) return null;
  return {
    estimateStreet,
    customerPrimaryStreet,
    customerPrimaryBlind,
    customerPrimaryRetained,
    blindEstimateKey: scopeKeys ? scopeKeys.blindEstimateKey : '',
    estimatePropertyId: estimate?.property_id ? String(estimate.property_id) : null,
    candidateKey: scopeKeys ? scopeKeys.candidateKey : null,
    candidateKeyFromRaw: scopeKeys ? scopeKeys.candidateKeyFromRaw : null,
    blindKey: scopeKeys ? scopeKeys.blindKey : null,
    blindKeyFromRaw: scopeKeys ? scopeKeys.blindKeyFromRaw : null,
  };
}

module.exports = EstimateConverter;
module.exports.reservedAcceptPerVisitSplit = reservedAcceptPerVisitSplit;
module.exports.autoScheduleUnitPerVisitAmounts = autoScheduleUnitPerVisitAmounts;
module.exports.unpricedMultiUnitAlertPayload = unpricedMultiUnitAlertPayload;
module.exports.sendAcceptBell = sendAcceptBell;
module.exports.isAutoScheduledCombinedInvoiceSibling = isAutoScheduledCombinedInvoiceSibling;
module.exports.buildSeriesAddressScope = buildSeriesAddressScope;
module.exports.visitCountAliasValues = visitCountAliasValues;
module.exports.visitCountFieldsConflict = visitCountFieldsConflict;
module.exports.visitCountFieldsInvalid = visitCountFieldsInvalid;
module.exports.findGrassTypeDeep = findGrassTypeDeep;
module.exports.grassTypeToPersist = grassTypeToPersist;
module.exports.calculateAnnualPrepayAmount = calculateAnnualPrepayAmount;
module.exports.countTierQualifyingRecurringServices = countTierQualifyingRecurringServices;
module.exports.tierQualifyingRecurringServiceKeys = tierQualifyingRecurringServiceKeys;
module.exports.combinedTierQualifyingCount = combinedTierQualifyingCount;
module.exports.priorQualifyingKeysFromSnapshot = priorQualifyingKeysFromSnapshot;
module.exports.isMembershipTierUpgrade = isMembershipTierUpgrade;
module.exports.determineTier = determineTier;
module.exports.hasWaveGuardSetupService = hasWaveGuardSetupService;
module.exports.nonDiscountableRecurringAnnualFloor = nonDiscountableRecurringAnnualFloor;
module.exports.recurringServiceKey = recurringServiceKey;
// The office's manual accept registers, after its commit, the reminders this converter deferred for the visits it
// seeded inside the accept's transaction (deferFollowUpReminderRegistration; estimate-manual-acceptance.js).
module.exports.registerSeededFollowUpReminders = registerSeededFollowUpReminders;
// The phone-yes card's tap (call-phone-yes-accept.js) checks that the plan it priced is on a pest cadence catalog row.
module.exports.PEST_CADENCE_CATALOG_KEYS = PEST_CADENCE_CATALOG_KEYS;
module.exports.seedingFamilyKey = seedingFamilyKey;
module.exports.isCommercialRecurringLine = isCommercialRecurringLine;
module.exports.seedRecurringFollowUpsForParent = seedRecurringFollowUpsForParent;
module.exports.isPalmInjectionFamily = isPalmInjectionFamily;
module.exports.guardServiceTypeFor = guardServiceTypeFor;
module.exports.PREPAY_COVERAGE_INVALID = PREPAY_COVERAGE_INVALID;
module.exports.recurringServiceForScheduledRow = recurringServiceForScheduledRow;
module.exports.termiteStationsRentedUpdate = termiteStationsRentedUpdate;
module.exports.foldTermiteRentalIntoBait = foldTermiteRentalIntoBait;
module.exports.estimateHasCommercialOneTime = estimateHasCommercialOneTime;
// The $99 WaveGuard setup fee — exported so the /secure plan-choice lane
// (secure-appointment-plans.js) discloses/stamps the SAME fee this converter
// invoices on standard accepts. Never hardcode 99 elsewhere.
module.exports.WAVEGUARD_SETUP_FEE = WAVEGUARD_SETUP_FEE;
module.exports.frozenSetupFeeAmount = frozenSetupFeeAmount;
module.exports.frozenRodentBaitSetupAmount = frozenRodentBaitSetupAmount;
module.exports.estimateRodentBaitIsCommercial = estimateRodentBaitIsCommercial;
// Annual prepay supports exactly ONE recurring coverage unit — the same math
// as convertEstimate's fail-closed ANNUAL_PREPAY_MULTI_SERVICE_UNSUPPORTED
// guard (recurring.services lines + any supplemental companion a solo primary
// absorbs into one combo visit). Shared with the public /deposit-intent mirror
// so a deposit is never collected for a prepay the converter will 422.
module.exports.annualPrepayRecurringUnitCount = function annualPrepayRecurringUnitCount(estimateData = {}) {
  // MUST mirror convertEstimate's recurringUnitCount exactly — the public
  // deposit-intent flow gates on this helper, and a mismatch collects a
  // prepay deposit that acceptance later 422s (Codex r2 on the pest+rodent
  // removal). Same source of truth: recurring lines + fromSupplement
  // standalone units (combine dedupes a line + duplicate scalar to one).
  // The rental rider is folded/dropped exactly as conversion does (codex P1
  // round 5): counting the raw rider row read a rental-only bait estimate
  // as a two-unit plan and rejected the prepay conversion actually allows.
  const recurring = foldTermiteRentalIntoBait(recurringServicesFromEstimateData(estimateData));
  const { standalone } = combineRecurringServicesForScheduling(recurring, {
    acceptFrequency: estimateData?.customerSelection?.frequency || null,
    supplementalCompanions: supplementalCompanionLines(estimateData),
  });
  return recurring.length + standalone.filter((unit) => unit.fromSupplement).length;
};
module.exports.recurringServicesFromEstimateData = recurringServicesFromEstimateData;
module.exports.normalizeBondTermService = normalizeBondTermService;
module.exports.combineRecurringServicesForScheduling = combineRecurringServicesForScheduling;
module.exports.reservedRowComboRewrites = reservedRowComboRewrites;
module.exports.combinedRewriteUpdate = combinedRewriteUpdate;
module.exports.explicitServiceCadence = explicitServiceCadence;
module.exports.supplementalCompanionLines = supplementalCompanionLines;
module.exports.isPinnedLegacyRodentRow = isPinnedLegacyRodentRow;
module.exports.isPinnedLegacyRodentOnlyPlan = isPinnedLegacyRodentOnlyPlan;
module.exports.COMBINED_SERVICE_ROUTES = COMBINED_SERVICE_ROUTES;
module.exports.identityAwareComboMatches = identityAwareComboMatches;
module.exports.comboRouteFamiliesFromCatalogKey = comboRouteFamiliesFromCatalogKey;
module.exports.durationMinutesForRecurringService = durationMinutesForRecurringService;
module.exports.remainingUnitCatalogKey = remainingUnitCatalogKey;
module.exports.seedFamilyForReservedIdentity = seedFamilyForReservedIdentity;
module.exports.upgradeableProgramFamilyForCatalogKey = upgradeableProgramFamilyForCatalogKey;
module.exports.sameUpgradeableProgram = sameUpgradeableProgram;
module.exports.promotedUnitDuplicatesReservedOnDate = promotedUnitDuplicatesReservedOnDate;
module.exports.shouldRenameStandardOneTimeVisit = shouldRenameStandardOneTimeVisit;
module.exports.isCrossProgramOneTimeRelinkMismatch = isCrossProgramOneTimeRelinkMismatch;
module.exports.supportsConverterFollowUpSeeding = supportsConverterFollowUpSeeding;
module.exports.isPromotableTermiteLine = isPromotableTermiteLine;
module.exports.buildPromotedTermiteUnit = buildPromotedTermiteUnit;
// The phone-yes card names the plan by the cadence this rule seeds (call-phone-yes-accept.js planTermsOf).
module.exports.converterFollowUpSeedingPattern = converterFollowUpSeedingPattern;
module.exports.resolveFirstApplicationAmount = resolveFirstApplicationAmount;
module.exports.resolveAnnualPrepayDraftAmount = resolveAnnualPrepayDraftAmount;
module.exports.resolveAnnualPrepayInvoiceTotal = resolveAnnualPrepayInvoiceTotal;
module.exports.resolveLawnProgramMinimumMonthlyForEstimate = resolveLawnProgramMinimumMonthlyForEstimate;
module.exports.resolveLawnProgramMinimumMonthlyIgnoringBreach = resolveLawnProgramMinimumMonthlyIgnoringBreach;
module.exports.estimateLawnProgramMinimumSignal = estimateLawnProgramMinimumSignal;
module.exports.estimateManualDiscountFloorBreachAcknowledged = estimateManualDiscountFloorBreachAcknowledged;
module.exports.annualPrepayDiscountComponents = annualPrepayDiscountComponents;
module.exports.estimateHasNoYear1PrepayPercent = estimateHasNoYear1PrepayPercent;
module.exports.formatAnnualPrepayInvoiceCopy = formatAnnualPrepayInvoiceCopy;
module.exports.annualPrepayDiscountPctLabel = annualPrepayDiscountPctLabel;
module.exports.resolveCommercialPrepayTaxRate = resolveCommercialPrepayTaxRate;
module.exports.resolveCommercialPrepayBaseRate = resolveCommercialPrepayBaseRate;
module.exports.resolveCommercialPrepayTax = resolveCommercialPrepayTax;
module.exports.canAutoSendDraftInvoice = canAutoSendDraftInvoice;
module.exports.shouldSuppressRecurringConversion = shouldSuppressRecurringConversion;
module.exports.shouldAttachScheduledServiceToStandardDraftInvoice = shouldAttachScheduledServiceToStandardDraftInvoice;
module.exports.stampCombinedFirstApplicationInvoiceCoverage = stampCombinedFirstApplicationInvoiceCoverage;
module.exports.serviceCountsTowardWaveGuardTier = serviceCountsTowardWaveGuardTier;
module.exports.shouldIncludeWaveGuardSetupFeeForRecurring = shouldIncludeWaveGuardSetupFeeForRecurring;
module.exports.waveguardFrozenSetupFeeQuote = waveguardFrozenSetupFeeQuote;
module.exports.estimateOperatorSetupFeeWaived = estimateOperatorSetupFeeWaived;
module.exports.recurringMixHasMembershipFeeService = recurringMixHasMembershipFeeService;
module.exports.shouldCreateDraftInvoiceForRecurring = shouldCreateDraftInvoiceForRecurring;
module.exports.converterFollowUpSeedingPattern = converterFollowUpSeedingPattern;
module.exports.annualPrepayCoverageCadence = annualPrepayCoverageCadence;
module.exports.annualPrepayCoverageVisits = annualPrepayCoverageVisits;
module.exports.riderAwareSingleUnitVisits = riderAwareSingleUnitVisits;
module.exports.riderAwareSingleRecurringUnit = riderAwareSingleRecurringUnit;
module.exports.acceptedPestSelectionVisits = acceptedPestSelectionVisits;
module.exports.visitsPerYearForRecurringService = visitsPerYearForRecurringService;
module.exports.visitCountFieldsConflict = visitCountFieldsConflict;
module.exports.visitCountFieldsInvalid = visitCountFieldsInvalid;
module.exports.explicitCadenceFieldForService = explicitCadenceFieldForService;
module.exports.explicitlyOneTimeCadence = explicitlyOneTimeCadence;
module.exports.estimateOneTimeItemsFromData = estimateOneTimeItemsFromData;
module.exports.recurringLineAnnualAmount = recurringLineAnnualAmount;
module.exports.lineAnnualPerVisitAmount = lineAnnualPerVisitAmount;
module.exports.recurringServicesFromEstimateData = recurringServicesFromEstimateData;
module.exports.FL_COMMERCIAL_TAX_RATE = FL_COMMERCIAL_TAX_RATE;
module.exports.classifyAddOnAcceptContext = classifyAddOnAcceptContext;
module.exports.otherPlanRowsPin = otherPlanRowsPin;
module.exports.hasCommercialRecurringLine = hasCommercialRecurringLine;
module.exports.acceptedBillingLaneForConversion = acceptedBillingLaneForConversion;
module.exports.tierQualifyingRecurringServiceKeys = tierQualifyingRecurringServiceKeys;
module.exports.emailPerApplicationAmountForConversion = emailPerApplicationAmountForConversion;
module.exports.applyFrozenExistingServiceExtension = applyFrozenExistingServiceExtension;
module.exports.resolveConvertedPerApplicationFee = resolveConvertedPerApplicationFee;
module.exports.assertPerApplicationAddOnPriced = assertPerApplicationAddOnPriced;
module.exports.legacyFlatMonthlyTermiteUnit = legacyFlatMonthlyTermiteUnit;
module.exports.assertLegacyMonthlyTermiteConvertible = assertLegacyMonthlyTermiteConvertible;
module.exports.perApplicationFeeUnresolvedBody = perApplicationFeeUnresolvedBody;
module.exports.acquireConverterInvoiceDepositLocks = acquireConverterInvoiceDepositLocks;
module.exports.isTermiteAnnualSignBeforePayAccept = isTermiteAnnualSignBeforePayAccept;
module.exports.frozenTermiteAnnualFinancialsFor = frozenTermiteAnnualFinancialsFor;
module.exports.pickFirstServiceDate = pickFirstServiceDate;
module.exports.funnelKeyForEstimate = funnelKeyForEstimate;
module.exports.funnelKeyForEstimateId = funnelKeyForEstimateId;
// One-time row classifiers (area add-on rows classify by key), exported for server/tests/area-addon-flow.test.js.
module.exports.isGeneralPestOneTimeItem = isGeneralPestOneTimeItem;
module.exports.isLawnCareOneTimeItem = isLawnCareOneTimeItem;
module.exports.frozenMistingInstall = frozenMistingInstall;
module.exports.frozenPrepayOneTimeLines = frozenPrepayOneTimeLines;
module.exports.frozenPalmLabTestFee = frozenPalmLabTestFee;
module.exports.palmLabTestInvoiceLines = palmLabTestInvoiceLines;
module.exports.mistingInstallSchedulePayload = mistingInstallSchedulePayload;
module.exports.raiseMistingInstallBell = raiseMistingInstallBell;
module.exports.moveFirstServiceDate = moveFirstServiceDate;
module.exports.syncLawnSizeFromEstimate = syncLawnSizeFromEstimate;
module.exports.saveLawnProfileFromEstimate = saveLawnProfileFromEstimate;
