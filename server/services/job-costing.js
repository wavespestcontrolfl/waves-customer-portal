/**
 * Job Costing Service
 *
 * Calculates per-visit revenue, labor, material, drive, and expense costs
 * for a completed scheduled_service. Writes the result to TWO places:
 *   1. job_costs            — the costing ledger (admin-job-costs / equipment).
 *   2. service_records.*     — the financial columns the Dashboard
 *                              (admin-dashboard core-kpis: Gross Margin,
 *                              Stops/Hour, Tech Utilization, Revenue/Man-Hour)
 *                              and /admin/revenue read. These were never
 *                              populated on completion, so every tile that
 *                              filters `whereNotNull('revenue')` rendered "—".
 *
 * Data sources:
 *   revenue       — see deriveRevenueFromOwnSources(): the visit's own prepay share,
 *                   live bill, recorded revenue or price (callbacks $0)
 *   labor_cost    — the standard on-site minutes for the service type (see
 *                   JOB_COST_STANDARD), else time_entries.duration_minutes (else
 *                   actual_start/end span, else, for a completed visit nothing
 *                   measured, its scheduled estimated_duration_minutes)
 *                   × loaded_labor_rate of the company_financials row in
 *                   effect on the visit's scheduled date
 *   material_cost — product_inventory_movements.cost_used, plus
 *                   property_application_history fallback costs priced by the
 *                   same per-unit rule as the inventory deduction
 *                   (inventory-cost.js)
 *   drive_cost    — real GPS drive minutes (en_route_at → arrived_at, 1–120 min)
 *                   on completed visits, with a 12-minute fallback when GPS is
 *                   missing or out of bounds, at the loaded_labor_rate of the
 *                   company_financials row in effect on the visit's scheduled
 *                   date (owner ruling 2026-12-02; once per physical stop when
 *                   a combined-closeout allocation marker is present)
 *   expenses      — expenses WHERE scheduled_service_id=?
 *
 * GATE_TECH_COST_RATES (L11a) on, AND a cost card in effect for the visit's
 * technician on its scheduled date (tech-cost-rates.js): labor_cost = the
 * technician's labor cost per worked hour x (on-job minutes + drive minutes),
 * and drive_cost = per-mile cost x drive miles + the vehicle's fixed cost per
 * worked hour x (on-job minutes + drive minutes). Drive minutes and miles come
 * from the visit's matched visit_gps_legs row when that table and row exist,
 * else the measured per-stop defaults below. Gate off, or no card = the lines
 * above, unchanged.
 *
 * With a card applied, job_costs also keeps the two minute figures the cost was charged for
 * (charged_on_job_minutes, charged_drive_minutes; L11b), which the open time report adds up against a
 * technician's paid day. NULL = no card applied. They are written only when those columns exist, and
 * they change no cost figure.
 *
 * Standard minutes (owner ruling 2026-10-31, by property size since 2026-12-25): a completed lawn, pest or rodent bait
 * visit books the owner's minutes for that home (JOB_COST_STANDARD), a measured span over 480 minutes books the
 * visit's scheduled estimate, the drive to a stop is the Average Drive Time at the loaded labor rate, and
 * revenue falls back to the visit's own annual-prepay share or linked invoice (never today's monthly
 * rate under keepRecordedRevenue). Cost and margin figures only.
 *
 * Idempotent: re-running replaces the prior job_costs row and re-writes the
 * service_records financials for the same scheduled_service_id.
 *
 * A db handle can be passed to every entry point so a migration can run the
 * backfill on its own knex instance (the module never opens the app db
 * singleton unless a call omits the handle).
 */

const logger = require('./logger');
const { etDateString, etCalendarDayOf } = require('../utils/datetime-et');
const { isAlwaysFreeServiceType, isConsultationServiceType } = require('./no-cost-visit-types');
const { hasAuthoritativeZeroPrice } = require('./billing-lane');
const { visitWasPerformed } = require('./visit-outcomes');
const { baseQuantityUnit, convertInventoryQuantity } = require('./inventory-units');
const { calculateInventoryCost } = require('./inventory-cost');
const { flaggedDeductionsOf, storedThousandths } = require('./flagged-product-lines');
const { DEFAULT_LABOR_RATE, resolveConfiguredLaborRate } = require('./labor-rate');
const { SERVICE_TIME_STANDARDS, isSecondStopFollowUp, sizedServiceMinutes, rodentBaitMinutes, isTermiteCheck, termiteCheckMinutes } = require('./scheduling/service-time-standards');
const { lawnVisitMethod } = require('./scheduling/lawn-visit-method');
// GATE_STAMPED_ZERO_FREE (owner ruling 2026-09-28): read at call time through
// billing-lane's one resolver (lazy, so no require cycle).
const stampedZeroFreeLive = () => require('./billing-lane').stampedZeroFreeLive();

const DEFAULT_DRIVE_COST_PER_STOP = 6;
// GATE_TECH_COST_RATES: the drive a visit is charged when no matched GPS leg
// exists for it. Owner 2026-12-31: the average drive between the stops planned for
// Monday, January 4, "for now". (Until then 24 minutes and 11 miles, measured 10-26.)
const DEFAULT_DRIVE_MINUTES_PER_STOP = 12;
const DEFAULT_DRIVE_MILES_PER_STOP = 2.3;
// The largest margin percent a decimal(5,2) column holds.
const MARGIN_PCT_LIMIT = 999.99;
// Real-GPS drive bounds for profit tracking (owner ruling 2026-12-02):
// use measured en_route_at -> arrived_at minutes when in [1, 120], else 12 min.
const REPORTING_DRIVE_MINUTES_FALLBACK = 12;
const GPS_DRIVE_MIN_MINUTES = 1;
const GPS_DRIVE_MAX_MINUTES = 120;
const ARRIVAL_EVENT_TOLERANCE_MS = 5 * 60000;

// Standard minutes. Owner ruling 2026-10-31: measured check-in-to-report spans are inflated
// by on-site conversation and by writing the report in the van, and one lawn visit closed weeks after
// check-in carried 528 hours. So a lawn care, pest control or rodent bait visit is costed at the owner's minutes for the
// home's size (`kind`, the same as route planning; the flat `minutes` with no size on file), whatever the clock says. Specialty stops carry their own standard on-site minutes
// (checked before generic lawn/pest so combined names match their specialty). Variable-duration jobs
// (bed bugs, exclusions, installations, trenching, Bora-Care, pre-slab, non-WDO inspections) keep
// measured time. A measured result over staleSpanMinutes is a stale span and books the visit's
// scheduled estimate instead.
const BIG_JOB_MIN_MEASURED_MINUTES = 10;
const BIG_JOB_MAX_MULTIPLIER_MIN_CAP = 120;
const BIG_JOB_MAX_ESTIMATE_MULTIPLIER = 2;

const LAWN_RE_SERVICE = Object.freeze({ pattern: /lawn.*re-?service/i, kind: 'lawnSpot', minutes: SERVICE_TIME_STANDARDS.lawnSpot.workMinutes });
const JOB_COST_STANDARD = Object.freeze({
  specialtyRules: Object.freeze([
    Object.freeze({ pattern: /mosquito.*misting.*refill|misting.*refill/i, minutes: SERVICE_TIME_STANDARDS.mistingRefill.workMinutes }),
    Object.freeze({ pattern: /mosquito.*misting.*(?:plan|service|maint)/i, minutes: SERVICE_TIME_STANDARDS.mistingServicePlan.workMinutes }),
    Object.freeze({ pattern: /mosquito/i, minutes: SERVICE_TIME_STANDARDS.mosquito.workMinutes }),
    Object.freeze({ pattern: /palm\s*(?:injection|treatment)/i, minutes: SERVICE_TIME_STANDARDS.palm.workMinutes }),
    Object.freeze({ pattern: /tree\s*(?:&|and)\s*shrub/i, kind: 'treeShrub', minutes: SERVICE_TIME_STANDARDS.treeShrub.workMinutes }),
    Object.freeze({ pattern: /\bwdo\b.*inspection|wood[- ]destroying.*inspection|\bwdo_inspection\b/i, minutes: SERVICE_TIME_STANDARDS.wdoInspection.workMinutes }),
    Object.freeze({ pattern: /\b(?:wasp|bee|hornet|yellow\s*jacket|stinging)\b/i, minutes: SERVICE_TIME_STANDARDS.stingingInsect.workMinutes }),
    Object.freeze({ pattern: /german\s*(?:cock)?roach/i, minutes: SERVICE_TIME_STANDARDS.germanRoach.workMinutes, followUpMinutes: SERVICE_TIME_STANDARDS.germanRoachFollowUp.workMinutes }),
    Object.freeze({ pattern: /cockroach|\broach\b/i, minutes: SERVICE_TIME_STANDARDS.cockroach.workMinutes, followUpMinutes: SERVICE_TIME_STANDARDS.cockroachFollowUp.workMinutes }),
    Object.freeze({ pattern: /rodent.*trap.*(?:check|follow[- ]?up)|\btrap\s*check\b/i, minutes: SERVICE_TIME_STANDARDS.rodentCheck.workMinutes }),
    Object.freeze({ pattern: /rodent.*trap/i, minutes: SERVICE_TIME_STANDARDS.rodentTrapping.workMinutes }),
    Object.freeze({ pattern: /^(?!.*commercial).*rodent.*bait/i, kind: 'rodentBait', minutes: SERVICE_TIME_STANDARDS.rodentBait.workMinutes }),
    Object.freeze({ pattern: /rodent.*(?:bait|station|monitor)/i, minutes: SERVICE_TIME_STANDARDS.rodentCheck.workMinutes }),
    Object.freeze({ pattern: { test: isTermiteCheck }, kind: 'termiteCheck', minutes: SERVICE_TIME_STANDARDS.termiteCheck.workMinutes }),
    Object.freeze({ pattern: /termite.*(?:bait|station|monitor)/i, minutes: SERVICE_TIME_STANDARDS.rodentTermite.workMinutes }),
    Object.freeze({ pattern: /\bflea\b|\btick\b/i, minutes: SERVICE_TIME_STANDARDS.fleaTick.workMinutes, followUpMinutes: SERVICE_TIME_STANDARDS.fleaTickFollowUp.workMinutes }),
    Object.freeze({ pattern: /dead\s*(?:animal|rodent|wildlife)/i, minutes: SERVICE_TIME_STANDARDS.deadAnimal.workMinutes }),
    Object.freeze({ pattern: /waves\s*assessment/i, minutes: SERVICE_TIME_STANDARDS.assessment.workMinutes }),
  ]),
  rules: Object.freeze([
    // A one-time treatment covers the whole lawn: never a weed spot or a house pest visit. A combined stop is not one.
    Object.freeze({ pattern: /^one[- ]?time lawn (?:weed control|fertilization|pest control|fungus control)(?: service)?$/i, kind: 'lawnRound', minutes: SERVICE_TIME_STANDARDS.lawnRound.workMinutes }),
    LAWN_RE_SERVICE,
    Object.freeze({ pattern: /lawn.*(?:spot|fire\s*ant)/i, minutes: SERVICE_TIME_STANDARDS.lawnSpot.workMinutes }),
    Object.freeze({ pattern: /^(?!.*fertiliz).*lawn.*weed/i, minutes: SERVICE_TIME_STANDARDS.lawnSpot.workMinutes }),
    Object.freeze({ pattern: /lawn care|lawn.*fertiliz/i, kind: 'recurringLawn', minutes: SERVICE_TIME_STANDARDS.recurringLawn.workMinutes }),
    Object.freeze({ pattern: /pest.*re-?service|\bpest\s+re-?service\b/i, minutes: SERVICE_TIME_STANDARDS.pestReService.workMinutes }),
    Object.freeze({ pattern: /(?:bi[- ]?monthly|every\s*(?:2|two)\s*months|every\s*other\s*month).*pest|pest.*(?:bi[- ]?monthly|every\s*(?:2|two)\s*months|every\s*other\s*month)/i, kind: 'biMonthlyPest', minutes: SERVICE_TIME_STANDARDS.biMonthlyPest.workMinutes }),
    Object.freeze({ pattern: /monthly.*pest/i, kind: 'monthlyPest', minutes: SERVICE_TIME_STANDARDS.monthlyPest.workMinutes }),
    Object.freeze({ pattern: /one[- ]?time.*pest/i, minutes: SERVICE_TIME_STANDARDS.oneTimePest.workMinutes }),
    Object.freeze({ pattern: /semi[- ]?annual.*pest/i, minutes: SERVICE_TIME_STANDARDS.semiannualPest.workMinutes }),
    Object.freeze({ pattern: /pest control/i, kind: 'quarterlyPest', minutes: SERVICE_TIME_STANDARDS.quarterlyPest.workMinutes }),
  ]),
  excluded: /bed ?bug|\bexclusion\b|\bsanitation\b|\battic\b|\bcleanup\b|rodent.*cleanout|\binstall(?:ation)?\b|\bsetup\b|trench|bora[- ]?care|pre[- ]?slab/i,
  coreExcluded: /cockroach|roach|rodent|termite|mosquito|bed ?bug|flea|wasp|bee|wildlife|exclusion|inspection/i,
  staleSpanMinutes: 480,
  defaultDriveMinutes: 20,
});

// Visit statuses that do not take a share of the prepay (annual-prepay-renewals.js COVERAGE_EXCLUDED_STATUSES, line 218).
const PREPAY_UNCOUNTED_VISIT_STATUSES = ['cancelled', 'canceled', 'no_show', 'skipped', 'rescheduled'];
// Invoice statuses that bill nothing (annual-prepay-invoice-statuses.js).
const INVOICE_NO_REVENUE_STATUSES = ['void', 'voided', 'cancelled', 'canceled', 'refunded'];
// A one-time setup, membership or onboarding fee is not the visit's service revenue. Real descriptions:
// "WaveGuard Membership — one-time setup", "One-time setup fee", "setup fee — waived ...". Tax is never a line.
const INVOICE_NON_SERVICE_LINE_RE = /set[- ]?up|onboarding|membership fee|enrollment fee|\btax\b/i;

// Lazy so importing this module (e.g. from a migration) never opens the app's
// db pool — the singleton is only resolved when a caller omits the handle.
function resolveDb(db) {
  return db || require('../models/db');
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// service_records.structured_notes is jsonb (object from pg) but historic
// writers and test fixtures also store serialized strings — parse it with the
// same resilient shape the completion route's parseJsonObject uses
// (admin-dispatch.js): object passes through, string parses, anything else
// (arrays, garbage, null) collapses to {}.
function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

// DATE cell or 'YYYY-MM-DD' string → 'YYYY-MM-DD', or null when unparseable.
// node-postgres parses a DATE column to a LOCAL-midnight Date (no type parser
// is registered in this app), so a Date is read with LOCAL getters: UTC getters
// or toISOString() would drift a day in any zone east of UTC. Same rule as
// admin-revenue.js effectiveDateStr.
function visitDateString(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    return m ? m[1] : null;
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return [
      value.getFullYear(),
      String(value.getMonth() + 1).padStart(2, '0'),
      String(value.getDate()).padStart(2, '0'),
    ].join('-');
  }
  return null;
}

// Cost settings in effect on a visit's date: the company_financials row with
// the greatest effective_date <= onDate (same date: newest created_at, then id).
// A visit older than every row reads the OLDEST row. No usable onDate reads the
// newest row. Re-costing an old visit therefore never picks up a rate saved
// later. Table empty or unreadable: the defaults.
async function getFinancials(db, onDate) {
  try {
    const dateStr = visitDateString(onDate);
    const order = (dir) => [
      { column: 'effective_date', order: dir },
      { column: 'created_at', order: 'desc', nulls: 'last' },
      { column: 'id', order: 'desc' },
    ];
    let row = null;
    if (dateStr) {
      row = await db('company_financials')
        .where('effective_date', '<=', dateStr)
        .orderBy(order('desc'))
        .first();
      if (!row) row = await db('company_financials').orderBy(order('asc')).first();
    } else {
      row = await db('company_financials').orderBy(order('desc')).first();
    }
    const rowRate = Number(row?.loaded_labor_rate);
    const laborRate = Number.isFinite(rowRate) && rowRate > 0
      ? rowRate
      : await resolveConfiguredLaborRate(db, { onDate: dateStr, allowOldestFallback: Boolean(dateStr) });
    return {
      laborRate,
      driveCostPerStop: row?.drive_cost_per_stop != null
        ? Number(row.drive_cost_per_stop)
        : DEFAULT_DRIVE_COST_PER_STOP,
    };
  } catch {
    const laborRate = await resolveConfiguredLaborRate(db, { onDate, allowOldestFallback: Boolean(onDate) });
    return { laborRate: laborRate || DEFAULT_LABOR_RATE, driveCostPerStop: DEFAULT_DRIVE_COST_PER_STOP };
  }
}

// GATE_TECH_COST_RATES, read at call time. Lazy and guarded so importing this
// module (a migration backfill) never loads the gate map, and a suite that mocks
// feature-gates without this reader reads "off".
function techCostRatesOn() {
  try {
    const gates = require('../config/feature-gates');
    return typeof gates.techCostRatesLive === 'function' && gates.techCostRatesLive() === true;
  } catch {
    return false;
  }
}

// The owner's minutes for this home where its size is on file (`property_sizing`), else the rule's flat minutes.
function ruleMinutes(rule, visit) {
  const sizing = visit?.property_sizing;
  if (rule.kind === 'rodentBait') return rodentBaitMinutes(sizing, { install: visit?.is_new_visit });
  if (rule.kind === 'termiteCheck') return termiteCheckMinutes(sizing, { install: visit?.is_new_visit });
  if (!rule.kind || !sizing) return rule.minutes;
  return sizedServiceMinutes(rule.kind, sizing, { plan: false, lawnMethod: lawnVisitMethod(visit) }) ?? rule.minutes;
}

// The standard on-job minutes for a service type name (or visit row), or null when none applies.
function standardLaborMinutesFor(svcOrType) {
  const row = svcOrType && typeof svcOrType === 'object' ? svcOrType : null;
  const name = String((row ? row.service_type : svcOrType) || '');
  if (JOB_COST_STANDARD.excluded.test(name)) return null;
  if (/\binspection\b/i.test(name) && !/\bwdo\b|wood[- ]destroying/i.test(name)) return null;
  const secondStop = isSecondStopFollowUp(svcOrType);
  const specialty = JOB_COST_STANDARD.specialtyRules.find((r) => r.pattern.test(name));
  if (specialty) return secondStop && specialty.followUpMinutes ? specialty.followUpMinutes : ruleMinutes(specialty, row);
  if (JOB_COST_STANDARD.coreExcluded.test(name)) return null;
  if (row?.is_callback === true && /lawn/i.test(name)) return ruleMinutes(LAWN_RE_SERVICE, row);
  if (row?.is_callback === true && /pest/i.test(name)) return SERVICE_TIME_STANDARDS.pestReService.workMinutes;
  const rule = JOB_COST_STANDARD.rules.find((r) => r.pattern.test(name));
  return rule ? ruleMinutes(rule, row) : null;
}

// The Average Drive Time is a pricing_config row that an admin edit loads only into the worker that handled the edit.
// Refresh it when the pricing bridge's interval is due, as the other pricing readers do (needsSync, then
// syncConstantsFromDB(db)). A refresh that fails keeps the value this worker holds: it never stops a costing.
async function refreshDriveTimeSetting(db) {
  try {
    const engine = require('./pricing-engine');
    if (typeof engine.needsSync === 'function' && engine.needsSync()) await engine.syncConstantsFromDB(db);
  } catch (err) {
    logger.warn(`[job-costing] drive time refresh failed, costing with the value this worker holds: ${err.message}`);
  }
}

// The Average Drive Time (pricing_config global_drive_time) in minutes, read at call time.
function standardDriveMinutes() {
  try {
    const value = Number(require('./pricing-engine/constants').GLOBAL.DRIVE_TIME);
    return Number.isFinite(value) && value >= 0 ? value : JOB_COST_STANDARD.defaultDriveMinutes;
  } catch {
    return JOB_COST_STANDARD.defaultDriveMinutes;
  }
}

/**
 * Measured GPS drive minutes (en_route_at -> arrived_at) for a completed visit.
 * Returns null unless the visit is completed, arrival was observed (not inferred),
 * and the span is within [1, 120] min.
 */
function measuredGpsDriveMinutes(svc, { arrivalObserved = true } = {}) {
  if (!arrivalObserved || !svc || svc.status !== 'completed') return null;
  if (!svc.en_route_at || !svc.arrived_at) return null;
  const startMs = new Date(svc.en_route_at).getTime();
  const endMs = new Date(svc.arrived_at).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const minutes = (endMs - startMs) / 60000;
  if (!Number.isFinite(minutes) || minutes < GPS_DRIVE_MIN_MINUTES || minutes > GPS_DRIVE_MAX_MINUTES) {
    return null;
  }
  return minutes;
}

/**
 * Resolve profit-tracking drive minutes for a visit: real GPS drive when
 * measured on a completed visit, else the 12-minute fallback (owner 2026-12-02).
 */
function reportingDriveMinutesForVisit(svc, opts) {
  const gpsMinutes = measuredGpsDriveMinutes(svc, opts);
  if (gpsMinutes != null) {
    return { minutes: gpsMinutes, source: 'gps_en_route' };
  }
  return { minutes: REPORTING_DRIVE_MINUTES_FALLBACK, source: 'fallback_12m' };
}

function finiteDateMs(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function earliestFiniteTimestamp(values) {
  let best = null;
  for (const val of values) {
    const ms = finiteDateMs(val);
    if (ms != null && (best == null || ms < best)) best = ms;
  }
  return best != null ? new Date(best) : null;
}

function matchesArrivalEvent(arrivedMs, event, scheduledDateStr) {
  const eventMs = finiteDateMs(event?.transitioned_at);
  if (arrivedMs == null || eventMs == null) return false;
  if (Math.abs(arrivedMs - eventMs) > ARRIVAL_EVENT_TOLERANCE_MS) return false;
  if (scheduledDateStr && etDateString(new Date(arrivedMs)) !== scheduledDateStr) return false;
  return true;
}

function isValidOnSiteTransition(event, jobId) {
  if (jobId != null && String(event?.job_id) !== String(jobId)) return false;
  return event?.from_status != null && event.from_status !== 'on_site' && finiteDateMs(event.transitioned_at) != null;
}

function corroboratedArrivalTime(row, onSiteEvents) {
  const arrivedMs = finiteDateMs(row?.arrived_at);
  if (arrivedMs == null) return null;
  const schedStr = visitDateString(row.scheduled_date);
  const matching = (onSiteEvents || []).filter(
    (e) => isValidOnSiteTransition(e, row.id) && matchesArrivalEvent(arrivedMs, e, schedStr),
  );
  return matching.length === 1 ? new Date(arrivedMs) : null;
}

function corroboratedServiceVisitArrival(serviceVisit, svc, onSiteEvents) {
  const arrivedMs = finiteDateMs(serviceVisit?.arrived_at);
  if (arrivedMs == null) return null;
  const schedStr = visitDateString(svc?.scheduled_date);
  const validEvents = (onSiteEvents || []).filter((e) => isValidOnSiteTransition(e, null));
  return validEvents.some((e) => matchesArrivalEvent(arrivedMs, e, schedStr)) ? new Date(arrivedMs) : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isPostgresClient = (conn) => /pg|postgres/i.test(String(conn?.client?.config?.client || conn?.client?.dialect || ''));
const isQuerySafeId = (conn, id) => Boolean(id) && (!isPostgresClient(conn) || UUID_RE.test(String(id)));

async function loadStopDriveCandidates(db, svc, driveAllocation) {
  const byId = new Map([[svc.id, svc]]);
  if (driveAllocation?.version === 1 && isQuerySafeId(db, driveAllocation.packetId)) {
    try {
      const packetIds = await db('visit_completion_packet_items')
        .where({ packet_id: driveAllocation.packetId })
        .pluck('scheduled_service_id');
      const missingIds = (Array.isArray(packetIds) ? packetIds : []).filter((id) => isQuerySafeId(db, id) && !byId.has(id));
      if (missingIds.length) {
        const siblings = await db('scheduled_services').whereIn('id', missingIds).select('*');
        for (const row of Array.isArray(siblings) ? siblings : []) byId.set(row.id, row);
      }
    } catch { /* missing packet table or mock method falls back safely */ }
  }
  let serviceVisit = null;
  if (isQuerySafeId(db, svc.visit_id)) {
    try {
      serviceVisit = await db('service_visits').where({ id: svc.visit_id }).first('en_route_at', 'arrived_at');
    } catch { /* ignore */ }
  }
  return { stopRows: [...byId.values()], serviceVisit };
}

/**
 * Resolve profit-tracking drive minutes for a completed visit (or physical stop):
 * combines sibling packet/visit_id rows, excludes inferred arrivals lacking an
 * observed `on_site` transition in `job_status_history`, and falls back to 12 min.
 */
async function resolveReportingDriveMinutes(db, svc, { ownsDriveCost = true, driveAllocation = null, untrustedLifecycleSpan = false } = {}) {
  if (!ownsDriveCost) return { minutes: 0, source: 'not_owner' };
  const fallback = { minutes: REPORTING_DRIVE_MINUTES_FALLBACK, source: 'fallback_12m' };
  if (!svc || svc.status !== 'completed' || untrustedLifecycleSpan) return fallback;

  const { stopRows, serviceVisit } = await loadStopDriveCandidates(db, svc, driveAllocation);
  let onSiteEvents;
  try {
    const ids = stopRows.map((r) => r.id).filter((id) => isQuerySafeId(db, id));
    onSiteEvents = ids.length
      ? await db('job_status_history').whereIn('job_id', ids).where('to_status', 'on_site')
        .select('job_id', 'from_status', 'to_status', 'transitioned_at')
      : [];
  } catch {
    return fallback;
  }
  if (!Array.isArray(onSiteEvents)) return fallback;

  const earliestEnRoute = earliestFiniteTimestamp([...stopRows.map((r) => r.en_route_at), serviceVisit?.en_route_at]);
  const verifiedArrivals = stopRows.map((r) => corroboratedArrivalTime(r, onSiteEvents)).filter(Boolean);
  const visitArrival = corroboratedServiceVisitArrival(serviceVisit, svc, onSiteEvents);
  if (visitArrival) verifiedArrivals.push(visitArrival);

  const earliestArrival = earliestFiniteTimestamp(verifiedArrivals);
  return reportingDriveMinutesForVisit({ status: 'completed', en_route_at: earliestEnRoute, arrived_at: earliestArrival });
}

// visit_gps_legs is created by the trip-link change and may not exist yet. The
// check is one information_schema read (safe inside a transaction, it never
// errors on a missing table). "Exists" is cached for the life of the process;
// "missing" is cached for a minute, so costing does not re-ask for every visit
// and the first deploy after that migration starts using legs without a restart.
const GPS_LEGS_MISSING_RECHECK_MS = 60 * 1000;
let visitGpsLegsTableKnown = false;
let visitGpsLegsMissingAt = 0;
async function visitGpsLegsTableExists(db) {
  if (visitGpsLegsTableKnown) return true;
  if (visitGpsLegsMissingAt && Date.now() - visitGpsLegsMissingAt < GPS_LEGS_MISSING_RECHECK_MS) return false;
  try {
    visitGpsLegsTableKnown = !!(await db.schema.hasTable('visit_gps_legs'));
  } catch {
    visitGpsLegsTableKnown = false;
  }
  visitGpsLegsMissingAt = visitGpsLegsTableKnown ? 0 : Date.now();
  return visitGpsLegsTableKnown;
}

// The two charged-minutes columns on job_costs (L11b). Read per call, like the service_records columns:
// a database or a mock without them gets today's row object, keys and all.
async function chargedMinuteColumns(db) {
  try {
    const info = await db('job_costs').columnInfo();
    return {
      onJob: !!(info && info.charged_on_job_minutes),
      drive: !!(info && info.charged_drive_minutes),
    };
  } catch {
    return { onJob: false, drive: false };
  }
}

// What one matched GPS leg charges its visit. The Margins screen (real-margins.js) reads many visits at once through it.
function driveOfLeg(leg) {
  const minutes = leg.drive_minutes == null ? NaN : Number(leg.drive_minutes);
  const miles = leg.drive_miles == null ? NaN : Number(leg.drive_miles);
  const sharedBy = Math.max(1, Math.floor(Number(leg.shared_stop_count)) || 1);
  return {
    minutes: (Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_DRIVE_MINUTES_PER_STOP) / sharedBy,
    miles: (Number.isFinite(miles) && miles >= 0 ? miles : DEFAULT_DRIVE_MILES_PER_STOP) / sharedBy,
    source: 'gps_leg',
  };
}

// The drive one visit is charged (GATE_TECH_COST_RATES). None for a visit
// that is not completed (it has driven nowhere) or that does not own the
// stop's drive (`ownsDriveCost`, the combined-closeout owner rule the
// no-card stop drive also follows). Else its matched GPS leg when there is one,
// else the measured per-stop defaults; a matched leg with no miles (a trip
// without a mileage log) takes the default miles, no minutes the default
// minutes. A stop that served several physical visits (one parking spot,
// shared_stop_count N) splits its drive N ways. The members of one grouped
// visit share one leg (one leg_group_key): with no closeout marker
// (`marked` false) only the lowest service id of the group carries it.
async function loadDriveLeg(db, svc, { ownsDriveCost, marked }) {
  const none = { minutes: 0, miles: 0, source: 'none' };
  if (!ownsDriveCost || svc.status !== 'completed') return none;
  const fallback = { minutes: DEFAULT_DRIVE_MINUTES_PER_STOP, miles: DEFAULT_DRIVE_MILES_PER_STOP, source: 'default' };
  try {
    if (!(await visitGpsLegsTableExists(db))) return fallback;
    const leg = await db('visit_gps_legs')
      .where({ scheduled_service_id: svc.id, status: 'matched' })
      .first('drive_minutes', 'drive_miles', 'shared_stop_count', 'leg_group_key');
    if (!leg) return fallback;
    if (!marked && String(leg.leg_group_key) !== String(svc.id)) {
      const first = await db('visit_gps_legs')
        .where({ leg_group_key: leg.leg_group_key, status: 'matched' })
        .orderBy('scheduled_service_id')
        .first('scheduled_service_id');
      if (String(first.scheduled_service_id) !== String(svc.id)) return { ...none, source: 'group_member' };
    }
    return driveOfLeg(leg);
  } catch {
    return fallback;
  }
}

function positiveMoney(value) {
  const n = Number(value);
  return value != null && Number.isFinite(n) && n > 0 ? round2(n) : null;
}

function isCallbackVisit(svc, rec) {
  return !!svc.is_callback || rec.is_callback === true;
}

// A stamped zero price (GATE_STAMPED_ZERO_FREE, billing-lane.js): the visit bills nothing.
function isStampedZeroVisit(svc) {
  return stampedZeroFreeLive() && hasAuthoritativeZeroPrice(svc.estimated_price, svc.primary_line_price);
}

// A visit that bills nothing by its kind, whatever a bill or a paid year says: these never take a share of either.
function billsNothingByKind(svc, rec, serviceType) {
  return svc.followup_included === true || isAlwaysFreeServiceType(serviceType) || isConsultationServiceType(serviceType) || isCallbackVisit(svc, rec);
}

// Rules 1 and 2 of deriveRevenueFromOwnSources: the visit's share of its paid year, else its own live bill, else $0 when
// nobody performed it (its record says inspection only or declined: the completion never bills one), else null. An add-on
// invoice on a covered visit is not added: invoice.js voids a covered visit's invoice that carries extras today (invoiceHasNonBaseCharges).
function chargedVisitRevenue(svc, rec, serviceType, ownRevenue) {
  if (ownRevenue.exact != null) return ownRevenue.exact;
  const charged = billsNothingByKind(svc, rec, serviceType) ? null : positiveMoney(ownRevenue.prepayShare) ?? positiveMoney(ownRevenue.invoiceTotal);
  return charged ?? (visitWasPerformed(parseJsonObject(rec.structured_notes).visitOutcome) ? null : 0);
}

// The visit's revenue (owner ruling 2026-10-31; its bill first, 2027-01-01). Order:
//   1. the visit's share of its paid annual-prepay term (chargedVisitRevenue), even over a recorded amount and
//      before its price: a covered visit is not billed on its own, so a recorded amount came from the old
//      fallback (today's monthly rate), and annual prepay keeps the full estimated_price beside the discounted
//      share it stamps in prepaid_amount; a covered visit can also carry estimated_price 0;
//   2. its live bill above $0, even over a recorded amount and before its price: the price is what
//      was planned, the bill is what was charged; then $0 when nobody performed the visit;
//   3. a recorded revenue above $0 is kept under keepRecordedRevenue; a recorded $0 falls through to the
//      visit's OWN sources below, never to customers.monthly_rate (today's plan, not this visit's);
//   4. always-free types and included follow-ups are $0;
//   5. the explicit visit price, then an unpriced consultation or a callback is $0, then its
//      linked invoice's service money, $0 included (a fully discounted or fees-only invoice is still the
//      visit's billing; null = no linked invoice);
//   6. a stamped zero is $0; the monthly_rate fallback runs only when nothing recorded is being kept.
// Pure (no I/O): ownRevenue = { prepayShare, invoiceTotal } is loaded by loadOwnRevenueSources.
function deriveRevenueFromOwnSources({
  serviceRecord, scheduledService, customer, ignoreExistingRevenue, keepRecordedRevenue, ownRevenue,
}) {
  const rec = serviceRecord || {};
  const svc = scheduledService || {};
  const serviceType = svc.service_type || rec.service_type;
  const charged = chargedVisitRevenue(svc, rec, serviceType, ownRevenue);
  if (charged != null) return charged;
  const recorded = positiveMoney(rec.revenue);
  if (recorded != null && (keepRecordedRevenue || !ignoreExistingRevenue)) return recorded;

  if (svc.followup_included === true || isAlwaysFreeServiceType(serviceType)) return 0;
  const visitPrice = positiveMoney(svc.estimated_price);
  if (visitPrice != null) return visitPrice;
  if (isConsultationServiceType(serviceType) || isCallbackVisit(svc, rec)) return 0;

  if (ownRevenue.invoiceTotal != null) return ownRevenue.invoiceTotal;
  if (isStampedZeroVisit(svc)) return 0;
  if (keepRecordedRevenue) return 0;
  if (ownRevenue.planVisitRevenue != null) return ownRevenue.planVisitRevenue;
  if (ownRevenue.suppressAggregateMonthlyFallback) return 0;
  return positiveMoney(customer?.monthly_rate) ?? 0;
}

// The visit's share of its paid annual-prepay term. "Paid" is the canonical paid-coverage query
// (coveredTermsAsOf with no date: a paid status, a prepay invoice that is not void or refunded, and a payment
// that was not fully refunded). The share is the allocation annual prepay stamped on the visit
// (applyPrepaidCoverageForTerm: prepaid_amount with prepaid_method ANNUAL_PREPAY_PREPAID_METHOD). A visit
// with no stamp (a legacy term) gets prepay_amount over the larger of the term's covered visit count
// (coverage_visit_count) and its linked visits that still count: visits not yet scheduled keep their share,
// and the linked visits together never book more than the prepayment.
async function loadPrepayVisitShare(db, svc) {
  if (!svc.annual_prepay_term_id) return 0;
  try {
    const { coveredTermsAsOf, ANNUAL_PREPAY_PREPAID_METHOD } = require('./annual-prepay-renewals');
    const term = await coveredTermsAsOf(db, null)
      .where('t.id', svc.annual_prepay_term_id)
      .first('t.id', 't.prepay_amount', 't.coverage_visit_count');
    if (!term || !(Number(term.prepay_amount) > 0)) return 0;
    const stamped = svc.prepaid_method === ANNUAL_PREPAY_PREPAID_METHOD ? positiveMoney(svc.prepaid_amount) : null;
    if (stamped != null) return stamped;
    const counted = await db('scheduled_services')
      .where({ annual_prepay_term_id: term.id })
      .whereNotIn('status', PREPAY_UNCOUNTED_VISIT_STATUSES)
      .count({ c: '*' })
      .first();
    const visits = Math.max(Number(counted?.c) || 0, Number.parseInt(term.coverage_visit_count, 10) || 0);
    return visits >= 1 ? round2(Number(term.prepay_amount) / visits) : 0;
  } catch (err) {
    logger.debug(`[job-costing] prepay share error: ${err.message}`);
    return 0;
  }
}

// One invoice's lines, read as invoice.js reads them (amount, else unit_price x quantity): the positive total,
// and the net of its setup, membership and onboarding fee lines (a fee, less any waiver line). A deposit
// credit (category deposit_credit) is a prior payment and counts in neither.
function invoiceLineTotals(rawLineItems) {
  let items = rawLineItems;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { items = []; }
  }
  const totals = { positive: 0, feeNet: 0 };
  for (const li of Array.isArray(items) ? items : []) {
    const line = li || {};
    const qty = line.quantity != null ? Number(line.quantity) : 1;
    const amount = line.amount != null ? Number(line.amount) : Number(line.unit_price) * qty;
    if (line.category === 'deposit_credit' || !Number.isFinite(amount)) continue;
    if (amount > 0) totals.positive += amount;
    if (INVOICE_NON_SERVICE_LINE_RE.test(`${line.description || ''} ${line.category || ''}`)) totals.feeNet += amount;
  }
  return totals;
}

// The service money on one invoice, from the totals invoice.js keeps (calculateUpdateFinancials): subtotal
// (the positive lines) less discount_amount (every discount, line-backed or document-level, once) less the
// fee lines' net, which discount_amount has already reduced by any waiver. Tax and the card fee sit outside
// these totals. A legacy invoice with no subtotal uses its positive lines.
function invoiceServiceRevenue(invoice) {
  const { positive, feeNet } = invoiceLineTotals(invoice.line_items);
  const storedSubtotal = invoice.subtotal == null ? NaN : Number(invoice.subtotal);
  const subtotal = Number.isFinite(storedSubtotal) ? storedSubtotal : positive;
  return Math.max(0, round2(subtotal - (Number(invoice.discount_amount) || 0) - feeNet));
}

const CLIENT_VISIT_ID_PATTERNS = [/^scheduled_price_topup_(.+)$/i, /^discount_scheduled_price_(.+)$/i, /^scheduled_(.+?)(?:_(?:primary|addon_.*))?$/i];
const scheduledServiceKey = (row) => row?.service_key_snapshot || row?.service_key || null;

function extractClientScheduledVisitId(clientId) {
  const raw = String(clientId || '').trim();
  for (const re of CLIENT_VISIT_ID_PATTERNS) {
    const m = raw && raw.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

function parseInvoiceLines(invoice) {
  let items = invoice?.line_items;
  if (typeof items === 'string') { try { items = JSON.parse(items); } catch { items = []; } }
  return Array.isArray(items) ? items : [];
}

const usableServiceLines = (items) => items.filter(
  (li) => li && li.category !== 'deposit_credit' && !INVOICE_NON_SERVICE_LINE_RE.test(`${li.description || ''} ${li.category || ''}`),
);

function signedLineAmount(li) {
  const amt = li.amount != null ? Number(li.amount) : Number(li.unit_price) * (li.quantity != null ? Number(li.quantity) : 1);
  return Number.isFinite(amt) ? amt : 0;
}

function hasInternalVisitIdConflict(line) {
  const ids = [line.scheduled_service_id, extractClientScheduledVisitId(line.client_id), extractClientScheduledVisitId(line.discount_for)].filter(Boolean);
  return new Set(ids).size > 1;
}

function lineOwnVisitId(line, bucketMap = null) {
  if (hasInternalVisitIdConflict(line)) return null;
  const direct = line.scheduled_service_id || extractClientScheduledVisitId(line.client_id) || extractClientScheduledVisitId(line.discount_for);
  if (direct) return direct;
  const parent = line.discount_for && bucketMap?.get(String(line.discount_for));
  return parent?.startsWith('svc:') ? parent.slice(4) : null;
}

function lineOwnerBucketKey(li, index, bucketMap = null) {
  if (hasInternalVisitIdConflict(li)) return `conflict:${index}`;
  const parent = li.discount_for && bucketMap?.get(String(li.discount_for));
  if (parent) return parent;
  const visitId = lineOwnVisitId(li, bucketMap);
  if (visitId) return `svc:${visitId}`;
  return li.service_record_id ? `rec:${li.service_record_id}` : `line:${index}`;
}

function buildClientIdBucketMap(usable) {
  const map = new Map();
  usable.forEach((li, index) => { if (li.client_id && !li.discount_for) map.set(String(li.client_id), lineOwnerBucketKey(li, index)); });
  return map;
}

function lineHasConflictingVisitId(line, svc, record, bucketMap = null) {
  if (hasInternalVisitIdConflict(line)) return true;
  const visitId = lineOwnVisitId(line, bucketMap);
  if (visitId && visitId !== svc.id) return true;
  if (line.service_record_id && (!record?.id || line.service_record_id !== record.id)) return true;
  const parent = line.discount_for && bucketMap?.get(String(line.discount_for));
  return Boolean(parent?.startsWith('rec:') && (!record?.id || parent !== `rec:${record.id}`));
}

function lineMatchesServiceRecordOrJob(line, svc, record, bucketMap = null) {
  if (lineHasConflictingVisitId(line, svc, record, bucketMap)) return false;
  const visitId = lineOwnVisitId(line, bucketMap);
  if (visitId && visitId === svc.id) return true;
  if (record?.id && line.service_record_id === record.id) return true;
  return Boolean(record?.id && line.discount_for && bucketMap?.get(String(line.discount_for)) === `rec:${record.id}`);
}

function lineMatchesServiceIdentity(line, svc) {
  const svcKey = scheduledServiceKey(svc);
  if (svcKey && line.service_key) return line.service_key === svcKey;
  const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const svcName = norm(svc.service_type);
  if (!svcName) return false;
  const lineText = norm(`${line.category || ''} ${line.description || ''}`);
  return lineText === svcName || (svcName.length >= 6 && lineText.includes(svcName));
}

function bucketMatchesDocumentScope(bucket, disc) {
  const scopeKey = disc.document_scope_service_key || null;
  const scopeCat = disc.document_scope_service_category || null;
  return bucket.lines.some((line) => (
    (!scopeKey || String(line.service_key || '') === String(scopeKey))
    && (!scopeCat || String(line.service_category || line.category || '') === String(scopeCat))
  ));
}

function applyScopedDocumentDiscounts(buckets, scopedDiscounts) {
  for (const disc of scopedDiscounts) {
    const credit = Math.abs(signedLineAmount(disc));
    const eligible = buckets.filter((b) => b.net > 0 && bucketMatchesDocumentScope(b, disc));
    const eligTotal = eligible.reduce((sum, b) => sum + b.net, 0);
    if (!(eligTotal > 0)) continue;
    for (const b of eligible) b.net = Math.max(0, b.net - (credit * (b.net / eligTotal)));
  }
}

// Whole cents split by weight, adding up to the total: the spare cents go to the largest fractions, the earliest first.
function splitCents(totalCents, weights) {
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const shares = weights.map((w, index) => {
    const exact = (w * totalCents) / totalWeight;
    return { index, floor: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  const remainder = totalCents - shares.reduce((sum, s) => sum + s.floor, 0);
  [...shares].sort((a, b) => (b.frac - a.frac) || (a.index - b.index)).slice(0, remainder).forEach((s) => { s.floor += 1; });
  return shares.map((s) => s.floor);
}

function allocateServiceLines(invoice, usable, matched, parentBucketByClientId = null) {
  if (!matched.length) return null;
  const bucketMap = parentBucketByClientId || buildClientIdBucketMap(usable);
  const matchedSet = new Set(matched);
  const buckets = [];
  const byKey = new Map();
  const scopedDiscounts = [];
  usable.forEach((li, index) => {
    const amt = signedLineAmount(li);
    const isScopedDocDisc = amt < 0 && (li.document_scope_service_key || li.document_scope_service_category)
      && !lineOwnVisitId(li, bucketMap) && !li.service_record_id && !li.discount_for;
    if (isScopedDocDisc) { scopedDiscounts.push(li); return; }
    const key = lineOwnerBucketKey(li, index, bucketMap);
    let bucket = byKey.get(key);
    if (!bucket) { bucket = { index: buckets.length, net: 0, matched: false, lines: [] }; byKey.set(key, bucket); buckets.push(bucket); }
    bucket.net += amt;
    if (amt > 0) bucket.lines.push(li);
    if (matchedSet.has(li)) bucket.matched = true;
  });
  applyScopedDocumentDiscounts(buckets, scopedDiscounts);
  const weights = buckets.map((b) => Math.max(0, b.net));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  if (!(totalWeight > 0)) return 0;
  const totalCents = Math.max(0, Math.round(invoiceServiceRevenue(invoice) * 100));
  const shares = splitCents(totalCents, weights);
  return round2(buckets.reduce((cents, b, index) => (b.matched ? cents + shares[index] : cents), 0) / 100);
}

function sumBundledInvoiceLines(invoice, svc, record, { allowIdentityFallback = false, sameDayVisits = null } = {}) {
  const usable = usableServiceLines(parseInvoiceLines(invoice));
  if (!usable.length) return null;
  const bucketMap = buildClientIdBucketMap(usable);
  const directMatched = usable.filter((li) => lineMatchesServiceRecordOrJob(li, svc, record, bucketMap));
  const extraMatched = [];
  if (allowIdentityFallback && Array.isArray(sameDayVisits) && sameDayVisits.length > 0) {
    for (const li of usable) {
      if (directMatched.includes(li) || lineHasConflictingVisitId(li, svc, record, bucketMap)) continue;
      if (lineOwnVisitId(li, bucketMap) || li.service_record_id || !lineMatchesServiceIdentity(li, svc)) continue;
      const matchingVisits = sameDayVisits.filter((v) => lineMatchesServiceIdentity(li, v));
      if (matchingVisits.length === 1 && matchingVisits[0].id === svc.id) extraMatched.push(li);
    }
  }
  return allocateServiceLines(invoice, usable, [...directMatched, ...extraMatched], bucketMap);
}

function safeInvoiceDateDay(value) {
  if (!value) return null;
  try { return etCalendarDayOf(value); } catch { return visitDateString(value); }
}

async function loadSameDayVisits(db, svc, svcDate) {
  if (!svc?.customer_id || !svcDate) return null;
  try {
    const rows = await db('scheduled_services')
      .where({ customer_id: svc.customer_id, scheduled_date: svcDate })
      .whereNotIn('status', ['cancelled', 'no_show', 'skipped'])
      .select('id', 'service_key_snapshot', 'service_type');
    return Array.isArray(rows) ? rows : [];
  } catch {
    return null;
  }
}

function invoiceAllowsSameDayIdentity(inv, svc, svcDate) {
  if (!svcDate || inv.service_record_id != null) return false;
  if (inv.scheduled_service_id != null && inv.scheduled_service_id !== svc.id) return false;
  return safeInvoiceDateDay(inv.service_date) === svcDate;
}

async function loadBundledSameDayInvoiceTotal(db, svc, record, termInvoiceIds) {
  if (!svc?.customer_id) return null;
  const rows = await db('invoices')
    .where({ customer_id: svc.customer_id })
    .whereNotIn('status', INVOICE_NO_REVENUE_STATUSES)
    .whereNull('annual_prepay_term_id')
    .whereNotIn('id', termInvoiceIds)
    .orderBy('created_at', 'desc')
    .select('id', 'service_record_id', 'scheduled_service_id', 'service_date', 'line_items', 'subtotal', 'discount_amount');
  const svcDate = visitDateString(svc.scheduled_date);
  let sameDayVisits;
  const getSameDayVisits = async () => {
    if (sameDayVisits === undefined) sameDayVisits = await loadSameDayVisits(db, svc, svcDate);
    return sameDayVisits;
  };
  for (const inv of rows) {
    const direct = sumBundledInvoiceLines(inv, svc, record, { allowIdentityFallback: false });
    if (direct == null) continue;
    if (!invoiceAllowsSameDayIdentity(inv, svc, svcDate)) return direct;
    const visits = await getSameDayVisits();
    return sumBundledInvoiceLines(inv, svc, record, { allowIdentityFallback: Boolean(visits), sameDayVisits: visits });
  }
  for (const inv of rows) {
    if (!invoiceAllowsSameDayIdentity(inv, svc, svcDate)) continue;
    const visits = await getSameDayVisits();
    if (!visits) return null;
    const fallback = sumBundledInvoiceLines(inv, svc, record, { allowIdentityFallback: true, sameDayVisits: visits });
    if (fallback != null) return fallback;
  }
  return null;
}

function linkedInvoiceOwnerRevenue(invoice, svc, record) {
  const usable = usableServiceLines(parseInvoiceLines(invoice));
  const bucketMap = buildClientIdBucketMap(usable);
  if (usable.some((li) => lineHasConflictingVisitId(li, svc, record, bucketMap))) {
    const ownerLines = usable.filter((li) => !lineHasConflictingVisitId(li, svc, record, bucketMap));
    if (!ownerLines.length) return 0;
    return allocateServiceLines(invoice, usable, ownerLines, bucketMap) ?? 0;
  }
  return invoiceServiceRevenue(invoice);
}

function serviceFamilyForCosting(svc) {
  const s = svc || {};
  const pattern = String(s.recurring_pattern || '').trim().toLowerCase();
  if (['one_time', 'once', 'single'].includes(pattern)) return null;
  if (s.is_recurring === false && !pattern && !s.recurring_parent_id) return null;
  const serviceKey = s.service_key || s.service_key_snapshot;
  const hay = [serviceKey, s.category, s.service_type].filter(Boolean).join(' ').toLowerCase().replace(/_/g, ' ');
  if (!pattern && /\bone[\s_-]*time\b|\bsingle\b|\bknockdown\b|\bfire[\s_]*ant\b/.test(hay)) return null;
  const { serviceFamilyKeyForAdoption } = require('../routes/estimate-public');
  const { boundedFamilyKey } = require('./plan-rate-ledger');
  const family = serviceFamilyKeyForAdoption({ service_key: serviceKey, service_type: s.service_type, name: s.service_type });
  return family ? boundedFamilyKey(family) : null;
}

const PATTERN_VISITS_PER_YEAR = {
  daily: 365,
  weekly: 52,
  biweekly: 26,
  bi_weekly: 26,
  every_2_weeks: 26,
  monthly: 12,
  monthly_nth_weekday: 12,
  every_6_weeks: 9,
  lawn_rounds_9: 9,
  seasonal_feb_oct: 9,
  bimonthly: 6,
  bi_monthly: 6,
  quarterly: 4,
  triannual: 3,
  tri_annual: 3,
  every_4_months: 3,
  semiannual: 2,
  biannual: 2,
  annual: 1,
  yearly: 1,
};

const KEY_VISITS_PER_YEAR = {
  lawn_care_monthly: 12,
  lawn_care_6week: 9,
  lawn_care_recurring: 6,
  lawn_care_quarterly: 4,
  tree_shrub_6week: 9,
  tree_shrub_program: 6,
  tree_shrub_quarterly: 4,
  pest_general_monthly: 12,
  pest_general_bimonthly: 6,
  pest_general_quarterly: 4,
  pest_general_semiannual: 2,
  mosquito_monthly: 12,
  mosquito_seasonal: 9,
  rodent_monitoring: 12,
  rodent_bait_quarterly: 4,
  palm_injection_semiannual: 2,
};

function isMissingTableError(err) {
  if (err?.code === '42P01') return true;
  if (err?.code) return false;
  const msg = String(err?.message || '');
  return /\b(?:relation|table)\b[^.\n]*does not exist|no such table/i.test(msg);
}

async function lookupCatalogVisitsPerYear(db, svc) {
  const key = String(svc?.service_key || svc?.service_key_snapshot || '').trim().toLowerCase();
  if (!svc?.service_id && !key) return null;
  try {
    const query = svc?.service_id
      ? db('services').where({ id: svc.service_id })
      : db('services').where({ service_key: key });
    const row = await query.first('visits_per_year');
    const visits = Number(row?.visits_per_year);
    return Number.isFinite(visits) && visits > 0 ? visits : null;
  } catch (err) {
    if (isMissingTableError(err)) {
      logger.debug(`[job-costing] catalog visits table absent, skipping: ${err.message}`);
      return null;
    }
    throw err;
  }
}

async function visitsPerYearForCosting(db, svc) {
  const pattern = String(svc?.recurring_pattern || '').trim().toLowerCase();
  if (PATTERN_VISITS_PER_YEAR[pattern]) return PATTERN_VISITS_PER_YEAR[pattern];
  const intervalDays = Number(svc?.recurring_interval_days);
  if (pattern === 'custom' && Number.isFinite(intervalDays) && intervalDays > 0) {
    return Math.max(1, Math.round(365 / intervalDays));
  }
  const catalogVisits = await lookupCatalogVisitsPerYear(db, svc);
  if (catalogVisits) return catalogVisits;
  const key = String(svc?.service_key || svc?.service_key_snapshot || '').trim().toLowerCase();
  return KEY_VISITS_PER_YEAR[key] || 12;
}

function isPlanRateLedgerEnabled() {
  const { planRateLedgerEnabled } = require('./plan-rate-ledger');
  return typeof planRateLedgerEnabled === 'function' && planRateLedgerEnabled();
}

async function ledgerAppliesToCosting(db, svc, customer, rows) {
  if (isPlanRateLedgerEnabled()) return true;
  let resolved = customer;
  if (!resolved && svc?.customer_id) {
    resolved = await db('customers').where({ id: svc.customer_id }).first('monthly_rate');
  }
  const billed = positiveMoney(resolved?.monthly_rate);
  if (billed == null) return false;
  const sum = round2(rows.reduce((acc, r) => acc + (Number(r.monthly_rate) || 0), 0));
  return Math.abs(sum - billed) <= 0.02;
}

async function loadPlanVisitRevenue(db, svc, customer) {
  if (!svc?.customer_id) return { planVisitRevenue: null, suppressAggregateMonthlyFallback: false };
  let rows;
  try {
    rows = await db('customer_plan_rates')
      .where({ customer_id: svc.customer_id })
      .select('family_key', 'monthly_rate');
  } catch (err) {
    if (isMissingTableError(err) && !isPlanRateLedgerEnabled()) {
      logger.debug(`[job-costing] plan_rates table absent, skipping: ${err.message}`);
      return { planVisitRevenue: null, suppressAggregateMonthlyFallback: false };
    }
    throw err;
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return { planVisitRevenue: null, suppressAggregateMonthlyFallback: false };
  }
  if (!(await ledgerAppliesToCosting(db, svc, customer, rows))) {
    return { planVisitRevenue: null, suppressAggregateMonthlyFallback: false };
  }
  const familyKey = serviceFamilyForCosting(svc);
  const match = familyKey ? rows.find((r) => r.family_key === familyKey) : null;
  const rate = match ? positiveMoney(match.monthly_rate) : null;
  if (rate != null) {
    const visits = await visitsPerYearForCosting(db, svc);
    return {
      planVisitRevenue: round2((rate * 12) / visits),
      suppressAggregateMonthlyFallback: false,
    };
  }
  // Never let another service family's rate or a bundled customers.monthly_rate bleed into an unmatched visit.
  const isExplicitStandalone = svc?.is_recurring === false && !String(svc?.recurring_pattern || '').trim() && !svc?.recurring_parent_id;
  const hasOtherFamily = isExplicitStandalone
    || rows.length > 1
    || rows.some((r) => r.family_key && r.family_key !== 'unattributed' && r.family_key !== familyKey);
  return { planVisitRevenue: null, suppressAggregateMonthlyFallback: hasOtherFamily };
}

// The bills that name a visit without being linked to it: the combined first bill of its plan (billing-lane.js), and the
// bill the office named for it in Billing Recovery (one bill for several homes).
async function billsNamedForVisit(db, svc) {
  if (!svc?.id) return [];
  const { siblingInvoiceCoverageVerdict } = require('./billing-lane');
  const first = await siblingInvoiceCoverageVerdict(svc, db);
  const named = await db('visit_billing_dispositions').where({ scheduled_service_id: svc.id }).first('invoice_id');
  return [...new Set([first.status === 'covered' ? first.invoice.id : null, named?.invoice_id].filter(Boolean))];
}

// Every visit one bill is for: this one, the one it is linked to (itself or through its service record), and each that names it (billsNamedForVisit).
async function visitsOnBill(db, bill, svc) {
  const named = await db('visit_billing_dispositions').where({ invoice_id: bill.id }).select('scheduled_service_id');
  const closed = bill.service_record_id && await db('service_records').where({ id: bill.service_record_id }).first('scheduled_service_id');
  const ids = [bill.scheduled_service_id, closed?.scheduled_service_id, ...named.map((row) => row.scheduled_service_id)].filter(Boolean);
  const linked = await db('scheduled_services').whereIn('id', ids).select('*');
  const members = await require('./estimate-first-application-invoice').firstApplicationVisits(db, bill.id);
  return [...new Map([...linked, ...members, svc].map((visit) => [visit.id, visit])).values()];
}

// One visit's part of a bill several visits share, or null when the bill does not say (never a guess, never the whole bill):
//   the lines that carry the visit's id; else the one line of its service, when it is the only visit of that service on the
//   bill; else, with one line a visit and all of one service (several homes), the bill split by the visits' own prices.
function shareOfBill(bill, svc, visits) {
  const usable = usableServiceLines(parseInvoiceLines(bill));
  const bucketMap = buildClientIdBucketMap(usable);
  const named = usable.filter((li) => lineOwnVisitId(li, bucketMap));
  if (named.length) return allocateServiceLines(bill, usable, named.filter((li) => lineOwnVisitId(li, bucketMap) === svc.id), bucketMap);
  const charges = usable.filter((li) => signedLineAmount(li) > 0);
  const family = serviceFamilyForCosting(svc);
  const mine = charges.filter((li) => family && serviceFamilyForCosting({ service_type: li.description, recurring_pattern: svc.recurring_pattern }) === family);
  const alike = visits.filter((visit) => serviceFamilyForCosting(visit) === family);
  if (mine.length === 1 && alike.length === 1) return allocateServiceLines(bill, usable, mine, bucketMap);
  const homes = [...visits].sort((a, b) => (a.id < b.id ? -1 : 1)); // one order for every visit, so the spare cents land once
  const prices = homes.map((visit) => Number(visit.estimated_price) || 0);
  if ([mine, alike, visits].some((list) => list.length !== charges.length) || prices.some((price) => !(price > 0))) return null;
  return splitCents(Math.round(invoiceServiceRevenue(bill) * 100), prices)[homes.findIndex((visit) => visit.id === svc.id)] / 100;
}

// The part of a bill linked to this visit. Lines that carry visit ids, and a bill for this visit alone, are read as they are.
async function partOfLinkedBill(db, bill, svc, record) {
  const { isSharedFirstApplicationInvoice } = require('./estimate-first-application-invoice');
  const usable = usableServiceLines(parseInvoiceLines(bill));
  const bucketMap = buildClientIdBucketMap(usable);
  if (usable.some((li) => lineOwnVisitId(li, bucketMap))) return linkedInvoiceOwnerRevenue(bill, svc, record);
  const visits = await visitsOnBill(db, bill, svc);
  const shared = visits.some((visit) => visit.id !== svc.id) || await isSharedFirstApplicationInvoice(db, svc, bill);
  return shared ? shareOfBill(bill, svc, visits) : linkedInvoiceOwnerRevenue(bill, svc, record);
}

// The visit's own part of its live non-prepay bill (null = none; $0 = real zero-revenue invoice).
// The bill linked to its service record first, then one linked to the appointment, then one that names it
// (billsNamedForVisit); a bill several visits share counts only the visit's part (shareOfBill). Annual-prepay invoices
// are excluded both by invoices.annual_prepay_term_id and by any annual_prepay_terms row
// pointing at the invoice (prepay_invoice_id).
async function loadLinkedInvoiceTotal(db, svc, record) {
  if (!record?.id && !svc?.id && !svc?.customer_id) return null;
  try {
    const termInvoiceIds = svc?.customer_id
      ? (await db('annual_prepay_terms')
        .where({ customer_id: svc.customer_id })
        .whereNotNull('prepay_invoice_id')
        .select('prepay_invoice_id'))
        .map((term) => term.prepay_invoice_id)
        .filter(Boolean)
      : [];
    const linkedQuery = (filter) => db('invoices')
      .where(filter)
      .whereNotIn('status', INVOICE_NO_REVENUE_STATUSES)
      .whereNull('annual_prepay_term_id')
      .whereNotIn('id', termInvoiceIds)
      .orderBy('created_at', 'desc');
    const columns = ['id', 'scheduled_service_id', 'service_record_id', 'line_items', 'subtotal', 'discount_amount'];
    const own = record?.id ? await linkedQuery({ service_record_id: record.id }).first(...columns) : null;
    const linked = svc?.id ? await linkedQuery({ scheduled_service_id: svc.id }).select(...columns) : [];
    for (const bill of [own, ...linked].filter(Boolean)) {
      const share = await partOfLinkedBill(db, bill, svc, record);
      if (share != null) return share;
    }
    for (const id of await billsNamedForVisit(db, svc)) {
      const bill = await linkedQuery({ id }).first(...columns);
      const share = bill ? shareOfBill(bill, svc, await visitsOnBill(db, bill, svc)) : null;
      if (share != null) return share;
    }
    return await loadBundledSameDayInvoiceTotal(db, svc, record, termInvoiceIds);
  } catch (err) {
    logger.warn(`[job-costing] linked invoice error: ${err.message}`);
    return null;
  }
}

// Owner 2027-01-01: he reads the list of older visits before any of their amounts change. A visit before this day that already counts
// an amount keeps it, whatever costs it again (the nightly run, an expense, Recalculate, a corrected time). Marking it free still makes it $0.
const BILL_FIRST_FROM = '2027-01-01';

// 'exact': only a cost changed (a product corrected after the visit), so a written revenue stands as it is, $0 included.
async function revenueSources(db, svc, record, opts) {
  const older = visitDateString(svc.scheduled_date) < BILL_FIRST_FROM;
  const counted = older ? await db('job_costs').where({ scheduled_service_id: svc.id }).first('revenue') : null;
  const stands = counted || opts.keepRecordedRevenue === 'exact' ? record?.revenue ?? counted?.revenue : null;
  return stands != null ? { exact: Number(stands) } : loadOwnRevenueSources(db, svc, record, opts);
}

const NO_PLAN_RATE = { planVisitRevenue: null, suppressAggregateMonthlyFallback: false };

// The visit's own revenue sources. The prepay share is always read: it wins over a recorded amount, and a visit with no term
// returns at once. The bill of a finished visit is read unless there is a share; the plan rate only when no share, no
// recorded revenue that wins (kept, or not recomputed), no price and no bill comes first.
async function loadOwnRevenueSources(db, svc, record, { keepRecordedRevenue, recomputeRevenue, customer = null } = {}) {
  const prepayShare = await loadPrepayVisitShare(db, svc);
  if (prepayShare > 0) return { prepayShare, invoiceTotal: null, ...NO_PLAN_RATE };
  const recordedWins = Number(record?.revenue) > 0 && (keepRecordedRevenue || !recomputeRevenue);
  const priced = recordedWins || Number(svc.estimated_price) > 0;
  const invoiceTotal = priced && svc.status !== 'completed' ? null : await loadLinkedInvoiceTotal(db, svc, record);
  const readPlanRate = !keepRecordedRevenue && !priced && invoiceTotal == null && !isStampedZeroVisit(svc);
  return { prepayShare, invoiceTotal, ...(readPlanRate ? await loadPlanVisitRevenue(db, svc, customer) : NO_PLAN_RATE) };
}

/**
 * computeServiceRecordFinancials — pure roll-up of a visit's costs into the
 * derived fields the dashboard reads. margin and rpmh are null (not 0) when
 * revenue or labor is absent, so "no data" stays distinct from "zero". Pure so
 * it is unit-testable.
 */
function computeServiceRecordFinancials({
  revenue = 0,
  laborHours = 0,
  laborCost = 0,
  productsCost = 0,
  driveCost = 0,
  expensesCost = 0,
} = {}) {
  const rev = round2(revenue);
  const matCost = round2(productsCost);
  const labHours = round2(laborHours);
  const labCost = round2(laborCost);
  const drvCost = round2(driveCost);
  const totalCost = round2(labCost + matCost + drvCost + (Number(expensesCost) || 0));
  const grossProfit = round2(rev - totalCost);
  // service_records.gross_margin_pct and job_costs.margin_pct are decimal(5,2): a margin past the column's
  // limit (a few cents of revenue against a visit's costs) is stored at the limit, not a failed write.
  const marginPct = rev > 0
    ? Math.min(MARGIN_PCT_LIMIT, Math.max(-MARGIN_PCT_LIMIT, round2((grossProfit / rev) * 100)))
    : null;
  const rpmh = labHours > 0 ? round2(rev / labHours) : null;
  return {
    revenue: rev,
    material_cost: matCost,
    labor_hours: labHours,
    labor_cost: labCost,
    drive_cost: drvCost,
    total_job_cost: totalCost,
    gross_profit: grossProfit,
    gross_margin_pct: marginPct,
    revenue_per_man_hour: rpmh,
  };
}

async function calcLaborCost(db, scheduledServiceId, technicianId, startTime, endTime, rate, {
  untrustedLifecycleSpan = false,
  explicitLaborMinutes = null,
  overrideLaborMinutes = null,
  allocatedLaborMinutes,
  estimatedLaborMinutes = null,
} = {}) {
  let minutes = 0;
  const hasAllocatedLabor = allocatedLaborMinutes !== undefined;
  // Authoritative operator correction (admin time-on-site edit): wins over
  // EVERY derived source, including the direct job time entries below — a
  // visit whose closeout was forgotten usually has a forgotten clock-out
  // too, so the linked entry carries the same inflated span the operator
  // just corrected. explicitLaborMinutes stays weaker on purpose (backfill
  // semantics unchanged: a real clock entry still beats a typed backfill
  // duration there).
  {
    const override = Number(overrideLaborMinutes);
    if (Number.isFinite(override) && override > 0) minutes = Math.round(override);
  }
  // A grouped packet allocation is authoritative over per-job clocks and
  // lifecycle spans: those clocks/stamps describe the shared physical stop.
  // Null means the packet had no trustworthy start and therefore contributes
  // zero cost without claiming a measured duration; integer zero is the real
  // rounded allocation. A later admin correction above still wins.
  if (!minutes && hasAllocatedLabor) {
    const allocated = Number(allocatedLaborMinutes);
    minutes = Number.isInteger(allocated) && allocated >= 0 ? allocated : 0;
  }
  try {
    // Prefer the JOB time entries tied directly to this visit. time_entries.job_id
    // IS the scheduled_services id (see time-tracking.js), so this attributes
    // exactly. entry_type='job' excludes the shift/break/drive/admin_time clocks
    // (a shift row spans the whole workday) and voided rows are dropped — the
    // same scoping every other time-tracking consumer uses.
    if (!minutes && !hasAllocatedLabor && scheduledServiceId) {
      const jobEntries = await db('time_entries')
        .where({ job_id: scheduledServiceId, entry_type: 'job' })
        .whereNot('status', 'voided')
        .select('duration_minutes');
      minutes = jobEntries.reduce((s, e) => s + (Number(e.duration_minutes) || 0), 0);
    }
    // Else fall back to job entries overlapping the ACTUAL visit window — only
    // when both real bounds exist AND the bounds are trusted. Never a Date.now()
    // window: during the one-time backfill that would scoop up whatever a tech
    // is clocked into at deploy time and mis-attribute it to an old visit.
    if (!minutes && !hasAllocatedLabor && !untrustedLifecycleSpan && technicianId && startTime && endTime) {
      const entries = await db('time_entries')
        .where({ technician_id: technicianId, entry_type: 'job' })
        .whereNot('status', 'voided')
        .whereBetween('clock_in', [
          new Date(new Date(startTime).getTime() - 15 * 60000),
          new Date(new Date(endTime).getTime() + 15 * 60000),
        ])
        .select('duration_minutes');
      minutes = entries.reduce((s, e) => s + (Number(e.duration_minutes) || 0), 0);
    }
  } catch { /* table may be absent */ }

  // Untrusted span (a backdated stale-visit closeout: start = a check-in from
  // days/weeks ago, end = today's office checkout): both the clock-in-window
  // query above and the span math below would fabricate that whole gap as
  // labor, so only the caller's explicit operator-entered minutes count.
  // Absent them, only the scheduled estimate below can apply — never the span.
  if (!minutes && !hasAllocatedLabor && untrustedLifecycleSpan) {
    const explicit = Number(explicitLaborMinutes);
    if (Number.isFinite(explicit) && explicit > 0) minutes = Math.round(explicit);
  }
  // Measured fallback: the actual_start/end span on the scheduled_service.
  let laborSource = 'recorded_or_explicit';
  if (!minutes && !hasAllocatedLabor && !untrustedLifecycleSpan && startTime && endTime) {
    minutes = Math.max(0, Math.round((new Date(endTime) - new Date(startTime)) / 60000));
    laborSource = 'lifecycle_span';
  }
  // Last resort, passed only for a COMPLETED visit: its scheduled duration
  // (estimated_duration_minutes) when no source above measured any time — a
  // backdated closeout with no typed time on site, or a close with no start
  // stamp. Booking 0 h there read real visits as free labor and idle time:
  // from late September most closes went that way, so Gross Margin and Tech
  // Utilization drifted far from the truth. A grouped allocation keeps its own
  // answer (its null means "no trustworthy start" for the whole packet).
  let laborEstimated = false;
  if (!minutes && !hasAllocatedLabor) {
    const estimated = Number(estimatedLaborMinutes);
    if (Number.isFinite(estimated) && estimated > 0) {
      minutes = Math.round(estimated);
      laborEstimated = true;
      laborSource = 'estimated';
    }
  }

  const hours = minutes / 60;
  return { laborMinutes: minutes, laborHours: hours, laborCost: round2(hours * rate), laborEstimated, laborSource };
}

// A flagged line (not_deducted_implausible) is skipped when the ledger row is the one it was recorded on (its service
// product id) OR carries the same product, base unit and stored amount. The second test keeps the exclusion when a pest recap
// re-saves the product: the recap replaces the service_products row and relinks the ledger row to the new id with the
// quantity unchanged, and a deduction saved before the id was kept has only the amount. A corrected amount matches neither, so it is costed.
function isFlaggedLedgerRow(flagged, row) {
  const unit = baseQuantityUnit(row.quantity_unit) || '';
  const stored = storedThousandths(row.quantity_applied);
  return flagged.some((d) => (d.serviceProductId && d.serviceProductId === row.service_product_id)
    || (d.productId === row.product_id
      && (baseQuantityUnit(d.amountUnit) || '') === unit
      && stored != null && storedThousandths(d.amount) === stored));
}

function guardBigJobMeasuredMinutes(svc, measuredMinutes, estimated, laborSource = null) {
  if (laborSource === 'lifecycle_span' && svc.status === 'completed' && estimated > 0) {
    if (measuredMinutes > 0 && measuredMinutes < BIG_JOB_MIN_MEASURED_MINUTES && estimated >= BIG_JOB_MIN_MEASURED_MINUTES) {
      logger.warn(`[job-costing] ${svc.id} — measured span under ${BIG_JOB_MIN_MEASURED_MINUTES} minutes on variable-duration job; costing the scheduled estimate`);
      return estimated;
    }
    const maxPlausible = Math.max(BIG_JOB_MAX_MULTIPLIER_MIN_CAP, estimated * BIG_JOB_MAX_ESTIMATE_MULTIPLIER);
    if (measuredMinutes > maxPlausible) {
      logger.warn(`[job-costing] ${svc.id} — measured span (${measuredMinutes}m) over 2x scheduled estimate (${estimated}m); costing the scheduled estimate`);
      return estimated;
    }
  }
  return null;
}

// Standard labor (owner ruling 2026-10-31; clock-span guard 2026-12-02), applied to the measured result of
// calcLaborCost. Order: an admin time-on-site correction (overrideLaborMinutes) wins; then the standard for
// the service type of a completed visit; then the >480m stale ceiling applies across measured, allocated, and
// backdated entries; then explicit combined-packet allocations, recorded job time_entries, and backdated
// operator-entered minutes stay untouched; else a lifecycle clock-derived span outside (<10m, >max(120m, 2x estimate))
// falls back to the scheduled estimate (else 0). Pure: no I/O.
function applyStandardLabor(measured, {
  svc,
  rate,
  overrideLaborMinutes,
  estimatedLaborMinutes,
  allocatedLaborMinutes,
  untrustedLifecycleSpan = false,
  explicitLaborMinutes = null,
}) {
  const override = Number(overrideLaborMinutes);
  if (Number.isFinite(override) && override > 0) return measured;
  const priced = (minutes, laborEstimated) => ({
    laborMinutes: minutes, laborHours: minutes / 60, laborCost: round2((minutes / 60) * rate), laborEstimated,
  });
  const standard = svc.status === 'completed' ? standardLaborMinutesFor(svc) : null;
  if (standard != null) return priced(standard, false);
  const estimated = Math.round(Number(estimatedLaborMinutes)) || 0;
  if (measured.laborMinutes > JOB_COST_STANDARD.staleSpanMinutes) {
    logger.warn(`[job-costing] ${svc.id} — measured span over ${JOB_COST_STANDARD.staleSpanMinutes} minutes; costing the scheduled estimate`);
    return priced(estimated, estimated > 0);
  }
  if (allocatedLaborMinutes !== undefined) return measured;
  const explicit = Number(explicitLaborMinutes);
  if (untrustedLifecycleSpan && Number.isFinite(explicit) && explicit > 0) return measured;
  const guarded = guardBigJobMeasuredMinutes(svc, measured.laborMinutes, estimated, measured.laborSource);
  return guarded != null ? priced(guarded, guarded > 0) : measured;
}

const COUNT_UNIT_RE = /^(?:traps?|stations?|blocks?|units?|pieces?)$/i;

function resolveRodentUsageServiceType({
  serviceKey,
  serviceType,
  followupIncluded = false,
  followupSourceServiceId = null,
} = {}) {
  const token = `${serviceKey || ''} ${serviceType || ''}`.trim();
  if (!token) return null;
  if (/rodent.*(?:bait|station|monitor)|^rodent_bait/i.test(token)) return /commercial/i.test(token) ? 'Commercial Rodent Bait' : 'Rodent Bait';
  if (followupIncluded === true || Boolean(followupSourceServiceId)) return null;
  if (/rodent.*trapping|^rodent_trapping$/i.test(token) && !/follow[-_ ]?up|additional|check/i.test(token)) {
    return 'Rodent Trapping';
  }
  return null;
}

function normalizeDefaultUsageUnit(usageUnit, inventoryUnit, unitWeightOz) {
  const base = baseQuantityUnit(usageUnit);
  const hasWeight = unitWeightOz != null && Number(unitWeightOz) > 0;
  if ((String(inventoryUnit || '').trim().toLowerCase() === 'each' || hasWeight) && COUNT_UNIT_RE.test(String(base || '').trim())) {
    return 'each';
  }
  return base;
}

// The stations the technician checked, from the report frozen on the visit's record (its own or a
// companion section). The bait lists are per station; with no count the cost covers one.
function rodentStationsChecked(record) {
  const data = parseJsonObject(record?.service_data);
  const report = [data.typedReportSnapshot, ...(data.companionReportSnapshots || [])]
    .find((snapshot) => snapshot?.type === 'rodent_bait_station');
  return Math.max(1, Math.floor(Number(report?.values?.stations_checked)) || 1);
}

async function calcDefaultRodentUsageCost(db, options = {}) {
  const usageServiceType = resolveRodentUsageServiceType(options);
  if (!usageServiceType) return { total: 0, breakdown: [] };
  const stations = /Rodent Bait$/.test(usageServiceType) ? options.stations || 1 : 1;
  try {
    const rows = await db('service_product_usage as spu')
      .join('products_catalog as pc', 'pc.id', 'spu.product_id')
      .where('spu.service_type', usageServiceType)
      .select('spu.product_id', 'spu.usage_amount', 'spu.usage_unit', 'pc.name', 'pc.inventory_unit', 'pc.unit_size_oz', 'pc.unit_weight_oz', 'pc.cost_unit', 'pc.cost_per_unit', 'pc.best_price');
    let total = 0;
    const breakdown = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const amount = (Number(row.usage_amount) || 0) * stations;
      if (!(amount > 0) || !row.product_id) continue;
      const inventoryUnit = row.inventory_unit || row.usage_unit;
      const amountUnit = normalizeDefaultUsageUnit(row.usage_unit, inventoryUnit, row.unit_weight_oz);
      const unitWeightOpt = row.unit_weight_oz != null ? { unitWeightOz: row.unit_weight_oz } : undefined;
      const deductedAmount = convertInventoryQuantity(amount, amountUnit, inventoryUnit, unitWeightOpt);
      const { unitCost, costUsed } = calculateInventoryCost({
        product: row,
        deductedAmount,
        inventoryUnit,
        amount,
        amountUnit,
      });
      if (costUsed != null) {
        const line = round2(costUsed);
        total += line;
        breakdown.push({
          product_id: row.product_id,
          product_name: row.name,
          qty: amount,
          unit: row.usage_unit,
          unit_cost: unitCost,
          line,
          source: 'service_product_usage_default',
        });
      }
    }
    return { total: round2(total), breakdown };
  } catch (err) {
    logger.debug(`[job-costing] default rodent usage cost error: ${err.message}`);
    return { total: 0, breakdown: [] };
  }
}

// `structuredNotes` is the visit's service record notes as the caller already loaded them (object or JSON text): no second read.
async function calcMovementProductsCost(db, serviceRecordId) {
  let total = 0;
  const breakdown = [];
  const costedMovements = [];
  try {
    const movementRows = await db('product_inventory_movements as pim')
      .leftJoin('products_catalog as pc', 'pim.product_id', 'pc.id')
      .where({ service_record_id: serviceRecordId, movement_type: 'usage' })
      // A corrected product line's first movement was undone: only its replacement is a cost.
      .whereRaw(require('./inventory-operations').notUndoneSql('pim'))
      .select(
        'pim.product_id',
        'pim.service_product_id',
        'pim.quantity',
        'pim.unit',
        'pim.unit_cost',
        'pim.cost_used',
        'pim.stock_after',
        'pc.name as product_name',
      );
    const finiteOrNull = (val) => (val != null && Number.isFinite(Number(val)) ? Number(val) : null);
    for (const r of movementRows) {
      const line = finiteOrNull(r.cost_used);
      if (line == null || (r.unit_cost == null && line === 0)) continue;
      total += line;
      costedMovements.push({
        productId: r.product_id,
        serviceProductId: r.service_product_id != null ? String(r.service_product_id) : null,
        qty: finiteOrNull(r.quantity),
        baseUnit: baseQuantityUnit(r.unit) || '',
      });
      breakdown.push({
        product_id: r.product_id,
        product_name: r.product_name,
        qty: finiteOrNull(r.quantity) || 0,
        unit: r.unit,
        unit_cost: finiteOrNull(r.unit_cost),
        line,
        stock_after: finiteOrNull(r.stock_after),
        source: 'inventory_movement',
      });
    }
  } catch (err) {
    logger.debug(`[job-costing] inventory movement cost error: ${err.message}`);
  }
  return { total, breakdown, costedMovements };
}

function storedTenThousandths(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 10000) : null;
}

function quantitiesMatchAtMovementPrecision(movement, row) {
  const rowQty = Number(row.quantity_applied);
  const movQty = movement.qty;
  if (!Number.isFinite(rowQty) || !Number.isFinite(movQty) || rowQty <= 0 || movQty <= 0) return false;
  const rowUnit = baseQuantityUnit(row.quantity_unit) || '';
  const movUnit = movement.baseUnit || '';
  if (rowUnit === movUnit) {
    const rowStored = storedThousandths(rowQty);
    const movStored = storedThousandths(movQty);
    return rowStored != null && movStored != null && rowStored === movStored;
  }
  if (!rowUnit || !movUnit) return false;
  const converted = convertInventoryQuantity(rowQty, rowUnit, movUnit);
  if (converted == null || !Number.isFinite(converted)) return false;
  return storedTenThousandths(converted) === storedTenThousandths(movQty);
}

function quantitiesMatchAtLedgerPrecision(movement, row) {
  const rowQty = Number(row.quantity_applied);
  const movQty = movement.qty;
  if (!Number.isFinite(rowQty) || !Number.isFinite(movQty) || rowQty <= 0 || movQty <= 0) return false;
  const rowUnit = baseQuantityUnit(row.quantity_unit) || '';
  const movUnit = movement.baseUnit || '';
  if (!rowUnit || !movUnit || rowUnit === movUnit) return false;
  const converted = convertInventoryQuantity(movQty, movUnit, rowUnit);
  if (converted == null || !Number.isFinite(converted)) return false;
  return storedThousandths(converted) === storedThousandths(rowQty);
}

function hasMissingQuantityEvidence(movement, row) {
  const rowQty = Number(row.quantity_applied);
  const movQty = movement.qty;
  if (!Number.isFinite(rowQty) || !Number.isFinite(movQty) || rowQty <= 0 || movQty <= 0) return true;
  const rowUnit = baseQuantityUnit(row.quantity_unit) || '';
  const movUnit = movement.baseUnit || '';
  if (!rowUnit || !movUnit) return true;
  if (rowUnit === movUnit) return false;
  const converted = convertInventoryQuantity(rowQty, rowUnit, movUnit);
  return converted == null || !Number.isFinite(converted);
}

function unmatchedLedgerRows(rows, flagged, costedMovements) {
  const candidates = rows.filter((r) => (Number(r.quantity_applied) || 0) > 0 && r.product_id && !isFlaggedLedgerRow(flagged, r));
  const pool = costedMovements.map((m) => ({ ...m, matched: false }));
  const matched = new Array(candidates.length).fill(false);

  const claim = (idx, predicate) => {
    const m = pool.find((entry) => !entry.matched && predicate(entry));
    if (!m) return false;
    m.matched = true;
    matched[idx] = true;
    return true;
  };

  candidates.forEach((r, idx) => {
    if (r.service_product_id == null) return;
    const spId = String(r.service_product_id);
    claim(idx, (m) => m.serviceProductId != null && m.serviceProductId === spId);
  });

  candidates.forEach((r, idx) => {
    if (matched[idx]) return;
    claim(idx, (m) => m.productId === r.product_id
      && (m.serviceProductId == null || r.service_product_id == null)
      && quantitiesMatchAtMovementPrecision(m, r));
  });

  candidates.forEach((r, idx) => {
    if (matched[idx]) return;
    claim(idx, (m) => m.productId === r.product_id
      && (m.serviceProductId == null || r.service_product_id == null)
      && quantitiesMatchAtLedgerPrecision(m, r));
  });

  // Only fall back to unit-less product matching when quantity evidence is missing
  // or unconvertible — reconcile each covered legacy movement 1-to-1 so partial
  // legacy coverage never double-counts, while never suppressing a row whose
  // known quantity disagrees with the movement.
  candidates.forEach((r, idx) => {
    if (matched[idx]) return;
    claim(idx, (m) => m.productId === r.product_id
      && (m.serviceProductId == null || r.service_product_id == null)
      && hasMissingQuantityEvidence(m, r));
  });

  return candidates.filter((_, idx) => !matched[idx]);
}

/** The applications of one record that its stored `products_used` does not cost, matched one to one as the costing
 * matches them (real-margins.js). An amount corrected after it was costed is still costed: only applications beyond a product's costed lines count. */
function uncostedApplications(rows, structuredNotes, productsUsed) {
  const costed = productsUsed.map((used) => ({ productId: used.product_id, serviceProductId: null, qty: Number(used.qty), baseUnit: baseQuantityUnit(used.unit) || '' }));
  const flagged = flaggedDeductionsOf(structuredNotes);
  const spare = (id) => rows.filter((row) => row.product_id === id && !isFlaggedLedgerRow(flagged, row)).length - costed.filter((used) => used.productId === id).length;
  const taken = {};
  return unmatchedLedgerRows(rows, flagged, costed).filter(({ product_id: id }) => {
    taken[id] = (taken[id] || 0) + 1;
    return taken[id] <= spare(id);
  });
}

async function calcLedgerFallbackCost(db, serviceRecordId, structuredNotes, costedMovements) {
  let total = 0;
  const breakdown = [];
  try {
    // A line the completion flagged as an implausible amount wrote no movement and no cost, so the ledger fallback skips
    // that line too, by the service product it was recorded on (owner 2026-11-26). A correction that changes the amount is
    // a new service product and is costed.
    const flagged = flaggedDeductionsOf(structuredNotes);
    const rows = await db('property_application_history')
      .where({ service_record_id: serviceRecordId })
      // Retracted applications (recap corrections) carry no material cost.
      .whereNull('retracted_at')
      .select('product_id', 'service_product_id', 'quantity_applied', 'quantity_unit');

    for (const r of unmatchedLedgerRows(rows, flagged, costedMovements)) {
      const qty = Number(r.quantity_applied) || 0;
      // Price the amount the way the completion deduction prices an inventory
      // movement (inventory-cost.js): cost_per_unit in its own unit, else the
      // amount's share of one best_price package of unit_size_oz. This loop
      // used to multiply the amount straight by cost_per_unit or by the
      // cheapest vendor_pricing.price — a PACKAGE price — so 31.5 fl oz from a
      // $38.05 2.5-gal jug booked $1,198.57 instead of about $3.83.
      const amountUnit = baseQuantityUnit(r.quantity_unit);
      const prod = await db('products_catalog').where({ id: r.product_id }).first();
      const inventoryUnit = prod?.inventory_unit || amountUnit;
      // best_price is the catalog's per-package winner across vendor rows
      // (recalcBestPrice in admin-inventory.js, lowest $/oz per the owner's
      // 2026-09-30 ruling), so vendor_pricing is not read again here. A product
      // with no catalog price, or an amount no rule can convert, stays uncosted
      // rather than fabricated.
      const unitWeightOpt = prod?.unit_weight_oz != null ? { unitWeightOz: prod.unit_weight_oz } : undefined;
      const { unitCost, costUsed } = calculateInventoryCost({
        product: prod,
        deductedAmount: convertInventoryQuantity(qty, amountUnit, inventoryUnit, unitWeightOpt),
        inventoryUnit,
        amount: qty,
        amountUnit,
      });
      if (costUsed != null) {
        const line = round2(costUsed);
        total += line;
        breakdown.push({ product_id: r.product_id, qty, unit: r.quantity_unit, unit_cost: unitCost, line });
      }
    }
  } catch (err) {
    logger.debug(`[job-costing] products cost error: ${err.message}`);
  }
  return { total, breakdown };
}

const NON_PERFORMED_VISIT_OUTCOMES = new Set(['inspection_only', 'customer_declined', 'incomplete']);

async function calcRecordedProductsCost(db, serviceRecordId, structuredNotes) {
  const mv = await calcMovementProductsCost(db, serviceRecordId);
  const fb = await calcLedgerFallbackCost(db, serviceRecordId, structuredNotes, mv.costedMovements);
  return { total: mv.total + fb.total, breakdown: [...mv.breakdown, ...fb.breakdown] };
}

async function loadVisitProductsCost(db, svc, record) {
  const visitOutcome = String(parseJsonObject(record?.structured_notes).visitOutcome || '').trim().toLowerCase();
  const rodentOpts = svc.status === 'completed' && !NON_PERFORMED_VISIT_OUTCOMES.has(visitOutcome)
    ? {
      serviceType: svc.service_type,
      serviceKey: scheduledServiceKey(svc),
      followupIncluded: svc.followup_included === true,
      followupSourceServiceId: svc.followup_source_service_id || null,
      stations: rodentStationsChecked(record),
    }
    : {};
  if (!record?.id && !rodentOpts.serviceType && !rodentOpts.serviceKey) {
    return { productsCost: 0, breakdown: [] };
  }
  return calcProductsCost(db, record?.id || null, record?.structured_notes, rodentOpts);
}

// `structuredNotes` is the visit's service record notes as the caller already loaded them (object or JSON text): no second read.
async function calcProductsCost(db, serviceRecordId, structuredNotes = null, options = {}) {
  const recorded = serviceRecordId
    ? await calcRecordedProductsCost(db, serviceRecordId, structuredNotes)
    : { total: 0, breakdown: [] };
  if (recorded.total > 0) return { productsCost: round2(recorded.total), breakdown: recorded.breakdown };
  const fallback = await calcDefaultRodentUsageCost(db, options);
  return {
    productsCost: fallback.total,
    breakdown: fallback.total > 0 ? [...recorded.breakdown, ...fallback.breakdown] : recorded.breakdown,
  };
}

async function calcExpenses(db, scheduledServiceId) {
  try {
    const rows = await db('expenses')
      .where({ scheduled_service_id: scheduledServiceId })
      .select('amount');
    return rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  } catch { return 0; }
}

/**
 * Resolve the canonical service_record for a scheduled_service. Prefers the
 * direct scheduled_service_id FK (added in 20260427000007) — an unambiguous
 * 1:1 link — over the legacy (customer_id, service_date, service_type) soft-join.
 *
 * Returns { record, viaFk, ambiguous }. The soft-join is `ambiguous` when the
 * tuple maps to more than one service_record OR more than one completed
 * scheduled_service: every such visit would collapse onto the single newest
 * record and clobber each other's financials, leaving the rest blank. The
 * write-through is skipped (logged) for ambiguous matches rather than corrupt
 * them — completion-created records carry the FK, so this only affects pre-FK
 * legacy history during the backfill.
 */
async function resolveServiceRecord(db, svc, srCols) {
  if (srCols.scheduled_service_id) {
    const byFk = await db('service_records')
      .where({ scheduled_service_id: svc.id })
      .orderBy('created_at', 'desc')
      .first();
    if (byFk) return { record: byFk, viaFk: true, ambiguous: false };
  }
  const records = await db('service_records')
    .where({ customer_id: svc.customer_id, service_date: svc.scheduled_date, service_type: svc.service_type })
    .orderBy('created_at', 'desc')
    .limit(2);
  const record = records[0] || null;
  let ambiguous = records.length > 1;
  if (record && !ambiguous) {
    const dupServices = await db('scheduled_services')
      .where({
        customer_id: svc.customer_id,
        scheduled_date: svc.scheduled_date,
        service_type: svc.service_type,
        status: 'completed',
      })
      .count({ c: '*' })
      .first();
    if (Number(dupServices?.c) > 1) ambiguous = true;
  }
  return { record, viaFk: false, ambiguous };
}

// Stable comparison key for the canonical record and the persisted allocation
// fields that control drive cost. Array positions avoid depending on JSON object
// key order when historic structured_notes arrive as serialized text.
function serviceRecordDriveAllocationStamp({ record, ambiguous }) {
  const canonicalRecord = ambiguous ? null : record;
  const { visitDriveCostAllocation: allocation, lateProductsSaveKeys } = parseJsonObject(canonicalRecord?.structured_notes);
  return JSON.stringify([
    ambiguous,
    canonicalRecord?.id ?? null,
    allocation?.version ?? null,
    allocation?.packetId ?? null,
    allocation?.ownerServiceId ?? null,
    // A product corrected after the visit (visit-late-products.js): a costing that began before it read the old products.
    lateProductsSaveKeys?.length ? lateProductsSaveKeys.at(-1) : null,
  ]);
}

// An operator can dispose a completed visit as intentionally_free in the Billing Recovery workbench
// (visit_billing_dispositions). That decision is authoritative: never let a derived estimated_price/monthly_rate put revenue
// on a visit a human marked no-cost. (disposition='billed' keeps the derived value.) Only a live bill outranks it: a visit
// marked free while it was closed by mistake, then done and paid, still counted $0.
async function markedFree(db, svc, record) {
  try {
    const disposition = await db('visit_billing_dispositions').where({ scheduled_service_id: svc.id }).first();
    return disposition?.disposition === 'intentionally_free' && !((await loadLinkedInvoiceTotal(db, svc, record)) > 0);
  } catch { // table may be absent before 20260619000001
    return false;
  }
}

/**
 * calculateJobCost(scheduledServiceId, db?, opts?)
 * Upserts a job_costs row AND writes the financials through to service_records.
 * Returns the computed cost object. Pass `db` to run on a specific knex handle
 * (e.g. a migration's); omit it to use the app db singleton. opts.recomputeRevenue
 * (backfill-only) re-derives revenue from source instead of preserving any
 * existing — possibly stale-seeded — service_records.revenue;
 * opts.keepRecordedRevenue (a cost-only re-run) keeps any written revenue,
 * $0 included.
 * opts.untrustedLifecycleSpan (backdated quiet closeouts) blocks the labor
 * fallbacks that derive from the row's actual_start/actual_end bounds — see
 * calcLaborCost; opts.explicitLaborMinutes supplies the operator-entered
 * duration to use instead. Both are ALSO re-derived automatically from the
 * record's persisted structured_notes.backfill marker (and the persisted
 * scheduled_services.service_time_minutes), so recalculations that pass no
 * opts can never resurrect the fabricated span. opts.overrideLaborMinutes
 * (admin time-on-site correction) outranks every derived source including
 * direct job time entries, and is likewise re-derived from the durable
 * structured_notes.timeOnSiteAdjusted marker on no-opts recalculations.
 */
async function calculateJobCost(scheduledServiceId, db, {
  recomputeRevenue = false,
  keepRecordedRevenue = false,
  untrustedLifecycleSpan = false,
  explicitLaborMinutes = null,
  overrideLaborMinutes = null,
  allocatedLaborMinutes,
} = {}) {
  db = resolveDb(db);
  if (!scheduledServiceId) throw new Error('scheduledServiceId required');

  const svc = await db('scheduled_services').where({ id: scheduledServiceId }).first();
  if (!svc) throw new Error(`scheduled_service ${scheduledServiceId} not found`);

  const srCols = await db('service_records').columnInfo().catch(() => ({}));
  const { record: resolvedRecord, ambiguous } = await resolveServiceRecord(db, svc, srCols);
  // An ambiguous legacy soft-join match contributes NOTHING (codex P2 #3152
  // round 6): the newest of several same-customer/date/type records is an
  // arbitrary pick, and using its revenue/products would attach another
  // visit's financials to this row's job_costs — the same corruption the
  // service_records write-through guard below has always refused. Costing
  // proceeds as a record-less visit: revenue derives from the scheduled
  // service/customer, products contribute nothing, and job_costs carries no
  // service_record_id.
  const record = ambiguous ? null : resolvedRecord;
  if (ambiguous) {
    logger.warn(
      `[job-costing] ${scheduledServiceId} — ambiguous legacy service_record match `
      + '(same customer/date/type duplicates); costing proceeds record-less',
    );
  }
  const customer = await db('customers').where({ id: svc.customer_id }).first();

  // Durable untrusted-span policy: the backfill closeout route passes
  // untrustedLifecycleSpan for its completion-time calc, but every LATER
  // recalculation — admin-job-costs manual recalc, admin-job-expenses CRUD
  // refresh, admin-billing-recovery recompute, admin-projects costing,
  // backfillServiceRecordFinancials — calls with no opts and would fall back
  // to the record's actual_start→closeout span (a stale check-in weeks back
  // against the office checkout, booked at the labor rate) and overwrite the
  // completion-time financials. The completion freezes `backfill: true` into
  // the record's structured_notes (its crash-resume marker), so re-derive the
  // policy from that persisted marker here — the one layer every caller flows
  // through. Labor then comes only from direct job time entries, else the
  // persisted operator-entered duration (scheduled_services.service_time_minutes,
  // which applyBackfillDurationPolicy writes from the explicit timeOnSite or
  // not at all under backfill), else the completed visit's scheduled estimate
  // (estimated_duration_minutes), else 0. The caller option remains honored for
  // any calc made before the completion's record row is committed/visible
  // (belt and braces); caller-supplied explicit minutes win over the column.
  const recordNotes = parseJsonObject(record?.structured_notes);
  if (recordNotes.backfill === true) {
    untrustedLifecycleSpan = true;
  }
  if (untrustedLifecycleSpan && explicitLaborMinutes == null) {
    const persistedMinutes = Number(svc.service_time_minutes);
    if (Number.isFinite(persistedMinutes) && persistedMinutes > 0) {
      explicitLaborMinutes = persistedMinutes;
    }
  }
  // Same durable-policy shape for the admin time-on-site correction (codex
  // P1 #3152): the edit/live-override stamps `timeOnSiteAdjusted: true`
  // beside the corrected duration, and every no-opts recalculation must book
  // labor from that corrected value — NOT from a linked job time entry,
  // which carries the same forgotten-clock-out inflation the operator just
  // corrected (overrideLaborMinutes outranks entries in calcLaborCost;
  // explicitLaborMinutes deliberately does not, so backfill keeps its
  // entries-win behavior).
  if (recordNotes.timeOnSiteAdjusted === true && overrideLaborMinutes == null) {
    const correctedMinutes = Number(svc.service_time_minutes);
    if (Number.isFinite(correctedMinutes) && correctedMinutes > 0) {
      overrideLaborMinutes = correctedMinutes;
    }
  }
  // Second durable home for the same marker (codex P2 #3152 round 5): a
  // corrected visit with NO resolvable record (missing/ambiguous legacy
  // rows) can't carry the structured_notes marker at all, so the correction
  // endpoint stamps scheduled_services.time_on_site_adjusted_minutes — read
  // here off the row already in hand, no extra query. Redundant with the
  // record marker when both exist; the caller's explicit option still wins.
  if (overrideLaborMinutes == null) {
    const stampedMinutes = Number(svc.time_on_site_adjusted_minutes);
    if (Number.isFinite(stampedMinutes) && stampedMinutes > 0) {
      overrideLaborMinutes = stampedMinutes;
    }
  }
  // New combined-closeout records freeze their share of the visit duration
  // beside the record. Re-derive it on every no-options recalculation so a
  // linked shared-stop timer or the truthful shared timestamp span cannot
  // replace the allocation. A later authorized correction wins through the
  // durable correction stamp resolved above.
  if (allocatedLaborMinutes === undefined && recordNotes.visitDurationAllocation?.version === 1) {
    const frozen = recordNotes.visitDurationAllocation.allocatedMinutes;
    allocatedLaborMinutes = Number.isInteger(frozen) && frozen >= 0 ? frozen : null;
  }

  const intentionallyFree = await markedFree(db, svc, record);
  const { laborRate } = await getFinancials(db, svc.scheduled_date);
  // The visit's own revenue sources (owner ruling 2026-10-31); an intentionally-free visit books $0 and reads none.
  const ownRevenue = intentionallyFree
    ? null
    : await revenueSources(db, svc, record, { keepRecordedRevenue, recomputeRevenue, customer });
  const revenue = intentionallyFree ? 0 : deriveRevenueFromOwnSources({
    serviceRecord: record, scheduledService: svc, customer, ignoreExistingRevenue: recomputeRevenue, keepRecordedRevenue, ownRevenue,
  });
  // The scheduled estimate is a last resort for COMPLETED visits only: a
  // pending or future visit costed on an expense entry or a manual recalc has
  // done no work yet and books no labor.
  const estimatedLaborMinutes = svc.status === 'completed'
    ? Number(svc.estimated_duration_minutes) || null
    : null;
  // GATE_TECH_COST_RATES: null unless the gate is on AND the visit's technician
  // has a cost card in effect on the visit date. Null = today's path below.
  // (loadVisitRates answers null for a visit with no technician.)
  const costRates = techCostRatesOn()
    ? await require('./tech-cost-rates').loadVisitRates(db, svc.technician_id, visitDateString(svc.scheduled_date))
    : null;
  const driveAllocation = recordNotes.visitDriveCostAllocation;
  const {
    marked,
    effectiveStartTime,
    effectiveAllocatedLabor,
    ownsDriveCost,
  } = await require('./same-driveway-siblings').applySameDrivewayCostShare(db, svc, {
    driveAllocation,
    allocatedLaborMinutes,
    untrustedLifecycleSpan,
    overrideLaborMinutes,
  });
  allocatedLaborMinutes = effectiveAllocatedLabor;
  const [sizedVisit] = await require('./property-sizing-sync').attachPropertySizing(db, [{ ...svc }]);
  const measuredLabor = await calcLaborCost(
    db, scheduledServiceId, svc.technician_id, effectiveStartTime, svc.actual_end_time, laborRate,
    { untrustedLifecycleSpan, explicitLaborMinutes, overrideLaborMinutes, allocatedLaborMinutes, estimatedLaborMinutes },
  );
  const { laborCost: baseLaborCost, laborHours, laborEstimated, laborMinutes } = applyStandardLabor(measuredLabor, {
    svc: sizedVisit,
    rate: laborRate,
    overrideLaborMinutes,
    estimatedLaborMinutes,
    allocatedLaborMinutes,
    untrustedLifecycleSpan,
    explicitLaborMinutes,
  });
  const { productsCost, breakdown } = await loadVisitProductsCost(db, svc, record);
  const expensesCost = await calcExpenses(db, scheduledServiceId);
  let laborCost = baseLaborCost;
  let driveCost = 0;
  let costRatesApplied = null;
  // The vehicle fixed cost inside drive_cost (NULL = no cost card applied).
  // service_records keeps it beside drive_cost so the adjusted-EBITDA bridge
  // takes it out of the vehicle overhead (counted once); written with the other
  // financials, so a recalculation without a card clears an earlier share.
  let vehicleFixedCost = null;
  if (costRates) {
    // Each visit's own on-site minutes (its allocated share in a combined
    // closeout) carry the technician's labor and the vehicle's fixed cost; the
    // drive to the stop is charged once per physical stop (loadDriveLeg), so a
    // stop's members add up to the stop's real minutes with nothing counted
    // twice. A card that names no vehicle has zero vehicle rates.
    const driven = await loadDriveLeg(db, svc, { ownsDriveCost, marked });
    const chargedHours = (laborMinutes + driven.minutes) / 60;
    const { vehicle } = costRates;
    laborCost = (costRates.laborPerWorkedHourCents / 100) * chargedHours;
    const fixedPart = (vehicle.fixedPerWorkedHourCents / 100) * chargedHours;
    driveCost = (vehicle.perMileTenThousandths / 10000) * driven.miles + fixedPart;
    vehicleFixedCost = round2(fixedPart);
    costRatesApplied = {
      technicianCardId: costRates.cardId,
      vehicleCardId: vehicle.cardId,
      onJobMinutes: laborMinutes,
      driveMinutes: driven.minutes,
      driveMiles: driven.miles,
      driveSource: driven.source,
      vehicleFixedCost,
    };
  } else {
    // Real GPS drive (en_route_at -> arrived_at) on completed visits across the stop, else 12-minute fallback (owner ruling 2026-12-02).
    const { minutes: reportingDriveMin } = await resolveReportingDriveMinutes(db, svc, {
      ownsDriveCost, driveAllocation, untrustedLifecycleSpan,
    });
    driveCost = ownsDriveCost ? (reportingDriveMin / 60) * laborRate : 0;
  }
  const recordDriveStamp = serviceRecordDriveAllocationStamp({
    record: resolvedRecord,
    ambiguous,
  });

  const fin = computeServiceRecordFinancials({
    revenue, laborHours, laborCost, productsCost, driveCost, expensesCost,
  });

  // 1. job_costs ledger (existing consumers: admin-job-costs, equipment).
  const row = {
    service_record_id: record?.id || null,
    scheduled_service_id: scheduledServiceId,
    technician_id: svc.technician_id,
    customer_id: svc.customer_id,
    service_date: svc.scheduled_date,
    service_type: svc.service_type,
    products_cost: fin.material_cost,
    labor_cost: fin.labor_cost,
    drive_cost: fin.drive_cost,
    equipment_cost: 0,
    total_cost: fin.total_job_cost,
    revenue: fin.revenue,
    gross_profit: fin.gross_profit,
    margin_pct: fin.gross_margin_pct,
    products_used: JSON.stringify(breakdown),
  };
  // L11b: the minutes this cost was charged for, NULL when no cost card applied (a re-cost without a
  // card clears an earlier pair). Only keys whose column exists, so older schemas see today's row.
  const chargedColumns = await chargedMinuteColumns(db);
  if (chargedColumns.onJob) row.charged_on_job_minutes = costRatesApplied ? round2(costRatesApplied.onJobMinutes) : null;
  if (chargedColumns.drive) row.charged_drive_minutes = costRatesApplied ? round2(costRatesApplied.driveMinutes) : null;

  // Correction-stamp fence, ATOMIC with the financial writes (codex P2
  // #3152 rounds 8+9): the durable time_on_site_adjusted_minutes stamp was
  // read ONCE with the svc row, and several async reads ran since — a
  // recalculation that straddled a NEWER correction would land stale labor
  // last. Round 8's standalone re-read still left a window between check
  // and write, so the fence now takes the scheduled_services row lock (FOR
  // UPDATE) in the SAME transaction as both financial writes: a correction
  // commits its stamp through an UPDATE on that row, so it either commits
  // before the lock is granted (fence sees the new stamp → skip) or blocks
  // until these writes commit (its own follow-up recalc then lands the
  // truth). Full-row read on purpose: selecting the column by name would
  // throw in an environment that predates migration 20260801400000, while
  // a missing property compares null === null and proceeds. If the caller
  // passed a transaction handle, this nests as a savepoint.
  let wroteThrough = false;
  let staleSkipped = false;
  await db.transaction(async (trx) => {
    const rowNow = await trx('scheduled_services').where({ id: scheduledServiceId }).forUpdate().first();
    // Completion creates/updates the canonical service record while holding this
    // same scheduled-service lock. Re-resolve through the identical FK/legacy
    // ambiguity path after the lock is granted: a reportless calculation may
    // have started before packet completion, then resumed after the packet's
    // marked non-owner calculation already wrote the correct zero drive cost.
    // Its correction stamps would still match, so record identity + allocation
    // are part of the stale-write fence too.
    const currentResolution = await resolveServiceRecord(trx, rowNow, srCols);
    const currentRecordDriveStamp = serviceRecordDriveAllocationStamp(currentResolution);
    const norm = (v) => (v == null ? null : Number(v));
    // The fence compares the monotonic correction seq as well as the minutes
    // value (codex P2 #3152 round 19): two saves of the SAME minutes are
    // distinct revisions — if the newer save's recalculation (pricing
    // against newer products/expenses state) finishes first, the older run
    // would pass a minutes-only check and land its stale snapshot last.
    // Missing column (pre-migration) compares null === null and proceeds,
    // same as the minutes leg.
    if (norm(rowNow?.time_on_site_adjusted_minutes) !== norm(svc.time_on_site_adjusted_minutes)
      || norm(rowNow?.time_on_site_correction_seq) !== norm(svc.time_on_site_correction_seq)
      || currentRecordDriveStamp !== recordDriveStamp) {
      logger.warn(
        `[job-costing] ${scheduledServiceId} — costing inputs moved during recalculation `
        + `(${norm(svc.time_on_site_adjusted_minutes)} rev ${norm(svc.time_on_site_correction_seq)} → `
        + `${norm(rowNow?.time_on_site_adjusted_minutes)} rev ${norm(rowNow?.time_on_site_correction_seq)}, `
        + `record/drive ${recordDriveStamp} → ${currentRecordDriveStamp}); skipping stale financial writes`,
      );
      staleSkipped = true;
      return;
    }

    const existing = await trx('job_costs').where({ scheduled_service_id: scheduledServiceId }).first();
    if (existing) {
      await trx('job_costs').where({ id: existing.id }).update(row);
    } else {
      await trx('job_costs').insert(row);
    }

    // 2. Write-through to service_records — the table the Dashboard + /admin/revenue
    //    actually read. Each column is guarded by columnInfo so an environment
    //    missing the 20260401000027 financial columns is a no-op, not a crash.
    //    Skipped for ambiguous legacy soft-join matches (multiple same-day visits
    //    collapsing onto one record) — writing would clobber it and blank the rest.
    //    Also skipped when the record itself isn't completed: office-handoff visits
    //    are stored status='incomplete' while their scheduled_service stays
    //    'completed', and the dashboard counts any non-null revenue — an incomplete
    //    visit must not surface revenue/margin.
    // (`ambiguous` here is belt-and-braces — an ambiguous match is already
    // nulled out at resolution above, so it can't reach this write.)
    const recordCompleted = !srCols.status || record?.status === 'completed';
    if (record?.id && !ambiguous && recordCompleted) {
      const upd = {};
      const set = (col, val) => { if (srCols[col]) upd[col] = val; };
      set('revenue', fin.revenue);
      set('material_cost', fin.material_cost);
      set('labor_hours', fin.labor_hours);
      set('labor_cost', fin.labor_cost);
      set('drive_cost', fin.drive_cost);
      set('total_job_cost', fin.total_job_cost);
      set('gross_profit', fin.gross_profit);
      set('gross_margin_pct', fin.gross_margin_pct);
      set('revenue_per_man_hour', fin.revenue_per_man_hour);
      set('vehicle_fixed_cost', vehicleFixedCost);
      if (Object.keys(upd).length) {
        await trx('service_records').where({ id: record.id }).update(upd);
        wroteThrough = true;
      }
    }
  });
  if (staleSkipped) {
    return { ...fin, laborHours: fin.labor_hours, serviceRecordId: null, staleSkipped: true };
  }

  logger.info(
    `[job-costing] ${scheduledServiceId} — revenue $${fin.revenue} cost $${fin.total_job_cost} `
    + `profit $${fin.gross_profit} (${fin.gross_margin_pct ?? '—'}%)`
    + `${laborEstimated ? ' — labor from the scheduled estimate' : ''}`,
  );

  // Bridge the customer's realized revenue/profit/LTV onto their ad-attribution
  // funnel row so /admin/ads ROI views read real numbers. Only on COMPLETION:
  // calculateJobCost also runs for pending/future visits (expense entry, manual
  // recalc), and advancing the funnel + booking revenue for those would mark a
  // lead completed prematurely. Isolated: an attribution failure must never break
  // costing (the costing writes above are committed). The financials backfill
  // drives completed services too, so it keeps attribution in sync as well.
  if (svc.status === 'completed') {
    try {
      const { syncCustomerAdAttribution } = require('./ad-attribution-sync');
      await syncCustomerAdAttribution(svc.customer_id, db);
    } catch (err) {
      logger.warn(`[job-costing] ad-attribution sync failed for ${scheduledServiceId}: ${err.message}`);
    }
  }

  return {
    ...row,
    laborHours: fin.labor_hours,
    serviceRecordId: wroteThrough ? record.id : null,
    costRates: costRatesApplied, // null = today's path (gate off or no card)
  };
}

/**
 * backfillServiceRecordFinancials(db?, { onError, since, keepRecordedRevenue })
 * Recompute costs for every completed scheduled_service that has a
 * service_record and write the financials through. Idempotent. Used by the
 * one-time backfill migration (which passes its own knex) and runnable ad hoc.
 * `since` (YYYY-MM-DD) limits the run to visits on or after that date;
 * keepRecordedRevenue keeps each record's written revenue, $0 included (a
 * re-cost after a costing fix must not re-derive revenue that completion,
 * billing recovery or a refund adjustment already set); without it the run
 * re-derives revenue as the original backfill did.
 */
async function backfillServiceRecordFinancials(db, { onError, since = null, keepRecordedRevenue = false } = {}) {
  db = resolveDb(db);
  const srCols = await db('service_records').columnInfo().catch(() => ({}));
  // Nothing to populate if the financial columns were never added.
  if (!srCols.revenue) return { processed: 0, updated: 0, skipped: 0 };

  // Drive from completed scheduled_services and let calculateJobCost ->
  // resolveServiceRecord attach the right service_record (the scheduled_service_id
  // FK when present, else the legacy customer+date+type soft-join). Driving from
  // service_records.scheduled_service_id alone would SKIP legacy records whose FK
  // was never backfilled — migration 20260427000007 added the column but left
  // older rows NULL — leaving their dashboard/revenue financials blank. We also
  // union in the FK referenced by any completed service_record, so a completed
  // record whose scheduled_service carries a non-completed status is still caught.
  let servicesQuery = db('scheduled_services').where('status', 'completed');
  if (since) servicesQuery = servicesQuery.where('scheduled_date', '>=', since);
  const fromServices = await servicesQuery
    .pluck('id')
    .catch(() => []);
  let fromRecords = [];
  if (srCols.scheduled_service_id) {
    let recordsQuery = db('service_records')
      .whereNotNull('scheduled_service_id')
      .where('status', 'completed');
    if (since) recordsQuery = recordsQuery.where('service_date', '>=', since);
    fromRecords = await recordsQuery
      .distinct('scheduled_service_id')
      .pluck('scheduled_service_id')
      .catch(() => []);
  }
  const ids = [...new Set([...fromServices, ...fromRecords])];

  let processed = 0;
  let updated = 0;
  let skipped = 0;
  for (const id of ids) {
    try {
      // Default: re-derive instead of trusting any existing (possibly
      // synthetic-seeded) service_records.revenue — see deriveRevenueFromOwnSources. A
      // costing-fix re-run keeps the written revenue instead.
      const res = await calculateJobCost(
        id, db, keepRecordedRevenue ? { keepRecordedRevenue: true } : { recomputeRevenue: true },
      );
      processed += 1;
      if (res.serviceRecordId) updated += 1;
    } catch (err) {
      skipped += 1;
      if (typeof onError === 'function') onError(id, err);
      logger.warn(`[job-costing] backfill skipped ${id}: ${err.message}`);
    }
  }
  logger.info(`[job-costing] backfill complete — processed ${processed}, updated ${updated}, skipped ${skipped}`);
  return { processed, updated, skipped };
}

module.exports = {
  BILL_FIRST_FROM,
  calculateJobCost,
  calcLaborCost,
  getFinancials,
  calcProductsCost,
  resolveServiceRecord,
  parseJsonObject,
  backfillServiceRecordFinancials,
  deriveRevenueFromOwnSources,
  loadOwnRevenueSources,
  computeServiceRecordFinancials,
  JOB_COST_STANDARD,
  standardLaborMinutesFor,
  refreshDriveTimeSetting,
  standardDriveMinutes,
  REPORTING_DRIVE_MINUTES_FALLBACK,
  measuredGpsDriveMinutes,
  reportingDriveMinutesForVisit,
  resolveReportingDriveMinutes,
  DEFAULT_DRIVE_MINUTES_PER_STOP,
  DEFAULT_DRIVE_MILES_PER_STOP,
  driveOfLeg,
  uncostedApplications,
  _resetVisitGpsLegsCache: () => { visitGpsLegsTableKnown = false; visitGpsLegsMissingAt = 0; },
  _internals: {
    loadLinkedInvoiceTotal,
    loadVisitProductsCost,
    calcDefaultRodentUsageCost,
  },
};
