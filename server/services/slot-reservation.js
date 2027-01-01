/**
 * Slot reservation — the customer-facing inline-accept flow's write path.
 *
 * Two-step booking so the frontend can show a 15-min countdown on the
 * final review screen before the customer commits (reduces abandonment
 * on the last click, matches OpenTable/Resy pattern).
 *
 * Flow:
 *   1. Customer picks a slot on the estimate view → POST /:token/reserve
 *      → reserveSlot() inserts scheduled_services with
 *      reservation_expires_at = NOW() + 15min, customer_id still null.
 *   2. Customer taps Reserve + payment pref → PUT /:token/accept
 *      → commitReservation() sets customer_id, payment_method_preference,
 *      first-visit estimated_price, clears reservation_expires_at.
 *   3. Abandoned reservations get reclaimed by releaseExpiredReservations()
 *      Wired to a 15-min cron in services/scheduler.js.
 *
 * Race safety: reserveSlot runs conflict-check + insert in one transaction.
 * Two customers tapping the same slot in the same second: one succeeds,
 * the other throws SLOT_UNAVAILABLE and the caller re-fetches fresh slots.
 *
 * Does NOT do:
 *   - SMS / email / notifications — caller's responsibility
 *   - Coordinate lookup on the reservation row. Customer may not be
 *     linked yet. For the 15-minute reservation window this means
 *     find-time's detour calcs for OTHER slots on the same day won't
 *     account for the reserved spot's exact coords. Acceptable — the
 *     time window is still marked occupied, so conflict detection is
 *     correct; only the fleet-level detour score is approximate. Commit
 *     can copy coords from the linked customer row if needed later.
 */
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const db = require('../models/db');
const logger = require('./logger');
const { stampSameDayFee } = require('./same-day-fee');
const { DEAD_RODENT_NAMES, deadRodentKeyForText } = require('./pricing-engine/dead-rodent-lines');
const { assertAssignableTechnician, shiftExcluding, NOT_ASSIGNABLE } = require('./technician-eligibility');
const estimateSlotAvailability = require('./estimate-slot-availability');
const { isBedWeedPlan } = require('../utils/bed-weed-plan-identity');
const { addETDays, etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');
const { splitSignedSlotId, verifySlotOffer, isRealCalendarDate, CAPACITY_OFFER_POLICY, MAKE_ROOM_OFFER_POLICY } = require('../utils/slot-offer-token');
const { resolveEstimateZone, zoneSlugOf } = require('./slot-zone');
const { violatesSelfServeNotice, visitInsideNoticeWindow } = require('./scheduling/self-serve-notice');
// Rung 1 of the global scheduling lock order — see the ORDERING CONTRACT in
// scheduling/occupancy.js for why both write paths here take it first, and
// why each also runs the tech-blind global probe (findConflictingVisits)
// under it before committing.
const { bookedVisitOrLiveHold } = require('./scheduling/reservation-occupancy');
const { acquireOccupancyLock, findConflictingVisits, findInterviewConflicts, techScopedConfirmActive, applyTechScope } = require('./scheduling/occupancy');
const { capacityEnabled, placementFitsShift } = require('./scheduling/policy');

// Technician scope for this module's hour-mode global overlap probes (findConflictingVisits).
// With GATE_MULTI_TECH_CONFIRM on (occupancy.js techScopedConfirmActive, hour mode or capacity
// mode), a row blocks only when it is unassigned or on this technician's route, so two
// technicians can hold and commit the same hour; the probe ignores the id with the gate
// off. Capacity mode keeps these probes tech-blind (they only run there for a legacy
// version-1 hold), exactly as before.
function hourProbeTechnicianId(technicianId) {
  return capacityEnabled() || !technicianId ? null : technicianId;
}
const {
  pastCustomerLastStart, refreshCustomerBookingWindowConfig, currentDayEndMinutes, bookingWindowConfigKnown,
} = require('./scheduling/customer-windows');
const { lockTechDays } = require('./scheduling/tech-day-lock');
const { capacityError, prepareArrivalCapacity, verifyArrivalCapacity, persistArrivalOrder } = require('./scheduling/arrival-route');
const { proveRouteHour, keepProvenOrder } = require('./scheduling/booking-route-offers');
const { serviceDurationMinutes } = require('./service-library');
const { ONE_TIME_LAWN_KEYS, UNPICKED_KEY, LAWN_PEST_KEY, lawnTreatmentKey, mentionsLawnPest } = require('../config/one-time-lawn-names');
const { bookedLawnName } = require('./scheduling/onetime-lawn-profile');
const { expectedServiceMinutes, expectedMinutesForServices, ensureCatalogLoaded } = require('./scheduling/expected-service-minutes');
const { loadTechRampMinutes } = require('./scheduling/tech-ramp');
const { violatesTravelGap } = require('./scheduling/travel-gap');
const { primaryProfileService, writeAreaAddOnVisitRows } = require('./area-addon-visit-rows');

// The candidate's own expected-minutes padding credit (owner ruling
// 2026-09-23) for the travel-gap probes below (occupancy.js decides
// whether it's ever actually read — gate off, these numbers are unused).
// Offer/commit parity requires the SAME number find-time/filterCollidingSlots
// resolved for this exact appointment: a stamped hold row's own
// service_key_snapshot/service_type when one already exists (refresh,
// commit, extend), else the not-yet-persisted serviceProfile at fresh
// reserve time. Undefined (no row/profile, or no positive window) falls
// back to the window length inside occupancy.js — zero padding, legacy gap.
async function estimateRowSizing(conn, estimateId) {
  if (!estimateId || !conn) return null;
  try {
    const readEst = (c) => c('estimates').where({ id: estimateId }).first('estimate_data');
    const estRow = await (conn.isTransaction && typeof conn.transaction === 'function'
      ? conn.transaction((sp) => readEst(sp))
      : readEst(conn));
    return require('./property-sizing-sync').extractEstimateSizing(estRow?.estimate_data);
  } catch {
    return null; // fail open for mocked/minimal test DBs
  }
}

async function resolveRowPropertySizing(conn, row, { propertySizing = null, estimate = null } = {}) {
  if (propertySizing) return propertySizing;
  if (row?.property_sizing) return row.property_sizing;
  const sizingSync = require('./property-sizing-sync');
  if (estimate?.estimate_data) return sizingSync.extractEstimateSizing(estimate.estimate_data);
  const fromEst = await estimateRowSizing(conn, row?.source_estimate_id);
  if (fromEst) return fromEst;
  if (row?.customer_id && conn) {
    await sizingSync.attachPropertySizing(conn, [row]);
    return row.property_sizing || null;
  }
  return null;
}

async function candidateExpectedMinutesFromRow(conn, row, windowMinutes, opts = {}) {
  if (!row || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return undefined;
  const propertySizing = await resolveRowPropertySizing(conn, row, opts);
  // A combined-visit hold's reservation_service_mix (combined-visit-
  // capacity.js, version 1/2) carries every member's own engine key (+ per-
  // service minutes on v2) — the row's single service_key_snapshot/
  // service_type column can only ever hold ONE identity, so a legacy
  // multi-service hold's real credit is the SUM across its mix, never that
  // one column read alone (Codex r3 P1). Engine keys line up with
  // services.category for the families that have one (pest_control/
  // lawn_care/tree_shrub/mosquito); the rest (termite_bait/rodent_bait/
  // palm_injection) have no matching category and fall back to their own
  // share of the window — the same safe default a single-service row with
  // no catalog match gets.
  const mix = row.reservation_service_mix;
  if (mix && Array.isArray(mix.services) && mix.services.length) {
    const perMemberMinutes = mix.version === 2 && Array.isArray(mix.durations)
      && mix.durations.length === mix.services.length
      ? mix.durations
      : mix.services.map(() => windowMinutes / mix.services.length);
    return expectedMinutesForServices(conn, mix.services.map((key, i) => ({
      category: key, durationMinutes: perMemberMinutes[i],
    })), windowMinutes, { newVisit: true, propertySizing });
  }
  // The hold is the visit being booked: the same new-visit minutes its offer
  // and its accept read (expected-service-minutes.js `newVisit`).
  return expectedServiceMinutes(conn, {
    serviceKey: row.service_key_snapshot || null,
    serviceType: row.service_type || null,
    windowMinutes,
    newVisit: true,
    propertySizing,
  });
}
async function candidateExpectedMinutesFromProfile(conn, serviceProfile, windowMinutes) {
  if (!serviceProfile || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return undefined;
  // Every member of the profile, summed — never services[0] alone against
  // the whole window (push-audit P1).
  return expectedMinutesForServices(conn, serviceProfile.services, windowMinutes, {
    newVisit: true,
    propertySizing: serviceProfile.propertySizing || null,
  });
}

// Business bounds shared with the slot generators (see the exporting module
// for provenance): 8:00 day start (find-time DAY_START_HOUR), 90-day offer
// horizon. The day-end bound itself is currentDayEndMinutes() (imported
// above from customer-windows.js) — dynamic, not this module's fixed
// SLOT_DAY_END_MINUTES (Codex r1 P2 on #4663).
const {
  SLOT_DAY_START_MINUTES,
  MAX_SLOT_HORIZON_DAYS,
} = estimateSlotAvailability;

const DEFAULT_HOLD_MINUTES = 15;
const DEFAULT_DURATION_MINUTES = 60;
const MAX_SERVICE_TYPE_LENGTH = 100;

// Commit-time grace window (2026-09-11 incident): a customer who taps Confirm
// moments after her 15-minute hold's reservation_expires_at ticked over still
// believes she booked and paid — the accept 409ing on a 34-second-late click
// is the failure, not a correctness bug. commitReservation graduates a hold
// that is expired by LESS than this many minutes (the slot's own conflict
// re-checks still run, so an in-grace commit can't double-book); the expiry
// sweep (releaseExpiredReservations) leaves the same window alone so the row
// survives to be graduated. Read at CALL TIME via commitGraceMinutes() (never
// cache the resolved value) so a per-request env change and tests that flip
// process.env take effect immediately. 0 disables grace outright.
const RESERVATION_COMMIT_GRACE_MINUTES = commitGraceMinutesFromEnv();
function commitGraceMinutesFromEnv() {
  const raw = Number.parseInt(process.env.RESERVATION_COMMIT_GRACE_MINUTES, 10);
  const value = Number.isFinite(raw) ? raw : 10;
  return Math.max(0, Math.min(30, value));
}
function commitGraceMinutes() {
  return commitGraceMinutesFromEnv();
}
// Hard cap on how long ANY one hold row may live past its created_at, across
// every refresh (reserveSlot's same-slot idempotent retry) and extend
// (extendReservation) — a customer stalling indefinitely on the confirm
// screen must not hold a slot forever.
const MAX_HOLD_MINUTES = 60;
// classifySlot's roundUpToHour can push a proven-feasible route slot's
// DISPLAY window up to 59 minutes later than the gap find-time validated, so
// a legitimately offered slot can end up to 59 minutes past the 18:00 day
// close. Allow exactly that much on the end-of-day check and no more.
const ROUND_UP_GRACE_MINUTES = 59;

// Fail closed rather than guess (push-audit P1 on #4663): every lunch/
// day-end check below reads customer-windows.js's cache, which falls back
// to the fixed 12:00-13:00/18:00 constants when booking_config has NEVER
// been successfully read — a fresh process whose first read fails must not
// silently treat every reservation as unrestricted (admitting an 11:00
// booking against a configured 11:00-12:00 lunch, say) for the rest of
// that failure. A cache that HAS seen a successful read keeps serving that
// last-known-good value on a later failure instead (see
// refreshCustomerBookingWindowConfig) and is not blocked here. Call this
// AFTER awaiting refreshCustomerBookingWindowConfig().
function requireKnownBookingWindowConfig(slotIdOrNull) {
  if (bookingWindowConfigKnown()) return;
  const err = new Error('scheduling configuration is temporarily unavailable — please try again');
  err.code = 'SLOT_UNAVAILABLE';
  if (slotIdOrNull) err.slotId = slotIdOrNull;
  throw err;
}

// Slot IDs come from PR A's getAvailableSlots:
//   `${date}_${startTime.replace(':', '-')}_${techId || 'unassigned'}`
// with the signed-offer segments appended by signCustomerFacingSlots:
//   `${base}.${exp}.${arrivalGrace}.${sig}`
// e.g. "2026-04-29_10-00_7d34c5e6-....1767216000000.90.dGhl..."
const SLOT_ID_RE = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})_(.+)$/;

function parseSlotId(slotId) {
  if (!slotId || typeof slotId !== 'string') return null;
  // Splitting is deliberately lenient here — ENFORCEMENT (presence, expiry,
  // HMAC) lives in reserveSlot. Accept-time callers (estimate-public.js)
  // re-parse the committed slotId only to locate the reservation row, and
  // must keep working after the offer's exp has passed.
  const signed = splitSignedSlotId(slotId);
  const base = signed ? signed.baseSlotId : slotId;
  const m = base.match(SLOT_ID_RE);
  if (!m) return null;
  const [, date, hh, mm, techRaw] = m;
  const h = Number(hh);
  const min = Number(mm);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return null;
  // Round-trip the calendar day: the regex alone admits 2026-09-31, which
  // survives every lexical bound check and only explodes inside Postgres.
  if (!isRealCalendarDate(date)) return null;
  return {
    date,
    windowStart: `${hh}:${mm}:00`,
    techId: techRaw === 'unassigned' ? null : techRaw,
    offerExp: signed ? signed.exp : null,
    offerSig: signed ? signed.sig : null,
    // The EXACT self-serve arrival grace this offer was signed under (owner
    // ruling 2026-09-28, Codex round 2 on #5314) — cleartext but HMAC-bound,
    // so reserveSlot applies the grace that certified the OFFER, never a
    // live env re-read that could have changed since. 0 for an unsigned/
    // pre-v3 slotId (signed === null): no offer to trust a grace value from.
    offerArrivalGrace: signed ? signed.arrivalGrace : 0,
  };
}

function addMinutesToTime(hhmmss, minutes) {
  const [h, m] = String(hhmmss).split(':').map(Number);
  const total = h * 60 + m + minutes;
  const newH = Math.floor(total / 60) % 24;
  const newM = total % 60;
  return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}:00`;
}

function applyWindowOverlapFilter(query, windowStart, windowEnd) {
  return query.andWhereRaw(
    "window_start < ?::time AND COALESCE(window_end, window_start + ((COALESCE(NULLIF(estimated_duration_minutes, 0), ?)::text || ' minutes')::interval)) > ?::time",
    [windowEnd, DEFAULT_DURATION_MINUTES, windowStart],
  );
}

function dateOnly(value) {
  if (!value) return value;
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value;
}

function cappedServiceType(value, fallback = 'Estimate service') {
  const label = String(value || fallback).replace(/\s+/g, ' ').trim() || fallback;
  if (label.length <= MAX_SERVICE_TYPE_LENGTH) return label;
  return `${label.slice(0, MAX_SERVICE_TYPE_LENGTH - 3).trimEnd()}...`;
}

// A pest SPECIALTY link may replace the generic one-time pest label. That
// "Pest Control" label is the one canonicalServiceTypeForProfile documents as
// deliberately ambiguous for a one-time accept, and the specialty tag is what
// drives prep/sequence automation in onServiceScheduled (a German roach
// cleanout stamped "Pest Control" classified 'pest_general' and skipped the
// cockroach prep). The r20 rename protection is untouched: a rename that
// drops family tokens classifies 'general', never one of these tags.
const PEST_SPECIALTY_TAGS = Object.freeze([
  'german_roach', 'cockroach', 'vehicle_roach', 'bed_bug', 'flea',
]);

// Catalog row NAMES are admin-mutable, and appointment-tagger's classifier
// consumes ONLY service_type — an admin rename that drops the family tokens
// (a WDO row renamed "Real Estate Report") would classify the visit and
// every seeded follow-up 'general' and skip type-specific automation like
// WDO prep, even though id + snapshot still identify the service exactly
// (codex #3485 r20 P1). Adopt the linked row's name only when it classifies
// the same as the stable canonical label; otherwise keep the canonical
// label — the durable identity still rides service_id + the key snapshot.
function classifierStableServiceType(linkName, canonicalLabel) {
  const linkLabel = cappedServiceType(linkName);
  const canon = String(canonicalLabel || '').trim();
  if (!canon) return linkLabel;
  const tagger = require('./appointment-tagger');
  const linkTag = tagger.classifyAppointmentType(linkLabel).tag;
  const canonTag = tagger.classifyAppointmentType(canon).tag;
  if (linkTag === canonTag || canonTag === 'general') return linkLabel;
  if (canonTag === 'pest_general' && PEST_SPECIALTY_TAGS.includes(linkTag)) return linkLabel;
  return cappedServiceType(canon);
}

function serviceKeyForLabel(value = '') {
  const raw = String(value || '').toLowerCase();
  if (/pest|roach|ant|spider|perimeter|general/.test(raw)) return 'pest_control';
  if (isBedWeedPlan(raw)) return 'bed_weed_control';
  if (/lawn|turf|fertili[sz]|weed|fungus|chinch/.test(raw)) return 'lawn_care';
  if (/mosquito/.test(raw)) return 'mosquito';
  if (/tree|shrub|ornamental/.test(raw)) return 'tree_shrub';
  if (/palm/.test(raw)) return 'palm_injection';
  // Own identity (see estimate-public classifyServiceFamilyText): never the bait bucket below.
  const deadRodentKey = deadRodentKeyForText(raw);
  if (deadRodentKey) return deadRodentKey;
  if (/rodent.*trap|trap.*rodent/.test(raw)) return 'rodent_trapping';
  if (/rodent.*exclusion|exclusion.*rodent/.test(raw)) return 'rodent_exclusion';
  if (/rodent.*sanitation|sanitation.*rodent/.test(raw)) return 'rodent_sanitation';
  if (/rodent|rat|mouse|mice/.test(raw)) return 'rodent_bait';
  if (/termite/.test(raw)) return 'termite_bait';
  return '';
}

// Cadence labels are EXACT catalog `services.name` values — the completion
// resolver's name fallback and the protocol-button alias table both match by
// string, and the old bare forms ("Quarterly Pest Control") matched nothing:
// 152 estimate-born visits in 90 days booked with no catalog identity at all
// (2026-08-25 audit). Every literal here must stay equal to its catalog row.
// EXACT catalog visit counts only, same contract as the keyed resolver
// (codex #3485 r9 P2): these labels are catalog-resolvable by name, so a
// bucketed label would put an off-catalog plan (8 pest visits) onto a
// catalog row's billing/completion lane by NAME despite the null id. A
// KNOWN off-catalog count gets the deliberately ambiguous legacy label
// (fails closed); an UNKNOWN count keeps the historical family default.
function pestServiceTypeFromVisits(visitsPerYear) {
  const visits = Number(visitsPerYear);
  if (!Number.isFinite(visits) || visits <= 0) return 'Quarterly Pest Control Service';
  if (visits === 12) return 'Monthly Pest Control Service';
  if (visits === 6) return 'Bi-Monthly Pest Control Service';
  if (visits === 4) return 'Quarterly Pest Control Service';
  // Semiannual (2/yr) had NO branch and mislabeled as quarterly — the one
  // cadence where the wrong prefix misstates the plan the customer bought.
  if (visits === 2) return 'Semiannual Pest Control Service';
  return 'Pest Control';
}

function lawnServiceTypeFromVisits(visitsPerYear) {
  const visits = Number(visitsPerYear);
  if (!Number.isFinite(visits) || visits <= 0) return 'Lawn Care';
  if (visits === 12) return 'Monthly Lawn Care Service';
  if (visits === 9) return 'Every 6 Weeks Lawn Care Service';
  if (visits === 6) return 'Bi-Monthly Lawn Care Service';
  // 4-app Basic tier: retired on the public accept path but linkable
  // (cadenceCatalogKeyForProfile → lawn_care_quarterly, an active row) —
  // the label must equal that row's name (literal ⇄ catalog parity test).
  if (visits === 4) return 'Quarterly Lawn Care Service';
  return 'Lawn Care';
}

function mosquitoServiceTypeFromVisits(visitsPerYear) {
  const visits = Number(visitsPerYear);
  if (!Number.isFinite(visits) || visits <= 0) return 'Mosquito Treatment';
  if (visits === 12) return 'Monthly Mosquito Control Service';
  if (visits === 9) return 'Seasonal Mosquito Control Service';
  return 'Mosquito Treatment';
}

function treeShrubServiceTypeFromVisits(visitsPerYear) {
  const visits = Number(visitsPerYear);
  if (!Number.isFinite(visits) || visits <= 0) return 'Tree & Shrub';
  if (visits === 9) return 'Every 6 Weeks Tree & Shrub Care Service';
  if (visits === 6) return 'Bi-Monthly Tree & Shrub Care Service';
  if (visits === 4) return 'Quarterly Tree & Shrub Care Service';
  return 'Tree & Shrub';
}

const ONE_NAME_SERVICES = { ...DEAD_RODENT_NAMES, foam_recurring: 'Recurring Termite Foam Service', bed_weed_control: 'Bed Weed Control' };

function canonicalServiceTypeForProfile(serviceProfile = {}, fallback = 'Estimate service', opts = {}) {
  // The SAME row the catalog stamp picks (catalogLinkForProfile): the label
  // and the catalog identity of one appointment never name different services.
  const primary = primaryProfileService(serviceProfile);
  const key = primary?.service || serviceKeyForLabel(fallback);
  // A one-time accept is a single visit with no cadence. The one-time service
  // profile carries an empty `services` array, so visitsPerYear is unknown and
  // pestServiceTypeFromVisits would default to "Quarterly Pest Control" —
  // labeling a one-time booking as recurring. Honor an explicit serviceMode
  // (threaded from the reserve/commit callers) over the profile so a null
  // profile at commit can't re-derive the cadence prefix from a stale fallback.
  const isOneTime = opts.serviceMode === 'one_time' || serviceProfile?.serviceMode === 'one_time';

  // One-time branches deliberately keep the LEGACY ambiguous labels: the
  // category collapses every pest/lawn specialty into one key, so a
  // canonical one-time name here would resolve the generic one-time row
  // for work that is actually a specialty (a "Lawn Pest Knockdown" line
  // carries the shared one_time_lawn key — codex #3485 r1 P1). Canonical
  // one-time names come ONLY from the engine-key catalog link, which
  // resolves the specific row or nothing.
  if (key === 'pest_control') return isOneTime ? 'Pest Control' : pestServiceTypeFromVisits(primary?.visitsPerYear);
  if (key === 'lawn_care') return isOneTime ? 'Lawn Care' : lawnServiceTypeFromVisits(primary?.visitsPerYear);
  if (key === 'mosquito') return isOneTime ? 'Mosquito Treatment' : mosquitoServiceTypeFromVisits(primary?.visitsPerYear);
  if (key === 'tree_shrub') return treeShrubServiceTypeFromVisits(primary?.visitsPerYear);
  // Legacy short-name form: the catalog row's NAME is admin-editable (prod
  // already diverges from the migration-shipped value), so the fallback
  // keeps the unique "Termite Bait" short-name lookup that already worked;
  // the canonical name comes from the engine-key link (codex #3485 r1 P1).
  if (key === 'termite_bait') return 'Termite Bait';
  if (key === 'foam_drill') return 'Termite Foam Service';
  if (key === 'palm_injection') return 'Palm Injection';
  if (key === 'rodent_trapping') return 'Rodent Trapping Service';
  if (key === 'rodent_exclusion') return 'Rodent Exclusion Service';
  if (key === 'rodent_sanitation') return 'Rodent Sanitation Service';
  if (ONE_NAME_SERVICES[key]) return ONE_NAME_SERVICES[key];
  if (key === 'rodent_bait') return 'Rodent Bait';
  return cappedServiceType(fallback);
}

// Catalog link for the accepted service — the ID, not the label.
//
// `service_type` above is a DISPLAY string, and its whitelist silently
// returns the estimate's `service_interest` verbatim for any engine key it
// doesn't list. Every one-time engine key observed on accepted estimates in
// prod falls through that way (`pre_slab_termiticide`, `german_roach`,
// `stinging_insect`), producing a label that matches no `services` row — so
// resolveCompletionProfileForScheduledService degrades to the GENERIC
// profile. That silently kills typed one-time billing (no invoice ⇒ the
// card-hold completion charge never fires, since it is gated on
// `if (invoice?.id)`) AND the compliance-project lane (a pre-slab visit could
// not produce its certificate of compliance).
//
// lookupServiceForScheduledService checks `service_id` FIRST, so stamping the
// id makes profile resolution label-independent — without changing a single
// customer-facing string. The primary service is chosen with the SAME rule
// the label uses, so the id and the label can never describe different
// services on one row.
//
// FAIL-OPEN by design: an unmapped engine key, a missing column (a deploy
// that lands before the migration), or any lookup error leaves service_id
// null and the accept books exactly as it does today.
//
// Runs in a SAVEPOINT (pre-push Codex P1; same failure mode and same fix as
// inspection-credit's booking marker, Codex #3178 r4 P1). Both callers hand
// us a TRANSACTION, and Postgres aborts the ENTIRE transaction after any
// failed statement — so a plain try/catch around this SELECT would NOT leave
// the caller's transaction usable. A deploy that lands before its migration
// (engine_key absent) would then fail the reservation insert with "current
// transaction is aborted" and take down estimate acceptance itself: the exact
// opposite of the fail-open contract this helper promises. The savepoint
// confines any failure to this read.
// Cadence families share ONE engine key across their per-cadence catalog
// rows, so containment can never resolve them — but the cadence rows have
// stable service_keys, and (category × visits/yr) names exactly one. Keyed
// resolution is environment-proof where the label whitelist is not: the
// rows' NAMES are admin-editable and already diverge between prod and
// migration-built databases (codex #3485 r3 P1, monthly mosquito). Only
// finite visit counts map; an unknown cadence stays unlinked (fail open).
const CADENCE_FAMILY_KEYS = new Set(['pest_control', 'lawn_care', 'mosquito', 'tree_shrub']);

const CATALOG_KEY_BY_VISITS = {
  mosquito: { 12: 'mosquito_monthly', 9: 'mosquito_seasonal' },
  tree_shrub: { 9: 'tree_shrub_6week', 6: 'tree_shrub_program', 4: 'tree_shrub_quarterly' },
  bed_weed_control: { 6: 'bed_weed_control' },
};
function cadenceCatalogKeyForProfile(primary, isOneTime) {
  if (isOneTime || !primary) return null;
  // Commercial plans collapse to the residential categories in the slot
  // profile (commercial_pest → 'pest_control'), but they must never stamp
  // a residential cadence row's identity — no commercial catalog rows
  // exist, so they stay unlinked (codex #3485 r10 P1).
  const rawIdentity = [primary.engineKey, primary.key, primary.serviceKey, primary.service_key, primary.name, primary.label, primary.displayName]
    .filter(Boolean).join(' ');
  // primary.commercial is the profile builder's pre-collapse flag — the
  // label alone can't be trusted to say "commercial" (codex r12 P1).
  if (primary.commercial || /commercial/i.test(rawIdentity)) return null;
  const visits = Number(primary.visitsPerYear);
  if (!Number.isFinite(visits) || visits <= 0) return null;
  // EXACT catalog visit counts only (codex #3485 r8 P2): bucketing would
  // stamp an unrelated durable identity for legacy/admin-authored profiles
  // (8 pest visits are NOT the 6-visit bi-monthly row) — an off-catalog
  // cadence stays unlinked, exactly as the fail-open contract promises.
  const key = String(primary.service || '');
  if (key === 'pest_control') {
    if (visits === 12) return 'pest_general_monthly';
    if (visits === 6) return 'pest_general_bimonthly';
    if (visits === 4) return 'pest_general_quarterly';
    if (visits === 2) return 'pest_general_semiannual';
    return null;
  }
  if (key === 'lawn_care') {
    if (visits === 12) return 'lawn_care_monthly';
    if (visits === 9) return 'lawn_care_6week';
    if (visits === 6) return 'lawn_care_recurring';
    // 4-application Basic tier: the PUBLIC accept path 409s this retired
    // cadence, but legacy/admin-carried 4-visit lawn profiles still reach
    // commit and the lawn_care_quarterly row is active (codex P1).
    if (visits === 4) return 'lawn_care_quarterly';
    return null;
  }
  return CATALOG_KEY_BY_VISITS[key]?.[visits] || null;
}

const ONE_TIME_LAWN_CATALOG_KEYS = new Set(ONE_TIME_LAWN_KEYS);

function oneTimeLawnCatalogKeyForLegacyRow(primary, identityText) {
  const sold = lawnTreatmentKey(primary?.treatmentType);
  return sold !== LAWN_PEST_KEY && mentionsLawnPest(identityText) ? LAWN_PEST_KEY : sold;
}

// An estimate saved before the treatments had their own entries names the general one: its treatment picks the entry.
function soldCatalogKey(primary, engineKey) {
  const saved = String(primary?.catalogServiceKey || '').trim();
  return engineKey === 'one_time_lawn' && saved === UNPICKED_KEY ? lawnTreatmentKey(primary.treatmentType) : saved;
}

function isAllowedCatalogKeyForEngine(engineKey, catalogKey) {
  if (engineKey !== 'one_time_lawn') return true;
  if (ONE_TIME_LAWN_CATALOG_KEYS.has(catalogKey)) return true;
  logger.warn(`[slot-reservation] refusing unallowlisted catalogServiceKey "${catalogKey}" on one_time_lawn row`);
  return false;
}

async function lookupVerifiedCatalogKey(conn, {
  engineKey, catalogKey, lockCatalogTable, catalogColumns, strictAllowanceRead, validateAllowance,
}) {
  if (!isAllowedCatalogKeyForEngine(engineKey, catalogKey)) return null;
  let byKey = null;
  try {
    await conn.transaction(async (sp) => {
      await lockCatalogTable(sp);
      const rows = await sp('services')
        .where({ service_key: catalogKey })
        .limit(2)
        .select(...catalogColumns);
      if (rows.length === 1) byKey = rows[0];
      else if (rows.length > 1) {
        logger.error(`[slot-reservation] catalog key "${catalogKey}" names MULTIPLE active rows — refusing to stamp service_id`);
        if (strictAllowanceRead || validateAllowance) throw capacityError('catalog_unavailable');
      }
    });
  } catch (err) {
    logger.warn(`[slot-reservation] catalog lookup failed for catalog key "${catalogKey}": ${err.message}`);
    if (validateAllowance) throw Object.assign(capacityError('catalog_unavailable'), { cause: err });
    if (strictAllowanceRead) throw err;
  }
  return byKey;
}

function warnMissingExactCatalogKey(engineKey, catalogKey, rowCount) {
  if (rowCount === 0 && engineKey === 'one_time_lawn') {
    logger.warn(`[slot-reservation] active catalog row "${catalogKey}" missing for one_time_lawn — leaving service_id null`);
  }
}

function exactCatalogKeyForLookup(primary, isOneTime, engineKey, identityText) {
  const cadenceKey = cadenceCatalogKeyForProfile(primary, isOneTime);
  if (cadenceKey) return cadenceKey;
  if (isOneTime && engineKey === 'one_time_lawn') {
    return oneTimeLawnCatalogKeyForLegacyRow(primary, identityText);
  }
  const isStinging = engineKey === 'stinging_insect' || engineKey === 'stinging_insect_v2';
  if (isStinging && (/honey\s*bee/i.test(identityText) || String(primary?.species || '').toUpperCase() === 'HONEY_BEE')) {
    return 'honey_bee_removal';
  }
  return null;
}

async function catalogLinkForProfile(conn, serviceProfile = {}, { preserveCapacity = false, strictAllowanceRead = false, validateAllowance = false } = {}) {
  // CATALOG SERIALIZATION under capacity: a `services` table SHARE lock
  // (scheduling/catalog-lock.js), taken as the FIRST statement of the
  // lookup savepoint and held to the outer commit. It replaced per-row FOR
  // SHARE (codex #4344 P1 + #4369 r1/r2): a row lock protects only a MATCHED
  // row, so an absent match could be overtaken by a row activated or mapped
  // before the commit; and mixing row locks with a table lock deadlocked
  // against writers that pre-lock rows (deactivateService's FOR UPDATE) or
  // against this transaction's own earlier FOR SHARE reads. SHARE conflicts
  // with every INSERT/UPDATE/DELETE (implicit ROW EXCLUSIVE) — admin writes
  // and pre-deploy migrations alike — and not with other SHARE readers, so
  // reads under it need no row lock at all and concurrent bookings never
  // block each other. Inside the savepoint so a lock_timeout stays a
  // recoverable catalog_unavailable and never aborts the outer transaction.
  const lockCatalog = conn?.isTransaction && (capacityEnabled() || preserveCapacity);
  const lockCatalogTable = async (sp) => { if (lockCatalog) await require('./scheduling/catalog-lock').lockCatalogIdentity(sp); };
  const catalogColumns = ['id', 'name', 'service_key', 'default_duration_minutes', 'min_duration_minutes', 'max_duration_minutes',
    ...(capacityEnabled() || preserveCapacity ? ['scheduling_duration_policy'] : [])];
  const primary = primaryProfileService(serviceProfile);
  const validatedLink = (link) => {
    // A missing match locks no row: activation/mapping can happen after the
    // duration read. Validate the actual identity before stamping it, while
    // its shared row lock protects this allowance through the outer commit.
    if (validateAllowance && link) {
      const allocatedMinutes = Number(primary?.durationMinutes);
      if (!Number.isFinite(allocatedMinutes) || allocatedMinutes <= 0
        || serviceDurationMinutes(link, DEFAULT_DURATION_MINUTES, { preserveCapacity }) > allocatedMinutes) {
        throw capacityError('service_duration_changed');
      }
    }
    return link;
  };
  // `service` is the DISPLAY CATEGORY — pest specialties (german_roach,
  // stinging_insect) all collapse to 'pest_control', which is keyed to nothing
  // in the catalog. `engineKey` is the row's RAW pricing-engine key, carried
  // through by oneTimeProfileServices for exactly this lookup (codex #3328 r1
  // P1); recurring rows have no engineKey, so their category IS their identity.
  // NO fallback from an unmapped engineKey to the category: stamping a
  // specialty visit with the generic category's catalog row would be a WRONG
  // identity (wrong billing, wrong completion profile), which is worse than
  // leaving it null and failing open.
  const engineKey = String(primary?.engineKey || primary?.service || '').trim();
  if (!conn || typeof conn.transaction !== 'function' || !engineKey) return null;
  // Commercial profiles never stamp catalog identity — ANY lane, not just
  // the cadence families: the profile builder collapses commercial keys to
  // their residential category (commercial_termite_bait → 'termite_bait')
  // while keeping the commercial flag, so containment would otherwise
  // resolve the RESIDENTIAL row and put a commercial accept on residential
  // billing/completion (pre-push P1). Same two-signal check the cadence
  // helper uses: the pre-collapse flag plus the raw identity text.
  const commercialIdentity = [primary?.engineKey, primary?.key, primary?.serviceKey, primary?.service_key, primary?.name, primary?.label, primary?.displayName]
    .filter(Boolean).join(' ');
  if (primary?.commercial || /commercial/i.test(commercialIdentity)) return null;
  // A VERIFIED catalog key frozen on the line by a keyed public quote
  // (the standalone cockroach package: cockroach_control's engine key
  // pest_initial_roach is deliberately NOT in any row's engine_keys — the
  // count is configuration-dependent for other callers, see
  // 20260825000011 — so containment could never name the package row and
  // the visit would fall to the generic profile, never scheduling the
  // included second treatment). Exact key, same exactly-one rule, and NO
  // fall-through to containment on a miss: the key named a product the
  // catalog no longer carries, and a guessed identity is worse than none
  // (codex #3842 r3 P1). Resolved WITHOUT an is_active filter: the key was
  // verified selectable when the quote was made, and a row staff archive
  // between the quote and the acceptance still names the product the
  // customer was promised — dropping the identity there would silently
  // lose the included second treatment (pre-push codex P0).
  const catalogKey = soldCatalogKey(primary, engineKey);
  if (catalogKey) {
    const byKey = await lookupVerifiedCatalogKey(conn, {
      engineKey, catalogKey, lockCatalogTable, catalogColumns, strictAllowanceRead, validateAllowance,
    });
    return validatedLink(byKey);
  }
  const isOneTime = serviceProfile?.serviceMode === 'one_time';
  const cadenceKey = exactCatalogKeyForLookup(primary, isOneTime, engineKey, commercialIdentity);
  // The four cadence-family category keys intentionally span MULTIPLE
  // catalog rows, so containment can never name one row for them. When no
  // exact cadence key resolves (off-catalog visit count, commercial,
  // unknown cadence, or a category-keyed one-time with no engine key), the
  // profile stays unlinked — falling through to containment would let a
  // single admin-authored family mapping stamp every off-cadence accept
  // with that one row's identity (pre-push P1).
  if (!cadenceKey && CADENCE_FAMILY_KEYS.has(engineKey)) return null;
  let resolved = null;
  try {
    await conn.transaction(async (sp) => {
        await lockCatalogTable(sp);
      // Containment, not equality: engine_keys is a jsonb ARRAY because the
      // engine emits versioned aliases for one catalog service
      // (stinging_insect + stinging_insect_v2 → bee_wasp_removal). Codex
      // #3328 r2 P1.
      //
      // FAIL CLOSED on ambiguity (codex #3328 r3 P1): a jsonb array column
      // cannot carry a scalar unique index, so nothing at the DB level stops an
      // admin edit or a future migration from giving the same engine key to two
      // ACTIVE rows. An unordered `.first()` would then pick NONDETERMINISTICALLY
      // and could stamp the wrong billing/completion lane — strictly worse than
      // no stamp, which merely reverts to today's behavior. Take two and resolve
      // only on exactly one. The DB-backed contract test catches drift at CI
      // time; this is the runtime guard that CI cannot provide.
      // Cadence profiles resolve by their cadence-specific service_key
      // EXCLUSIVELY (codex #3485 r13 P1): the shared family keys
      // (pest_control/lawn_care/mosquito/tree_shrub) intentionally span
      // multiple cadence rows, so an admin-authored family mapping on ONE
      // cadence row would otherwise stamp every other cadence with that
      // row's identity (a 12-visit accept labeled quarterly). One-time and
      // specialty profiles keep engine-key containment.
      if (cadenceKey) {
        const cadenceRows = await sp('services')
          .where({ service_key: cadenceKey, is_active: true })
          .limit(2)
          .select(...catalogColumns);
        if (cadenceRows.length === 1) resolved = cadenceRows[0];
        else if (cadenceRows.length > 1 && (strictAllowanceRead || validateAllowance)) throw capacityError('catalog_unavailable');
        warnMissingExactCatalogKey(engineKey, cadenceKey, cadenceRows.length);
        return;
      }
      const rows = await sp('services')
        .whereRaw('engine_keys @> ?::jsonb', [JSON.stringify([engineKey])])
        .andWhere({ is_active: true })
        .limit(2)
        .select(...catalogColumns);
      if (rows.length === 1) {
        resolved = rows[0];
      } else if (rows.length > 1) {
        logger.error(`[slot-reservation] engine key "${engineKey}" is claimed by MULTIPLE active catalog rows — refusing to stamp service_id (fix the duplicate engine_keys)`);
        // Ambiguity is not an absent catalog: a duration authority cannot
        // certify fallback work while matching rows require unknown work.
        if (strictAllowanceRead || validateAllowance) throw capacityError('catalog_unavailable');
      }
    });
  } catch (err) {
    // The savepoint rolled back, so the caller's transaction is still healthy.
    // Identity-only callers retain the legacy fail-open behavior; duration
    // authorities opt into a strict read so a stale allowance cannot book.
    logger.warn(`[slot-reservation] catalog lookup failed for engine key "${engineKey}": ${err.message}`);
    if (validateAllowance) throw Object.assign(capacityError('catalog_unavailable'), { cause: err });
    if (strictAllowanceRead) throw err;
    return null;
  }
  return validatedLink(resolved);
}


function normalizedServiceMixLabel(serviceProfile = {}, fallback = '') {
  const label = String(serviceProfile?.serviceLabel || fallback || '')
    .replace(/\s+/g, ' ')
    .trim();
  return label || null;
}

function notesWithServiceMix(existingNotes, serviceProfile = {}, fallback = '') {
  const mixLabel = normalizedServiceMixLabel(serviceProfile, fallback);
  if (!mixLabel) return existingNotes || null;
  const line = `Accepted service mix: ${mixLabel}.`;
  const current = String(existingNotes || '').trim();
  if (!current) return line;
  if (current.includes(line)) return current;
  if (/^Accepted service mix:/m.test(current)) {
    return current.replace(/^Accepted service mix:.*$/m, line);
  }
  return `${current}\n${line}`;
}

// Every sold area add-on other than the visit's own service (the catalog key
// the commit just stamped on it) becomes an add-on row on the graduated
// appointment, in the commit's transaction. No add-on in the profile = no
// query. area-addon-visit-rows.js owns the contract.
async function writeAcceptedAreaAddOns(client, appointment, serviceProfile) {
  if (!appointment?.id || serviceProfile?.serviceMode !== 'one_time') return 0;
  return writeAreaAddOnVisitRows(client, {
    scheduledServiceId: appointment.id,
    serviceProfile,
    ownServiceKey: appointment.service_key_snapshot || null,
  });
}

function heldFirstVisitServiceForRow(row) {
  if (!row) return '';
  const { serviceKeyFor } = require('./recurring-appointment-seeder');
  return serviceKeyFor({ service_key: row.service_key_snapshot, service_type: row.service_type }) || '';
}

async function resolveReservationServiceProfile(client, row, opts = {}) {
  let estimate = opts.estimate || null;
  if (!estimate && row?.source_estimate_id) {
    estimate = await client('estimates').where({ id: row.source_estimate_id }).first();
  }
  if (!estimate) return null;
  const resolvedFirstVisit = opts.firstVisitService
    || (!opts.preserveCombinedCapacity ? heldFirstVisitServiceForRow(row) : '');
  const profileOptions = {
    serviceMode: opts.serviceMode,
    selectedFrequency: opts.selectedFrequency,
    serviceCadences: opts.serviceCadences,
    ...(resolvedFirstVisit ? { firstVisitService: resolvedFirstVisit } : {}),
    durationMinutes: opts.durationMinutes,
    preserveCombinedCapacity: opts.preserveCombinedCapacity,
    preserveCapacity: row?.reservation_policy_version === 2,
  };
  const profile = await estimateSlotAvailability.resolveCatalogSlotProfile(estimate, profileOptions, client);
  const held = require('./combined-visit-capacity').capacityFromReservation(row);
  if (held) {
    const selected = profile.services.map(service => service.service);
    if (selected.length !== held.services.length || held.services.some(key => !selected.includes(key))) {
      throw capacityError('service_selection_changed');
    }
    if (held.version === 2 && held.services.some((key, index) =>
      profile.services.find(service => service.service === key).durationMinutes !== held.durations[index])) {
      throw capacityError('service_duration_changed');
    }
    // Existing version-1 holds keep 60 minutes per member. Version-2 holds
    // retain their resolved allowances even when the release gate is killed.
    return { ...profile, reservationServiceMix: held, durationMinutes: held.durationMinutes,
      services: held.services.map((key, index) => ({ ...profile.services.find(service => service.service === key),
        durationMinutes: held.version === 1 ? 60 : held.durations[index] })) };
  }
  if (row?.reservation_policy_version === 2) {
    const heldDuration = Number(row.estimated_duration_minutes);
    if (profile.durationMinutes !== heldDuration) {
      throw capacityError('service_duration_changed');
    }
    profile.durationMinutes = heldDuration;
  } else if (capacityEnabled() && row?.reservation_expires_at) {
    profile.durationMinutes = Math.max(Number(row.estimated_duration_minutes) || 0,
      profile.durationMinutes);
  }
  return profile;
}

async function prepareReservationCommit(scheduledServiceId, options = {}) {
  const row = await db('scheduled_services').where({ id: scheduledServiceId }).first();
  if (!row) return null;
  const held = require('./combined-visit-capacity').capacityFromReservation(row);
  if (held?.version === 1 || (!capacityEnabled() && row.reservation_policy_version !== 2)) return null;
  const profile = await resolveReservationServiceProfile(db, row, { ...options, preserveCombinedCapacity: !!held });
  const durationMinutes = profile?.durationMinutes || Number(row.estimated_duration_minutes) || 60;
  return prepareArrivalCapacity({ serviceId: row.id, date: dateOnly(row.scheduled_date),
    technicianId: row.technician_id, windowStart: String(row.window_start).slice(0, 5),
    windowEnd: addMinutesToTime(row.window_start, durationMinutes), durationMinutes,
    preserveCapacity: row.reservation_policy_version === 2 });
}

/**
 * Reserve a slot for an estimate. Atomic — if the slot is already taken
 * (by another committed visit, or by a live reservation that hasn't
 * expired), throws SLOT_UNAVAILABLE.
 *
 * opts: { estimateId, slotId, holdMinutes?, durationMinutes?, serviceMode?, selectedFrequency? }
 * returns: { scheduledServiceId, expiresAt }
 */
// Why a slot's date can't be reserved, or null. A past date never can; a
// graced offer minted before ET midnight for "tomorrow" is now same-day,
// and same-day picks never get grace (Codex r3 P2 on #5314), so the
// customer must refresh into a grace-0 offer.
function slotDateRefusal(date, todayEt, offerArrivalGrace) {
  if (date < todayEt) return 'slot date has already passed';
  if (date === todayEt && offerArrivalGrace > 0) return 'graced offer is now same-day';
  return null;
}

// Moving PR B1: the booking-time move check, run INSIDE the booking
// transaction, for a new-home estimate only (estimate_data.move, server-
// stamped). The stamped move is share-locked and judged whatever the gate
// (lockMoveForConversion, the rule every accept runs): a stale move books
// nothing (the stale-call-link answer). The move-in limit applies while
// GATE_MOVING_ESTIMATE is on. Returns the error to throw, or null.
// A plan offer's quote (owner 2026-11-19: the one-time job is the first plan visit) books no slot before
// its own firstVisitFrom, the stamp on the estimate; that is a plain read of the estimate data.
async function moveBookingRefusal(conn, estimateData, date) {
  const offerFrom = require('./plan-offer-estimate').planOfferOf(estimateData)?.firstVisitFrom;
  if (offerFrom && date < offerFrom) {
    const err = new Error("slot is before the offer's first visit date");
    err.code = 'SLOT_UNAVAILABLE';
    return err;
  }
  if (!estimateData?.move?.moveId) return null;
  let move = null;
  try {
    move = await require('./customer-moves').lockMoveForConversion(conn, estimateData);
  } catch (moveErr) {
    if (moveErr.code !== 'MOVE_ESTIMATE_STALE') throw moveErr;
    const err = new Error('estimate is no longer for its move');
    err.code = 'ESTIMATE_NOT_FOUND';
    return err;
  }
  if (move && move.move_in_date && date < move.move_in_date) {
    const err = new Error('slot is before the move-in date');
    err.code = 'SLOT_UNAVAILABLE';
    return err;
  }
  return null;
}

// Codex r4 P1 on #5314: another estimate's live hold on this same tech/date
// can be minted DURING a signed offer's 45-minute life. reserveSlot's grace
// check (verifyArrivalCapacity's arrivalGraceMinutes) only compares the
// candidate's OWN simulated arrival delay against the signed grace — it
// never re-applies the strict travel-gap BUFFER to a hold that didn't exist
// yet when packCapacityEnds screened this offer, so two holds could graduate
// without the buffer the contract promises a live hold always keeps ("a live
// hold never gets the waiver" — travel-gap.js, graceWaivesBufferOnly).
// Runs ONLY for a graced offer (grace 0 is byte-identical — a whole-route
// FEASIBILITY conflict with a new hold is still caught by
// verifyArrivalCapacity itself regardless of grace; this closes the
// STRICT-BUFFER gap grace specifically reopens). Reuses find-time.js's own
// row-expansion + entity-shaping (expandRowsWithCredit/capacityNeighbourEntity)
// so the entity shape here can never drift from the offer side's. Owns its
// own guard + candidate construction (rather than the reserveSlot call site)
// so reserveSlot's transaction callback keeps origin/main's complexity.
async function refuseGracedOfferOnRivalHoldConflict(trx, {
  useCapacity, offerArrivalGrace, estimateId, date, techId,
  slotStartMinutes, effectiveDurationMinutes, holdPin, candidateExpectedMinutes,
}) {
  if (!useCapacity || !(offerArrivalGrace > 0)) return;
  const rivalHolds = await trx('scheduled_services')
    .where({ scheduled_date: date })
    .whereNot({ source_estimate_id: estimateId })
    .whereNull('customer_id')
    .whereNotNull('reservation_expires_at')
    .whereRaw('reservation_expires_at > NOW()')
    // This candidate's OWN technician, or an unassigned hold — an unassigned
    // hold could still be assigned to this tech, same convention
    // graceWaivesBufferOnly's own hold filter uses (find-time.js
    // sameAssignedTech, Codex r3 P2).
    .where((q) => {
      q.whereNull('technician_id');
      if (techId) q.orWhere('technician_id', techId);
    })
    .select('*');
  if (!rivalHolds.length) return;
  await ensureCatalogLoaded(trx);
  // Lazy require (matches this file's convention for same-directory
  // scheduling modules, e.g. combined-visit-capacity below): find-time.js is
  // mocked WITHOUT `_internals` by several unrelated test suites, and this
  // whole function is already a no-op above for every grace-0 caller (every
  // test that never exercises a graced offer), so nothing should pay for the
  // require at module-load time.
  const { expandRowsWithCredit, capacityNeighbourEntity } = require('./scheduling/find-time')._internals;
  const techRamp = await loadTechRampMinutes(trx, techId);
  const baseExpected = Number.isFinite(candidateExpectedMinutes)
    ? candidateExpectedMinutes
    : effectiveDurationMinutes;
  const candidate = {
    startMin: slotStartMinutes, endMin: slotStartMinutes + effectiveDurationMinutes,
    lat: holdPin?.lat ?? null, lng: holdPin?.lng ?? null, windowMinutes: effectiveDurationMinutes,
    expectedMinutes: Math.min(baseExpected + techRamp, effectiveDurationMinutes),
  };
  for (const row of expandRowsWithCredit(rivalHolds)) {
    const neighbour = capacityNeighbourEntity(row);
    if (neighbour && techRamp > 0 && row.technician_id === techId && Number.isFinite(neighbour.expectedMinutes)) {
      neighbour.expectedMinutes += techRamp;
    }
    if (neighbour && violatesTravelGap(candidate, [neighbour])) throw capacityError('rival_hold_travel_gap');
  }
}

// GATE_BOOKING_MAKE_ROOM on, hour mode only: a hold may take an hour a regular stop holds when that stop can move later.
// Read at call time; any error reads as off. Capacity mode never takes the make-room path.
function makeRoomHoldsOn() {
  try {
    return !capacityEnabled() && require('./scheduling/booking-make-room').bookingMakeRoomMode() === 'on';
  } catch {
    return false;
  }
}

// The destination guards (Codex #7796 P2): GATE_BOOKING_MAKE_ROOM on, in hour mode AND in capacity mode. A make-room hold
// made in hour mode keeps its moved stops' destinations for its whole life, even if capacity mode turns on meanwhile
// (no new make-room hold is made then: makeRoomHoldsOn). Off or shadow: the gate is the kill switch and guards nothing.
function makeRoomGuardsOn() {
  try {
    return require('./scheduling/booking-make-room').bookingMakeRoomMode() === 'on';
  } catch {
    return false;
  }
}

function slotTaken(slotId) {
  const err = new Error('slot no longer available');
  err.code = 'SLOT_UNAVAILABLE';
  if (slotId) err.slotId = slotId;
  return err;
}

// A check that could not run (a failed read, its time spent) says nothing about the hour, so it never costs a customer
// the time they hold. No code: the extend and the accept roll back, the hold stays as it was, and each route answers its
// ordinary 500, after which the page keeps the time and tries again. Nothing is extended or booked on an unread check.
const UNREAD_PROOFS = new Set(['timed_out', 'error', 'prefs_unreadable']);

function routeCheckUnread() {
  return new Error('the route check could not run; the held time stands');
}

// The refusal for a taken hour, unless the route check that could have allowed it did not run.
const takenOrUnread = (proof, slotId) => (proof.unread ? routeCheckUnread() : slotTaken(slotId));

function clashOnceRead(proof, clash) {
  if (clash.length && proof.unread) throw routeCheckUnread();
  return clash;
}

function requireMakeRoomRead(proof) {
  if (UNREAD_PROOFS.has(proof.reason)) throw routeCheckUnread();
}

function reservationNotFound() {
  return Object.assign(new Error('reservation not found'), { code: 'RESERVATION_NOT_FOUND' });
}

// Owner rule B per truck (GATE_MULTI_TECH_CONFIRM, owner 2026-11-19; zone-day-funnel.js truckMayTakeDate): may a write
// that keeps an estimate hold (a re-tap, an extend, an accept) keep technician `techId` on `date`? Another truck may
// have taken this far-south day while the hold was lapsed, or after it ran out while its writer waited on the date
// lock. The zone is the hold's own stamp: the zone reserveSlot resolved for the estimate (resolveEstimateZone, the zone
// the estimate page's list funnels by) and stamped (only reserveSlot writes holds). zone-day-funnel.js zoneOfHoldStamp
// names the zone from it: a far-south stamp is always checked, also after its zone row was renamed or removed. So the
// check covers exactly the holds that list funneled, and a refused write's next list no longer offers that truck that
// day. A hold with no stamp (its estimate in no zone when held) is not checked: its list did not funnel it, and a
// check would refuse a time that list offers again. true when the rule does not apply, with no read: a hold with no
// stamp or a stamp outside the far south never reads the zone table (isFunnelZone of the stamp's slug: the lists' and
// the new hold's own test, funnel gate included).
async function holdKeepsSouthDay(conn, { stamp, date, techId }) {
  const funnel = require('./scheduling/zone-day-funnel');
  const slug = String(stamp || '').trim().toLowerCase();
  if (techId == null || !funnel.perTruckLive() || !funnel.isFunnelZone({ zone_name: slug })) return true;
  const zones = await conn('service_zones').select('id', 'cities', 'zone_name');
  const estimateZone = funnel.zoneOfHoldStamp(zones, slug);
  return funnel.truckMayTakeDate(conn, { estimateZone, date, technicianId: techId });
}

// A fresh gate read right before a write. A make-room hold whose gate went off while the locks were waited on is the
// ordinary slot-taken answer and writes nothing. Returns the live mode for the destination probe.
function requireMakeRoomStillOn(makeRoom, slotId) {
  const on = makeRoomHoldsOn();
  if (makeRoom && !on) throw slotTaken(slotId);
  return on;
}

function makeRoomMovesPayload({ date, techId, shiftMin, moves }) {
  return { v: 1, date, techId: techId || null, shiftMin, moves: moves.map(({ id, from, to, widthMin }) => ({ id, from, to, widthMin })) };
}

function heldProspectiveService(row, estimate = null) {
  const mix = row?.reservation_service_mix;
  const serviceType = row?.service_type || null;
  // Multi-service recurring plans carry reservation_service_mix; one-time
  // multi-service bundles stamp a "+"-joined service_type without a mix JSON.
  const combined = (Array.isArray(mix?.services) && mix.services.length > 1)
    || /\s+\+\s+/.test(String(serviceType || ''));
  const sizing = estimate?.estimate_data
    ? require('./property-sizing-sync').extractEstimateSizing(estimate.estimate_data)
    : null;
  return {
    ...(serviceType ? { service_type: serviceType } : {}),
    ...(combined ? { combined_services: true } : {}),
    is_new_visit: true,
    ...(sizing ? { property_sizing: sizing } : {}),
  };
}

// The hold's proof of its make-room hour on the data as it is now, under the caller's locks: { moves, payload }, or
// { reason }. Never throws.
async function proveMakeRoomHour(trx, { estimate, serviceProfile = null, prospectiveService = null, serviceMix = null, estimateZone, coords, date, windowStart, techId, durationMinutes, candidateExpectedMinutes }) {
  if (typeof estimateSlotAvailability.verifyMakeRoomOffer !== 'function') return { reason: 'unavailable' };
  const proof = await estimateSlotAvailability.verifyMakeRoomOffer({
    conn: trx, estimate, serviceProfile, prospectiveService, serviceMix, estimateZone, coords, date, windowStart, techId, durationMinutes, candidateExpectedMinutes,
  });
  if (!proof || !Array.isArray(proof.moves) || !proof.moves.length) return { reason: proof?.reason || 'unproven' };
  return { moves: proof.moves, payload: makeRoomMovesPayload({ date, techId, shiftMin: proof.shiftMin, moves: proof.moves }) };
}

// Another customer's live make-room hold keeps the destinations of its moved stops: a window on that technician-day that
// overlaps one is taken (the estimate page's filterCollidingSlots draws the same line). Mode on only. Technician scope
// is the occupancy probes' own (findConflictingVisits): with multi-tech confirm on, that technician's rows and the
// unassigned ones; off, every technician. `excludeId` is the caller's own hold, which never blocks itself.
// `excludeEstimateId` (the page's offer only) leaves out every hold of that estimate: its reserve releases them first.
async function makeRoomDestinationClash(trx, { date, techId, windowStart, windowEnd, excludeId = null, excludeEstimateId = null }) {
  return liveMakeRoomHolds(trx, { date, techId, excludeId, excludeEstimateId })
    .whereRaw(
      "EXISTS (SELECT 1 FROM jsonb_array_elements(make_room_moves->'moves') AS m WHERE (m->>'to')::time < ?::time AND ((m->>'to')::time + ((m->>'widthMin') || ' minutes')::interval) > ?::time)",
      [windowEnd, windowStart],
    )
    .first('id');
}

// Other live make-room holds on the date, in the occupancy probes' technician scope, the caller's own hold left out.
function liveMakeRoomHolds(trx, { date, techId, excludeId = null, excludeEstimateId = null }) {
  return trx('scheduled_services')
    .where({ scheduled_date: date })
    .whereNull('customer_id')
    .whereNotNull('reservation_expires_at')
    .whereRaw('reservation_expires_at > NOW()')
    .whereNotNull('make_room_moves')
    .modify((q) => {
      if (techId && techScopedConfirmActive()) applyTechScope(q, 'technician_id', techId);
      if (excludeId) q.whereNot('id', excludeId);
      if (excludeEstimateId) q.whereRaw('source_estimate_id IS DISTINCT FROM ?', [excludeEstimateId]);
    });
}

// A new or re-proven chain may not take what another live make-room hold's chain takes: a moved stop's new hour on that
// chain's destination, or a stop that chain also moves. The proof reads each stop where it is today, so it cannot see
// either. Same live-hold rule and technician scope as makeRoomDestinationClash; `excludeId` is the caller's own hold.
// The page's offer (booking-make-room.js) runs it too, with `excludeEstimateId`, so it never offers a chain the reserve refuses.
async function makeRoomChainClash(trx, { payload, excludeId = null, excludeEstimateId = null }) {
  const { date, techId, moves } = payload;
  for (const move of moves) {
    const window = { date, techId, windowStart: move.to, windowEnd: addMinutesToTime(move.to, move.widthMin), excludeId, excludeEstimateId };
    if (await makeRoomDestinationClash(trx, window)) return true;
  }
  const sharedStop = await liveMakeRoomHolds(trx, { date, techId, excludeId, excludeEstimateId })
    .whereRaw(
      "EXISTS (SELECT 1 FROM jsonb_array_elements(make_room_moves->'moves') AS m WHERE (m->>'id') = ANY(?::text[]))",
      [moves.map((move) => String(move.id))],
    )
    .first('id');
  return !!sharedStop;
}

// The gate read fresh, then the destination probes: true when this window sits on another live make-room hold's move
// destination, or when this hold's own chain clashes with another live chain (makeRoomChainClash). A make-room hold
// whose gate went off throws the ordinary slot-taken answer (nothing is written).
async function destinationHitUnderGate(trx, makeRoom, slotId, window) {
  requireMakeRoomStillOn(makeRoom, slotId);
  if (!makeRoomGuardsOn()) return false;
  if (await makeRoomDestinationClash(trx, window)) return true;
  return !!makeRoom && makeRoomChainClash(trx, { payload: makeRoom.payload, excludeId: window.excludeId || null });
}

// commitReservation: the accepted window yields to another customer's live make-room hold whose moved stop now holds any
// part of it (Codex pre-push P1s, #7796). The commit probes see each hold at its own window only, and no chain proof saw
// this window as it is now in two cases: a hold whose expiry passed inside the grace, and an accept that lengthens the
// held window (the service profile is resolved again). So every accept is asked, with the final window. Mode on, hour
// or capacity mode (makeRoomGuardsOn); the committing hold never blocks itself.
async function acceptedWindowOnMakeRoomDestination(client, { row, date, windowStart, windowEnd }) {
  if (!makeRoomGuardsOn()) return false;
  return !!(await makeRoomDestinationClash(client, { date, techId: row.technician_id || null, windowStart, windowEnd, excludeId: row.id }));
}

// The make-room hold's proof inside the reserve transaction: { payload, moveIds }, or the ordinary slot-taken throw.
async function proveHoldOrRefuse(trx, slotId, args) {
  const proof = await proveMakeRoomHour(trx, args);
  if (!proof.moves) {
    logger.info('[slot-reservation] make-room hour refused', { estimateId: args.estimate.id, slotId, reason: proof.reason });
    throw slotTaken(slotId);
  }
  return { payload: proof.payload, moveIds: proof.moves.map((move) => move.id) };
}

// GATE_BOOKING_ROUTE_OFFERS, extend and accept: the reserve's own route proof again, for a hold already on the books. An
// accept that knows the services being booked passes them; an extend reads them from the hold.
function proveHeldHour(conn, { row, estimate, serviceProfile = null, underCapacity, date, windowStart, durationMinutes }) {
  return proveRouteHour(conn, {
    date, windowStart, durationMinutes, point: row, estimateId: row.source_estimate_id,
    techId: underCapacity ? null : row.technician_id,
    prospectiveService: serviceProfile ? reserveProspectiveService(serviceProfile, row.service_type) : heldProspectiveService(row, estimate),
  });
}

// extendReservation: { makeRoom, refused }. A make-room hold is kept only while its hour proves again, which needs the
// gate on and hour mode. With the gate not on, or in capacity mode (where the row may read as a capacity hold, whose
// extend runs no occupancy probe), nothing proves its chain, so it is refused and superseded, never extended unproven
// (Codex #7796 P2). With the gate on (read fresh), any hold on another live make-room hold's destination is refused too,
// in either scheduling mode; its own row never blocks it.
async function extendMakeRoomState(trx, { row, estimate, rowUnderCapacity, scheduledDate, windowStart, windowEnd }) {
  const guardsOn = makeRoomGuardsOn();
  if (row.make_room_moves && (!guardsOn || rowUnderCapacity || capacityEnabled())) return { makeRoom: null, refused: true };
  if (!guardsOn) return { makeRoom: null, refused: false };
  const window = { date: scheduledDate, techId: row.technician_id, windowStart, windowEnd, excludeId: row.id };
  if (await makeRoomDestinationClash(trx, window)) return { makeRoom: null, refused: true };
  if (!row.make_room_moves) return { makeRoom: null, refused: false };
  const { parseHHMM } = require('./scheduling/window-rules');
  const heldMinutes = parseHHMM(windowEnd) - parseHHMM(windowStart);
  let extendZone = null;
  try { extendZone = await resolveEstimateZone(trx, estimate); } catch { /* the proof reads no zone rule it cannot do without */ }
  const proof = await proveMakeRoomHour(trx, {
    estimate, serviceMix: row.reservation_service_mix || null, prospectiveService: heldProspectiveService(row, estimate), estimateZone: extendZone,
    coords: row.lat != null && row.lng != null ? { lat: Number(row.lat), lng: Number(row.lng) } : null,
    date: scheduledDate, windowStart, techId: row.technician_id, durationMinutes: heldMinutes,
    candidateExpectedMinutes: await candidateExpectedMinutesFromRow(trx, row, heldMinutes, { estimate }),
  });
  requireMakeRoomRead(proof);
  if (!proof.moves || await makeRoomChainClash(trx, { payload: proof.payload, excludeId: row.id })) return { makeRoom: null, refused: true };
  return { makeRoom: { payload: proof.payload, moveIds: proof.moves.map((move) => move.id) }, refused: false };
}

// ---- commitReservation: the accept moves the make-room hold's stops (GATE_BOOKING_MAKE_ROOM, owner 2026-11-09 "YES") ----

const makeRoomSlotId = (row, scheduledDate) => `${scheduledDate}_${String(row.window_start).slice(0, 5).replace(':', '-')}_${row.technician_id || 'unassigned'}`;

// The stored chain and a fresh proof's chain, normalized: the same date, technician, shift and moves (id, from, to, width) in order.
function normalizedMakeRoomChain(payload) {
  if (!payload || !Array.isArray(payload.moves)) return null;
  return {
    date: dateOnlyString(payload.date),
    techId: payload.techId == null ? null : String(payload.techId),
    shiftMin: Number(payload.shiftMin),
    moves: payload.moves.map((move) => ({ id: String(move.id), from: String(move.from).slice(0, 5), to: String(move.to).slice(0, 5), widthMin: Number(move.widthMin) })),
  };
}

const sameMakeRoomChain = (a, b) => require('node:util').isDeepStrictEqual(normalizedMakeRoomChain(a), normalizedMakeRoomChain(b));

// A make-room hold (hour mode) moves other visits at accept: it takes the tech-day locks (rung 3) too. Safe after the
// caller's row locks: occupancy.js ORDERING CONTRACT, "Later rungs MAY follow row locks ... once a writer holds rung 1 no
// other txn can hold any other rung for that date" - rung 1 is held by now (reentrant when the caller took it).
async function lockMakeRoomTechDays(client, preRow, lockedDate) {
  if (!preRow.make_room_moves || !lockedDate) return;
  await lockTechDays(client, [{ techId: preRow.technician_id, date: lockedDate }, { techId: null, date: lockedDate }]);
}

// The chain and technician were read before the locks; a hold refreshed or re-assigned in between has a chain these locks
// do not cover (the capacity technician check's twin).
function requireMakeRoomUnchanged(row, preRow, preparedCapacity) {
  if (!row.make_room_moves || preparedCapacity) return;
  if ((row.technician_id || null) === (preRow.technician_id || null) && sameMakeRoomChain(row.make_room_moves, preRow.make_room_moves)) return;
  const err = new Error('reservation changed under the lock');
  err.code = 'RESERVATION_EXPIRED';
  throw err;
}

// Silent reminder and record syncs once the accept's transaction has committed. With a caller transaction they follow its
// commit hook; standalone, the caller runs the returned work after its own transaction resolves.
function queueMakeRoomSync(trx, { dateStr, written }) {
  if (!written.length) return null;
  if (!trx) return { dateStr, written };
  require('./scheduling/booking-make-room-accept').scheduleMakeRoomAfterCommit(trx, { dateStr, written });
  return null;
}

function refuseMakeRoomAccept(row, scheduledDate, reason) {
  logger.info('[slot-reservation] make-room accept refused', { scheduledServiceId: row.id, reason });
  return slotTaken(makeRoomSlotId(row, scheduledDate));
}

// The hold's estimate for the re-proof: the caller's when it is the hold's own, else the stored row. Null when there is none.
async function makeRoomProofEstimate(client, row, estimate) {
  if (estimate && String(estimate.id) === String(row.source_estimate_id)) return estimate;
  return row.source_estimate_id ? client('estimates').where({ id: row.source_estimate_id }).first() : null;
}

// The chain proven again on the data as it is under the accept's locks, with the accepted service profile. Returns the
// proof payload, or { reason }. Never throws.
async function reproveMakeRoomChain(client, { row, estimate, serviceProfile, effectiveDurationMinutes, scheduledDate }) {
  const holdEstimate = await makeRoomProofEstimate(client, row, estimate);
  if (!holdEstimate) return { reason: 'no_estimate' };
  const { parseHHMM } = require('./scheduling/window-rules');
  const heldMinutes = row.window_end ? parseHHMM(row.window_end) - parseHHMM(row.window_start) : null;
  const durationMinutes = effectiveDurationMinutes || heldMinutes;
  if (!(durationMinutes > 0)) return { reason: 'no_duration' };
  let estimateZone = null;
  try { estimateZone = await resolveEstimateZone(client, holdEstimate); } catch { /* the proof reads no zone rule it cannot do without */ }
  const proof = await proveMakeRoomHour(client, {
    estimate: holdEstimate, serviceProfile, serviceMix: serviceProfile?.reservationServiceMix || null, estimateZone,
    coords: row.lat != null && row.lng != null ? { lat: Number(row.lat), lng: Number(row.lng) } : null,
    date: scheduledDate, windowStart: row.window_start, techId: row.technician_id, durationMinutes,
    candidateExpectedMinutes: (await candidateExpectedMinutesFromProfile(client, serviceProfile, durationMinutes))
      ?? (await candidateExpectedMinutesFromRow(client, row, durationMinutes)),
  });
  return proof.moves ? proof : { reason: proof.reason || 'unproven' };
}

// The write step: the apply.js refusals (a stop no longer movable, changed, or overlapping) are the ordinary slot-taken answer.
async function writeChainOrRefuse(client, { row, scheduledDate }) {
  const accept = require('./scheduling/booking-make-room-accept');
  try {
    return await accept.writeMakeRoomMoves(client, { dateStr: scheduledDate, techId: row.technician_id, payload: row.make_room_moves });
  } catch (err) {
    if (!accept.isRefusalCode(err.code)) throw err;
    throw refuseMakeRoomAccept(row, scheduledDate, `move_${err.code}`);
  }
}

/**
 * commitReservation, a make-room hold (row.make_room_moves): the accept moves the regular stops later, inside the accept
 * transaction. Runs under the locks commitReservation holds (rung 1, the tech-days, the hold's row), after the service
 * profile resolved and BEFORE the narrow and global overlap probes, which then see the stops at their new hours; any
 * refusal there rolls the moves back with the rest. Order: the gate (read in the transaction), the moved stops' rows
 * locked (FOR UPDATE, id order), the chain proven again and equal to the stored one, no clash with another live chain,
 * the gate read again, then the writes. Every failure is the ordinary
 * slot-taken answer with nothing written. Returns the written visits ([] when the hold has no chain).
 */
async function moveMakeRoomStops(client, { row, estimate, serviceProfile, effectiveDurationMinutes, scheduledDate, useCapacity }) {
  if (!row.make_room_moves) return [];
  if (useCapacity || !makeRoomHoldsOn()) throw refuseMakeRoomAccept(row, scheduledDate, 'mode_not_on');
  // The moved stops' rows first, in id order, held to the end: nothing changes them between the proof and the writes.
  await require('./scheduling/booking-make-room-accept').lockMakeRoomStops(client, row.make_room_moves);
  const proof = await reproveMakeRoomChain(client, { row, estimate, serviceProfile, effectiveDurationMinutes, scheduledDate });
  requireMakeRoomRead(proof);
  if (!proof.moves) throw refuseMakeRoomAccept(row, scheduledDate, `proof_${proof.reason}`);
  if (!sameMakeRoomChain(proof.payload, row.make_room_moves)) throw refuseMakeRoomAccept(row, scheduledDate, 'chain_changed');
  if (await makeRoomChainClash(client, { payload: proof.payload, excludeId: row.id })) throw refuseMakeRoomAccept(row, scheduledDate, 'chain_clash');
  // The gate again, right before the writes: the row locks may have waited and the proof awaited many reads, and a gate
  // turned off by then moves nothing (the kill switch; reserve and extend read it again before their writes too).
  if (!makeRoomHoldsOn()) throw refuseMakeRoomAccept(row, scheduledDate, 'mode_off_before_write');
  return writeChainOrRefuse(client, { row, scheduledDate });
}

// Seasonal (Feb–Oct) redemption & commit guard: the slot list is season-filtered
// for a seasonal mosquito selection, but the offer HMAC does not bind the
// frequency (and /accept can post seasonal9 on a reservation made under
const createdAtOrNow = (row) => (row?.created_at ? new Date(row.created_at) : new Date());

function assertServiceBookingPolicy(serviceProfile, date, startTime = null, slotId = null, { enforcePrepLead = false, now = new Date() } = {}) {
  if (!serviceProfile || !date) return;
  const list = Array.isArray(serviceProfile.services) ? serviceProfile.services : [];
  const serviceKeys = list.map((s) => s && (s.catalogServiceKey || s.engineKey || s.service)).filter(Boolean);
  const serviceLabels = [serviceProfile.serviceLabel, ...list.map((s) => s && (s.label || s.name))].filter(Boolean);
  if (!serviceKeys.length && !serviceLabels.length) return;
  const verdict = require('./scheduling/service-booking-policy').evaluateBookingSlotPolicy({
    serviceKeys, serviceLabels, date, startTime, enforcePrepLead, now,
  });
  if (verdict.ok) return;
  const err = new Error(verdict.reason);
  err.code = 'SLOT_UNAVAILABLE';
  err.policyCode = verdict.code;
  if (slotId != null) err.slotId = slotId;
  throw err;
}

// Both reserveSlot and commitReservation call this so a prohibited
// Nov–Jan visit never reserves or commits under a seasonal program,
// and lawn-renovation season, May–Oct attic morning, and prep-lead rules match.
function assertSeasonalSelectionInSeason(serviceProfile, date, slotId = null, { startTime = null, enforcePrepLead = false, now = new Date() } = {}) {
  const seasonalSelection = !!serviceProfile
    && typeof estimateSlotAvailability.seasonalSelectionProfile === 'function'
    && estimateSlotAvailability.seasonalSelectionProfile(serviceProfile);
  if (seasonalSelection
    && typeof estimateSlotAvailability.inMosquitoSeason === 'function'
    && !estimateSlotAvailability.inMosquitoSeason(date)) {
    const err = new Error('This seasonal program runs February through October — pick an in-season date.');
    err.code = 'SLOT_UNAVAILABLE';
    if (slotId != null) err.slotId = slotId;
    throw err;
  }
  assertServiceBookingPolicy(serviceProfile, date, startTime, slotId, { enforcePrepLead, now });
  return seasonalSelection;
}

function reserveProspectiveService(serviceProfile, fallbackType = null) {
  const services = Array.isArray(serviceProfile?.services) ? serviceProfile.services : [];
  const sizingFields = {
    is_new_visit: true,
    ...(serviceProfile?.propertySizing ? { property_sizing: serviceProfile.propertySizing } : {}),
  };
  if (!services.length) {
    const label = serviceProfile?.serviceLabel || fallbackType || null;
    return {
      ...(label ? { service_type: label } : {}),
      ...sizingFields,
    };
  }
  const label = services.map((s) => s.label || s.service).filter(Boolean).join(' ')
    || serviceProfile?.serviceLabel
    || fallbackType
    || null;
  return {
    ...(label ? { service_type: label } : {}),
    ...(services.length > 1 ? { combined_services: true } : {}),
    ...sizingFields,
  };
}

function reserveTravelContext({ holdPin, techId, expectedMinutes, serviceProfile, fallbackType = null }) {
  return {
    ...(holdPin || { lat: null, lng: null }),
    technicianId: techId,
    allowArrivalGrace: true,
    prospectiveService: reserveProspectiveService(serviceProfile, fallbackType),
    expectedMinutes,
  };
}

function profileServiceTypesForWeather(serviceProfile, fallbackServiceType = null) {
  const list = Array.isArray(serviceProfile?.services) ? serviceProfile.services : [];
  if (list.length) {
    return list.map((s) => ({
      name: s.label || String(s.service || '').replace(/_/g, ' '),
      serviceKey: s.catalogServiceKey || s.resolvedServiceKey || null,
    }));
  }
  const label = serviceProfile?.serviceLabel || fallbackServiceType || null;
  return label ? [label] : [];
}

async function assertNotOutdoorWeatherHeld({
  conn, date, startHHMM, endHHMM = null, durationMinutes = DEFAULT_DURATION_MINUTES,
  technicianId = null, serviceProfile = null, fallbackServiceType = null,
  errorCode = 'SLOT_UNAVAILABLE', slotId = null, estimateId = null,
}) {
  const { isCommitBlockedByOutdoorHold } = require('./scheduling/rain-outdoor-hold');
  const blocked = await isCommitBlockedByOutdoorHold({
    conn,
    date,
    startHHMM,
    endHHMM,
    durationMinutes,
    technicianId,
    serviceTypes: profileServiceTypesForWeather(serviceProfile, fallbackServiceType),
  });
  if (!blocked) return;
  if (estimateId) invalidateSlotAvailabilityCache(estimateId, { all: true });
  const err = new Error('those morning hours are paused for rain');
  err.code = errorCode;
  if (slotId) err.slotId = slotId;
  throw err;
}

async function assertCommittedSlotNotWeatherHeld(client, {
  row, scheduledDate, windowStart, windowEnd, effectiveDurationMinutes, serviceProfile,
}) {
  return assertNotOutdoorWeatherHeld({
    conn: client,
    date: scheduledDate || row.scheduled_date,
    startHHMM: windowStart,
    endHHMM: windowEnd || row.window_end,
    durationMinutes: effectiveDurationMinutes || row.estimated_duration_minutes || DEFAULT_DURATION_MINUTES,
    technicianId: row.technician_id,
    serviceProfile,
    fallbackServiceType: row.service_type,
    errorCode: 'RESERVATION_EXPIRED',
    estimateId: row.source_estimate_id,
  });
}

async function reserveSlot({
  estimateId,
  slotId,
  holdMinutes = DEFAULT_HOLD_MINUTES,
  durationMinutes,
  serviceMode = 'recurring',
  selectedFrequency = '',
  serviceCadences = null,
  firstVisitService,
  // Optional caller-supplied no-booking revalidation, run on the LOCKED estimate row before any hold is
  // minted - the SAME name and contract as extendReservation's: `(estimateRow, trx, { date }) => null | { status, body }`
  // (may be async; `trx` is the reservation transaction, for reads that must be locked with it; `date` is the selected slot's day). The public /reserve route passes it so a state that appeared after its pre-transaction
  // read (trenching review, the contact_review park) cannot consume capacity. Staff / system callers that
  // reserve for an estimate that cannot be parked (one-tap-purchase's own linked draft) omit it.
  revalidateEstimate = null,
}) {
  // One booking_config read (lunch interval + day-end override, 60s TTL) for
  // every synchronous lunch/day-end check below — see
  // scheduling/customer-windows.js (Codex r1 P2s on #4663).
  await refreshCustomerBookingWindowConfig();
  requireKnownBookingWindowConfig(slotId);
  const useCapacity = capacityEnabled();
  const parsed = parseSlotId(slotId);
  if (!parsed) {
    const err = new Error('invalid slotId format');
    err.code = 'INVALID_SLOT_ID';
    throw err;
  }
  const { date, windowStart, techId, offerExp, offerSig, offerArrivalGrace } = parsed;

  // Signed-offer gate (booking-audit round 2): every slot the generator
  // returns carries `.exp.sig` inside its slotId — a bare/hand-crafted id
  // (including a crafted `_unassigned` one) was never offered. Presence and
  // expiry are checked here before any DB work; capacity mode verifies the
  // HMAC before route traffic, then both modes verify the locked profile. Rejected with the same
  // SLOT_UNAVAILABLE the client already recovers from by refreshing slots —
  // which is also exactly what a customer holding a pre-deploy (unsigned)
  // slot list needs: one 409, then the refreshed list is signed.
  if (!offerSig || !Number.isFinite(offerExp) || Date.now() > offerExp) {
    const err = new Error('slot offer is missing or expired');
    err.code = 'SLOT_UNAVAILABLE';
    err.slotId = slotId;
    throw err;
  }

  // Redemption re-check for owner blackout days: a signed offer minted
  // moments before the admin blacked the date out must not stay bookable.
  // Same SLOT_UNAVAILABLE the client already recovers from by refreshing —
  // and the estimate's 5-min wrapper cache is invalidated FIRST, so that
  // refresh recomputes instead of re-serving the stale pre-blackout list
  // (and re-throwing forever). Helper fails open.
  {
    const { isBlackoutDate } = require('./scheduling/blackout-dates');
    if (await isBlackoutDate(date)) {
      invalidateSlotAvailabilityCache(estimateId, { all: true });
      const err = new Error('that day is no longer available');
      err.code = 'SLOT_UNAVAILABLE';
      err.slotId = slotId;
      throw err;
    }
  }

  // Stale-slot guard: the slot list is generated minutes before the customer
  // taps it, and a page left open can hold windows the generator would no
  // longer offer. Enforce the same self-serve notice window the generator
  // uses (estimate-slot-availability's minimumLeadMinutes default —
  // selfServeNoticeMinutes(), owner ruling 2026-09-23, replacing the old
  // flat 120-minute lead) — a window inside the notice can't be routed and
  // dispatched, so reserving it books a visit no tech can make on time.
  // Spans calendar days (a 24h notice reaches into tomorrow near midnight),
  // unlike the old today-only check. STRICTLY inside: the generator offers
  // starts AT the boundary (startMin >= earliest), so equality must pass
  // here too or a just-fetched boundary slot 409s on the first tap.
  const todayEt = etDateString();
  // A graced offer minted before ET midnight for "tomorrow" is now same-day,
  // and same-day picks never get grace (Codex r3 P2 on #5314): refuse it so
  // the customer refreshes into a grace-0 offer.
  const dateRefusal = slotDateRefusal(date, todayEt, offerArrivalGrace);
  if (dateRefusal) {
    const err = new Error(dateRefusal);
    err.code = 'SLOT_UNAVAILABLE';
    err.slotId = slotId;
    throw err;
  }
  if (violatesSelfServeNotice({ date, startTime: windowStart })) {
    const err = new Error('slot start is inside the booking notice window');
    err.code = 'SLOT_UNAVAILABLE';
    err.slotId = slotId;
    throw err;
  }

  // Server-authoritative slot policy: parseSlotId validates FORMAT only — the
  // date/time/tech in the slotId are client-supplied, so a crafted id could
  // otherwise book 3 AM, any-horizon, or inactive-tech visits. Route-derived
  // find-time slots are legitimately offered at minutes the day-grid generator
  // wouldn't emit, so grid MEMBERSHIP can't be re-checked here; instead
  // enforce the business bounds every legitimate offer satisfies: the 8a–5p
  // working window (end checked in-txn once the duration is known), the offer
  // horizon, and an active technician (checked in-txn). Lunch is deliberately
  // NOT enforced: PREFERRED_WINDOWS skipping noon is a soft display rotation
  // for synthetic ASAP slots only — route-derived slots keep their
  // proven-feasible start, which can fall over lunch.
  const [slotStartHour, slotStartMinute] = String(windowStart).split(':').map(Number);
  const slotStartMinutes = slotStartHour * 60 + slotStartMinute;
  if (slotStartMinutes < SLOT_DAY_START_MINUTES) {
    const err = new Error('slot starts before the working day');
    err.code = 'SLOT_UNAVAILABLE';
    err.slotId = slotId;
    throw err;
  }
  // No offer surface produces slots beyond MAX_SLOT_HORIZON_DAYS (the public
  // route clamps ?windowDays and the AI date search caps maxDaysOut there) —
  // EXCEPT seasonal selections in the winter gap, whose window opens at the
  // next Feb 1 (codex r10 P2: on Nov 1–2 that is 91–92 days out). The widest
  // horizon ANY selection could have needs only today's date
  // (seasonalMaxHorizonDays === the standard 90 while in season), so slots
  // past it still reject PRE-txn with no db work; a date between the
  // standard and seasonal ceilings is noted and adjudicated against the
  // estimate's profile inside the transaction below.
  const outerHorizonDays = typeof estimateSlotAvailability.seasonalMaxHorizonDays === 'function'
    ? estimateSlotAvailability.seasonalMaxHorizonDays()
    : MAX_SLOT_HORIZON_DAYS;
  if (date > etDateString(addETDays(new Date(), outerHorizonDays))) {
    const err = new Error('slot date is beyond the booking horizon');
    err.code = 'SLOT_UNAVAILABLE';
    err.slotId = slotId;
    throw err;
  }
  const beyondStandardHorizon = date > etDateString(addETDays(new Date(), MAX_SLOT_HORIZON_DAYS));

  // Numeric coerce + bound the hold window so we can safely interpolate it
  // into a Postgres INTERVAL string below.
  const holdMins = Math.max(1, Math.min(120, Number(holdMinutes) || DEFAULT_HOLD_MINUTES));

  // Resolve the estimate's coordinates BEFORE the transaction (geocode is a
  // network call — 24h-cached and warm from the slots fetch, but never worth
  // holding the occupancy/row locks for). Stamped onto the hold row below so
  // find-time treats a live hold as a route anchor: without coords a hold is
  // silently zero drive time in the detour math, and a multi-property group's
  // second slot picker can't rank same-day/nearby windows around the first
  // property's fresh hold. Best-effort — a geocode miss books exactly as
  // before.
  let holdCoords = null;
  let holdCoordsAddress = null;
  try {
    const estimateForCoords = await db('estimates').where({ id: estimateId }).first('id', 'customer_id', 'address');
    if (estimateForCoords && typeof estimateSlotAvailability.resolveEstimateCoords === 'function') {
      const coords = await estimateSlotAvailability.resolveEstimateCoords(estimateForCoords);
      if (coords && Number.isFinite(Number(coords.lat)) && Number.isFinite(Number(coords.lng))) {
        holdCoords = { lat: Number(coords.lat), lng: Number(coords.lng) };
        // Snapshot the address these coords describe: the reservation txn
        // re-reads the estimate under lock and must drop the coords if a
        // concurrent revision changed the property (codex #3244 r7).
        holdCoordsAddress = String(estimateForCoords.address || '');
      }
    }
  } catch (geoErr) {
    logger.warn(`[slot-reservation] hold coords resolve skipped for estimate ${estimateId}: ${geoErr.message}`);
  }

  let occupancyChanged = false;
  try {
    let preparedCapacity = null;
    if (useCapacity) {
      const estimateForCapacity = await db('estimates').where({ id: estimateId }).first();
      if (!estimateForCapacity || !holdCoords) throw capacityError('missing_coordinates');
      const profile = await estimateSlotAvailability.resolveCatalogSlotProfile(estimateForCapacity, {
        serviceMode, selectedFrequency, serviceCadences, firstVisitService, durationMinutes,
      });
      // Authenticate the offered tuple before spending the shared traffic budget.
      // The transaction repeats this check against the locked estimate profile.
      // arrivalGrace: echo the token's OWN embedded value (offerArrivalGrace)
      // back into the reconstruction — never a live selfServeArrivalGraceMinutes()
      // read, which could disagree with what was actually signed and fail a
      // legitimate offer closed (owner ruling 2026-09-28, Codex round 2 #5314).
      if (!verifySlotOffer({ surface: 'estimate', scopeId: String(estimateId), date,
        startMinutes: slotStartMinutes, technicianId: techId, durationMinutes: profile.durationMinutes,
        exp: offerExp, policy: CAPACITY_OFFER_POLICY, arrivalGrace: offerArrivalGrace }, offerSig)) throw capacityError('invalid_offer');
      preparedCapacity = await prepareArrivalCapacity({ date, technicianId: techId, excludeEstimateId: estimateId,
        prospective: { ...holdCoords, estimated_duration_minutes: profile.durationMinutes,
          // The offer's own words (estimate-slot-availability.js: label first), so the placed visit
          // plans the same planning-minutes row at reserve as it did in the offer ("Quarterly Pest
          // Control" is recurring; the bare key is not). Several services name no single row.
          service_type: profile.services.map(service => service.label || service.service).join(' '),
          ...(profile.services.length > 1 ? { combined_services: true } : {}),
          is_new_visit: true,
          ...(profile.propertySizing ? { property_sizing: profile.propertySizing } : {}) },
        windowStart, windowEnd: addMinutesToTime(windowStart, profile.durationMinutes), durationMinutes: profile.durationMinutes });
    }

    const reserved = await db.transaction(async (trx) => {
      // RUNG 1 — date-wide occupancy lock, FIRST, before ANY row lock this
      // txn takes (ORDERING CONTRACT, scheduling/occupancy.js — the
      // row-lock rule). The key is the requested slot's date, straight from
      // the slotId — available before any row is read, so nothing forces a
      // read-then-lock detour here. Taking the estimate FOR UPDATE first
      // (the old order) deadlocked against createSelfBooking: that writer
      // holds rung 1 while its insert's source_estimate_id FK takes KEY
      // SHARE on this same estimate row — blocked by our FOR UPDATE —
      // while this txn sat waiting on its rung 1. The hold row inserted
      // below is customer-NULL but findConflictingVisits COUNTS live
      // holds, so this path is a real occupancy writer and owes the date
      // lock regardless.
      await acquireOccupancyLock(trx, date);
      // Fence selected and unassigned membership together in canonical order.
      // Dispatch can move another technician's visit into the unassigned route.
      // Acquire these before estimate/technician rows and the fingerprint check.
      await lockTechDays(trx, [{ techId, date }, ...(useCapacity ? [{ techId: null, date }] : [])]);

      // SELECT … FOR UPDATE on the estimate row serializes concurrent
      // reserves/accepts/declines for this estimate. Without this lock,
      // status/expiry checks could be made against committed state that
      // changes by the time we INSERT below. The `_expired` derived flag
      // does the expiry comparison in Postgres so server clock skew across
      // app instances can't bypass the gate. Safe AFTER rung 1 (row locks
      // never precede it), and rungs 3+4 below are safe after this row
      // lock: same-date rungs are only ever taken while holding rung 1, so
      // no other txn can hold them while we do — they can't block.
      const estimate = await trx('estimates')
        .where({ id: estimateId })
        .select('*', trx.raw('(expires_at IS NOT NULL AND expires_at < NOW()) AS _expired'))
        .forUpdate()
        .first();

      if (!estimate) {
        const err = new Error('estimate not found');
        err.code = 'ESTIMATE_NOT_FOUND';
        throw err;
      }
      // An archived row takes no hold, whatever its source (GATE_PORTAL_PLAN_START pre-push P1): the
      // route refuses one before this transaction, but the plan-start and plan-restart mints archive
      // the quote they replace and release its holds, so a reserve that passed the route and waited on
      // this row lock would re-create a hold no accept can use, tying up the slot until it expires.
      // Checked first, with the same generic not-found as a missing row, as the route does.
      if (estimate.archived_at) {
        const err = new Error('estimate is archived');
        err.code = 'ESTIMATE_NOT_FOUND';
        throw err;
      }
      // The hold's pin, valid only while the LOCKED row still quotes the
      // address the coords were geocoded from (codex #3244 r7) — used by
      // both travel-gap probes and the insert's geo stamp alike, so a slot
      // is never checked against a property the hold will not be stamped
      // with (GH codex #3803 r1 P2).
      const holdPin = holdCoords && holdCoordsAddress === String(estimate.address || '') ? holdCoords : null;
      if (estimate._expired) {
        const err = new Error('estimate expired');
        err.code = 'ESTIMATE_EXPIRED';
        throw err;
      }
      if (['accepted', 'declined', 'expired', 'void'].includes(estimate.status)) {
        const err = new Error(`estimate in terminal state '${estimate.status}'`);
        err.code = 'ESTIMATE_TERMINAL';
        throw err;
      }

      // Revalidated on the LOCKED row (pre-push P1, PR #3304): the route's
      // archive/marker/call-side guards ran before this transaction opened,
      // and an invalidation committing in between would still mint a
      // scheduled-service hold for a quarantined estimate. Scoped to engine
      // drafts; the same generic not-found the route's call-side guard
      // returns, so quarantined tokens stay indistinguishable from missing
      // ones.
      {
        const reservationData = (() => {
          try {
            const d = typeof estimate.estimate_data === 'string'
              ? JSON.parse(estimate.estimate_data) : (estimate.estimate_data || {});
            return d && typeof d === 'object' ? d : null;
          } catch { return null; }
        })();
        const eng = reservationData?.estimatorEngine;
        // The ONE off-customer-surface verdict (linkage marker OR clarify
        // re-price hold) on the LOCKED row, before any hold is minted: a
        // unit reply that stamped the hold after the route's snapshot must
        // not still reserve capacity for a quote the renderer refuses
        // (codex r11 P0 on #3804). Same generic not-found as the
        // quarantine below.
        const { callSideBlockForEstimateData, estimateOffCustomerSurface } = require('../utils/estimate-claim-sql');
        if (estimateOffCustomerSurface(estimate)) {
          const err = new Error('estimate is off the customer surface (linkage marker or re-price hold)');
          err.code = 'ESTIMATE_NOT_FOUND';
          throw err;
        }
        if (eng?.callLogId) {
          // Lock the call row and HOLD it through the reservation commit
          // (codex P1, PR #3304 — generation-rework GH round), mirroring
          // the deposit-confirm and manual-acceptance paths: with only an
          // awaited read, a linkage correction starting after the verdict
          // returned could repoint the call while its estimate
          // invalidation waited on our estimate row lock — the hold would
          // then commit for the just-invalidated estimate and consume real
          // capacity until expiry. Lock order holds: occupancy rung →
          // estimates → call_log; no leads lock is taken in this txn, so
          // no cycle with the processor's leads → call_log writers.
          await trx('call_log').where({ id: eng.callLogId }).forUpdate().first('id');
          const blocked = estimate.archived_at
            || await callSideBlockForEstimateData(trx, reservationData, { estimateStatus: estimate.status });
          if (blocked) {
            const err = new Error('estimate is quarantined by a call-linkage correction');
            err.code = 'ESTIMATE_NOT_FOUND';
            throw err;
          }
        }
        // Moving PR B1: the move behind a new-home estimate, on locked rows.
        const moveRefusal = await moveBookingRefusal(trx, reservationData, date);
        if (moveRefusal) throw moveRefusal;
      }

      // Caller-supplied no-booking revalidation on the LOCKED row, before the profile resolve, any capacity
      // check and the hold insert (see the parameter's comment). The route owns the predicate and the bodies.
      if (typeof revalidateEstimate === 'function') {
        // The selected slot's day rides along: a rule judged on the day the visit would happen (the add-on yearly limits).
        const refusal = await revalidateEstimate(estimate, trx, { date });
        if (refusal) {
          const err = new Error('estimate cannot be self-booked');
          err.code = 'ESTIMATE_NO_BOOKING';
          err.response = refusal;
          throw err;
        }
      }

      const serviceProfile = await estimateSlotAvailability.resolveCatalogSlotProfile(estimate, {
          serviceMode,
          selectedFrequency,
          serviceCadences,
          firstVisitService,
          durationMinutes,
        }, trx);
      const seasonalSelection = assertSeasonalSelectionInSeason(serviceProfile, date, slotId, { startTime: windowStart, enforcePrepLead: true });
      // Deferred horizon adjudication (see the pre-txn note): standard callers
      // keep the 90-day ceiling; a seasonal selection may reach the extended
      // winter-gap horizon its slot list was generated with.
      if (beyondStandardHorizon) {
        const allowedDays = seasonalSelection
          && typeof estimateSlotAvailability.seasonalMaxHorizonDays === 'function'
          ? estimateSlotAvailability.seasonalMaxHorizonDays()
          : MAX_SLOT_HORIZON_DAYS;
        if (date > etDateString(addETDays(new Date(), allowedDays))) {
          const err = new Error('slot date is beyond the booking horizon');
          err.code = 'SLOT_UNAVAILABLE';
          err.slotId = slotId;
          throw err;
        }
      }
      const effectiveDurationMinutes = Number(serviceProfile?.durationMinutes) > 0
        ? Number(serviceProfile.durationMinutes)
        : DEFAULT_DURATION_MINUTES;
      const windowEnd = addMinutesToTime(windowStart, effectiveDurationMinutes);
      await assertNotOutdoorWeatherHeld({
        conn: trx, date, startHHMM: windowStart, endHHMM: windowEnd, durationMinutes: effectiveDurationMinutes,
        technicianId: techId, serviceProfile, errorCode: 'SLOT_UNAVAILABLE', slotId, estimateId,
      });
      // Offer/commit parity (owner ruling 2026-09-23): this appointment's
      // own expected-minutes padding credit, same as find-time/
      // filterCollidingSlots resolved when it was offered.
      const candidateExpectedMinutes = await candidateExpectedMinutesFromProfile(
        trx, serviceProfile, effectiveDurationMinutes,
      );

      if (serviceProfile?.reservationServiceMix) {
        const { capacityUnavailable } = require('./combined-visit-capacity');
        if (!techId) throw capacityUnavailable();
        await require('./technician-capabilities').assertCapabilitiesActive(
          trx, techId, serviceProfile.services.map((service) => ({ service_type: service.service.replace(/_/g, ' ') })), capacityUnavailable,
        );
      }

      // Exact offer-membership proof: the HMAC binds surface, THIS estimate,
      // date, start, technician (null = unassigned), the profile-resolved
      // duration, and the expiry — signed by signCustomerFacingSlots on the
      // very slots getAvailableSlots returned. A token holder can no longer
      // reserve any tuple the generator never offered; a legitimately offered
      // `_unassigned` slot verifies like any other, while an UNSIGNED
      // unassigned id died at the presence gate above. Recheck the locked
      // profile here even after capacity mode authenticated before traffic;
      // the coarse policy checks below stay as defense-in-depth.
      const offerPayload = {
        surface: 'estimate',
        scopeId: String(estimateId),
        date,
        startMinutes: slotStartMinutes,
        technicianId: techId,
        durationMinutes: effectiveDurationMinutes,
        exp: offerExp,
        policy: useCapacity ? CAPACITY_OFFER_POLICY : undefined,
        // The token's own embedded grace (owner ruling 2026-09-28, Codex
        // round 2 #5314) — never a live re-read; see the pre-txn check above.
        arrivalGrace: offerArrivalGrace,
      };
      // GATE_BOOKING_MAKE_ROOM on (hour mode): an offer signed as the page's make-room hour takes the make-room path
      // below; only that signature does, never a normal or hand-made slotId.
      let makeRoomOffer = false;
      if (!verifySlotOffer(offerPayload, offerSig)) {
        // The gate is read here, after the locks were waited on, not before the transaction.
        makeRoomOffer = makeRoomHoldsOn() && verifySlotOffer({ ...offerPayload, policy: MAKE_ROOM_OFFER_POLICY }, offerSig);
        if (!makeRoomOffer) {
          const err = new Error('slot was not offered for this estimate');
          err.code = 'SLOT_UNAVAILABLE';
          err.slotId = slotId;
          throw err;
        }
      }

      // Working-day end: every legitimate offer ends by currentDayEndMinutes()
      // (find-time's dayClose / slotWindowFitsDay — honors a preserved
      // booking_config.day_end override, Codex r1 P2 on #4663; falls back to
      // SLOT_DAY_END_MINUTES/18:00), plus the round-up grace — see
      // ROUND_UP_GRACE_MINUTES. Needs the profile-resolved duration, so it
      // lives in-txn with the signature check rather than with the pre-txn
      // policy guards. Capacity mode's own placementFitsShift only checks
      // the FIXED SHIFT.endMinutes fallback, not a preserved non-18:00
      // override — offer-side parity now runs every customer-facing
      // capacity offer through customerWindowAdmits (currentDayEndMinutes()
      // included), so the commit side needs the same live bound here too,
      // in ADDITION to placementFitsShift's own whole-hour/shift-start
      // checks (Codex r4 P2 on #4663).
      if (useCapacity
        ? (!placementFitsShift(slotStartMinutes, slotStartMinutes + effectiveDurationMinutes)
          || slotStartMinutes + effectiveDurationMinutes > currentDayEndMinutes())
        : slotStartMinutes + effectiveDurationMinutes > currentDayEndMinutes() + ROUND_UP_GRACE_MINUTES) {
        const err = new Error('slot runs past the end of the working day');
        err.code = 'SLOT_UNAVAILABLE';
        err.slotId = slotId;
        throw err;
      }
      const displayServiceLabel = cappedServiceType(serviceProfile?.serviceLabel || estimate.service_interest);
      const notes = notesWithServiceMix(null, serviceProfile, estimate.service_interest);
      if (useCapacity && !holdPin) throw capacityError('address_changed');
      const capacityFit = useCapacity ? await verifyArrivalCapacity(preparedCapacity, {
        conn: trx, windowStart, windowEnd, durationMinutes: effectiveDurationMinutes,
        serviceTypes: serviceProfile.services.map(service => service.label || service.service),
        // The grace that CERTIFIED THIS OFFER (owner ruling 2026-09-28, Codex
        // round 2 P0 on #5314) — the token's own HMAC-verified value, never a
        // live selfServeArrivalGraceMinutes() re-read: the hold is certified
        // ONCE, here, at reserve; commitReservation below never re-applies it.
        arrivalGraceMinutes: offerArrivalGrace,
      }) : null;
      // Rival-hold strict buffer (Codex r4 P1 on #5314) — the helper itself
      // no-ops unless this offer is graced (grace 0 is byte-identical). Runs
      // under the SAME row lock verifyArrivalCapacity just took, so this
      // reads a consistent, already-locked snapshot of the date/tech.
      await refuseGracedOfferOnRivalHoldConflict(trx, {
        useCapacity, offerArrivalGrace, estimateId, date, techId,
        slotStartMinutes, effectiveDurationMinutes, holdPin, candidateExpectedMinutes,
      });
      // Catalog link — see catalogLinkForProfile. Stamped on the HOLD so the
      // graduated visit carries it even if the profile can't be re-resolved
      // at commit; commitReservation backfills it when this returns null.
      // When the engine key resolves a unique catalog row, THAT row's name is
      // the visit label — one source of truth instead of a parallel
      // whitelist; the whitelist handles cadence families whose shared engine
      // key can't resolve a single row, and unmapped keys keep the legacy
      // service_interest fallback.
      const catalogLink = await catalogLinkForProfile(trx, serviceProfile, { validateAllowance: capacityEnabled() });
      const catalogServiceId = catalogLink ? catalogLink.id : null;
      const holdCanonicalLabel = canonicalServiceTypeForProfile(serviceProfile, estimate.service_interest, { serviceMode });
      const serviceType = catalogLink?.name
        ? classifierStableServiceType(bookedLawnName(serviceProfile, catalogLink.name), holdCanonicalLabel)
        : holdCanonicalLabel;

      // Assignable-technician check: find-time only generates slots for
      // assignable technicians (technician-eligibility.js), so a slotId naming
      // a prospective, inactive, office-only, or unknown tech was never offered. A crafted non-uuid techId makes
      // the lookup itself throw (22P02) — treat that the same as unknown
      // (the txn rolls back on the throw below either way).
      if (techId) {
        let activeTech = null;
        try {
          // FOR SHARE on the reserving trx: an offboarding's FOR UPDATE cannot
          // commit between this check and the hold's insert. Date-scoped
          // (tech-out redistribution, GATE_TECH_OUT_REDISTRIBUTE) so a tech
          // marked out on `date` (technician_absences) is refused HERE, at
          // hold time — not just accepted and later caught by the identical
          // commit-time re-check (assertAssignableTechnician with `date`,
          // same as the graduate-hold paths below use).
          // `hours` (GATE_TECH_SHIFT_HOURS): the hold's own block against the technician's shift, the
          // rule the offer was held to (filterCollidingSlots). The office may have changed the hours since.
          activeTech = await assertAssignableTechnician(techId, { conn: trx, date, workDays: true,
            hours: { startMin: slotStartMinutes, endMin: slotStartMinutes + effectiveDurationMinutes } });
        } catch (techErr) {
          if (techErr?.code !== NOT_ASSIGNABLE) {
            logger.warn(`[slot-reservation] technician lookup failed for slot ${slotId}: ${techErr.message}`);
          }
        }
        if (!activeTech) {
          const err = new Error('slot technician is not available');
          err.code = 'SLOT_UNAVAILABLE';
          err.slotId = slotId;
          throw err;
        }
      }

      // The tech-day fence was acquired before all row locks above.
      // Also take the zone+day lock the self-booking writers
      // (availability.confirmBooking, /api/booking/confirm) use — without
      // it, a self-book confirm and an estimate hold for the same window
      // each miss the other's uncommitted row. Fixed order everywhere:
      // date lock first, then tech, then zone.
      let reserveZone = null;
      try {
        // Shared with the slot generator's colliding-slot filter (slot-zone.js)
        // so the offer surface and this reserve gate resolve the SAME zone —
        // a generator/reserve zone mismatch shows customers slots that every
        // tap 409s. Unlinked/public estimates resolve via their free-text
        // address so these reserves take the same zone lock the self-booking
        // writers do instead of falling through to zone:unknown.
        reserveZone = await resolveEstimateZone(trx, estimate);
      } catch (zoneErr) {
        logger.warn(`[slot-reservation] zone resolution failed for estimate ${estimateId}: ${zoneErr.message}`);
      }
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['slot-reserve', `zone:${reserveZone?.id || 'unknown'}:${date}`],
      );

      // Make-room hour: rebuild the chain for this exact hour from current data, under the date and tech-day locks held
      // above (booking-make-room's own rules, plus the sooner rule's drive cap). Any failure is the ordinary
      // slot-taken answer. On success the hold's own overlap probes below skip the chain's moved stops (the proof
      // already judged the new visit against the day with those stops at their new hours).
      let makeRoom = null;
      if (makeRoomOffer) {
        makeRoom = await proveHoldOrRefuse(trx, slotId, {
          estimate, serviceProfile, serviceMix: serviceProfile?.reservationServiceMix || null, estimateZone: reserveZone, coords: holdPin,
          date, windowStart, techId, durationMinutes: effectiveDurationMinutes, candidateExpectedMinutes,
        });
      }

      // GATE_BOOKING_ROUTE_OFFERS: this technician's own booked stops the clock-only probes below leave out, because the
      // whole route was just driven with the new visit in it, under the same locks (no ids when it was not proven).
      const probeSkipIds = makeRoom ? makeRoom.moveIds : (await proveRouteHour(trx, {
        date, windowStart, techId, durationMinutes: effectiveDurationMinutes, point: holdPin, estimateId,
        prospectiveService: reserveProspectiveService(serviceProfile, serviceType),
      })).ids;

      // (service profile / duration / day-end / signature were all resolved
      // and verified ABOVE, right after the estimate row's state checks.)

      // Idempotent self-hold handling: the conflict checks below have no
      // self-exclusion, so this estimate's OWN live hold would 409 the
      // customer's retry (the client re-POSTs /reserve with the same slotId
      // after "go back"). Re-reserving the SAME slot refreshes the existing
      // hold's expiry and returns it — but only after the same committed-
      // visit probe the fresh path runs (see the refresh branch below); a
      // live hold for a DIFFERENT slot is superseded — released inside this
      // txn with the same narrow predicate releaseReservation uses
      // (still-uncommitted rows only), which also removes it from both the
      // tech- and zone-conflict queries below.
      const liveHolds = await trx('scheduled_services')
        .where({ source_estimate_id: estimateId })
        .whereNull('customer_id')
        .whereNotNull('reservation_expires_at')
        .whereRaw('reservation_expires_at > NOW()')
        .forUpdate()
        .select('*');
      const sameSlotHold = (liveHolds || []).find((hold) => dateOnly(hold.scheduled_date) === date
        && String(hold.window_start).slice(0, 5) === String(windowStart).slice(0, 5)
        && (hold.technician_id || null) === (techId || null)
        && Number(hold.estimated_duration_minutes) === effectiveDurationMinutes
        // Reselection under capacity must create a versioned promise even
        // when a legacy hold happened to reserve the same number of minutes.
        && (!capacityEnabled() || hold.reservation_policy_version === 2)
        && require('node:util').isDeepStrictEqual(hold.reservation_service_mix || null,
          serviceProfile?.reservationServiceMix || null));
      if (sameSlotHold) {
        const staleIds = liveHolds.filter((hold) => hold.id !== sameSlotHold.id).map((hold) => hold.id);
        if (staleIds.length) {
          await trx('scheduled_services').whereIn('id', staleIds).del();
        }
        // Committed-visit probe BEFORE the expiry is extended — the same
        // rung-1 date lock the fresh path takes is already held (acquired
        // above, ahead of this branch), so the ordering contract covers
        // this leg too. The call-booking writer commits without blocking on
        // live holds, so a committed visit can occupy this window AFTER the
        // hold was created; refreshing then hands the customer a hold
        // commitReservation is guaranteed to reject — the offer→reserve→409
        // dead-end loop again, merely moved to the accept click.
        // includeHolds:false + excluding the held row itself: committed
        // visits only — hold-vs-hold semantics stay with the narrow checks,
        // and this idempotent retry keeps its designed no-409 behavior when
        // the window is still genuinely free.
        // Capacity mode verifies visits through verifyArrivalCapacity
        // (scheduled_services only) — booked interviews are probed on
        // their own so a hold is never refreshed over one (Codex #4623 r15).
        const refreshClash = useCapacity
          ? await findInterviewConflicts({ db: trx, date, windowStart, windowEnd })
          : await findConflictingVisits({
          db: trx,
          includeInterviews: true,
          date,
          windowStart,
          windowEnd,
          excludeServiceIds: [sameSlotHold.id, ...probeSkipIds],
          includeHolds: false,
          technicianId: hourProbeTechnicianId(techId),
          // Travel gap (GATE_SLOT_TRAVEL_GAP): the same pin the fresh reserve
          // and commitReservation measure with — a refresh that skipped it
          // would hand back a hold the commit is guaranteed to reject. Same
          // expected-minutes credit as the row this hold already carries
          // (owner ruling 2026-09-23).
          // The CURRENT selection's profile is authoritative (Codex r2 P1):
          // a same-slot reselect under another single-service mode still
          // matches sameSlotHold, and the commit check below reads the
          // reselected profile — the stale row's stamp is only the fallback.
          travel: reserveTravelContext({
            holdPin,
            techId,
            serviceProfile,
            fallbackType: sameSlotHold.service_type,
            expectedMinutes: candidateExpectedMinutes
              ?? await candidateExpectedMinutesFromRow(trx, sameSlotHold, effectiveDurationMinutes),
          }),
        });
        // Mode on: this hold's hour may have become another customer's make-room destination while it lapsed.
        const refreshDestinationHit = await destinationHitUnderGate(trx, makeRoom, slotId, { date, techId, windowStart, windowEnd, excludeId: sameSlotHold.id });
        // Owner rule B per truck: another truck may have taken this far-south day while the hold was lapsed.
        const refreshSouthDayTaken = !(await holdKeepsSouthDay(trx, { stamp: sameSlotHold.zone, date, techId }));
        if (refreshClash.length || refreshDestinationHit || refreshSouthDayTaken) {
          // Do NOT refresh a doomed hold — supersede it (same narrow
          // still-uncommitted predicate releaseReservation uses) so the
          // window frees beyond the committed visit's own footprint. The
          // release must SURVIVE while the reserve itself fails, so the 409
          // is thrown after commit via the sentinel below — a plain throw
          // here would roll the delete back and leave the phantom hold
          // occupying route time until expiry.
          await uncommittedHoldQuery(trx, { scheduledServiceId: sameSlotHold.id }).del();
          logger.warn('[slot-reservation] superseded hold over committed visit on same-slot refresh', {
            estimateId,
            slotId,
            scheduledServiceId: sameSlotHold.id,
            conflictIds: refreshClash.map((r) => r.id),
            southDayTaken: refreshSouthDayTaken,
          });
          return { staleHoldSuperseded: true };
        }
        // Restamp the authoritative identity from THIS reselection's profile
        // (Codex r3 P1) — a same-slot reselect under a different
        // single-service mode matches sameSlotHold (same date/start/tech/
        // duration/mix), but until now only the expiry moved, leaving the
        // OLD service_key_snapshot/service_type/service_id on the row.
        // commitReservation itself never reads that stale stamp (it
        // re-resolves from the accept-time serviceProfile), but /extend's
        // candidateExpectedMinutesFromRow has only the row to read — so a
        // refreshed hold's expected-minutes credit (and the padding/gap math
        // built on it) silently used the identity from BEFORE the reselect.
        // catalogLink/catalogServiceId/serviceType were resolved above from
        // the SAME serviceProfile the fresh-create path below stamps a new
        // row with — reused here, not re-queried.
        requireMakeRoomStillOn(makeRoom, slotId);
        const [refreshed] = await trx('scheduled_services')
          .where({ id: sameSlotHold.id })
          .update({
            reservation_expires_at: trx.raw(
              'GREATEST(reservation_expires_at, LEAST(NOW() + make_interval(mins => ?), created_at + make_interval(mins => ?)))',
              [holdMins, MAX_HOLD_MINUTES],
            ),
            service_id: catalogServiceId,
            service_key_snapshot: catalogLink?.service_key || null,
            service_type: serviceType,
            // A make-room hold's chain is the one just proven; a hold that no longer needs one drops it.
            ...(makeRoom || sameSlotHold.make_room_moves ? { make_room_moves: makeRoom ? makeRoom.payload : null } : {}),
          })
          .returning(['id', 'reservation_expires_at']);
        const refreshedExpiresAt = refreshed?.reservation_expires_at || null;
        if (capacityFit) await persistArrivalOrder(trx, capacityFit, sameSlotHold.id);
        logger.info('[slot-reservation] refreshed existing hold', {
          estimateId,
          slotId,
          scheduledServiceId: sameSlotHold.id,
          expiresAt: refreshedExpiresAt instanceof Date ? refreshedExpiresAt.toISOString() : refreshedExpiresAt,
        });
        return { scheduledServiceId: refreshed?.id || sameSlotHold.id, expiresAt: refreshedExpiresAt };
      }
      // Last customer start 16:00 (GATE_CUSTOMER_LAST_START_16, owner ruling
      // 2026-10-09): a NEW hold on a 17:00 offer signed before the gate
      // flipped is refused, like the offer side. Checked only here, after
      // the same-slot lookup above: a hold the customer already has on that
      // time is honored (the page re-POSTs /reserve to recover it, and
      // acceptance commits it). Refused before the estimate's other holds
      // are dropped. No-op while unset.
      if (pastCustomerLastStart(slotStartMinutes)) {
        const err = new Error('slot starts after the last customer start');
        err.code = 'SLOT_UNAVAILABLE';
        err.slotId = slotId;
        throw err;
      }
      // Owner rule B per truck (zone-day-funnel.js truckMayTakeDate): a new hold never sends a second truck south on a
      // day another truck already drives there, in the zone it stamps. Two offers for two trucks on one new far-south day
      // are serialized by the date lock taken first, so the second reads the first one's hold. Read BEFORE the
      // estimate's other holds are dropped, as the list read the day: a customer changing the hour keeps the truck's
      // day that the hold being replaced holds (pre-push P1 on 69000b1ef3: read after the delete, a day two trucks
      // drive refused every other hour the list offered that truck).
      if (!(await require('./scheduling/zone-day-funnel').truckMayTakeDate(trx, { estimateZone: reserveZone, date, technicianId: techId }))) {
        throw slotTaken(slotId);
      }
      if ((liveHolds || []).length) {
        await trx('scheduled_services').whereIn('id', liveHolds.map((hold) => hold.id)).del();
      }

      // Conflict check + insert in the same txn so a concurrent reserve that
      // overlaps this tech/date window can't slip past us. Expired, unclaimed
      // reservations are harmless cruft — releaseExpiredReservations()
      // reclaims them, and the new reservation can overlap safely. Use
      // NOW() server-side instead of a JS-side `new Date()` to keep the
      // inequality consistent with the timestamp the INSERT will set.
      const conflict = useCapacity ? null : await require('./visit-hold').excludeHeld(trx('scheduled_services')
        .where({ scheduled_date: date })
        .modify((q) => { if (techId) q.where('technician_id', techId); })
        .whereNotIn('status', NOT_A_ROUTE_STOP_STATUSES), 'scheduled_services')
        .andWhere(bookedVisitOrLiveHold)
        .modify((q) => { if (probeSkipIds.length) q.whereNotIn('id', probeSkipIds); })
        .modify((q) => applyWindowOverlapFilter(q, windowStart, windowEnd))
        .first('id');

      if (conflict) {
        throw slotTaken(slotId);
      }

      // Zone-capacity check: the tech-scoped conflict above misses
      // unassigned self-bookings (technician_id NULL) that occupy the
      // same zone/time — availability treats the zone as one capacity
      // pool, so an estimate hold must not stack on top of one.
      if (reserveZone && !useCapacity) {
        const zoneSlug = zoneSlugOf(reserveZone);
        const zoneCities = reserveZone.cities || [];
        const zoneConflict = await require('./visit-hold').excludeHeld(trx('scheduled_services')
          .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
          .where('scheduled_services.scheduled_date', date)
          .whereNull('scheduled_services.technician_id')
          .whereNotIn('scheduled_services.status', NOT_A_ROUTE_STOP_STATUSES), 'scheduled_services')
          .where(bookedVisitOrLiveHold)
          .modify((q) => { if (makeRoom) q.whereNotIn('scheduled_services.id', makeRoom.moveIds); })
          .where((q) => {
            if (zoneSlug) q.orWhere('scheduled_services.zone', zoneSlug);
            if (zoneCities.length) {
              // Case-insensitive: customer rows carry free-text city casing
              // ("BRADENTON", "lakewood ranch") — the estimate generator
              // lowercases both sides, so an exact-case IN here would let a
              // conflicting row slip past the zone-capacity check.
              const lowered = zoneCities.map((city) => String(city || '').toLowerCase());
              q.orWhereRaw(
                `LOWER(customers.city) IN (${lowered.map(() => '?').join(', ')})`,
                lowered,
              );
            }
          })
          .modify((q) => applyWindowOverlapFilter(q, windowStart, windowEnd))
          .first('scheduled_services.id');
        if (zoneConflict) {
          throw slotTaken(slotId);
        }
      }

      // Tech-blind occupancy backstop (ORDERING CONTRACT: every rung-1
      // holder runs the global predicate under the date lock before
      // committing). The two checks above stay as fast paths but are
      // NARROW: the first sees only THIS slot's tech, the second only
      // technician-NULL rows in a RESOLVED zone — a committed visit for a
      // different tech, or any visit at all when zone resolution failed,
      // matches neither, and a hold created over a committed visit is a
      // guaranteed dead end (the graduation 409s and the customer loops on
      // offer->reserve->409). includeHolds:false on purpose: COMMITTED
      // visits only. Hold-vs-hold coexistence stays governed by the
      // tech/zone checks above — of two live holds those checks permit,
      // whichever GRADUATES second is stopped by commitReservation's own
      // probe. This estimate's stale holds were refreshed or deleted
      // above, inside this txn, so no self-exclusion is needed.
      // Capacity mode: the visit check is verifyArrivalCapacity's, but a
      // booked interview is not a scheduled_services row — probe it here
      // regardless (Codex #4623 r15 P1).
      const committedClash = useCapacity
        ? await findInterviewConflicts({ db: trx, date, windowStart, windowEnd })
        : await findConflictingVisits({
        db: trx,
        includeInterviews: true,
        date,
        windowStart,
        windowEnd,
        includeHolds: false,
        technicianId: hourProbeTechnicianId(techId),
        ...(probeSkipIds.length ? { excludeServiceIds: probeSkipIds } : {}),
        // Travel gap (GATE_SLOT_TRAVEL_GAP): the hold's own pin, resolved
        // above; null → buffer-only, never a skipped check. Same
        // expected-minutes credit and prospective service identity
        // find-time/filterCollidingSlots/routeCheckedPool used when offered.
        travel: reserveTravelContext({
          holdPin,
          techId,
          serviceProfile,
          fallbackType: serviceType,
          expectedMinutes: candidateExpectedMinutes,
        }),
      });
      if (committedClash.length) {
        throw slotTaken(slotId);
      }
      // Mode on: another customer's live make-room hold keeps its moved stops' destinations (see the helper).
      // The gate is read again here, right before the hold row is written.
      if (await destinationHitUnderGate(trx, makeRoom, slotId, { date, techId, windowStart, windowEnd })) {
        throw slotTaken(slotId);
      }

      // service_type stays canonical for protocol/default lookups; notes
      // carry the full accepted service mix for dispatch and tech execution.
      // No customer-comms rung here (occupancy.js rung 6): this insert is a
      // customer_id-NULL hold, invisible to the merge-undo's winner-scoped
      // probes; graduation onto a customer happens in commitReservation's
      // caller, which locks.
      // Visit groups: deliberately NOT stamped — a customer_id-less slot
      // HOLD is not a customer stop; graduation goes through the
      // estimate converter, which stamps.
      // Self-serve notice window re-read under the occupancy/tech/zone
      // locks (Codex r1 P2): the entry check ran before coordinate
      // resolution, capacity preparation and the lock waits — a start that
      // crossed the cutoff meanwhile would otherwise become a live hold that
      // commitReservation is guaranteed to reject.
      if (violatesSelfServeNotice({ date, startTime: windowStart })) {
        const err = new Error('slot start is inside the booking notice window');
        err.code = 'SLOT_UNAVAILABLE';
        err.slotId = slotId;
        throw err;
      }
      const [row] = await trx('scheduled_services').insert({
        customer_id: null,
        technician_id: techId,
        scheduled_date: date,
        window_start: windowStart,
        window_end: windowEnd,
        service_type: serviceType,
        status: 'pending',
        source_estimate_id: estimateId,
        // DB-side expiry timestamp. holdMins is clamped above; safe to
        // splice into the INTERVAL string.
        reservation_expires_at: trx.raw(`NOW() + INTERVAL '${holdMins} minutes'`),
        payment_method_preference: null,
        estimated_duration_minutes: effectiveDurationMinutes,
        ...(useCapacity ? { reservation_policy_version: 2 } : {}),
        ...(serviceProfile?.reservationServiceMix
          ? { reservation_service_mix: serviceProfile.reservationServiceMix } : {}),
        // The make-room hold's chain (GATE_BOOKING_MAKE_ROOM on). Nothing moves from it yet.
        ...(makeRoom ? { make_room_moves: makeRoom.payload } : {}),
        notes,
        ...(catalogServiceId ? { service_id: catalogServiceId } : {}),
        // Durable identity evidence: the completion resolver checks
        // service_key_snapshot right after service_id, so the stamp
        // survives even a later admin repoint of the catalog row.
        ...(catalogLink?.service_key ? { service_key_snapshot: catalogLink.service_key } : {}),
        // Geo stamp (best-effort): coords make the hold a real route anchor
        // for find-time's detour math; the zone slug lets the zone-capacity
        // conflict check see holds directly instead of via the (absent)
        // customer city. Both were previously never written on holds.
        // Coords only when the locked row still quotes the address they were
        // geocoded from — a concurrent revision that moved the property must
        // not anchor routing at the old location (codex #3244 r7). Address
        // drift drops the geo stamp; the hold books exactly as before.
        ...(holdPin ? { lat: holdPin.lat, lng: holdPin.lng } : {}),
        ...(zoneSlugOf(reserveZone) ? { zone: zoneSlugOf(reserveZone) } : {}),
        // One-time accepts are a single visit — pin is_recurring=false so
        // dispatch job-classification and recurring-only sweeps never treat
        // them as a series. Recurring reserves are left to the column default
        // (false) + the converter/seeder, which flips the parent to recurring.
        ...(serviceMode === 'one_time' ? { is_recurring: false } : {}),
        // track_state uses its DB default ('scheduled'). track_view_token
        // stays null — reservation rows aren't yet customer-linked, so
        // there's nothing to track. commitReservation can mint a token
        // later if needed; Phase 1 track backfill only covered rows at
        // migration time.
      }).returning(['id', 'reservation_expires_at']);

      const scheduledServiceId = row.id || row;
      if (capacityFit) await persistArrivalOrder(trx, capacityFit, scheduledServiceId);
      const expiresAt = row.reservation_expires_at || null;
      logger.info('[slot-reservation] reserved', {
        estimateId, slotId, scheduledServiceId,
        serviceType,
        displayServiceLabel,
        durationMinutes: effectiveDurationMinutes,
        expiresAt: expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt,
      });

      return { scheduledServiceId, expiresAt };
    });
    occupancyChanged = true;
    if (reserved && reserved.staleHoldSuperseded) {
      // Post-commit throw so the supersede above sticks (the finally still
      // invalidates the availability cache). Same error shape as the
      // fresh-reserve conflict path: the client re-fetches availability,
      // which now excludes the occupied window.
      const err = new Error('slot no longer available');
      err.code = 'SLOT_UNAVAILABLE';
      err.slotId = slotId;
      throw err;
    }
    return reserved;
  } finally {
    // Only flush all estimates when this call actually committed an occupancy
    // change; on rolled-back/pre-transaction failures, invalidate only this
    // estimate so unrelated customers' cached offers stay warm.
    invalidateSlotAvailabilityCache(estimateId, { all: occupancyChanged });
  }
}

/**
 * Commit a reservation. Sets customer_id + payment_method_preference,
 * optionally stamps estimated_price, and clears reservation_expires_at.
 * Intended to run inside the accept
 * handler's existing transaction — pass trx explicitly when doing so.
 *
 * When the caller's transaction pre-acquired this hold's rung-1 date lock at
 * its own start (the estimate-accept txn does — see the ORDERING CONTRACT in
 * scheduling/occupancy.js), it passes the key it locked as `preLockedDate`.
 * The unlocked pre-read below is then RE-CHECKED against it: a hold that
 * moved dates in between fails into RESERVATION_EXPIRED instead of this
 * function acquiring the new date's key mid-txn (an unsorted second date
 * key — the exact inversion shape the contract bans). When the dates match,
 * the acquisition below is a reentrant no-op (pg advisory xact locks are
 * re-acquirable by the owning transaction).
 *
 * opts: { scheduledServiceId, customerId, paymentMethodPreference?, estimatedPrice?, preLockedDate?, preLockedTechId?, preparedCapacity?, trx? }
 * returns: updated scheduled_services row
 */
async function commitReservation({
  scheduledServiceId,
  customerId,
  paymentMethodPreference,
  estimatedPrice,
  estimate = null,
  serviceMode = 'recurring',
  selectedFrequency = '',
  serviceCadences = null,
  firstVisitService,
  durationMinutes,
  preLockedDate = null,
  preLockedTechId = null,
  preparedCapacity = null,
  trx,
}) {
  // One booking_config read (lunch interval + day-end override, 60s TTL) for
  // every synchronous lunch/day-end check below — see
  // scheduling/customer-windows.js (Codex r1 P2s on #4663). A cache miss
  // reads through the CALLER's trx when one is supplied (estimate
  // acceptance, one-tap purchase both call in with an active transaction
  // already holding scheduling locks) rather than checking out a second
  // pooled connection while that one sits held (push-audit P1 on #4663).
  await refreshCustomerBookingWindowConfig(trx || db);
  requireKnownBookingWindowConfig();
  if (!trx && !preparedCapacity) preparedCapacity = await prepareReservationCommit(scheduledServiceId, {
    estimate, serviceMode, selectedFrequency, serviceCadences, firstVisitService, durationMinutes,
  });
  // Set by the standalone path's run() when a make-room accept moved stops: the after-commit steps follow its transaction.
  let standaloneMakeRoom = null;
  // Body is shared between the "caller already has a txn" path (use it) and
  // the "no caller txn" path (open our own). Either way the SELECT runs
  // FOR UPDATE so a concurrent commit/release/expiry-cleanup can't race
  // with us, and the expiry comparison runs in Postgres (NOW()) so server
  // clock skew can't let an expired reservation slip through.
  const run = async (client) => {
    // RUNG 1 — date-wide occupancy lock, FIRST (see the ORDERING CONTRACT in
    // scheduling/occupancy.js). Committing a hold is a real occupancy write:
    // it graduates the row to a live booking and can WIDEN window_end, since
    // the commit-time duration is resolved from the accepted service profile
    // and may exceed the held one. The conflict check below is tech-scoped
    // ONLY when the row carries a technician — an unassigned hold makes it
    // date-wide/tech-blind outright. Capacity commits additionally take the
    // tech-day fence before row locks to serialize route-order rewrites
    // against manual and nightly reorders.
    //
    // Taken BEFORE the FOR UPDATE row lock on purpose: a writer already
    // holding the date lock may need this row, so grabbing the row first and
    // then waiting on the date lock would invert the order. scheduled_date is
    // read without a lock to key it; if the row moved dates in between, the
    // date lock we hold is the wrong one — fail into the same
    // RESERVATION_EXPIRED recovery the accept flow already handles (the
    // customer re-picks a time) rather than taking a second date lock and
    // opening a two-key inversion.
    //
    // When handed the estimate-accept transaction, that txn ALREADY holds
    // this key: it pre-acquires rung 1 as its first statements — before its
    // estimates UPDATE / customers insert take row locks — and passes the
    // locked key down as preLockedDate (checked against the pre-read below).
    // The whole row, not a column list: the early catalog lock below keys on
    // reservation_policy_version for a persisted version-2 hold after the
    // gate is turned off (codex #4369 r4 P1), and naming that column breaks
    // the golden-master schemas that predate the capacity columns (CI's
    // combined PG suite) — `select *` reads undefined there, exactly like the
    // FOR UPDATE reload below, and the early lock then follows the gate alone.
    const preRow = await client('scheduled_services')
      .where({ id: scheduledServiceId })
      .first();
    if (!preRow) {
      const err = new Error('reservation not found');
      err.code = 'RESERVATION_NOT_FOUND';
      throw err;
    }
    const lockedDate = dateOnly(preRow.scheduled_date);
    // Caller pre-locked rung 1 (the accept txn, at its start, before its
    // estimate/customer row locks): if the hold moved dates between the
    // caller's unlocked read and now, the caller holds the WRONG key —
    // and acquiring the moved-to date's key here, mid-txn and unsorted,
    // would open the two-key inversion the contract's read→lock→re-check
    // pattern exists to prevent. Fail into the same RESERVATION_EXPIRED
    // recovery the accept flow already handles (the customer re-picks a
    // time) WITHOUT taking any lock.
    if (preLockedDate && (lockedDate !== dateOnly(preLockedDate)
      || (preparedCapacity && (preRow.technician_id || null) !== preLockedTechId))) {
      const err = new Error('reservation moved off the pre-locked date');
      err.code = 'RESERVATION_EXPIRED';
      throw err;
    }
    if (preparedCapacity && (preparedCapacity.options.date !== lockedDate
      || (preparedCapacity.options.technicianId || null) !== (preRow.technician_id || null))) throw capacityError();
    // Reentrant no-op when the caller pre-locked this same key; kept
    // unconditional so the standalone path still takes rung 1 first.
    if (lockedDate) await acquireOccupancyLock(client, lockedDate);
    // The public accept/one-tap caller already acquired both day fences
    // before its own row locks. Standalone commits acquire it here.
    if (preparedCapacity) await lockTechDays(client, [{ techId: preRow.technician_id, date: lockedDate },
      { techId: null, date: lockedDate }]);
    // A make-room hold (hour mode) takes the tech-day locks here too (lockMakeRoomTechDays).
    else await lockMakeRoomTechDays(client, preRow, lockedDate);
    // Catalog SHARE lock BEFORE this row's FOR UPDATE (codex #4369 r3 P1):
    // catalog migrations lock `services` first and then update
    // scheduled_services rows (20260902000010), so reaching the catalog
    // lock only later, through the commit-time profile resolution, would
    // ABBA-deadlock against one that targets this visit. Same condition
    // the resolver uses to lock at all; re-issued there as a no-op.
    if (capacityEnabled() || preRow.reservation_policy_version === 2) {
      // Same error contract as the resolver's savepoint: a lock_timeout
      // behind a catalog write or migration is a recoverable
      // catalog_unavailable (409 slot recovery), never a raw 55P03 that the
      // accept route would surface as a 500 (pre-push codex P1).
      try {
        await require('./scheduling/catalog-lock').lockCatalogIdentity(client);
      } catch (err) {
        throw Object.assign(capacityError('catalog_unavailable'), { cause: err });
      }
    }

    // Canonical order with the scheduled-invoice writers (PR #3476 r21
    // P1): the shared advisory mint lock comes BEFORE this row FOR
    // UPDATE — a public accept graduates this row and then mints its
    // acceptance invoice in the same transaction, where create() takes
    // the advisory lock; row-first here would ABBA-deadlock against
    // advisory-first invoice writers. Re-acquisition later is a no-op.
    {
      const { acquireScheduledInvoiceMintLock } = require('./scheduled-invoice-mint');
      await acquireScheduledInvoiceMintLock(client, scheduledServiceId);
    }

    // Commit-time grace window (2026-09-11 incident): a hold expired by LESS
    // than commitGraceMinutes() still graduates — every conflict re-check
    // below still runs, so an in-grace commit can't double-book. Read the
    // grace fresh (call-time, not a cached module constant) so an env change
    // takes effect on the next commit. `_expired` gates the throw; the
    // seconds-ago figure (computed even when the row is NOT past grace) lets
    // the log below say whether this commit actually landed inside the
    // window.
    const grace = commitGraceMinutes();
    const row = await client('scheduled_services')
      .where({ id: scheduledServiceId })
      .select(
        '*',
        client.raw(
          '(reservation_expires_at IS NOT NULL AND reservation_expires_at < NOW() - make_interval(mins => ?)) AS _expired',
          [grace],
        ),
        client.raw("EXTRACT(EPOCH FROM (NOW() - reservation_expires_at))::int AS _expired_seconds_ago"),
        // A BOOLEAN for the two decisions that must not round (codex r6 P2):
        // `_expired_seconds_ago::int` truncates a sub-second lapse to 0, so a
        // hold every reserve-side predicate already treats as expired looked
        // punctual here — skipping the newer-hold guard and probing with
        // includeHolds:false, which is exactly how a stale hold could
        // graduate over its replacement. The seconds figure stays, for the
        // log line only.
        client.raw('(reservation_expires_at IS NOT NULL AND reservation_expires_at <= NOW()) AS _lapsed'),
      )
      .forUpdate()
      .first();
    if (!row) {
      const err = new Error('reservation not found');
      err.code = 'RESERVATION_NOT_FOUND';
      throw err;
    }
    if (dateOnly(row.scheduled_date) !== lockedDate
      || (preparedCapacity && (row.technician_id || null) !== (preRow.technician_id || null))) {
      const err = new Error('reservation moved to another date');
      err.code = 'RESERVATION_EXPIRED';
      throw err;
    }
    if (!row.reservation_expires_at) {
      // Already committed. Idempotent — return the existing row rather
      // than throw; a double-click on accept shouldn't fail.
      return row;
    }
    // A make-room hold refreshed or re-assigned since the pre-read: same recoverable code as the capacity technician check.
    requireMakeRoomUnchanged(row, preRow, preparedCapacity);
    if (row._expired) {
      const err = new Error('reservation expired');
      err.code = 'RESERVATION_EXPIRED';
      throw err;
    }
    // Self-serve notice window (owner ruling 2026-09-23): a hold reserved
    // just outside the window can cross the boundary during checkout. The
    // LOCKED hold's own start is re-checked here — after the
    // already-committed replay above (an accepted visit is never un-accepted
    // by this rule) — so what the generator would no longer offer cannot be
    // graduated either. Same recoverable code the other slot-side rejects use.
    if (visitInsideNoticeWindow(row)) {
      const err = new Error('slot start is inside the booking notice window');
      err.code = 'SLOT_UNAVAILABLE';
      throw err;
    }
    // Moving PR B1: a new-home estimate's hold graduates only while its move
    // still stands behind it and the move-in date has not moved past it (the
    // date refusal is the recoverable code: the customer picks another time).
    if (row.source_estimate_id) {
      const holdEstimate = estimate && String(estimate.id) === String(row.source_estimate_id)
        ? estimate
        : await client('estimates').where({ id: row.source_estimate_id }).first('id', 'estimate_data');
      const raw = holdEstimate && holdEstimate.estimate_data;
      let holdData = raw && typeof raw === 'object' ? raw : null;
      if (typeof raw === 'string') {
        try { holdData = JSON.parse(raw); } catch { holdData = null; }
      }
      const moveRefusal = await moveBookingRefusal(client, holdData, dateOnly(row.scheduled_date));
      if (moveRefusal) throw moveRefusal;
    }
    // Graduating inside the grace window: reservation_expires_at itself has
    // passed (the row would have 409ed before this PR), but not by enough to
    // trip `_expired` above. Visible in prod logs so the grace's real-world
    // hit rate is observable.
    if (Number(row._expired_seconds_ago) > 0) {
      logger.info('[slot-reservation] graduated hold inside commit grace', {
        scheduledServiceId,
        expiredSecondsAgo: row._expired_seconds_ago,
      });
    }
    // The newer selection wins (codex r5 P2, same rule extendReservation
    // applies): if this hold lapsed and the customer re-picked in another tab,
    // reserveSlot minted a second live row — it ignores expired ones — and
    // the window-scoped probes below cannot see a NON-overlapping rival on
    // another date or time. Graduating this one would book the older time
    // while the customer's newer hold sat live beside it.
    if (row._lapsed && row.source_estimate_id) {
      const rivalLiveHold = await client('scheduled_services')
        .where({ source_estimate_id: row.source_estimate_id })
        .whereNot({ id: scheduledServiceId })
        .whereNull('customer_id')
        .whereNotNull('reservation_expires_at')
        .andWhereRaw('reservation_expires_at > NOW()')
        .first('id');
      if (rivalLiveHold) {
        const err = new Error('reservation expired');
        err.code = 'RESERVATION_EXPIRED';
        throw err;
      }
    }

    // Owner rule B per truck (holdKeepsSouthDay), on every accept: another truck may have taken this hold's far-south
    // day while it was lapsed. Same slot-unavailable recovery as the technician check below (the customer re-picks).
    if (!(await holdKeepsSouthDay(client, { stamp: row.zone, date: lockedDate, techId: row.technician_id }))) {
      throw slotTaken(`${lockedDate}_${String(row.window_start).slice(0, 5).replace(':', '-')}_${row.technician_id}`);
    }

    // Technician eligibility re-check at COMMIT (FOR SHARE on this txn): the
    // office may have offboarded or de-listed the held tech between the
    // customer's reserve and their accept. Same slot-unavailable recovery the
    // accept flow already handles (customer re-picks a time).
    if (row.technician_id) {
      try {
        await assertAssignableTechnician(row.technician_id, { conn: client, date: dateOnly(row.scheduled_date), workDays: true });
      } catch (eligErr) {
        if (eligErr.code !== NOT_ASSIGNABLE) throw eligErr;
        const err = new Error('slot technician is not available');
        err.code = 'SLOT_UNAVAILABLE';
        err.slotId = `${dateOnly(row.scheduled_date)}_${String(row.window_start).slice(0, 5).replace(':', '-')}_${row.technician_id}`;
        throw err;
      }
    }

    // Owner blackout re-check at COMMIT: the admin may have blacked the day
    // out between the customer's reserve and their accept — the hold must
    // not graduate onto a day off. Same expired-reservation recovery path
    // the accept flow already handles (customer re-picks a time).
    {
      const { isBlackoutDate } = require('./scheduling/blackout-dates');
      // Same transaction-scoped read as the extend path (codex r11 P2).
      if (await isBlackoutDate(row.scheduled_date, client)) {
        const err = new Error('that day is no longer available');
        err.code = 'RESERVATION_EXPIRED';
        throw err;
      }
    }

    const lockedHeldService = !require('./combined-visit-capacity').capacityFromReservation(row)
      ? heldFirstVisitServiceForRow(row)
      : '';
    if (firstVisitService && lockedHeldService && lockedHeldService !== String(firstVisitService).trim().toLowerCase()) {
      const err = new Error('reservation service changed');
      err.code = 'RESERVATION_EXPIRED';
      throw err;
    }
    const serviceProfile = await resolveReservationServiceProfile(client, row, {
      estimate,
      serviceMode,
      selectedFrequency,
      serviceCadences,
      firstVisitService,
      durationMinutes,
      preserveCombinedCapacity: !!require('./combined-visit-capacity').capacityFromReservation(row),
    });
    const effectiveDurationMinutes = Number(serviceProfile?.durationMinutes) > 0
      ? Number(serviceProfile.durationMinutes)
      : null;
    const heldCapacity = require('./combined-visit-capacity').capacityFromReservation(row);
    const useCapacity = row.reservation_policy_version === 2 || (capacityEnabled() && heldCapacity?.version !== 1);
    if (serviceProfile?.reservationServiceMix) {
      const { capacityUnavailable } = require('./combined-visit-capacity');
      if (!row.technician_id) throw capacityUnavailable();
      await require('./technician-capabilities').assertCapabilitiesActive(
        client, row.technician_id, serviceProfile.services.map((service) => ({ service_type: service.service.replace(/_/g, ' ') })), capacityUnavailable,
      );
    }
    const scheduledDate = dateOnly(row.scheduled_date);
    const windowStart = row.window_start;
    assertSeasonalSelectionInSeason(serviceProfile, scheduledDate, null, { startTime: windowStart, enforcePrepLead: true, now: createdAtOrNow(row) });
    const windowEnd = effectiveDurationMinutes && scheduledDate && windowStart
      ? addMinutesToTime(windowStart, effectiveDurationMinutes)
      : null;
    await assertCommittedSlotNotWeatherHeld(client, {
      row, scheduledDate, windowStart, windowEnd, effectiveDurationMinutes, serviceProfile,
    });

    // No ROUND_UP_GRACE_MINUTES here (unlike reserveSlot's own initial guard,
    // which compensates for classifySlot's offer-side hour rounding): this is
    // the FINAL resolved window at accept, after the service profile may have
    // lengthened the hold's duration (e.g. 60->90 min on a 17:00 hold). Grace
    // here would let that longer window commit past the real close — a 17:00
    // hold re-resolving to 90 min would pass a +59 check (ends 18:30, bound
    // 18:59) even though the actual close is 18:00. Compare the exact bound.
    // Runs in BOTH capacity modes (Codex r4 P2 on #4663): capacity mode's own
    // verifyArrivalCapacity/placementFitsShift check just below only bounds
    // against the FIXED SHIFT.endMinutes fallback, not a preserved non-18:00
    // booking_config.day_end override, so it alone is not enough once the
    // offer side (customerWindowAdmits) can narrow to that live bound.
    // Codex r2 P2, r4 P2 on #4663.
    if (serviceProfile?.reservationServiceMix
      && require('./scheduling/window-rules').parseHHMM(windowStart) + effectiveDurationMinutes > currentDayEndMinutes()) {
      throw require('./combined-visit-capacity').capacityUnavailable();
    }
    // Day-end bound on the FINAL resolved window, for the non-combined-visit
    // hold the check above doesn't cover: an estimate hold's accepted
    // service profile can lengthen between reserve and accept (e.g. 60->90
    // min on a 17:00 hold) without ever going through reserveSlot's own
    // day-end guard again, and reservationServiceMix is what scoped the
    // check above — nothing enforced this bound for the ordinary
    // single-service case. Runs in BOTH capacity modes for the same reason
    // as the mix check above. No ROUND_UP_GRACE_MINUTES for the same reason
    // too. Codex r1 P2, r2 P2, r4 P2 on #4663.
    if (!serviceProfile?.reservationServiceMix && windowStart && effectiveDurationMinutes
      && require('./scheduling/window-rules').parseHHMM(windowStart) + effectiveDurationMinutes > currentDayEndMinutes()) {
      const err = new Error('slot runs past the end of the working day');
      err.code = 'SLOT_UNAVAILABLE';
      err.slotId = `${scheduledDate}_${String(windowStart).slice(0, 5).replace(':', '-')}_${row.technician_id}`;
      throw err;
    }
    // The technician's shift (GATE_TECH_SHIFT_HOURS) on the FINAL block (rowBlockMinutes: the length resolved
    // above, else the hold's stored end or length, as the occupancy probes below read it): the office may
    // have changed the hours since the reserve, or the profile lengthened the job past the shift end.
    // Same recovery as the technician re-check above (the customer re-picks a time).
    const { rowBlockMinutes } = require('./scheduling/window-rules');
    if (await shiftExcluding(client, row.technician_id, scheduledDate, rowBlockMinutes(row, effectiveDurationMinutes))) {
      const err = new Error('slot technician is not available');
      err.code = 'SLOT_UNAVAILABLE';
      err.slotId = `${scheduledDate}_${String(windowStart).slice(0, 5).replace(':', '-')}_${row.technician_id}`;
      throw err;
    }
    // GRACE-EXEMPT: no arrivalGraceMinutes here (owner ruling 2026-09-28,
    // Codex round 2 P0 on #5314): a hold is certified ONCE, at reserveSlot — re-applying a
    // freshly re-read grace here would let a since-LOWERED
    // SELF_SERVE_ARRIVAL_GRACE_MINUTES fail a hold that was already validly
    // reserved (a hold reserved at grace 90 with an 80-minute delay must not
    // fail acceptance because the setting later dropped to 30). This keeps
    // the existing 120-minute arrival promise as verifyArrivalCapacity's
    // only bound here, exactly as it is on origin/main.
    const capacityFit = useCapacity ? await verifyArrivalCapacity(preparedCapacity, {
      conn: client, windowStart, windowEnd, durationMinutes: effectiveDurationMinutes,
      serviceTypes: serviceProfile?.services.map(service => service.label || service.service),
    }) : null;

    // GATE_BOOKING_MAKE_ROOM: a make-room hold moves its chain now, so the probes below see the stops at their new hours.
    const makeRoomWritten = await moveMakeRoomStops(client, { row, estimate, serviceProfile, effectiveDurationMinutes, scheduledDate, useCapacity });

    // GATE_BOOKING_ROUTE_OFFERS: the reserve's own route proof again, under this transaction's locks (reserveSlot).
    const heldBlock = rowBlockMinutes(row, effectiveDurationMinutes);
    const routeProof = await proveHeldHour(client, { row, estimate, serviceProfile, underCapacity: useCapacity, date: scheduledDate, windowStart, durationMinutes: heldBlock.endMin - heldBlock.startMin });

    if (windowEnd && !useCapacity) {
      const conflict = await require('./visit-hold').excludeHeld(client('scheduled_services')
        .where({ scheduled_date: scheduledDate })
        .modify((q) => { if (row.technician_id) q.where('technician_id', row.technician_id); })
        .whereNot('id', scheduledServiceId)
        .whereNotIn('id', routeProof.ids)
        .whereNotIn('status', NOT_A_ROUTE_STOP_STATUSES), 'scheduled_services')
        .andWhere((q) => {
          q.whereNull('reservation_expires_at')
            .orWhereRaw('reservation_expires_at > NOW()');
        })
        .modify((q) => applyWindowOverlapFilter(q, windowStart, windowEnd))
        .first('id');

      if (conflict) {
        throw takenOrUnread(routeProof, `${scheduledDate}_${String(windowStart).slice(0, 5).replace(':', '-')}_${row.technician_id || 'unassigned'}`);
      }
    }

    // Tech-blind occupancy backstop (ORDERING CONTRACT: every rung-1 holder
    // runs the global predicate under the date lock before committing).
    // Graduating the hold commits real occupancy, and the narrow check
    // above is tech-scoped when the row carries a technician — and SKIPPED
    // ENTIRELY when no accept-time duration resolved, though the row
    // occupies its held window either way (probe end falls back to the
    // held window_end, then to the module's duration-or-60 convention).
    // Excluding this hold's own row: the probe arbitrates against COMMITTED
    // visits — of two overlapping live holds the reserve-time checks
    // permitted, first-to-graduate wins and this stops the second. Same
    // RESERVATION_EXPIRED-style recovery as every other commit failure: the
    // customer re-picks a time.
    //
    // A hold graduating INSIDE THE GRACE also weighs live rival holds
    // (codex r3 P1, mirroring extendReservation's `includeHolds:
    // alreadyLapsed`). Once an expiry passes, every reserve-side check stops
    // counting that row, so another customer may legitimately be holding the
    // same window right now; the narrow check above is technician-scoped, so
    // a rival unassigned hold slips past it entirely. Reviving on top of that
    // would break the other customer's valid accept. A hold that never
    // lapsed keeps includeHolds:false — it has been excluding rivals all
    // along, and counting live holds there would refuse a punctual accept
    // over a hold the reserve path already arbitrated.
    const probeWindowEnd = windowEnd
      || row.window_end
      || (windowStart
        ? addMinutesToTime(windowStart, Number(row.estimated_duration_minutes) > 0
          ? Number(row.estimated_duration_minutes)
          : DEFAULT_DURATION_MINUTES)
        : null);
    if (scheduledDate && windowStart && probeWindowEnd) {
      const { parseHHMM } = require('./scheduling/window-rules');
      const probeWindowMinutes = parseHHMM(probeWindowEnd) - parseHHMM(windowStart);
      const committedClash = useCapacity ? [] : await findConflictingVisits({
        db: client,
        includeInterviews: true,
        date: scheduledDate,
        windowStart,
        windowEnd: probeWindowEnd,
        excludeServiceIds: [scheduledServiceId].concat(routeProof.ids),
        includeHolds: !!row._lapsed,
        technicianId: hourProbeTechnicianId(row.technician_id),
        // Travel gap: the pin reserveSlot stamped on the hold row, plus the
        // expected-minutes credit of the service ACTUALLY being scheduled
        // (owner ruling 2026-09-23). The accepted serviceProfile is
        // authoritative here — the row below is restamped from it, so a hold
        // taken for one service mode and accepted under another must not
        // keep the stale row's padding credit (Codex r1 P1). The hold row's
        // own stamp is only the fallback when no profile resolved.
        travel: {
          lat: row.lat ?? null, lng: row.lng ?? null,
          technicianId: row.technician_id,
          allowArrivalGrace: true,
          serviceId: row.id,
          expectedMinutes: (await candidateExpectedMinutesFromProfile(client, serviceProfile, probeWindowMinutes))
            ?? (await candidateExpectedMinutesFromRow(client, row, probeWindowMinutes)),
        },
      });
      // Capacity mode keeps its own visit check (verifyArrivalCapacity,
      // scheduled_services only) — a booked interview is probed on its own
      // so a hold never graduates over one (Codex #4623 r15 P1).
      const interviewClash = useCapacity
        ? await findInterviewConflicts({ db: client, date: scheduledDate, windowStart, windowEnd: probeWindowEnd })
        : [];
      const destinationClash = !clashOnceRead(routeProof, committedClash).length && !interviewClash.length
        && await acceptedWindowOnMakeRoomDestination(client, { row, date: scheduledDate, windowStart, windowEnd: probeWindowEnd });
      if (committedClash.length || interviewClash.length || destinationClash) {
        throw slotTaken(`${scheduledDate}_${String(windowStart).slice(0, 5).replace(':', '-')}_${row.technician_id || 'unassigned'}`);
      }
    }

    const updates = {
      customer_id: customerId,
      reservation_expires_at: null,
      updated_at: new Date(),
      ...(serviceProfile?.reservationServiceMix || row.reservation_service_mix
        ? { reservation_service_mix: serviceProfile?.reservationServiceMix || null } : {}),
    };
    if (paymentMethodPreference) {
      updates.payment_method_preference = paymentMethodPreference;
    }
    require('./member-free-wasp-usage').stampCommittedVisitPrice(stampSameDayFee(updates, { estimate, serviceMode, visitDate: scheduledDate }), estimatedPrice, estimate);
    if (windowEnd) {
      updates.window_end = windowEnd;
      updates.estimated_duration_minutes = effectiveDurationMinutes;
      updates.notes = notesWithServiceMix(row.notes, serviceProfile, row.service_type);
      // The catalog link is RESTAMPED from the accepted profile, in the same
      // block that recomputes the label — id and label must describe the same
      // service, and the accept is authoritative over the hold.
      //
      // This deliberately OVERWRITES the reserve-path stamp (codex #3328 r6
      // P1). The earlier "never overwrite" guard was meant to protect an admin
      // repoint, but on a graduating hold there is no repoint to protect: the
      // row is a 15-minute reservation with customer_id NULL, invisible as a
      // customer visit, so any id on it is reserve-DERIVED by construction.
      // Meanwhile the accept-side reservation lookup binds only
      // estimate/date/start/technician — NOT the reserved service mode — so a
      // hold reserved as a mapped one-time specialty can be accepted in
      // recurring mode. Preserving the hold's id there would commit recurring
      // pricing and scheduling carrying a german-roach / bee-wasp / pre-slab
      // catalog ID, and completion resolution trusts `service_id` BEFORE the
      // label — the wrong billing and compliance lane.
      //
      // Assigned unconditionally, including null: if the accepted profile
      // resolves to nothing, a stale specialty id must be CLEARED, not kept.
      // Same rule for the snapshot and the label: id, key, and label must
      // describe the same accepted service.
      const commitLink = await catalogLinkForProfile(client, serviceProfile, {
        preserveCapacity: row.reservation_policy_version === 2,
        // Version-1 combined holds retain their promised hour per member.
        validateAllowance: row.reservation_service_mix?.version !== 1
          && (capacityEnabled() || row.reservation_policy_version === 2),
      });
      const commitCanonicalLabel = canonicalServiceTypeForProfile(serviceProfile, row.service_type, { serviceMode });
      updates.service_id = commitLink ? commitLink.id : null;
      updates.service_key_snapshot = commitLink?.service_key || null;
      updates.service_type = commitLink?.name
        ? classifierStableServiceType(bookedLawnName(serviceProfile, commitLink.name), commitCanonicalLabel)
        : commitCanonicalLabel;
    }

    const [updated] = await client('scheduled_services')
      .where({ id: scheduledServiceId })
      .update(updates)
      .returning('*');
    await writeAcceptedAreaAddOns(client, updated, serviceProfile);
    if (capacityFit) await persistArrivalOrder(client, capacityFit, scheduledServiceId);
    // Route check on saves: a hold nothing numbered gets its stop
    // number in this same save (the dispatcher's placement, inside `client`,
    // a transaction here). Arrival-window routing off: touches nothing. Never throws.
    else await require('./scheduling/staff-save-route-check').placeAcceptedVisit(client, { serviceId: scheduledServiceId });
    await keepProvenOrder(client, routeProof, scheduledServiceId);
    // Two-treatment package (cockroach / flea): graduating the hold IS the
    // booking, so visit 2 books here for both estimate-accept branches and
    // one-tap — gate-dark, savepoint-isolated, no-op for every other
    // service (package-followup-booking.js).
    await require('./package-followup-booking').ensurePackageFollowUpVisit({ trx: client, primary: updated });
    // Tech-facing "new visit" card (tech-visit-notifications.js): the hold
    // kept its technician, and graduating it IS the booking — no assignment
    // write follows to announce it. Rides `client` so it waits for the
    // enclosing accept transaction's commit; gate-dark, never awaited.
    if (updated?.technician_id) {
      void require('./tech-visit-notifications').notifyTechVisitChange({
        visitId: updated.id, kind: 'assigned', technicianId: updated.technician_id, actorId: 'customer_estimate_accept',
        snapshot: { date: updated.scheduled_date, windowStart: updated.window_start || null, windowEnd: updated.window_end || null },
        trx: client,
      });
    }

    // Inspection credit: graduating a held slot IS the customer's booking —
    // both estimate-accept branches (one-time and recurring) land here, and
    // the one-time path never reaches the converter's marker. Written on
    // the SAME client so the evidence commits with the graduation; the
    // sweep mints from it. Savepoint-isolated and never throws.
    await require('./inspection-credit').markBookingForInspectionCredit(client, {
      customerId,
      scheduledServiceId,
      source: 'estimate_accept',
    });

    // Silent reminder and record syncs once the accept's transaction has committed (booking-make-room-accept.js).
    standaloneMakeRoom = queueMakeRoomSync(trx, { dateStr: scheduledDate, written: makeRoomWritten });

    logger.info('[slot-reservation] committed', {
      scheduledServiceId,
      customerId,
      paymentMethodPreference: paymentMethodPreference || null,
      estimatedPrice: updates.estimated_price ?? null,
      durationMinutes: updates.estimated_duration_minutes || null,
    });

    return updated;
  };

  if (trx) {
    const committed = await run(trx);
    invalidateSlotAvailabilityAfterCommit(trx, estimate?.id || null, { all: true });
    return committed;
  }
  const committed = await db.transaction(run);
  invalidateSlotAvailabilityCache(estimate?.id || null, { all: true });
  if (standaloneMakeRoom) await require('./scheduling/booking-make-room-accept').makeRoomAfterCommit(standaloneMakeRoom);
  return committed;
}

function invalidateSlotAvailabilityCache(estimateId = null, { all = false } = {}) {
  try {
    if (all && typeof estimateSlotAvailability.invalidateAllEstimates === 'function') {
      estimateSlotAvailability.invalidateAllEstimates();
    }
    if (estimateId && typeof estimateSlotAvailability.invalidateEstimate === 'function') {
      estimateSlotAvailability.invalidateEstimate(estimateId);
    }
  } catch { /* best-effort */ }
}

function invalidateSlotAvailabilityAfterCommit(conn, estimateId = null, { all = false } = {}) {
  const flush = () => invalidateSlotAvailabilityCache(estimateId, { all });
  if (conn && (conn.isTransaction || conn.executionPromise)) {
    try {
      const { afterCommit } = require('./customer-credit');
      afterCommit(conn, flush);
      return;
    } catch { /* fall through to immediate best-effort flush */ }
  }
  flush();
}

/**
 * Release a live reservation that hasn't been committed yet. Called when
 * the customer taps "Change my pick" in the estimate view. Narrow match —
 * only deletes rows that are still in reservation state (no customer_id,
 * still within reservation_expires_at) — so we can't accidentally wipe a
 * committed booking if a client sends a stale id after accept.
 *
 * Returns: { released: boolean } (true if a row was actually deleted).
 */
// The ONE still-uncommitted-hold predicate every deleter in this module
// shares (pre-push audit P1): a row that is this hold, still has no customer,
// and still carries an expiry — so no deleter can ever destroy a COMMITTED
// visit. Plain chaining rather than .modify() so the builder stays a bare
// where/whereNull/whereNotNull sequence for callers that pass no estimateId.
function uncommittedHoldQuery(client, { scheduledServiceId, estimateId }) {
  // One hold by id (optionally pinned to its estimate), or - with no id - every live hold of the estimate.
  const q = client('scheduled_services')
    .where(scheduledServiceId ? { id: scheduledServiceId } : { source_estimate_id: estimateId })
    .whereNull('customer_id')
    .whereNotNull('reservation_expires_at');
  return estimateId && scheduledServiceId ? q.where({ source_estimate_id: estimateId }) : q;
}

async function releaseReservation({ scheduledServiceId, estimateId }) {
  if (!scheduledServiceId) return { released: false };
  const count = await uncommittedHoldQuery(db, { scheduledServiceId, estimateId }).del();
  if (count > 0) invalidateSlotAvailabilityCache(estimateId || null, { all: true });
  return { released: count > 0 };
}

// Release EVERY live uncommitted hold of an estimate (the ONE shared uncommittedHoldQuery predicate: no customer, a
// reservation timestamp, this estimate's source link). Used when an estimate is observed parked for the office
// (routes/estimate-public.js parkSideEffects), so a hold that slipped in just before the park does not keep
// capacity until it expires. A committed visit is never touched.
async function releaseEstimateHolds({ estimateId, database = null }) {
  if (!estimateId) return { released: 0 };
  const count = await uncommittedHoldQuery(database || db, { estimateId }).del();
  if (count > 0) invalidateSlotAvailabilityAfterCommit(database, estimateId, { all: true });
  return { released: count };
}

/**
 * Reclaim scheduled_services rows where reservation_expires_at has passed.
 *
 * Abandoned reservations accumulate when:
 *   - Customer picks a slot but closes the tab before accepting
 *   - Network failure between POST /:token/reserve and PUT /:token/accept
 *   - Customer sits on the confirm screen past the 15-min window and
 *     re-picks, leaving the original reservation dangling
 *
 * Deletes the row outright (not a soft-delete) because reservations are
 * inherently ephemeral — no value in keeping the row; an estimate hold's end
 * is recorded in audit_log instead (estimate-stuck-alert.js). The
 * idx_scheduled_services_reservation_cleanup partial index (only rows
 * where reservation_expires_at IS NOT NULL) makes this scan narrow.
 *
 * Commit-time grace window (2026-09-11 incident): commitReservation still
 * graduates an uncommitted hold expired by LESS than commitGraceMinutes(),
 * so this sweep must not delete a row while it's still inside that window —
 * doing so would race a customer's in-grace accept and 404 it instead of the
 * 409 the grace exists to avoid. Only the uncommitted-hold delete below
 * shifts its cutoff back by the grace; the COMMITTED-row rescue above stays
 * on `now` (a real booking's stray timestamp is a different failure mode,
 * unrelated to the commit race this grace protects against).
 *
 * Wired to a 15-min cron in services/scheduler.js (matching the
 * reservation TTL so worst-case stale-hold lifetime is ~30 min).
 * Callers can also invoke directly for admin debug or tests.
 *
 * Returns: { released: number }
 */
async function releaseExpiredReservations() {
  const now = new Date();
  // Only uncommitted holds (customer_id NULL — the module's own hold
  // discriminator) are deletable. A row that carries a customer with a stale
  // reservation_expires_at is a COMMITTED booking whose commit didn't clear
  // the timestamp (commitReservation clears it in the same UPDATE, but any
  // other writer — or a partial legacy row — can leave it behind): deleting
  // it here would silently destroy a real visit. Rescue it instead by
  // clearing the stray timestamp, and say so loudly.
  // Rescue runs per-date under the SAME occupancy advisory lock the booking
  // paths take (hook r2 P1): clearing the timestamp turns an invisible
  // expired row back into active occupancy, and doing that outside the lock
  // races a booking transaction that already passed its conflict check —
  // the probe below could run before that booking commits and miss the
  // overlap. Lock → re-verify → clear → probe, all in one transaction per
  // date, so the rescue and every booking serialize on the date.
  const { acquireOccupancyLock } = require('./scheduling/occupancy');
  const expiredCommitted = await db('scheduled_services')
    .where('reservation_expires_at', '<', now)
    .whereNotNull('customer_id')
    .select('id', 'scheduled_date');
  const byDate = new Map();
  for (const r of expiredCommitted) {
    const d = typeof r.scheduled_date === 'string'
      ? r.scheduled_date.slice(0, 10)
      : (r.scheduled_date ? new Date(r.scheduled_date).toISOString().slice(0, 10) : null);
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(r.id);
  }
  let rescued = 0;
  const collisions = [];
  for (const dateStr of [...byDate.keys()].sort()) {
    try {
      // Results accumulate LOCALLY and merge only after commit (hook r3
      // P1): a later probe throwing rolls the rescue back, and the outer
      // state must not report rows Postgres never kept.
      const { txRescued, txCollisions } = await db.transaction(async (trx) => {
        if (dateStr) await acquireOccupancyLock(trx, dateStr);
        const rows = await trx('scheduled_services')
          .whereIn('id', byDate.get(dateStr))
          .where('reservation_expires_at', '<', now)
          .whereNotNull('customer_id')
          // Re-verify the date UNDER the lock (hook r3 P1): a concurrent
          // reschedule can move the row after the unlocked snapshot; the
          // rescue must never reactivate occupancy on a date whose lock it
          // does not hold — a moved row is left for the next 15-min tick.
          .modify((qb) => {
            if (dateStr) qb.whereRaw('scheduled_date::date = ?', [dateStr]);
            else qb.whereNull('scheduled_date');
          })
          .update({ reservation_expires_at: null, updated_at: now })
          .returning(['id', 'scheduled_date', 'window_start', 'window_end', 'estimated_duration_minutes', 'technician_id']);
        const localCollisions = [];
        for (const row of rows) {
          if (!row.scheduled_date || !row.window_start) continue;
          // findConflictingVisits requires windowEnd — derive it from the
          // duration when the row has none (legacy admin edits).
          const ws = String(row.window_start).slice(0, 8);
          let we = row.window_end ? String(row.window_end).slice(0, 8) : null;
          if (!we) {
            const [h, m] = ws.split(':').map(Number);
            const end = h * 60 + (m || 0) + (Number(row.estimated_duration_minutes) || 60);
            we = `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}:00`;
          }
          const clash = await findConflictingVisits({
            db: trx,
        includeInterviews: true,
            date: dateStr,
            windowStart: ws,
            windowEnd: we,
            excludeServiceIds: [row.id],
            includeHolds: false,
            technicianId: hourProbeTechnicianId(row.technician_id),
          });
          if (Array.isArray(clash) && clash.length) {
            localCollisions.push({ id: row.id, conflicts: clash.map((v) => v.id).slice(0, 5) });
          }
        }
        return { txRescued: rows.length, txCollisions: localCollisions };
      });
      rescued += txRescued;
      collisions.push(...txCollisions);
    } catch (rescueErr) {
      logger.error(`[slot-reservation] rescue transaction failed for ${dateStr}: ${rescueErr.message}`);
    }
  }
  if (rescued > 0) {
    logger.warn(`[slot-reservation] cleared stale reservation_expires_at on ${rescued} COMMITTED visit(s) — a committed row is never deleted by this sweep`);
  }
  // Bells fire post-commit — a notify failure must not roll back a rescue.
  for (const c of collisions) {
    logger.warn(`[slot-reservation] rescued visit ${c.id} now COLLIDES with ${c.conflicts.length} other visit(s) booked while it was expired`);
    try {
      await require('./notification-service').notifyAdmin(
        'schedule',
        'Rescued reservation collides with a newer booking',
        `Visit ${c.id} was rescued from the expired-reservation sweep, but another booking took its window while it looked dead. One of the two needs a new slot.`,
        { bell: true, metadata: { scheduledServiceId: c.id, conflicts: c.conflicts } },
      );
    } catch (notifyErr) {
      logger.error(`[slot-reservation] rescue-collision notify failed: ${notifyErr.message}`);
    }
  }
  // Uncommitted-hold cutoff shifted back by the commit grace (read fresh —
  // see the doc comment above): a hold inside the window must survive this
  // sweep so an in-grace accept still has a row to graduate. The cutoff is
  // computed by POSTGRES, not this process (pre-push audit r3 P1): an app
  // clock running ahead would delete rows the DB — and therefore
  // commitReservation — still considers in-grace, racing the very accept the
  // grace exists to save.
  const releasedRows = await db('scheduled_services')
    .whereRaw('reservation_expires_at < NOW() - make_interval(mins => ?)', [commitGraceMinutes()])
    .whereNull('customer_id')
    .del(['id', 'source_estimate_id', 'scheduled_date', 'window_start', 'created_at']);
  const released = releasedRows.length;
  if (released > 0) {
    logger.info(`[slot-reservation] released ${released} expired reservation(s)`);
    // Each estimate hold's end is recorded, and a customer's unfinished pick tells the office
    // (estimate-stuck-alert.js; never throws).
    await require('./estimate-stuck-alert').noteExpiredHolds(releasedRows);
  }
  if (released > 0 || rescued > 0) {
    invalidateSlotAvailabilityCache(null, { all: true });
  }
  return { released, rescued };
}

/**
 * Extend a live, uncommitted hold's expiry — backs the public "extend my
 * hold" endpoint (2026-09-11 incident: give the customer a way to buy more
 * time on the confirm screen instead of relying solely on commit-time grace).
 *
 * Semantics:
 *   - The hold must exist, still be uncommitted, and be within the commit
 *     grace window (a hold already beyond grace is gone for good — the
 *     customer re-picks a time). Same RESERVATION_NOT_FOUND either way, so a
 *     stale id and an out-of-grace id are indistinguishable to the caller.
 *   - The estimate must still be acceptable (mirrors reserveSlot's
 *     not-found/expired/terminal guard).
 *   - The new expiry is capped at `created_at + MAX_HOLD_MINUTES` regardless
 *     of how many times a hold has been extended — a stalled customer can't
 *     keep a slot forever. Past that cap, HOLD_LIMIT_REACHED (customer must
 *     re-pick). Short of it but the requested extension wouldn't move the
 *     expiry forward, the call is a no-op (idempotent retry-safe).
 *   - A committed-visit probe (same shape reserveSlot's same-slot refresh
 *     branch runs) guards against extending a hold whose window was taken by
 *     a real booking while it sat idle; a clash supersedes (deletes) the
 *     hold instead of extending it, same as that branch does.
 *
 * opts: { estimateId, scheduledServiceId, holdMinutes? }
 * returns: { scheduledServiceId, expiresAt }
 */
async function extendReservation({ estimateId, scheduledServiceId, holdMinutes = DEFAULT_HOLD_MINUTES, revalidateEstimate = null, revalidateHold = null }) {
  const grace = commitGraceMinutes();
  const holdMins = Math.max(1, Math.min(120, Number(holdMinutes) || DEFAULT_HOLD_MINUTES));

  const refuseNoBooking = (response) => {
    if (!response) return;
    const err = new Error('estimate cannot be self-booked');
    err.code = 'ESTIMATE_NO_BOOKING';
    err.response = response;
    throw err;
  };

  return db.transaction(async (trx) => {
    // Unlocked pre-read ONLY to key rung 1's date — mirrors commitReservation's
    // preRow pattern (ORDERING CONTRACT, scheduling/occupancy.js: the
    // date-wide occupancy lock must be acquired before ANY row lock, so the
    // date has to come from an unlocked read first). Every real predicate is
    // re-verified on the FOR UPDATE read below.
    const preRow = await trx('scheduled_services')
      .where({ id: scheduledServiceId, source_estimate_id: estimateId })
      .whereNull('customer_id')
      .whereNotNull('reservation_expires_at')
      .first('id', 'scheduled_date');
    if (!preRow) {
      throw reservationNotFound();
    }
    const scheduledDate = dateOnly(preRow.scheduled_date);
    await acquireOccupancyLock(trx, scheduledDate);

    // LOCK ORDER (codex r3 P1): the estimate is locked BEFORE the hold row,
    // matching reserveSlot (which locks the estimate, then selects its live
    // holds FOR UPDATE). Taking them in the other order deadlocked a
    // cross-date re-pick against an extend — the two hold different rung-1
    // date locks, so each could own one row and wait for the other, and
    // Postgres aborts one side as a customer-facing 500.
    // Estimate guard — the SAME not-found/expired/terminal checks reserveSlot
    // enforces before minting a hold in the first place, so an extend can't
    // keep a hold alive for an estimate that can no longer be booked.
    const estimate = await trx('estimates')
      .where({ id: estimateId })
      .select('*', trx.raw('(expires_at IS NOT NULL AND expires_at < NOW()) AS _expired'))
      .forUpdate()
      .first();
    if (!estimate) {
      const err = new Error('estimate not found');
      err.code = 'ESTIMATE_NOT_FOUND';
      throw err;
    }
    if (estimate._expired) {
      const err = new Error('estimate expired');
      err.code = 'ESTIMATE_EXPIRED';
      throw err;
    }
    if (['accepted', 'declined', 'expired', 'void'].includes(estimate.status)) {
      const err = new Error(`estimate in terminal state '${estimate.status}'`);
      err.code = 'ESTIMATE_TERMINAL';
      throw err;
    }
    // The SAME locked off-surface / call-side revalidation reserveSlot runs
    // before minting a hold (hold-grace self-audit): the route's pre-txn visibility
    // read can go stale while this txn waits on the occupancy or row lock,
    // and a linkage correction or re-price hold landing in that window must
    // not have its hold kept alive for a quote the renderer now refuses.
    // Same generic ESTIMATE_NOT_FOUND the route maps to a 404.
    {
      const { callSideBlockForEstimateData, estimateOffCustomerSurface } = require('../utils/estimate-claim-sql');
      // The FULL viewability predicate, not a subset (codex r3 P0): a row
      // that flips sent -> draft / scheduled / send_failed while this txn
      // waits on its locks passes the terminal-status list and the
      // off-surface check, yet isEstimateCustomerViewable refuses it — so
      // the extend would keep a hold alive for a quote the renderer no
      // longer serves. Required lazily: estimate-public owns the predicate
      // and itself requires this module.
       
      const { isEstimateCustomerViewable } = require('../routes/estimate-public');
      if (typeof isEstimateCustomerViewable === 'function' && !isEstimateCustomerViewable(estimate)) {
        const err = new Error('estimate is not customer-viewable');
        err.code = 'ESTIMATE_NOT_FOUND';
        throw err;
      }
      if (estimate.archived_at || estimateOffCustomerSurface(estimate)) {
        const err = new Error('estimate is off the customer surface');
        err.code = 'ESTIMATE_NOT_FOUND';
        throw err;
      }
      const extendData = (() => {
        try {
          const d = typeof estimate.estimate_data === 'string'
            ? JSON.parse(estimate.estimate_data) : (estimate.estimate_data || {});
          return d && typeof d === 'object' ? d : null;
        } catch { return null; }
      })();
      // Caller-supplied no-booking revalidation, run on the LOCKED row
      // (codex r6 P1): the route checked the same shapes on its pre-txn read,
      // but that read can go stale while this txn waits on the occupancy or
      // row lock, and these shapes live in estimate_data — which the
      // viewability predicate above does not re-derive. The route owns the
      // predicate and the response bodies; this only enforces the verdict.
      if (typeof revalidateEstimate === 'function') refuseNoBooking(await revalidateEstimate(estimate, trx));
      if (extendData?.estimatorEngine?.callLogId) {
        await trx('call_log').where({ id: extendData.estimatorEngine.callLogId }).forUpdate().first('id');
        if (await callSideBlockForEstimateData(trx, extendData, { estimateStatus: estimate.status })) {
          const err = new Error('estimate is quarantined by a call-linkage correction');
          err.code = 'ESTIMATE_NOT_FOUND';
          throw err;
        }
      }
    }

    // Full predicate set, locked: still uncommitted, still THIS estimate's
    // hold, and within grace — a hold beyond grace is gone for good (same
    // not-found the caller gets for a stale/foreign id). The hold-limit and
    // new-expiry figures are computed here, in Postgres, alongside the grace
    // check, so every timestamp comparison in this function uses the SAME
    // clock (server clock skew across app instances can't bypass either
    // gate — same reasoning as commitReservation's `_expired`).
    const row = await trx('scheduled_services')
      .where({ id: scheduledServiceId, source_estimate_id: estimateId })
      .whereNull('customer_id')
      .whereNotNull('reservation_expires_at')
      .andWhereRaw('reservation_expires_at >= NOW() - make_interval(mins => ?)', [grace])
      .select(
        '*',
        trx.raw('(created_at + make_interval(mins => ?) <= NOW()) AS _hold_limit_reached', [MAX_HOLD_MINUTES]),
        // Also POSTGRES-side (pre-push audit r2 P1): this boolean decides
        // whether to refuse under capacity and whether the conflict probe
        // must count rival LIVE holds. Measuring it with the Node process's
        // clock would, on skew, either 404 a hold the DB still considers
        // in-grace (this PR's own bug, reintroduced) or skip the rival-hold
        // check and leave two live holds on one window.
        trx.raw('(reservation_expires_at <= NOW()) AS _already_lapsed'),
        trx.raw('LEAST(NOW() + make_interval(mins => ?), created_at + make_interval(mins => ?)) AS _new_expiry', [holdMins, MAX_HOLD_MINUTES]),
      )
      .forUpdate()
      .first();
    if (!row || dateOnly(row.scheduled_date) !== scheduledDate) {
      // Not found under the full predicate (expired beyond grace, superseded,
      // or committed between the two reads), or the row moved dates and this
      // txn is holding the wrong rung-1 key — either way, re-pick a time.
      throw reservationNotFound();
    }

    if (revalidateHold) refuseNoBooking(revalidateHold(estimate, row));

    if (row._hold_limit_reached) {
      const err = new Error('Your time-slot hold has reached its limit — pick a time again');
      err.code = 'HOLD_LIMIT_REACHED';
      err.expiresAt = row.reservation_expires_at;
      throw err;
    }
    // Self-serve notice window (owner ruling 2026-09-23): never extend a hold
    // whose start has slid inside the window — commitReservation would refuse
    // it anyway, so keeping it alive only strands the customer on a time they
    // can no longer book. Same recoverable code reserveSlot uses.
    if (visitInsideNoticeWindow(row)) {
      const err = new Error('slot start is inside the booking notice window');
      err.code = 'SLOT_UNAVAILABLE';
      throw err;
    }

    const newExpiry = row._new_expiry;

    const windowStart = row.window_start;
    const windowEnd = row.window_end
      || addMinutesToTime(windowStart, Number(row.estimated_duration_minutes) > 0
        ? Number(row.estimated_duration_minutes)
        : DEFAULT_DURATION_MINUTES);

    // A hold whose expiry has ALREADY PASSED stopped occupying this window
    // the moment it lapsed: every reserve-side conflict check ignores expired
    // rows, so another customer may legitimately hold the same slot right
    // now. Reviving it must therefore arbitrate against LIVE HOLDS too, not
    // just committed visits (hold-grace self-audit) — otherwise two live holds overlap
    // and the other customer's valid accept fails. A still-live hold needs
    // no such check: it never stopped occupying the window, and the other
    // writers have been excluding it all along.
    const alreadyLapsed = !!row._already_lapsed;
    // Capacity semantics follow the PERSISTED policy, not the gate alone
    // (codex r4 P1) — the same rule commitReservation applies
    // (`capacityEnabled() || reservation_policy_version === 2`). After a gate
    // rollback, a version-2 hold's window is governed by its arrival
    // allocation, so running the legacy global overlap probe here could
    // delete a perfectly valid hold over an appointment its allocation
    // permits.
    // EXACTLY commitReservation's predicate, version-1 exception included
    // (codex r13 P2): a legacy combined hold (reservation_service_mix
    // version 1, no reservation_policy_version 2) stays on the LEGACY path at
    // commit even with the gate on, so classifying it as capacity-managed
    // here made the extend skip findConflictingVisits for a live hold — and
    // refuse an in-grace revival — while /accept applied the opposite
    // semantics. Same expression, same module helper, so the two cannot
    // drift.
    const heldCapacity = require('./combined-visit-capacity').capacityFromReservation(row);
    const rowUnderCapacity = row.reservation_policy_version === 2
      || (capacityEnabled() && heldCapacity?.version !== 1);
    // Capacity mode allocates arrival promises, which findConflictingVisits
    // does not measure — there is no cheap equivalent probe here, so a
    // LAPSED hold is simply not revived under capacity (the customer
    // re-picks, and /reserve runs the full capacity path). A live hold's
    // allocation is still on the row, so extending its expiry alone changes
    // no occupancy.
    //
    // Self-serve arrival grace write-up (owner ruling 2026-09-28, decision 4
    // of that lane, #5314): a still-live hold's expiry-only extend NEVER
    // re-verifies whole-route capacity fitness here — pre-existing, not new
    // with grace. A hold accepted under a since-lowered
    // SELF_SERVE_ARRIVAL_GRACE_MINUTES (or a route the day's stops have since
    // reshuffled) keeps whatever grace certification it received at RESERVE
    // time; extending only pushes reservation_expires_at forward and touches
    // no occupancy. Re-running verifyArrivalCapacity here would need a fresh
    // prepareArrivalCapacity call (the original prepared/fingerprint object
    // lives only in the reserve request's memory, never persisted) — a full
    // whole-route simulation on every extend, which this function already
    // deliberately avoids for the SAME reason above. Not implemented: no
    // cheaper option exists, and adding it would extend well past a genuine
    // grace-only fix into re-verifying every capacity hold's fitness on every
    // extend, gate-0 included.
    if (alreadyLapsed && rowUnderCapacity) {
      throw reservationNotFound();
    }
    // One live hold per estimate (codex r4 P2). If this hold lapsed and the
    // customer re-picked in another tab, reserveSlot legitimately minted a
    // second row — it ignores expired ones — and this window-scoped probe
    // cannot see a NON-overlapping rival on another date or time. Reviving
    // here would leave one estimate holding two live slots, which
    // reserveSlot explicitly supersedes, and /data could then surface the
    // stale one instead of the customer's newer selection. The newer hold
    // wins: this one stays dead and the caller re-picks.
    if (alreadyLapsed) {
      const rivalLiveHold = await trx('scheduled_services')
        .where({ source_estimate_id: estimateId })
        .whereNot({ id: row.id })
        .whereNull('customer_id')
        .whereNotNull('reservation_expires_at')
        .andWhereRaw('reservation_expires_at > NOW()')
        .first('id');
      if (rivalLiveHold) {
        const err = new Error('reservation not found');
        err.code = 'RESERVATION_NOT_FOUND';
        throw err;
      }
    }
    // The SAME definitive validity checks commitReservation runs (codex r10
    // P2). Occupancy alone is not enough: if the office de-listed the held
    // technician or blacked the day out after the reserve, the commit refuses
    // this hold — so answering 200 here would tell the customer their time
    // was kept for up to an hour when confirmation is guaranteed to fail.
    // Same error codes, so the route and client recovery are unchanged.
    if (row.technician_id) {
      try {
        await assertAssignableTechnician(row.technician_id, { conn: trx, date: scheduledDate, workDays: true,
          hours: require('./scheduling/window-rules').rowBlockMinutes(row) });
      } catch (eligErr) {
        if (eligErr.code !== NOT_ASSIGNABLE) throw eligErr;
        const err = new Error('slot technician is not available');
        err.code = 'SLOT_UNAVAILABLE';
        err.slotId = `${scheduledDate}_${String(windowStart).slice(0, 5).replace(':', '-')}_${row.technician_id}`;
        throw err;
      }
    }
    {
      const { isBlackoutDate } = require('./scheduling/blackout-dates');
      // Read THROUGH this transaction (codex r11 P2): a second pooled
      // connection taken while this txn holds one lets concurrent extensions
      // wait on each other's connections until the lookup fails open.
      if (await isBlackoutDate(row.scheduled_date, trx)) {
        const err = new Error('that day is no longer available');
        err.code = 'RESERVATION_EXPIRED';
        throw err;
      }
      await assertNotOutdoorWeatherHeld({
        conn: trx,
        date: row.scheduled_date,
        startHHMM: windowStart,
        endHHMM: windowEnd,
        technicianId: row.technician_id,
        fallbackServiceType: row.service_type,
        errorCode: 'RESERVATION_EXPIRED',
        estimateId,
      });
    }

    // The rung-1 date lock acquired above is the same lock reserveSlot's
    // refresh branch holds before probing.
    const { parseHHMM } = require('./scheduling/window-rules');
    const extendWindowMinutes = parseHHMM(windowEnd) - parseHHMM(windowStart);
    // A make-room hold (mode on, hour mode) is kept only while its hour still proves out: the same proof reserveSlot ran,
    // again under this transaction's date lock, and its chain is refreshed. A hold that no longer proves, and any
    // make-room hold when the gate is not on or in capacity mode, is refused by extendMakeRoomState and superseded
    // below (fails closed). An extend is how a customer keeps a hold while paying, so refusing every extend would drop
    // the hold at the page's first refresh.
    const { makeRoom, refused: makeRoomRefused } = await extendMakeRoomState(trx, { row, estimate, rowUnderCapacity, scheduledDate, windowStart, windowEnd });
    // GATE_BOOKING_ROUTE_OFFERS: the reserve's own route proof again, as at the accept.
    const routeProof = makeRoom ? { ids: makeRoom.moveIds } : await proveHeldHour(trx, { row, estimate, underCapacity: rowUnderCapacity, date: scheduledDate, windowStart, durationMinutes: extendWindowMinutes });
    const clash = rowUnderCapacity ? [] : await findConflictingVisits({
      db: trx,
        includeInterviews: true,
      date: scheduledDate,
      windowStart,
      windowEnd,
      excludeServiceIds: [row.id, ...routeProof.ids],
      includeHolds: alreadyLapsed,
      technicianId: hourProbeTechnicianId(row.technician_id),
      // Same expected-minutes credit find-time/filterCollidingSlots
      // resolved when this window was offered (owner ruling 2026-09-23).
      travel: {
        lat: row.lat ?? null, lng: row.lng ?? null,
        technicianId: row.technician_id,
        allowArrivalGrace: true,
        serviceId: row.id,
        expectedMinutes: await candidateExpectedMinutesFromRow(trx, row, extendWindowMinutes, { estimate }),
      },
    });
    // Owner rule B per truck (holdKeepsSouthDay): another truck may have taken this far-south day while the hold was
    // lapsed. A refused hold can only lose at accept, so it is superseded like a clashing one. Read BEFORE the gate
    // read below, which must stay the last read ahead of the writes.
    const southDayTaken = !(await holdKeepsSouthDay(trx, { stamp: row.zone, date: scheduledDate, techId: row.technician_id }));
    // The gate read again right before the writes (Codex pre-push P1): a make-room hold whose gate went off while its
    // proof ran is superseded like one that no longer proves (its probes above skipped the stops it would move).
    const makeRoomGateOff = !!makeRoom && !makeRoomHoldsOn();
    if (clashOnceRead(routeProof, clash).length || makeRoomRefused || makeRoomGateOff || southDayTaken) {
      // Supersede — same narrow still-uncommitted predicate releaseReservation
      // uses — rather than leave a hold extending is guaranteed to lose at
      // commit occupying the window until it eventually expires.
      // Same still-uncommitted predicate releaseReservation uses — shared,
      // not re-typed (pre-push audit P1). releaseReservation itself can't be
      // called here: it runs on the pool, and this txn already holds a FOR
      // UPDATE lock on exactly this row, so it would deadlock against us.
      await uncommittedHoldQuery(trx, { scheduledServiceId: row.id, estimateId }).del();
      // Sentinel, not a throw (hold-grace self-audit): throwing here would roll the
      // txn back INCLUDING this delete, leaving the superseded hold alive
      // and consuming the window until expiry. Same pattern as reserveSlot's
      // refresh branch — commit the delete, then raise outside.
      return {
        staleHoldSuperseded: true,
        slotId: `${scheduledDate}_${String(windowStart).slice(0, 5).replace(':', '-')}_${row.technician_id || 'unassigned'}`,
      };
    }

    // A make-room hold keeps the chain just proven, whether or not the expiry moves.
    if (makeRoom && !require('node:util').isDeepStrictEqual(row.make_room_moves, makeRoom.payload)) {
      await trx('scheduled_services').where({ id: row.id }).update({ make_room_moves: makeRoom.payload });
    }

    // The capped no-op returns HERE, after the probe (codex r4 P2): a hold
    // already sitting at its created_at + 60 ceiling recomputes the same
    // expiry, and returning early skipped the occupancy check — so the page
    // kept claiming a window a committed visit had since taken, and only the
    // confirm found out. Every extension now answers the same supersede
    // contract.
    if (!(new Date(newExpiry).getTime() > new Date(row.reservation_expires_at).getTime())) {
      // Idempotent: the requested extension would not move the expiry
      // forward — hand back the unchanged row rather than no-op-writing.
      return { scheduledServiceId: row.id, expiresAt: row.reservation_expires_at };
    }

    const [updated] = await trx('scheduled_services')
      .where({ id: row.id })
      .update({ reservation_expires_at: newExpiry })
      .returning(['id', 'reservation_expires_at']);
    const expiresAt = updated?.reservation_expires_at || newExpiry;
    logger.info('[slot-reservation] extended hold', {
      estimateId,
      scheduledServiceId: row.id,
      expiresAt: expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt,
    });
    return { scheduledServiceId: updated?.id || row.id, expiresAt, revivedHold: alreadyLapsed };
  }).then((result) => finishExtendReservation(result, estimateId));
}

function finishExtendReservation(result, estimateId) {
  if (result?.staleHoldSuperseded) {
    invalidateSlotAvailabilityCache(estimateId, { all: true });
    const err = new Error('slot no longer available');
    err.code = 'SLOT_UNAVAILABLE';
    err.slotId = result.slotId;
    throw err;
  }
  if (result?.revivedHold) {
    invalidateSlotAvailabilityCache(estimateId, { all: true });
  }
  return { scheduledServiceId: result.scheduledServiceId, expiresAt: result.expiresAt };
}

module.exports = {
  reserveSlot,
  prepareReservationCommit,
  commitReservation,
  releaseReservation,
  releaseEstimateHolds,
  releaseExpiredReservations,
  extendReservation,
  heldFirstVisitServiceForRow,
  // Commit-time grace window: RESERVATION_COMMIT_GRACE_MINUTES is the
  // resolved-at-require-time default; commitGraceMinutes() is the call-time
  // resolver every gate in this module actually uses — tests set
  // process.env.RESERVATION_COMMIT_GRACE_MINUTES and call it fresh.
  RESERVATION_COMMIT_GRACE_MINUTES,
  commitGraceMinutes,
  MAX_HOLD_MINUTES,
  // Canonical service_type normalization — appointment-reminders'
  // estimate-backed label recovery compares stored fall-through values
  // against this exact transform, so it must reuse it, never re-implement.
  cappedServiceType,
  // Catalog-identity authority for accepted-estimate stamps. The adopted-
  // appointment path (estimate-public adoptedAppointmentCatalogStamp) reuses
  // it so identity has exactly one resolver — never re-implement the
  // engine-key containment lookup.
  catalogLinkForProfile,
  // Cadence-family catalog-key authority (family + exact visit count →
  // service_key). The wizard self-book activation reuses it to stamp
  // seeded lawn/mosquito/tree series (codex #3504 r6) — never re-implement
  // the visit-count table.
  cadenceCatalogKeyForProfile,
  _internals: {
    parseSlotId,
    addMinutesToTime,
    cappedServiceType,
    canonicalServiceTypeForProfile,
    classifierStableServiceType,
    notesWithServiceMix,
    catalogLinkForProfile,
    candidateExpectedMinutesFromRow,
    candidateExpectedMinutesFromProfile,
    refuseGracedOfferOnRivalHoldConflict,
    holdKeepsSouthDay,
    makeRoomDestinationClash,
    makeRoomChainClash,
    acceptedWindowOnMakeRoomDestination,
    makeRoomGuardsOn,
    destinationHitUnderGate,
    extendMakeRoomState,
    moveMakeRoomStops,
    heldProspectiveService,
    reserveProspectiveService,
  },
};
