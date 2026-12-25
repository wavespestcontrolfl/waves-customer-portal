/**
 * Customer scheduling-preference normalization for auto-dispatch.
 *
 * Reads the existing property_preferences row (preferred_day, preferred_time,
 * blackout_start/end) and normalizes it into a structure the scorer/candidate
 * generator consume. Per the owner decision (updated 2026-06-21):
 *   - blackout = HARD constraint (handled in candidate-slots)
 *   - EXPLICIT preferred_day / preferred_time (the customer set them in the
 *     portal, i.e. not 'no_preference') = HARD constraints too. Route efficiency
 *     is the optimization driver, but a customer's portal preference OVERRIDES
 *     it: candidate-slots only keeps slots on the preferred day/time, so a visit
 *     is never moved off the customer's stated day/time to shave detour.
 *   - the service-type DEFAULT time window (pest → early AM, lawn → mid/late AM,
 *     from service-category.js) is NOT a customer preference — it stays SOFT
 *     scoring so route can still optimize freely when the customer set no time.
 *     With GATE_AUTO_DISPATCH_DRY_TIME_ORDER the product dry-time window
 *     (dry-time.js) replaces that family default; off, it is untouched.
 */
const db = require('../../models/db');
const {
  defaultTimeWindow,
  timeWindowForPreferenceKey,
  classifyServiceCategory,
  clearanceFor,
} = require('./service-category');
const { toDateStr } = require('./dates');
const { withDryTime } = require('./dry-time');
const mowingDays = require('./mowing-days');
const { etDateString } = require('../../utils/datetime-et');

const DAY_NAME_TO_INDEX = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};

/**
 * Pure normalizer — separated from the DB read so it unit-tests in isolation.
 */
function normalizePreferences(prefs, serviceType) {
  const preferred_days = [];
  let explicitDay = null;
  if (prefs && prefs.preferred_day && prefs.preferred_day !== 'no_preference') {
    explicitDay = prefs.preferred_day;
    if (DAY_NAME_TO_INDEX[explicitDay] != null) preferred_days.push(explicitDay);
  }

  const explicitTime = (prefs && prefs.preferred_time && prefs.preferred_time !== 'no_preference')
    ? timeWindowForPreferenceKey(prefs.preferred_time)
    : null;
  const defaultTime = defaultTimeWindow(serviceType);

  const blackout = (prefs && prefs.blackout_start && prefs.blackout_end)
    ? {
        // pg returns DATE columns as Date objects — normalize so inBlackout's
        // string comparison actually matches (else the HARD filter never fires).
        start: toDateStr(prefs.blackout_start),
        end: toDateStr(prefs.blackout_end),
      }
    : null;

  return {
    preferred_days,
    // explicit customer day pref → HARD filter in candidate-slots when non-empty
    preferred_day_indexes: preferred_days.map((d) => DAY_NAME_TO_INDEX[d]),
    preferred_time_window: explicitTime,          // explicit customer pref → HARD filter when non-null
    default_time_window: defaultTime,             // service-type default → SOFT scoring only (never a hard filter)
    effective_time_window: explicitTime || defaultTime, // explicit pref if set, else default — used by SOFT scoring
    blackout,                                     // HARD constraint, or null
    contact_preference: (prefs && prefs.contact_preference) || null,
    has_explicit_prefs: !!(explicitDay || explicitTime || blackout),
    strict: false,
    service_category: classifyServiceCategory(serviceType),
    // The category with the clearance beside it (WDO, Arborjet), for the capability read (candidate-slots.js).
    capability_categories: [classifyServiceCategory(serviceType), clearanceFor({ serviceType })].filter(Boolean),
    raw_snapshot: prefs
      ? {
          preferred_day: prefs.preferred_day || null,
          preferred_time: prefs.preferred_time || null,
          blackout_start: blackout ? blackout.start : null,
          blackout_end: blackout ? blackout.end : null,
        }
      : null,
  };
}

// `lock`: read the row FOR SHARE on `conn` (a transaction), so it cannot
// change before that transaction ends (apply.js move guard).
// `serviceId` / `serviceKey`: the visit's catalog identity (scheduled_services.service_id /
// service_key_snapshot). With GATE_TECH_JOB_TYPE_CHECKS on they set service_category from
// the service library first (technician-capabilities.capabilitiesForServices); without them,
// or with the gate off, the category is read from the name as before.
async function getCustomerSchedulingPreferences(customerId, serviceType, conn = db, { lock = false, serviceId = null, serviceKey = null, propertyId = null } = {}) {
  // No try/catch: a real read error must propagate so the orchestrator skips this
  // service (fail closed) rather than silently dropping the customer's HARD
  // blackout constraint. A missing ROW is not an error — .first() returns
  // undefined and normalizePreferences applies service-type defaults.
  let prefs = null;
  if (propertyId) {
    const effective = await require('../property-preferences-store').readEffectivePreferences(conn, customerId, propertyId, { lock });
    prefs = effective && !effective.error ? effective.prefs : null;
  } else {
    const query = conn('property_preferences').where('customer_id', customerId);
    if (lock) query.forShare();
    // The same row's mowing days, as `mowing` (mowing-days.js).
    prefs = await query
      .first(
        'preferred_day', 'preferred_time', 'contact_preference',
        'blackout_start', 'blackout_end', 'access_notes', 'special_instructions',
        'mowing_days',
      );
  }
  const normalized = mowingDays.withMowingRule(normalizePreferences(prefs, serviceType), prefs);
  if (serviceId || serviceKey) {
    const [categories] = await require('../technician-capabilities').capabilitiesForServices(
      conn, [{ service_type: serviceType, service_id: serviceId, service_key: serviceKey }],
    );
    [normalized.service_category] = categories;
    normalized.capability_categories = categories;
  }
  // Every caller (pass 1, the pass-2 changed check, the proofreader's locked re-read)
  // gets the same transformed prefs, so none sees a spurious change.
  return withDryTime(normalized, conn, { customerId, serviceType, serviceKey, runDate: etDateString() });
}

/**
 * At apply (apply.js makeMoveGuard and makeMemberGuard), inside the move
 * transaction: re-read the customer's property_preferences row FOR SHARE and
 * refuse a destination date inside the customer's blackout dates
 * (blackout_start..blackout_end) or — when any row in `serviceTypes` is a Lawn
 * Care Service visit — on or next to the customer's mowing day. One FOR SHARE
 * read covers both hard rules so a blackout or mowing-day edit made after the
 * run scored the move cannot land the visit on a blocked day, whether or not a
 * proofreader looked at it.
 */
async function assertDestinationClear(trx, service, dateStr, refuse, serviceTypes = []) {
  const destDate = toDateStr(dateStr);
  const checkMowing = serviceTypes.some(mowingDays.isLawnCareService);
  const checkBlackout = Boolean(service && service.customer_id);
  if (!destDate || (!checkMowing && !checkBlackout)) return;
  let row = null;
  if (service && service.property_id) {
    const effective = await require('../property-preferences-store').readEffectivePreferences(trx, service.customer_id, service.property_id, { lock: true });
    row = effective && !effective.error ? effective.prefs : null;
  } else {
    row = await trx('property_preferences')
      .where('customer_id', service.customer_id)
      .forShare()
      .first('preferred_day', 'mowing_days', 'blackout_start', 'blackout_end');
  }
  const normalized = normalizePreferences(row, service && service.service_type);
  if (normalized.blackout && destDate >= normalized.blackout.start && destDate <= normalized.blackout.end) {
    throw refuse(service.id, `would land on ${destDate}, inside the customer's blackout dates (${normalized.blackout.start} to ${normalized.blackout.end})`);
  }
  if (checkMowing) {
    const rule = mowingDays.ruleFor(row, normalized.preferred_day_indexes);
    if (mowingDays.blocksDay(destDate, rule)) {
      throw refuse(service.id, `would land on ${destDate}, on or next to the customer's mowing day`);
    }
  }
}

/**
 * Grouped-unit destination preference check (apply.js makeMemberGuard): runs
 * the mowing-day + blackout check for the unit's primary customer, plus a
 * blackout check for any sibling carrying a distinct customer_id.
 */
async function assertUnitDestinationClear(trx, primary, siblings, dateStr, refuse) {
  const serviceTypes = (siblings || []).map((r) => r.service_type);
  await assertDestinationClear(trx, primary, dateStr, refuse, serviceTypes);
  const seen = new Set(primary && primary.customer_id ? [String(primary.customer_id)] : []);
  for (const r of siblings || []) {
    if (r && r.customer_id && !seen.has(String(r.customer_id))) {
      seen.add(String(r.customer_id));
      await assertDestinationClear(trx, r, dateStr, refuse, []);
    }
  }
}

module.exports = {
  getCustomerSchedulingPreferences, normalizePreferences, assertDestinationClear, assertUnitDestinationClear, DAY_NAME_TO_INDEX,
};
