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
const { rainFitFor, rainBookingWindowFor, rainTierOf, withCatalogKeys, bookingServiceList, OVERFLOW_SERVICE, storedVisitServices, boundedHourlyRain, inRainHorizon } = require('./rain-fit');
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

function hasForecastCandidate(candidates, todayYmd) {
  if (!Array.isArray(candidates)) return true;
  return candidates.some((c) => inRainHorizon(c?.date, todayYmd));
}

// Resolve the customer picker's rain policy ({ tierOf, isLawn24h }), or null. Never throws.
// Post-visit forecast rain only (owner 2026-12-14 + 2026-12-15: rain stopping before a visit
// does not matter; NWS forecast rain during or within 24h after lawn / 2-3h after other outdoor
// demotes slots below drier days without ever hiding or emptying pickers).
async function resolveForecastHourly({ candidates, todayYmd, lat, lng, nwsOnly = false, deps }) {
  if (!hasForecastCandidate(candidates, todayYmd) || !takeForecastBudget()) return null;
  const read = deps.hourlyRain || boundedHourlyRain;
  // Make Room-only lookups use free NWS only — never widen paid Open-Meteo fallback.
  return nwsOnly ? read(lat, lng, true, { nwsOnly: true }) : read(lat, lng, true);
}

async function resolveServicesForRain({ serviceIdentity, serviceLabels, excludeServiceIds, db, deps = {} }) {
  const visitId = serviceIdentity?.scheduledServiceId || (excludeServiceIds?.length === 1 ? excludeServiceIds[0] : null);
  const read = deps.storedVisitServices || (db ? storedVisitServices : null);
  if (visitId && read) {
    const stored = await read(visitId, { moveAlone: false }, db);
    const { services: capped, overflow } = bookingServiceList(stored ? [...stored.own, ...stored.siblings] : []);
    if (capped.length) {
      const resolved = await withCatalogKeys(capped, db);
      return { services: overflow ? [...resolved, OVERFLOW_SERVICE] : resolved, span: stored?.span || null };
    }
  }
  return { services: await withCatalogKeys(servicesToClassify({ serviceIdentity, serviceLabels }), db), span: null };
}

async function customerRainPolicy({ serviceIdentity, serviceLabels = [], excludeServiceIds, lat, lng, today, skip, candidates, nwsOnly = false, db, deps = {} } = {}) {
  try {
    if (skip) return null;
    const { services, span } = await resolveServicesForRain({ serviceIdentity, serviceLabels, excludeServiceIds, db, deps });
    const fit = rainFitFor(services);
    if (fit === 'neutral' || !inArea(lat, lng)) return null;
    const now = asNowDate(today);
    const todayYmd = etDateString(now);
    const { afterHours, isLawn24h } = rainBookingWindowFor(services);
    const hourly = await resolveForecastHourly({ candidates, todayYmd, lat, lng, nwsOnly, deps });
    const tierOf = rainTierOf(fit, hourly, todayYmd, span, afterHours);
    return tierOf ? { tierOf, isLawn24h } : null;
  } catch (err) {
    logger.warn(`[customer-rain-rank] skipped (today's order kept): ${err.message}`);
    return null;
  }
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

// Availability rain ranking: reads nothing until stamp or applyMakeRoom sees a 3-day horizon candidate.
function startCustomerRainRank({ today, lat, lng, ...rest } = {}) {
  const now = asNowDate(today);
  const todayYmd = etDateString(now);
  let policy = null;
  let policyResolved = false;
  const ensurePolicy = async (list, forceNwsOnly = false) => {
    if (!list.some((c) => inRainHorizon(c?.date, todayYmd))) return policy;
    if (policyResolved) return policy;
    policyResolved = true;
    policy = await customerRainPolicy({ today: now, lat, lng, candidates: list, nwsOnly: forceNwsOnly, ...rest });
    return policy;
  };
  return {
    async stamp(candidates) {
      const list = Array.isArray(candidates) ? candidates : [];
      if (!list.length) return list;
      const active = await ensurePolicy(list, false);
      return stampRainTiers(list, active?.tierOf || null);
    },
    async applyMakeRoom(candidates) {
      const list = Array.isArray(candidates) ? candidates : [];
      if (!list.length) return list;
      const active = await ensurePolicy(list, true);
      if (!active?.tierOf) return list;
      for (const c of list) if (c.rain_tier == null || c.rain_tier === 0) c.rain_tier = active.tierOf(c);
      return list;
    },
  };
}

const toBookingSlotShape = (slot) => (slot ? { date: slot.date, start_time: slot.windowStart, end_time: slot.windowEnd } : null);
const wrapBookingSlotFn = (fn) => (typeof fn === 'function' ? (slot) => fn(toBookingSlotShape(slot)) : null);
const EMPTY_SLOT_RAIN_PLAN = Object.freeze({ rainTierOf: null, isLawn24h: false });

async function slotRainPlan(slots, opts = {}) {
  const now = asNowDate(opts.today);
  const todayYmd = etDateString(now);
  const list = (Array.isArray(slots) ? slots : []).filter(Boolean);
  if (!list.some((slot) => inRainHorizon(slot.date, todayYmd))) return { ...EMPTY_SLOT_RAIN_PLAN };
  const { profile, point, db, deps = {} } = opts;
  const rows = opts.services?.length ? opts.services : (profile?.services || []);
  const serviceLabels = await estimateServiceIdentities(rows, { profile, db, deps });
  const policy = await customerRainPolicy({ serviceLabels, lat: point?.lat, lng: point?.lng, today: now, candidates: list.map(toBookingSlotShape), db, deps });
  if (!policy) return { ...EMPTY_SLOT_RAIN_PLAN };
  return { rainTierOf: wrapBookingSlotFn(policy.tierOf), isLawn24h: Boolean(policy.isLawn24h) };
}

// The same plan, started while the list is still being finished: the forecast read does not depend on which hours stay.
// `pool` must keep its dates in the finished list. With no date the forecast covers, the finished list decides (a
// make-room hour can be its first one). Returns async (finished list) -> plan.
function startSlotRainPlan(pool, opts = {}) {
  const todayYmd = etDateString(asNowDate(opts.today));
  if (!pool.some((slot) => inRainHorizon(slot?.date, todayYmd))) return (slots) => slotRainPlan(slots, opts);
  const started = slotRainPlan(pool, opts);
  started.catch(() => {});
  return () => started;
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

module.exports = { slotRainPlan, startSlotRainPlan, demoteByRainTier, _test: { _forecastStarts, FORECAST_BUDGET }, startCustomerRainRank, customerRainPolicy, stampRainTiers, withDisplayTier, rainTierDiff,
  // The fill list's rain rule names an estimate's services as this page does (day-replan/fill-list.js).
  estimateServiceIdentities };
