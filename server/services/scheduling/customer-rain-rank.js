/**
 * Rain ranking on the customer booking surfaces (owner 2026-10-08):
 * the same rule the New Appointment picker runs (rain-fit.js), applied to the
 * offers buildBookingAvailability curates for /book, the inspection link and
 * the public reschedule page, and to the estimate page's slot list
 * (estimate-slot-availability.js).
 *
 * It only changes ORDER: which hours are offered, the full day list, the
 * signed offers and the commit checks are untouched. A recommendation whose
 * tier is above 0 carries `display_tier`, which the booking picker sorts by
 * first (it re-sorts the recommendations itself by nearby, then rank). An outdoor booking's
 * wet hours (60%+ NWS chance from the start through 2 h after the end, next
 * 3 dates) rank after its dry ones; a rain-OK booking's wet hours rank
 * first. Fail open: no forecast or a neutral booking leaves every candidate
 * at tier 0, the order it has today.
 */
const logger = require('../logger');
const {
  rainFitFor, rainBookingWindowFor, rainTierOf, withCatalogKeys, boundedHourlyRain,
  inRainHorizon, inRainCheckHorizon, LAWN_BOOKING_RAIN_HOURS,
} = require('./rain-fit');
const {
  loadRecentObservedRain, isObservedRainWetBefore, filterObservedWetSlots,
} = require('./recent-observed-rain');
const { etDateString, validCalendarDate } = require('../../utils/datetime-et');

// What is being booked: an existing visit's own catalog identity when the
// caller has one (inspection link, reschedule), else the funnel's labels.
function servicesToClassify({ serviceIdentity, serviceLabels }) {
  const name = serviceIdentity && (serviceIdentity.serviceType || serviceIdentity.catalogServiceKey);
  if (name) return [{ name, serviceKey: serviceIdentity.catalogServiceKey || null }];
  // Labels, or { name, serviceKey } rows from a caller that has the key.
  return (Array.isArray(serviceLabels) ? serviceLabels : []).filter((item) => (item && item.name) || typeof item === 'string');
}

function inArea(lat, lng) {
  const { isInServiceAreaCoarseBox } = require('../service-area');
  return isInServiceAreaCoarseBox(Number(lat), Number(lng));
}

function asNowDate(today) {
  if (today instanceof Date && !Number.isNaN(today.getTime())) return today;
  const calDate = typeof today === 'string' ? validCalendarDate(today) : null;
  if (calDate) return new Date(`${calDate}T12:00:00Z`);
  return today ? new Date(today) : new Date();
}

function hasForecastCandidate(candidates, todayYmd, beforeHours) {
  if (!Array.isArray(candidates)) return true;
  return candidates.some((c) => inRainCheckHorizon(c?.date, todayYmd, beforeHours));
}

/**
 * Resolve the customer picker's rain policy ({ tierOf, isObservedWet, isLawn24h }),
 * or null when skipped, neutral, or outside the service area. Never throws.
 *
 * Split by fact vs forecast (owner 2026-12-14):
 *   - Observed rain >= 0.10" within the prior 24 h (cached in system_settings,
 *     <2ms, zero outbound HTTP) is returned in `isObservedWet` so multi-day
 *     lawn pickers can hide those slots when drier slots exist (never empty).
 *   - Forecast rain (NWS hourly >= 60%, 24 h before/after for lawn within the
 *     trusted 3-day horizon; existing 2–3 h tail for other outdoor work) is
 *     demote-only via `tierOf`.
 */
async function resolveObservedWetCheck({ isLawn24h, beforeHours, lat, lng, now, db, deps }) {
  if (!isLawn24h) return null;
  const load = deps.recentObservedRain || loadRecentObservedRain;
  const snapshot = await Promise.resolve(load(db, { now })).catch(() => null);
  if (!snapshot) return null;
  const point = { lat: Number(lat), lng: Number(lng) };
  return (slot) => isObservedRainWetBefore(snapshot, point, slot, { beforeHours, now });
}

async function resolveForecastHourly({ candidates, todayYmd, beforeHours, lat, lng, nwsOnly = false, deps }) {
  if (!hasForecastCandidate(candidates, todayYmd, beforeHours) || !takeForecastBudget()) return null;
  const inCoreHorizon = !Array.isArray(candidates) || candidates.some((c) => inRainHorizon(c?.date, todayYmd));
  const read = deps.hourlyRain || boundedHourlyRain;
  // Day-4-only lawn checks and Make Room-only lookups use free NWS only — never widen paid Open-Meteo fallback.
  return (inCoreHorizon && !nwsOnly) ? read(lat, lng, true) : read(lat, lng, true, { nwsOnly: true });
}

async function customerRainPolicy({
  serviceIdentity = null, serviceLabels = [], lat, lng, today, skip = false, candidates = null, nwsOnly = false, db, deps = {},
} = {}) {
  try {
    if (skip) return null;
    const services = await withCatalogKeys(servicesToClassify({ serviceIdentity, serviceLabels }), db);
    const fit = rainFitFor(services);
    if (fit === 'neutral' || !inArea(lat, lng)) return null;
    const now = asNowDate(today);
    const todayYmd = etDateString(now);
    const { beforeHours, afterHours, isLawn24h } = rainBookingWindowFor(services);
    const isObservedWet = await resolveObservedWetCheck({ isLawn24h, beforeHours, lat, lng, now, db, deps });
    const hourly = await resolveForecastHourly({ candidates, todayYmd, beforeHours, lat, lng, nwsOnly, deps });
    const tierOf = rainTierOf(fit, hourly, todayYmd, null, afterHours, {
      beforeHours,
      nowMs: now.getTime(),
      observedWet: isObservedWet,
    });
    return tierOf || isObservedWet ? { tierOf, isObservedWet, isLawn24h } : null;
  } catch (err) {
    logger.warn(`[customer-rain-rank] skipped (today's order kept): ${err.message}`);
    return null;
  }
}

/**
 * The tier function for one availability build, or null (today's order).
 * Never throws.
 */
async function customerRainTierOf(opts = {}) {
  const policy = await customerRainPolicy(opts);
  return policy?.tierOf || null;
}

// Public availability routes are unauthenticated, and each cold coordinate
// costs an outbound forecast read (a paid one when NWS fails). So a read is
// made only for a point inside the service area's coarse box, and at most
// FORECAST_BUDGET of them start per minute in this process; past that the
// build keeps today's order (Codex #6126 r2). A repeat of the same point is
// served from the forecast cache and still counts: the budget is a ceiling,
// not an exact count of provider calls.
const FORECAST_BUDGET = 60;
const BUDGET_WINDOW_MS = 60 * 1000;
const _forecastStarts = [];
function takeForecastBudget(now = Date.now()) {
  while (_forecastStarts.length && now - _forecastStarts[0] >= BUDGET_WINDOW_MS) _forecastStarts.shift();
  if (_forecastStarts.length >= FORECAST_BUDGET) return false;
  _forecastStarts.push(now);
  return true;
}

/**
 * One availability build's rain ranking and observed-rain filter. Nothing is
 * read until `stamp` sees a candidate inside the check horizon: a browse of
 * later dates, or a build with no candidate, makes no identity lookup and no
 * forecast request and waits for none (Codex #6126 r1 + r2). Multi-day views
 * (`rangeFrom !== rangeTo`) hide observed-wet lawn slots whenever >= 1 slot
 * survives; single-day views / commit re-validations demote only.
 */
function startCustomerRainRank({
  today, lat, lng, rangeFrom = null, rangeTo = null, surface, noCustomerReads, allowRainHide, deferHide = false, eligibleDate = null, ...rest
} = {}) {
  const now = asNowDate(today);
  const todayYmd = etDateString(now);
  const allowSurfaceHide = allowRainHide !== undefined
    ? Boolean(allowRainHide && !noCustomerReads)
    : ((surface === undefined && noCustomerReads === undefined) ? true : Boolean(surface && !noCustomerReads));
  const allowHide = allowSurfaceHide && Boolean(rangeFrom && rangeTo && rangeFrom !== rangeTo);
  let policy = null;
  let policyResolved = false;
  let checkedCoreHorizon = false;
  const ensurePolicy = async (list, { forceNwsOnly = false } = {}) => {
    const hasCore = list.some((c) => inRainHorizon(c?.date, todayYmd));
    const hasExtended = hasCore || list.some((c) => inRainCheckHorizon(c?.date, todayYmd, LAWN_BOOKING_RAIN_HOURS));
    if (!hasExtended) return policy;
    // Re-evaluate if stamp only saw Day 4+ and Make Room later introduces a core Day 1-3 slot (free NWS only).
    if (policyResolved && !(hasCore && !checkedCoreHorizon)) return policy;
    policyResolved = true;
    checkedCoreHorizon = checkedCoreHorizon || hasCore;
    policy = await customerRainPolicy({ today: now, lat, lng, candidates: list, nwsOnly: forceNwsOnly, ...rest });
    return policy;
  };
  const hideAllowedFor = (list, isObservedWet) => allowHide
    && typeof isObservedWet === 'function'
    && (!eligibleDate || list.some((c) => !isObservedWet(c) && eligibleDate(c.date, list)));
  return {
    async stamp(candidates) {
      const list = Array.isArray(candidates) ? candidates : [];
      if (!list.length) return list;
      const active = await ensurePolicy(list);
      const kept = deferHide
        ? list
        : filterObservedWetSlots(list, active?.isObservedWet, { allowHide: hideAllowedFor(list, active?.isObservedWet) });
      return stampRainTiers(kept, active?.tierOf || null);
    },
    async applyMakeRoom(candidates) {
      const list = Array.isArray(candidates) ? candidates : [];
      if (!list.length) return list;
      const active = await ensurePolicy(list, { forceNwsOnly: true });
      if (!active) return list;
      const kept = filterObservedWetSlots(list, active.isObservedWet, { allowHide: hideAllowedFor(list, active.isObservedWet) });
      for (const candidate of kept) {
        if (candidate.rain_tier == null || candidate.rain_tier === 0) {
          candidate.rain_tier = active.tierOf ? active.tierOf(candidate) : 0;
        }
      }
      return kept;
    },
  };
}

function toBookingSlotShape(slot) {
  return slot ? { date: slot.date, start_time: slot.windowStart, end_time: slot.windowEnd } : null;
}

/**
 * Full estimate rain plan ({ rainTierOf, isObservedWet, isLawn24h }): uses the
 * same 24h lawn booking policy, cached observed-rain snapshot, service-area
 * check and forecast budget as /book. Never throws.
 */
function wrapBookingSlotFn(fn) {
  return typeof fn === 'function' ? (slot) => fn(toBookingSlotShape(slot)) : null;
}

const EMPTY_SLOT_RAIN_PLAN = Object.freeze({ rainTierOf: null, isObservedWet: null, isLawn24h: false });

function estimateRowsForRain(services, profile) {
  if (Array.isArray(services) && services.length) return services;
  return Array.isArray(profile?.services) ? profile.services : [];
}

async function slotRainPlan(slots, opts = {}) {
  const now = asNowDate(opts.today);
  const todayYmd = etDateString(now);
  const list = (Array.isArray(slots) ? slots : []).filter(Boolean);
  if (!list.some((slot) => inRainCheckHorizon(slot?.date, todayYmd, LAWN_BOOKING_RAIN_HOURS))) {
    return { ...EMPTY_SLOT_RAIN_PLAN };
  }
  const { profile = null, point = null, db, deps = {} } = opts;
  const serviceLabels = await estimateServiceIdentities(estimateRowsForRain(opts.services, profile), { profile, db, deps });
  const policy = await customerRainPolicy({
    serviceLabels,
    lat: point?.lat,
    lng: point?.lng,
    today: now,
    candidates: list.map(toBookingSlotShape),
    db,
    deps,
  });
  return {
    rainTierOf: wrapBookingSlotFn(policy?.tierOf),
    isObservedWet: wrapBookingSlotFn(policy?.isObservedWet),
    isLawn24h: Boolean(policy?.isLawn24h),
  };
}

/**
 * The tier function for estimate slots ({ date, windowStart, windowEnd }),
 * or null (today's order). Preserved for existing callers and tests.
 */
async function slotRainTierOf(slots, opts = {}) {
  const plan = await slotRainPlan(slots, opts);
  return plan.rainTierOf;
}

// An estimate's services as { name, serviceKey } for the classifier. A row's
// display label can differ from the catalog name, so its catalog key settles
// the identity ahead of it. In order: the verified key frozen on the line
// (catalogServiceKey); the row resolveCatalogSlotProfile resolved under the
// capacity gate (resolvedServiceKey); else the same catalog lookup made here
// for that one row, so the ranking does not depend on the capacity gate
// (Codex #6127 r2). A lookup that fails or finds nothing leaves the label.
const MAX_ESTIMATE_SERVICES = 12;
async function estimateServiceIdentities(rows, { profile, db, deps = {}, strict = false }) {
  const out = [];
  const all = Array.isArray(rows) ? rows : [];
  for (const service of all.slice(0, MAX_ESTIMATE_SERVICES)) {
    if (typeof service === 'string') { out.push(service); continue; }
    const name = service?.label || service?.service;
    let serviceKey = service?.catalogServiceKey || service?.resolvedServiceKey || null;
    if (!serviceKey && profile) serviceKey = await catalogKeyForRow(profile, service, { db, deps, strict });
    out.push({ name, serviceKey });
  }
  // Rows past the cap are not looked up, so they cannot be called rain-OK:
  // one entry with an identity no list knows makes the estimate outdoor
  // (Codex #6127 r3; the booking path's rule, rain-fit.js bookingServices).
  if (all.length > MAX_ESTIMATE_SERVICES) out.push({ name: 'More services', serviceKey: 'estimate_services_over_cap' });
  return out;
}

// The catalog key for a quote line without one, or null. A failed lookup reads
// the label alone; with `strict` it throws instead, the lookup's own reads
// included (catalogLinkForProfile strictAllowanceRead), for the fill list,
// which keeps a job it cannot read out of rain (day-replan/fill-list.js).
async function catalogKeyForRow(profile, service, { db, deps = {}, strict = false }) {
  try {
    const lookup = deps.catalogLinkForProfile || require('../slot-reservation').catalogLinkForProfile;
    const visit = { ...profile, services: [service] };
    const link = await (strict ? lookup(db, visit, { strictAllowanceRead: true }) : lookup(db, visit));
    return (link && link.service_key) || null;
  } catch (err) {
    if (strict) throw err;
    logger.warn(`[customer-rain-rank] estimate catalog lookup failed (label used): ${err.message}`);
    return null;
  }
}

// Stable reorder by rain tier that keeps the first `pinned` items exactly
// where they are: the caller's lead cards (the soonest opening, a scarce
// first day) carry promises of their own.
// A moved item whose tier is above 0 is returned as a copy carrying
// `display_tier`, because the picker re-sorts its top recommendations by
// nearby and would otherwise lift a wet nearby slot back up. The pinned
// items never carry it: they keep today's place on screen too.
function demoteByRainTier(list, tierOf, pinned = 1) {
  if (!tierOf || !Array.isArray(list) || list.length <= pinned) return list;
  const rest = list.slice(pinned).map((item, i) => ({ item, i, tier: tierOf(item) }));
  rest.sort((a, b) => (a.tier - b.tier) || (a.i - b.i));
  return [...list.slice(0, pinned), ...rest.map((r) => withDisplayTier(r.item, r.tier))];
}

// What the client sorts a recommendation by before anything else: the rain
// tier, sent only when it is above 0 (absent = 0), so a payload with no
// rain ranking is byte-identical to today's. `rain_tier` itself stays
// server-side.
function withDisplayTier(slot, rainTier) {
  return rainTier > 0 ? { ...slot, display_tier: rainTier } : slot;
}

// Stamp each candidate's tier (0 when there is no tier function). Returns
// the same array, so the caller can chain its sort.
function stampRainTiers(candidates, tierOf) {
  for (const candidate of candidates) candidate.rain_tier = tierOf ? tierOf(candidate) : 0;
  return candidates;
}

// Tier difference for a comparator's first key; 0 for unstamped rows.
const rainTierDiff = (a, b) => (a.rain_tier ?? 0) - (b.rain_tier ?? 0);

module.exports = { slotRainTierOf, slotRainPlan, demoteByRainTier, _test: { _forecastStarts, FORECAST_BUDGET }, startCustomerRainRank, customerRainPolicy, customerRainTierOf, stampRainTiers, withDisplayTier, rainTierDiff,
  // The fill list's rain rule names an estimate's services as this page does (day-replan/fill-list.js).
  estimateServiceIdentities };
